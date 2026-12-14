import fs from "node:fs";
import path from "node:path";
import {
  analyzeModules,
  listCascadeCalls,
  loadTypeScript,
  parseSourceModule,
  readInstalls,
  type DiscoveryResult,
  type Install,
  type ModuleLoader,
  type SourceModule,
} from "./analyze.js";

type TypeScript = SourceModule["compiler"];

type DiscoveryOptions = {
  /** The protected tables, when they are listed by hand instead of discovered. */
  tables?: string[];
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
const PACKAGE_NAME = "@convex-dev/cascade-delete";
/** The name the package's component is defined with: `defineComponent("cascadeDelete")`. */
const COMPONENT_NAME = "cascadeDelete";
const RULE_NAME = `${PACKAGE_NAME}/no-direct-delete`;
/**
 * The most source files one search for `defineCascade(...)` looks at. A real
 * functions directory has a few hundred: past this the folder is something
 * else (a build output, a whole monorepo), and the search stops and says so.
 */
const MAX_SEARCHED_FILES = 5000;
/** `exports` conditions that lead to an ES module, which is what gets read. */
const MODULE_CONDITIONS = new Set(["import", "module", "node", "default"]);
const ALL_CONDITIONS = new Set([...MODULE_CONDITIONS, "require"]);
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

/** True when `child` is a folder somewhere below `parent`. */
function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  );
}

function isSourceFileName(name: string): boolean {
  if (/\.d\.[cm]?ts$/.test(name) || /\.(test|spec)\.[^.]+$/.test(name))
    return false;
  return SOURCE_EXTENSIONS.includes(path.extname(name));
}

type FunctionsDir =
  /** `guessed`: nothing but a `schema.ts` says this is a functions directory. */
  { dir: string; guessed?: boolean } | { problem: string };

/**
 * The functions folder that the `convex.json` in `dir` names, when it names
 * one. Null without the file or the setting, or when the file cannot be read.
 */
export function findConfiguredFunctionsDir(dir: string): string | null {
  try {
    const functions: unknown = JSON.parse(
      fs.readFileSync(path.join(dir, "convex.json"), "utf8"),
    )?.functions;
    return typeof functions === "string" ? path.resolve(dir, functions) : null;
  } catch {
    return null;
  }
}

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
 *
 * The walk ends at the repository root (the folder that holds `.git`), so a
 * project never takes its rules from files outside its own repository. Without
 * a repository it goes on to the filesystem root.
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
    // Schema and config are both optional in Convex: generated code marks the folder too.
    if (
      isFile(path.join(dir, "package.json")) &&
      (findFileNamed(conventional, SCHEMA_NAMES) ||
        findFileNamed(conventional, CONFIG_NAMES) ||
        isDirectory(path.join(conventional, "_generated")))
    ) {
      found = { dir: conventional };
      break;
    }
    if (findFileNamed(dir, SCHEMA_NAMES)) outermostSchemaDir = dir;
    if (path.dirname(dir) === dir || fs.existsSync(path.join(dir, ".git")))
      break;
  }
  found ??= outermostSchemaDir
    ? { dir: outermostSchemaDir, guessed: true }
    : null;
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

type Resolution = { file: string } | { problem: string };

function resolveRelativeImport(
  fromFile: string,
  specifier: string,
  cwd: string,
): Resolution {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const file = listImportCandidates(base).find(isFile);
  return file
    ? { file }
    : {
        problem: `which could not be found (looked for ${describePath(base, cwd)} with a source file extension)`,
      };
}

/** Splits `@scope/name/sub/path` into the package name and `./sub/path` (`.` for the package itself). */
function splitPackageSpecifier(
  specifier: string,
): { name: string; subpath: string } | null {
  const parts = specifier.split("/");
  const nameLength = specifier.startsWith("@") ? 2 : 1;
  if (parts.length < nameLength || parts.some((part) => part === ""))
    return null;
  return {
    name: parts.slice(0, nameLength).join("/"),
    subpath:
      parts.length > nameLength
        ? `./${parts.slice(nameLength).join("/")}`
        : ".",
  };
}

/** The nearest `node_modules/<name>` above `fromFile`, the way Node looks for a package. */
function findPackageDir(fromFile: string, name: string): string | null {
  for (let dir = path.dirname(fromFile); ; dir = path.dirname(dir)) {
    if (path.basename(dir) !== "node_modules") {
      const candidate = path.join(dir, "node_modules", name);
      if (isDirectory(candidate)) return candidate;
    }
    if (path.dirname(dir) === dir) return null;
  }
}

