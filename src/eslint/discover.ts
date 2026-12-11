import fs from "node:fs";
import path from "node:path";
import {
  analyzeModules,
  findTypeScript,
  listCalls,
  listCascadeCalls,
  parseSourceModule,
  TYPESCRIPT_MISSING,
  type DiscoveryResult,
  type ModuleLoader,
  type SourceModule,
} from "./analyze.js";

type TypeScript = NonNullable<ReturnType<typeof findTypeScript>>;

type DiscoveryOptions = {
  /** Path to `schema.ts` (absolute, or relative to `cwd`). */
  schemaFile?: string;
  /** Path to the file calling `defineCascade(...)` (absolute, or relative to `cwd`). */
  cascadeFile?: string;
  /** What relative paths resolve against. Defaults to `process.cwd()`. */
  cwd?: string;
};

const SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];
const SCHEMA_NAMES = SOURCE_EXTENSIONS.map((extension) => `schema${extension}`);
const CONFIG_NAMES = SOURCE_EXTENSIONS.map(
  (extension) => `convex.config${extension}`,
);
const SKIPPED_DIRECTORIES = new Set(["_generated", "node_modules"]);
/** The TypeScript source a compiled-style import (`./rules.js`) may really point at. */
const TYPESCRIPT_TWINS: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/**
 * How long a result is reused. One `eslint` run asks once per linted file, and
 * an editor asks again on every keystroke: this keeps both from re-walking the
 * functions directory each time, while an edit to the rules shows up within a second.
 */
const CACHE_MS = 1000;

type Timed<T> = { at: number; value: T };
type SourceEntry = {
  mtimeMs: number;
  size: number;
  mentionsCascade: boolean;
  module: SourceModule | null;
};

const resultCache = new Map<string, Timed<DiscoveryResult>>();
const functionsDirCache = new Map<string, Timed<FunctionsDir | null>>();
const sourceCache = new Map<string, SourceEntry>();

function isFile(filePath: string): boolean {
  return fs.statSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false;
}

function isDirectory(filePath: string): boolean {
  return (
    fs.statSync(filePath, { throwIfNoEntry: false })?.isDirectory() ?? false
  );
}

