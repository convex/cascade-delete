import fs from "node:fs";
import path from "node:path";

/** Strips JS/TS line and block comments while preserving string literals. */
export function stripComments(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // String literals: ', ", `
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = source[i];
        out += c;
        if (c === "\\" && i + 1 < len) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }
  return out;
}

/** Finds the index of the matching closing bracket (`)`, `}`, `]`) starting at `openIndex`. */
function findMatching(source: string, openIndex: number, openChar: string, closeChar: string): number {
  let depth = 0;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === quote) break;
        i++;
      }
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits a comma-separated list (arguments or object entries) at nesting depth 0. */
function splitTopLevel(content: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < content.length) {
        if (content[i] === "\\") {
          i += 2;
          continue;
        }
        if (content[i] === quote) break;
        i++;
      }
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")") paren--;
    else if (ch === "{") brace++;
    else if (ch === "}") brace--;
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket--;
    else if (ch === "," && paren === 0 && brace === 0 && bracket === 0) {
      const slice = content.slice(start, i).trim();
      if (slice) parts.push(slice);
      start = i + 1;
    }
  }
  const tail = content.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/** Parses top-level `key: value` pairs from an object literal body (without outer `{}`). */
function parseObjectEntries(body: string): Array<{ key: string; value: string }> {
  const entries: Array<{ key: string; value: string }> = [];
  for (const part of splitTopLevel(body)) {
    const match = part.match(/^(?:["']([^"']+)["']|([A-Za-z_$][\w$]*))\s*:\s*([\s\S]+)$/);
    if (!match) continue;
    const key = match[1] ?? match[2];
    const value = match[3].trim();
    if (key) entries.push({ key, value });
  }
  return entries;
}

/**
 * Extracts `"childTable.fieldName" -> "parentTable"` mappings from `schema.ts`.
 * Skips `v.array(v.id(...))`, multi-table unions, and system tables (`_*`).
 */