/** The entry of a package.json `exports` field that `subpath` matches, with what its `*` stands for. */
function findExportsEntry(
  exports: unknown,
  subpath: string,
): { target: unknown; star: string } | null {
  const isSubpathMap =
    typeof exports === "object" &&
    exports !== null &&
    !Array.isArray(exports) &&
    Object.keys(exports).some((key) => key.startsWith("."));
  const entries: Record<string, unknown> = isSubpathMap
    ? (exports as Record<string, unknown>)
    : { ".": exports };
  if (Object.hasOwn(entries, subpath))
    return { target: entries[subpath], star: "" };

  // `./*` patterns: the one with the longest fixed start wins, as in Node.
  let best: { key: string; star: string } | null = null;
  for (const key of Object.keys(entries)) {
    const at = key.indexOf("*");
    if (at < 0) continue;
    const start = key.slice(0, at);
    const end = key.slice(at + 1);
    if (
      subpath.length > start.length + end.length &&
      subpath.startsWith(start) &&
      subpath.endsWith(end) &&
      (!best || at > best.key.indexOf("*"))
    ) {
      best = {
        key,
        star: subpath.slice(start.length, subpath.length - end.length),
      };
    }
  }
  return best ? { target: entries[best.key], star: best.star } : null;
}

/** The files an `exports` target names for the given conditions, first choice first. */
function listExportTargets(
  target: unknown,
  conditions: Set<string>,
  star: string,
): string[] {
  if (typeof target === "string") return [target.split("*").join(star)];
  if (Array.isArray(target)) {
    return target.flatMap((each) => listExportTargets(each, conditions, star));
  }
  if (target === null || typeof target !== "object") return [];
  for (const [condition, value] of Object.entries(target)) {
    if (!conditions.has(condition)) continue;
    const targets = listExportTargets(value, conditions, star);
    if (targets.length > 0) return targets;
  }
  return [];
}

/**
 * Resolves a package import (`@convex-dev/auth/server`) to the file Node would
 * load: the nearest `node_modules`, then the package's `exports` (its `import`
 * and `default` conditions first, `require` after), or `module` / `main`
 * without one. Type declarations are skipped, since they hold no values.
 */
function resolvePackageImport(
  fromFile: string,
  specifier: string,
  cwd: string,
): Resolution {
  if (specifier.startsWith("node:"))
    return { problem: "which is built into Node" };
  if (specifier.startsWith("#")) {
    return {
      problem:
        'which is a package.json "imports" alias, and those are not followed',
    };
  }
  const parts = splitPackageSpecifier(specifier);
  if (!parts) return { problem: "which is not a path or a package name" };
  const packageDir = findPackageDir(fromFile, parts.name);
  if (!packageDir) {
    return {
      problem: `which could not be found in a node_modules folder above ${describePath(fromFile, cwd)} (tsconfig path aliases are not followed)`,
    };
  }

  const manifestPath = path.join(packageDir, "package.json");
  let manifest: Record<string, unknown> = {};
  if (isFile(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) ?? {};
    } catch (error) {
      return {
        problem: `whose ${describePath(manifestPath, cwd)} could not be read (${describeError(error)})`,
      };
    }
  }

  let targets: string[];
  if (manifest.exports !== undefined && manifest.exports !== null) {
    const entry = findExportsEntry(manifest.exports, parts.subpath);
    targets = entry
      ? [
          ...listExportTargets(entry.target, MODULE_CONDITIONS, entry.star),
          ...listExportTargets(entry.target, ALL_CONDITIONS, entry.star),
        ]
      : [];
    if (targets.length === 0) {
      return {
        problem: `which ${describePath(manifestPath, cwd)} does not export`,
      };
    }
  } else if (parts.subpath === ".") {
    targets = [manifest.module, manifest.main, "index.js"].filter(
      (each): each is string => typeof each === "string" && each !== "",
    );
  } else {
    targets = [parts.subpath];
  }

  for (const target of targets) {
    const base = path.resolve(packageDir, target);
    if (base !== packageDir && !isInside(base, packageDir)) continue;
    const file = isFile(base) ? base : listImportCandidates(base).find(isFile);
    if (file) return { file };
  }
  return {
    problem: `which points at ${describePath(path.resolve(packageDir, targets[0]), cwd)}, and that file does not exist`,
  };
}

/**
 * Follows imports to the file they name: relative ones (`./rules`,
 * `../tables/users.js`) and packages (`@convex-dev/auth/server`).
 */
function createModuleLoader(compiler: TypeScript, cwd: string): ModuleLoader {
  const resolutions = new Map<string, Resolution>();
  return (fromFile, specifier) => {
    const key = `${path.dirname(fromFile)}\0${specifier}`;
    let resolution = resolutions.get(key);
    if (!resolution) {
      resolution =
        specifier.startsWith(".") || path.isAbsolute(specifier)
          ? resolveRelativeImport(fromFile, specifier, cwd)
          : resolvePackageImport(fromFile, specifier, cwd);
      resolutions.set(key, resolution);
    }
    if ("problem" in resolution) return resolution;
    try {
      return getSourceModule(compiler, resolution.file, cwd);
    } catch (error) {
      return {
        problem: `which could not be read (${describePath(resolution.file, cwd)}: ${describeError(error)})`,
      };
    }
  };
}