function findFileNamed(dir: string, names: string[]): string | null {
  for (const name of names) {
    const candidate = path.join(dir, name);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function describeError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code;
  return error instanceof Error ? error.message : String(error);
}

/** `filePath` as a short path for messages: relative to `cwd` when it is inside it. */
function describePath(filePath: string, cwd: string): string {
  const relative = path.relative(cwd, filePath);
  const shown =
    relative === "" ? "." : relative.startsWith("..") ? filePath : relative;
  return shown.split(path.sep).join("/");
}

function isSourceFileName(name: string): boolean {
  if (/\.d\.[cm]?ts$/.test(name) || /\.(test|spec)\.[^.]+$/.test(name))
    return false;
  return SOURCE_EXTENSIONS.includes(path.extname(name));
}

type FunctionsDir = { dir: string } | { problem: string };

function readConvexJsonFunctionsDir(convexJson: string): FunctionsDir {
  let functions: unknown;
  try {
    functions = JSON.parse(fs.readFileSync(convexJson, "utf8"))?.functions;
  } catch (error) {
    return {
      problem: `could not read ${convexJson} to find the functions directory (${describeError(error)}); fix it, or set { schemaFile: "path/to/schema.ts" }`,
    };
  }
  const dir = path.resolve(
    path.dirname(convexJson),
    typeof functions === "string" ? functions : "convex",
  );
  if (isDirectory(dir)) return { dir };
  return {
    problem: `${convexJson} points the functions directory at "${dir}", which does not exist; fix it, or set { schemaFile: "path/to/schema.ts" }`,
  };
}

/**
 * Finds the directory whose `schema.ts` and `defineCascade(...)` rules apply
 * to code in `startDir`. Walking up from it, the first of these wins:
 *
 * 1. a directory with `convex.config.ts`: an app's functions directory, or a
 *    component, which has a data model of its own;
 * 2. a `convex.json`, whose `functions` setting names the directory (`convex/` by default);
 * 3. a `package.json` with a `convex/` folder next to it that holds a schema.
 *
 * A `schema.ts` alone does not mark the directory, because a subfolder can have
 * a file of that name. Only when none of the above exists is the outermost
 * directory with a `schema.ts` used.
 */
function findFunctionsDir(startDir: string): FunctionsDir | null {
  const cached = functionsDirCache.get(startDir);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;

  let found: FunctionsDir | null = null;
  let outermostSchemaDir: string | null = null;
  for (let dir = startDir; ; dir = path.dirname(dir)) {
    if (findFileNamed(dir, CONFIG_NAMES)) {
      found = { dir };
      break;
    }
    const convexJson = path.join(dir, "convex.json");
    if (isFile(convexJson)) {
      found = readConvexJsonFunctionsDir(convexJson);
      break;
    }
    const conventional = path.join(dir, "convex");
    if (
      isFile(path.join(dir, "package.json")) &&
      (findFileNamed(conventional, SCHEMA_NAMES) ||
        findFileNamed(conventional, CONFIG_NAMES))
    ) {
      found = { dir: conventional };
      break;
    }
    if (findFileNamed(dir, SCHEMA_NAMES)) outermostSchemaDir = dir;
    if (path.dirname(dir) === dir) break;
  }
  found ??= outermostSchemaDir ? { dir: outermostSchemaDir } : null;
  functionsDirCache.set(startDir, { at: Date.now(), value: found });
  return found;
}

/** Reads a source file, reusing the last read while its size and mtime are unchanged. Throws if unreadable. */
function getSourceEntry(filePath: string): SourceEntry {
  const stat = fs.statSync(filePath);
  const cached = sourceCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size)
    return cached;
  const entry: SourceEntry = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    // A cheap first pass: only files with the word are parsed to look for a real call.
    mentionsCascade: fs
      .readFileSync(filePath, "utf8")
      .includes("defineCascade"),
    module: null,
  };
  sourceCache.set(filePath, entry);
  return entry;
}

/** Parses a source file from disk. Throws if it cannot be read. */
function getSourceModule(
  compiler: TypeScript,
  filePath: string,
  cwd: string,
): SourceModule {
  const entry = getSourceEntry(filePath);
  entry.module ??= parseSourceModule(
    compiler,
    fs.readFileSync(filePath, "utf8"),
    describePath(filePath, cwd),
    filePath,
  );
  return entry.module;
}

function listImportCandidates(base: string): string[] {
  const extension = path.extname(base);
  const candidates: string[] = [];
  if (SOURCE_EXTENSIONS.includes(extension)) {
    for (const twin of TYPESCRIPT_TWINS[extension] ?? []) {
      candidates.push(base.slice(0, -extension.length) + twin);
    }
    candidates.push(base);
  }
  for (const each of SOURCE_EXTENSIONS) candidates.push(base + each);
  for (const each of SOURCE_EXTENSIONS)
    candidates.push(path.join(base, `index${each}`));
  return candidates;
}

/** Follows relative imports (`./rules`, `../tables/users.js`). Package imports are not followed. */
function createModuleLoader(compiler: TypeScript, cwd: string): ModuleLoader {
  return (fromFile, specifier) => {
    if (!specifier.startsWith(".")) return null;
    const base = path.resolve(path.dirname(fromFile), specifier);
    const target = listImportCandidates(base).find(isFile);
    if (!target) return null;
    try {
      return getSourceModule(compiler, target, cwd);
    } catch {
      return null;
    }
  };
}

type CascadeSearch = {
  /** The files with at least one `defineCascade(...)` call in code. */
  modules: SourceModule[];
  /** How many source files were looked at. */
  searched: number;
  /** Files and folders that could not be read, so a call may have been missed. */
  problems: string[];
};