export function extractSchemaIdTargets(schemaSource: string): Map<string, string> {
  const clean = stripComments(schemaSource);
  const targets = new Map<string, string>();

  const schemaCall = clean.match(/\bdefineSchema\s*\(/);
  if (!schemaCall || schemaCall.index === undefined) return targets;
  const openParen = schemaCall.index + schemaCall[0].length - 1;
  const closeParen = findMatching(clean, openParen, "(", ")");
  if (closeParen === -1) return targets;

  const args = splitTopLevel(clean.slice(openParen + 1, closeParen));
  if (args.length === 0) return targets;
  const schemaObj = args[0].trim();
  if (!schemaObj.startsWith("{") || !schemaObj.endsWith("}")) return targets;

  for (const { key: tableName, value: tableExpr } of parseObjectEntries(
    schemaObj.slice(1, -1),
  )) {
    const dtMatch = tableExpr.match(/\bdefineTable\s*\(/);
    if (!dtMatch || dtMatch.index === undefined) continue;
    const dtOpen = dtMatch.index + dtMatch[0].length - 1;
    const dtClose = findMatching(tableExpr, dtOpen, "(", ")");
    if (dtClose === -1) continue;
    const dtArg = tableExpr.slice(dtOpen + 1, dtClose).trim();
    if (!dtArg.startsWith("{") || !dtArg.endsWith("}")) continue;

    for (const { key: fieldName, value: validatorExpr } of parseObjectEntries(
      dtArg.slice(1, -1),
    )) {
      if (/\bv\.array\s*\([\s\S]*\bv\.id\s*\(/.test(validatorExpr)) continue;
      const idMatches = [...validatorExpr.matchAll(/\bv\.id\s*\(\s*["']([^"']+)["']\s*\)/g)];
      const distinct = new Set(idMatches.map((m) => m[1]));
      if (distinct.size !== 1) continue;
      const [parentTable] = distinct;
      if (!parentTable || parentTable.startsWith("_")) continue;
      targets.set(`${tableName}.${fieldName}`, parentTable);
    }
  }
  return targets;
}

/**
 * Extracts `{ table, field }` pairs with active rules (anything other than
 * `"noAction"`) from a file containing `defineCascade(...)`.
 */
export function extractActiveCascadeFields(
  cascadeSource: string,
): Array<{ table: string; field: string }> {
  const clean = stripComments(cascadeSource);
  const active: Array<{ table: string; field: string }> = [];

  const callMatch = clean.match(/\bdefineCascade\s*\(/);
  if (!callMatch || callMatch.index === undefined) return active;
  const openParen = callMatch.index + callMatch[0].length - 1;
  const closeParen = findMatching(clean, openParen, "(", ")");
  if (closeParen === -1) return active;

  const args = splitTopLevel(clean.slice(openParen + 1, closeParen));
  // Rules object is the 3rd arg of `defineCascade(component, schema, rules)`.
  const rulesArg = (args[2] ?? args[args.length - 1] ?? "").trim();
  if (!rulesArg.startsWith("{") || !rulesArg.endsWith("}")) return active;

  for (const { key: childTable, value: tableObj } of parseObjectEntries(rulesArg.slice(1, -1))) {
    const trimmed = tableObj.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    for (const { key: fieldName, value: spec } of parseObjectEntries(trimmed.slice(1, -1))) {
      const actionMatch =
        spec.match(/^["'](cascade|setNull|restrict|noAction)["']$/) ??
        spec.match(/\baction\s*:\s*["'](cascade|setNull|restrict|noAction)["']/);
      if (!actionMatch) continue;
      if (actionMatch[1] === "noAction") continue;
      active.push({ table: childTable, field: fieldName });
    }
  }
  return active;
}

export function computeProtectedTables(
  schemaSource: string,
  cascadeSource: string,
): Set<string> {
  const targets = extractSchemaIdTargets(schemaSource);
  const activeFields = extractActiveCascadeFields(cascadeSource);
  const protectedTables = new Set<string>();
  for (const { table, field } of activeFields) {
    const parent = targets.get(`${table}.${field}`);
    if (parent) protectedTables.add(parent);
  }
  return protectedTables;
}

type CacheEntry = {
  schemaMtime: number;
  cascadeMtime: number;
  tables: Set<string>;
};

const discoveryCache = new Map<string, CacheEntry>();

function findConvexDir(fromFile: string): string | null {
  let dir = path.dirname(path.resolve(fromFile));
  while (true) {
    if (fs.existsSync(path.join(dir, "schema.ts"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function findCascadeFile(convexDir: string): string | null {
  const standard = path.join(convexDir, "cascade.ts");
  if (fs.existsSync(standard)) return standard;
  try {
    for (const entry of fs.readdirSync(convexDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) {
        continue;
      }
      const full = path.join(convexDir, entry.name);
      const text = fs.readFileSync(full, "utf8");
      if (/\bdefineCascade\s*\(/.test(text)) return full;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Discovers protected parent tables from `convex/schema.ts` and `convex/cascade.ts`
 * (cached by file mtime for speed across an ESLint run).
 */
export function discoverProtectedTables(
  fromFile: string,
  opts?: { schemaFile?: string; cascadeFile?: string; cwd?: string },
): Set<string> {
  const cwd = opts?.cwd ?? process.cwd();
  const resolveOpt = (p: string) => (path.isAbsolute(p) ? p : path.resolve(cwd, p));

  let schemaPath = opts?.schemaFile ? resolveOpt(opts.schemaFile) : null;
  let cascadePath = opts?.cascadeFile ? resolveOpt(opts.cascadeFile) : null;

  if (!schemaPath || !cascadePath) {
    const convexDir = schemaPath ? path.dirname(schemaPath) : findConvexDir(fromFile);
    if (!convexDir) return new Set();
    if (!schemaPath) schemaPath = path.join(convexDir, "schema.ts");
    if (!cascadePath) cascadePath = findCascadeFile(convexDir);
  }

  if (!schemaPath || !cascadePath) return new Set();
  if (!fs.existsSync(schemaPath) || !fs.existsSync(cascadePath)) return new Set();

  const schemaMtime = fs.statSync(schemaPath).mtimeMs;
  const cascadeMtime = fs.statSync(cascadePath).mtimeMs;
  const key = `${schemaPath}\0${cascadePath}`;
  const cached = discoveryCache.get(key);
  if (cached && cached.schemaMtime === schemaMtime && cached.cascadeMtime === cascadeMtime) {
    return cached.tables;
  }

  const tables = computeProtectedTables(
    fs.readFileSync(schemaPath, "utf8"),
    fs.readFileSync(cascadePath, "utf8"),
  );
  discoveryCache.set(key, { schemaMtime, cascadeMtime, tables });
  return tables;
}