type CascadeSearch = {
  /** The files with at least one `defineCascade(...)` call in code. */
  modules: SourceModule[];
  /** How many source files were looked at. */
  searched: number;
  /** How many of them have the word `defineCascade` anywhere, in a call or not. */
  mentions: number;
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
  const search: CascadeSearch = {
    modules: [],
    searched: 0,
    mentions: 0,
    problems: [],
  };
  const visited = new Set<string>();
  let stoppedEarly = false;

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
      if (stoppedEarly) return;
      const full = path.join(dir, entry.name);
      if (entry.name.startsWith(".") || SKIPPED_DIRECTORIES.has(entry.name))
        continue;
      let directory = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        let target: fs.Stats | undefined;
        try {
          target = fs.statSync(full, { throwIfNoEntry: false });
        } catch (error) {
          // A link that cannot be followed at all, such as one that points at itself.
          search.problems.push(
            `could not read ${describePath(full, cwd)} (${describeError(error)})`,
          );
          continue;
        }
        if (!target && isSourceFileName(entry.name)) {
          search.problems.push(
            `could not read ${describePath(full, cwd)} (broken link)`,
          );
        }
        if (!target) continue;
        directory = target.isDirectory();
      }
      if (directory) {
        let nested: boolean;
        try {
          nested = findFileNamed(full, CONFIG_NAMES) !== null;
        } catch (error) {
          // A folder without search permission: nothing in it can be looked at.
          search.problems.push(
            `could not read the folder ${describePath(full, cwd)} (${describeError(error)})`,
          );
          continue;
        }
        if (!nested) visitDirectory(full);
        continue;
      }
      if (!isSourceFileName(entry.name)) continue;
      if (search.searched >= MAX_SEARCHED_FILES) {
        stoppedEarly = true;
        return;
      }
      search.searched++;
      try {
        if (!getSourceEntry(full).mentionsCascade) continue;
        search.mentions++;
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
  if (stoppedEarly) {
    search.problems.push(
      `${describePath(functionsDir, cwd)}/ has more than ${MAX_SEARCHED_FILES} source files, so the search for defineCascade(...) stopped early; set { cascadeFile: "path/to/cascade.ts" } (and { schemaFile: "path/to/schema.ts" } if the schema is not in that folder) to point at the rules directly`,
    );
  }
  return search;
}

/** The `name` of the nearest package.json above `filePath` that has one. */
function findPackageName(filePath: string): string | null {
  for (let dir = path.dirname(filePath); ; dir = path.dirname(dir)) {
    try {
      const name: unknown = JSON.parse(
        fs.readFileSync(path.join(dir, "package.json"), "utf8"),
      )?.name;
      if (typeof name === "string") return name;
    } catch {
      // No package.json here, or not one that can be read: look further up.
    }
    if (path.dirname(dir) === dir) return null;
  }
}

/** True when `install` is this package's component: by import path, by the package the component lives in, or by its name. */
function isCascadeInstall(install: Install): boolean {
  if (
    install.specifier === PACKAGE_NAME ||
    install.specifier.startsWith(`${PACKAGE_NAME}/`)
  )
    return true;
  if ("problem" in install.definition) return false;
  const { name, filePath } = install.definition;
  return (
    name === COMPONENT_NAME ||
    (filePath !== null && findPackageName(filePath) === PACKAGE_NAME)
  );
}

/**
 * Says whether a `convex.config.ts` installs `@convex-dev/cascade-delete`:
 * `"no"` only when every `app.use(...)` in it was followed to its component
 * and none is this package's. A project that does not install it cannot call
 * `defineCascade`, so it has no ON DELETE rules to bypass. `problem` says why
 * the file does not settle it, and the caller keeps failing closed.
 */
function readCascadeInstall(
  compiler: TypeScript,
  configPath: string,
  cwd: string,
): "yes" | "no" | { problem: string } {
  let installs: Install[] | { problem: string };
  try {
    installs = readInstalls(
      getSourceModule(compiler, configPath, cwd),
      createModuleLoader(compiler, cwd),
    );
  } catch (error) {
    return { problem: `it could not be read (${describeError(error)})` };
  }
  if ("problem" in installs) return installs;
  if (installs.some(isCascadeInstall)) return "yes";
  for (const { definition } of installs) {
    if ("problem" in definition) return definition;
  }
  return "no";
}

/**
 * A functions directory with no `convex.config.ts` cannot install a component,
 * this one included, so its deletes have no rules to bypass. True when `dir`
 * is plainly such a directory: it holds generated code, or a `schema.ts` and
 * something else that marks it (`convex.json`, or `convex/` beside a
 * `package.json`). A folder that only has a file called `schema.ts` may be
 * shared code for an app somewhere else, and is not taken for one.
 */