/**
 * Searches `functionsDir` and its subfolders for every file that calls
 * `defineCascade(...)`. Skips generated code, tests, and nested components
 * (a subfolder with its own `convex.config.ts` has its own rules).
 */
function findCascadeModules(
  compiler: TypeScript,
  functionsDir: string,
  cwd: string,
): CascadeSearch {
  const search: CascadeSearch = { modules: [], searched: 0, problems: [] };
  const visited = new Set<string>();

  const visitDirectory = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      const real = fs.realpathSync(dir);
      if (visited.has(real)) return;
      visited.add(real);
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      search.problems.push(
        `could not list ${describePath(dir, cwd)} (${describeError(error)})`,
      );
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.name.startsWith(".") || SKIPPED_DIRECTORIES.has(entry.name))
        continue;
      let directory = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        const target = fs.statSync(full, { throwIfNoEntry: false });
        if (!target && isSourceFileName(entry.name)) {
          search.problems.push(
            `could not read ${describePath(full, cwd)} (broken link)`,
          );
        }
        if (!target) continue;
        directory = target.isDirectory();
      }
      if (directory) {
        if (!findFileNamed(full, CONFIG_NAMES)) visitDirectory(full);
        continue;
      }
      if (!isSourceFileName(entry.name)) continue;
      search.searched++;
      try {
        if (!getSourceEntry(full).mentionsCascade) continue;
        const module = getSourceModule(compiler, full, cwd);
        if (listCascadeCalls(module).length > 0) {
          search.modules.push(module);
        } else if (module.syntaxError) {
          search.problems.push(
            `${module.label} mentions defineCascade but has a syntax error (${module.syntaxError})`,
          );
        }
      } catch (error) {
        search.problems.push(
          `could not read ${describePath(full, cwd)} (${describeError(error)})`,
        );
      }
    }
  };

  visitDirectory(functionsDir);
  return search;
}

/**
 * True when `dir` is a Convex component that does not install
 * `@convex-dev/cascade-delete`. Such a component has its own tables and no way
 * to call `defineCascade`, so it has no ON DELETE rules to bypass.
 */
function isComponentWithoutCascade(
  compiler: TypeScript,
  dir: string,
  cwd: string,
): boolean {
  const configPath = findFileNamed(dir, CONFIG_NAMES);
  if (!configPath) return false;
  try {
    const config = getSourceModule(compiler, configPath, cwd);
    if (config.syntaxError || listCalls(config, "defineComponent").length === 0)
      return false;
    return ![...config.imports.values()].some(({ specifier }) =>
      specifier.includes("cascade-delete"),
    );
  } catch {
    return false;
  }
}

function createFailure(...reasons: string[]): DiscoveryResult {
  return { status: "incomplete", tables: new Set(), reasons };
}

function discover(
  compiler: TypeScript,
  file: string,
  cwd: string,
  opts: DiscoveryOptions,
): DiscoveryResult {
  // A path the user configured must exist: a typo is an error, never "no rules".
  let schemaPath: string | null = null;
  let cascadePath: string | null = null;
  if (opts.schemaFile !== undefined) {
    schemaPath = path.resolve(cwd, opts.schemaFile);
    if (!isFile(schemaPath)) {
      return createFailure(
        `the schemaFile option "${opts.schemaFile}" is not a file (looked at ${schemaPath}); fix the path`,
      );
    }
  }
  if (opts.cascadeFile !== undefined) {
    cascadePath = path.resolve(cwd, opts.cascadeFile);
    if (!isFile(cascadePath)) {
      return createFailure(
        `the cascadeFile option "${opts.cascadeFile}" is not a file (looked at ${cascadePath}); fix the path`,
      );
    }
  }

  let functionsDir = schemaPath ? path.dirname(schemaPath) : null;
  if (!functionsDir) {
    const found = findFunctionsDir(path.dirname(cascadePath ?? file));
    if (found && "problem" in found) return createFailure(found.problem);
    functionsDir = found?.dir ?? null;
  }
  if (!functionsDir) {
    return {
      status: "none",
      tables: new Set(),
      reasons: [
        `no Convex functions directory was found above ${describePath(cascadePath ?? file, cwd)} (looked for convex.config.ts, convex.json, or a convex/ folder with schema.ts next to package.json); set { schemaFile: "path/to/schema.ts" }`,
      ],
    };
  }

  const key = [functionsDir, schemaPath, cascadePath, cwd].join("\0");
  const cached = resultCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;
  const remember = (value: DiscoveryResult) => {
    resultCache.set(key, { at: Date.now(), value });
    return value;
  };

  let search: CascadeSearch;
  if (cascadePath) {
    try {
      search = {
        modules: [getSourceModule(compiler, cascadePath, cwd)],
        searched: 1,
        problems: [],
      };
    } catch (error) {
      return remember(
        createFailure(
          `could not read the cascadeFile "${opts.cascadeFile}" (${describeError(error)})`,
        ),
      );
    }
    if (listCascadeCalls(search.modules[0]).length === 0) {
      return remember(
        createFailure(
          `the cascadeFile "${opts.cascadeFile}" does not call defineCascade(...); point the option at the file that does`,
        ),
      );
    }
  } else {
    search = findCascadeModules(compiler, functionsDir, cwd);
    if (search.modules.length === 0 && search.problems.length === 0) {
      if (isComponentWithoutCascade(compiler, functionsDir, cwd)) {
        return remember({ status: "ok", tables: new Set(), reasons: [] });
      }
      return remember({
        status: "none",
        tables: new Set(),
        reasons: [
          `no defineCascade(...) call was found in the ${search.searched} source file(s) under ${describePath(functionsDir, cwd)}/; if the call is somewhere else, set { cascadeFile: "path/to/file.ts" }`,
        ],
      });
    }
    if (search.modules.length === 0)
      return remember(createFailure(...search.problems));
  }

  schemaPath ??= findFileNamed(functionsDir, SCHEMA_NAMES);
  if (!schemaPath) {
    return remember(
      createFailure(
        `schema.ts was not found in ${describePath(functionsDir, cwd)}/; set { schemaFile: "path/to/schema.ts" }`,
        ...search.problems,
      ),
    );
  }
  let schemaModule: SourceModule;
  try {
    schemaModule = getSourceModule(compiler, schemaPath, cwd);
  } catch (error) {
    return remember(
      createFailure(
        `could not read ${describePath(schemaPath, cwd)} (${describeError(error)})`,
        ...search.problems,
      ),
    );
  }

  const result = analyzeModules(
    schemaModule,
    search.modules,
    createModuleLoader(compiler, cwd),
  );
  if (search.problems.length === 0) return remember(result);
  return remember({
    status: "incomplete",
    tables: result.tables,
    reasons: [...search.problems, ...result.reasons],
  });
}

/**
 * Discovers the protected parent tables for the code in `fromFile`: finds the
 * Convex functions directory it belongs to, reads that directory's `schema.ts`,
 * and reads every `defineCascade(...)` call in it.
 *
 * Only `status: "ok"` means the tables are known. Anything that could not be
 * found or read comes back as `"incomplete"` or `"none"` with `reasons` that say
 * what and how to fix it: a misconfigured option is never treated as "no rules".
 */
export function discoverProtectedTablesDetailed(
  fromFile: string,
  opts: DiscoveryOptions = {},
): DiscoveryResult {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const compiler = findTypeScript(cwd);
  if (!compiler) return createFailure(TYPESCRIPT_MISSING);
  try {
    return discover(compiler, path.resolve(cwd, fromFile), cwd, opts);
  } catch (error) {
    return createFailure(
      `reading the schema and rules failed (${describeError(error)})`,
    );
  }
}

/** Convenience wrapper returning only the set of discovered protected tables. */
export function discoverProtectedTables(
  fromFile: string,
  opts?: DiscoveryOptions,
): Set<string> {
  return discoverProtectedTablesDetailed(fromFile, opts).tables;
}