function isAppWithoutComponents(dir: string, guessed: boolean): boolean {
  if (findFileNamed(dir, CONFIG_NAMES)) return false;
  return (
    isDirectory(path.join(dir, "_generated")) ||
    (!guessed && findFileNamed(dir, SCHEMA_NAMES) !== null)
  );
}

/**
 * The folder of the component `file` belongs to, when that component sits
 * inside a bigger Convex project: its nearest `convex.config.ts` folder lies
 * within another functions directory. A component has tables of its own, so
 * options that describe the app around it (`tables`, `schemaFile`,
 * `cascadeFile`) do not describe it.
 */
function findNestedComponentDir(file: string): string | null {
  const own = findFunctionsDir(path.dirname(file));
  if (!own || "problem" in own || !findFileNamed(own.dir, CONFIG_NAMES))
    return null;
  const outer = findFunctionsDir(path.dirname(own.dir));
  return outer && !("problem" in outer) && isInside(own.dir, outer.dir)
    ? own.dir
    : null;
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
  let guessed = false;
  // From the rules file first, since the schema is usually next to it. A rules
  // file kept outside the functions directory has none above it, and then the
  // linted file's own functions directory is the one. A folder that is only
  // guessed at (it has a file called schema.ts) is the last choice of all.
  const starts = cascadePath ? [cascadePath, file] : [file];
  for (const start of starts) {
    if (functionsDir && !guessed) break;
    const found = findFunctionsDir(path.dirname(start));
    if (!found) continue;
    if ("problem" in found) return createFailure(found.problem);
    if (functionsDir && found.guessed) continue;
    functionsDir = found.dir;
    guessed = found.guessed ?? false;
  }
  if (!functionsDir) {
    return {
      status: "none",
      tables: new Set(),
      reasons: [
        `no Convex functions directory was found above ${starts.map((start) => describePath(start, cwd)).join(" or ")} (looked for convex.config.ts, convex.json, or a convex/ folder with schema.ts or _generated/ next to package.json); set { schemaFile: "path/to/schema.ts" }`,
      ],
    };
  }

  const key = [functionsDir, guessed, schemaPath, cascadePath, cwd].join("\0");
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
        mentions: 1,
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
      // No rules were found. That is only fine for a project that cannot have any.
      const configPath = findFileNamed(functionsDir, CONFIG_NAMES);
      const install = configPath
        ? readCascadeInstall(compiler, configPath, cwd)
        : null;
      // `schemaFile` set, or the word defineCascade in a file, says rules are meant to be here.
      const withoutRules = configPath
        ? install === "no"
        : schemaPath === null &&
          search.mentions === 0 &&
          isAppWithoutComponents(functionsDir, guessed);
      if (withoutRules) {
        return remember({ status: "ok", tables: new Set(), reasons: [] });
      }
      const unsettled =
        configPath && install !== null && typeof install === "object"
          ? `; ${describePath(configPath, cwd)} does not rule ${PACKAGE_NAME} out either: ${install.problem}`
          : "";
      return remember({
        status: "none",
        tables: new Set(),
        reasons: [
          `no defineCascade(...) call was found in the ${search.searched} source file(s) under ${describePath(functionsDir, cwd)}/; if the call is somewhere else, set { cascadeFile: "path/to/file.ts" }${unsettled}`,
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
  const file = path.resolve(cwd, fromFile);
  try {
    // A component inside the app is looked at on its own: options written for
    // the app do not describe it. Only ones that point into it do.
    const component = findNestedComponentDir(file);
    const describesComponent =
      component !== null &&
      [opts.schemaFile, opts.cascadeFile].some(
        (each) =>
          each !== undefined && isInside(path.resolve(cwd, each), component),
      );
    const options: DiscoveryOptions =
      component === null || describesComponent ? opts : {};
    if (options.tables) {
      return { status: "ok", tables: new Set(options.tables), reasons: [] };
    }
    const loaded = loadTypeScript(cwd);
    const result =
      "problem" in loaded
        ? createFailure(loaded.problem)
        : discover(loaded.compiler, file, cwd, options);
    if (result.status === "ok" || component === null || describesComponent)
      return result;
    const folder = describePath(component, cwd);
    return {
      ...result,
      advice: `This file belongs to the component in ${folder}/, inside another functions directory, so the "tables", "schemaFile" and "cascadeFile" options set for the app are not used for it, and "tables" on its own cannot be given to a component. Fix that, point "schemaFile" or "cascadeFile" at the component's own files in a config block for that folder, or switch the rule off there: { files: ["${folder}/**"], rules: { "${RULE_NAME}": "off" } }.`,
    };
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
