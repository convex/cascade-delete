import fs from "node:fs";
import path from "node:path";

export type DiscoveryResult = {
  /**
   * - `"none"`: no `defineCascade(...)` call was found in the project's `convex/` directory.
   * - `"ok"`: `schema.ts` and `defineCascade(...)` were statically resolved.
   * - `"incomplete"`: `defineCascade(...)` exists, but some or all tables/rules
   *   could not be statically resolved (see `reasons`).
   */
  status: "none" | "ok" | "incomplete";
  tables: Set<string>;
  reasons: string[];
};

/** Strips JS/TS line and block comments while preserving string literals. */
export function stripComments(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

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

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }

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

function skipString(source: string, i: number): number {
  const quote = source[i];
  i++;
  while (i < source.length) {
    if (source[i] === "\\") {
      i += 2;
      continue;
    }
    if (source[i] === quote) return i + 1;
    i++;
  }
  return source.length;
}

/** Finds the index of the matching closing bracket (`)`, `}`, `]`) starting at `openIndex`. */
function findMatching(
  source: string,
  openIndex: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipString(source, i) - 1;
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
      i = skipString(sourceWithFallback(content), i) - 1;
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

function sourceWithFallback(s: string): string {
  return s;
}

const STMT_START_RE =
  /^(?:export\s+)?(?:const|let|var|function|class|type|interface|import|return)\b/;

/**
 * Extracts top-level `const` / `let` / `var` variable initializers from a
 * comment-stripped TS/JS source file.
 */
function extractLocalBindings(clean: string): Map<string, string> {
  const bindings = new Map<string, string>();
  const len = clean.length;
  let i = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;

  while (i < len) {
    const ch = clean[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipString(clean, i);
      continue;
    }
    if (ch === "(") {
      paren++;
      i++;
      continue;
    }
    if (ch === ")") {
      paren = Math.max(0, paren - 1);
      i++;
      continue;
    }
    if (ch === "{") {
      brace++;
      i++;
      continue;
    }
    if (ch === "}") {
      brace = Math.max(0, brace - 1);
      i++;
      continue;
    }
    if (ch === "[") {
      bracket++;
      i++;
      continue;
    }
    if (ch === "]") {
      bracket = Math.max(0, bracket - 1);
      i++;
      continue;
    }

    if (paren === 0 && brace === 0 && bracket === 0) {
      const prev = i === 0 ? " " : clean[i - 1];
      if (!/[A-Za-z0-9_$]/.test(prev)) {
        const rest = clean.slice(i);
        const declMatch = rest.match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/);
        if (declMatch) {
          const name = declMatch[1];
          let cursor = i + declMatch[0].length;
          // Skip optional whitespace and optional `: TypeAnnotation` until `=`.
          let tParen = 0;
          let tBrace = 0;
          let tBracket = 0;
          let tAngle = 0;
          let eqIdx = -1;
          while (cursor < len) {
            const c = clean[cursor];
            if (c === "'" || c === '"' || c === "`") {
              cursor = skipString(clean, cursor);
              continue;
            }
            if (c === "(") tParen++;
            else if (c === ")") tParen = Math.max(0, tParen - 1);
            else if (c === "{") tBrace++;
            else if (c === "}") tBrace = Math.max(0, tBrace - 1);
            else if (c === "[") tBracket++;
            else if (c === "]") tBracket = Math.max(0, tBracket - 1);
            else if (c === "<") tAngle++;
            else if (c === ">" && clean[cursor - 1] !== "=") {
              tAngle = Math.max(0, tAngle - 1);
            } else if (
              tParen === 0 &&
              tBrace === 0 &&
              tBracket === 0 &&
              tAngle === 0
            ) {
              if (c === "=" && clean[cursor + 1] !== ">" && clean[cursor + 1] !== "=") {
                eqIdx = cursor;
                break;
              }
              if (c === ";") break;
            }
            cursor++;
          }

          if (eqIdx !== -1) {
            const initStart = eqIdx + 1;
            let j = initStart;
            let eParen = 0;
            let eBrace = 0;
            let eBracket = 0;
            while (j < len) {
              const c = clean[j];
              if (c === "'" || c === '"' || c === "`") {
                j = skipString(clean, j);
                continue;
              }
              if (c === "(") eParen++;
              else if (c === ")") eParen = Math.max(0, eParen - 1);
              else if (c === "{") eBrace++;
              else if (c === "}") eBrace = Math.max(0, eBrace - 1);
              else if (c === "[") eBracket++;
              else if (c === "]") eBracket = Math.max(0, eBracket - 1);
              else if (eParen === 0 && eBrace === 0 && eBracket === 0) {
                if (c === ";") break;
                if (c === "\n") {
                  const afterNewline = clean.slice(j + 1).trimStart();
                  if (STMT_START_RE.test(afterNewline)) break;
                }
              }
              j++;
            }
            const expr = clean.slice(initStart, j).trim();
            if (expr) bindings.set(name, expr);
            i = j + 1;
            continue;
          }
        }
      }
    }
    i++;
  }
  return bindings;
}

/**
 * Strips outer parentheses and trailing TypeScript type assertions
 * (`satisfies ...`, `as ...`, `!`), and follows local variable references.
 */
function resolveExpr(
  rawExpr: string,
  bindings: Map<string, string>,
  visited = new Set<string>(),
): { expr: string; unresolvedIdentifier?: string } {
  let expr = rawExpr.trim();

  while (true) {
    // Strip outer balanced parentheses: `(expr)`
    if (expr.startsWith("(")) {
      const close = findMatching(expr, 0, "(", ")");
      if (close === expr.length - 1) {
        expr = expr.slice(1, -1).trim();
        continue;
      }
      if (close !== -1) {
        const tail = expr.slice(close + 1).trim();
        if (isTypeAssertionTail(tail)) {
          expr = expr.slice(1, close).trim();
          continue;
        }
      }
    }

    // Object literal with trailing `satisfies ...` / `as ...` / `!`
    if (expr.startsWith("{")) {
      const close = findMatching(expr, 0, "{", "}");
      if (close !== -1 && close < expr.length - 1) {
        const tail = expr.slice(close + 1).trim();
        if (isTypeAssertionTail(tail)) {
          expr = expr.slice(0, close + 1).trim();
          continue;
        }
      }
      return { expr };
    }

    // String literal with trailing `as const` / `satisfies ...`
    if (expr.startsWith('"') || expr.startsWith("'")) {
      const end = skipString(expr, 0);
      if (end < expr.length) {
        const tail = expr.slice(end).trim();
        if (isTypeAssertionTail(tail)) {
          expr = expr.slice(0, end).trim();
          continue;
        }
      }
      return { expr };
    }

    // Plain identifier (optionally followed by `as ...` / `satisfies ...` / `!`)
    const idMatch = expr.match(/^([A-Za-z_$][\w$]*)([\s\S]*)$/);
    if (idMatch) {
      const ident = idMatch[1];
      const tail = idMatch[2].trim();
      if (tail === "" || isTypeAssertionTail(tail)) {
        if (bindings.has(ident) && !visited.has(ident)) {
          visited.add(ident);
          expr = bindings.get(ident)!.trim();
          continue;
        }
        return { expr: ident, unresolvedIdentifier: ident };
      }
    }

    return { expr };
  }
}

function isTypeAssertionTail(tail: string): boolean {
  if (!tail) return true;
  if (tail === "!") return true;
  return /^(?:as|satisfies)\b/.test(tail);
}

type ObjectEntry =
  | { kind: "prop"; key: string; value: string }
  | { kind: "spread"; raw: string }
  | { kind: "unknown"; raw: string };

/** Parses top-level entries inside an object literal body (without outer `{}`). */
function parseObjectEntries(body: string): ObjectEntry[] {
  const entries: ObjectEntry[] = [];
  for (const part of splitTopLevel(body)) {
    if (part.startsWith("...")) {
      entries.push({ kind: "spread", raw: part });
      continue;
    }
    const kv = part.match(/^(?:["']([^"']+)["']|([A-Za-z_$][\w$]*))\s*:\s*([\s\S]+)$/);
    if (kv) {
      const key = kv[1] ?? kv[2];
      const value = kv[3].trim();
      if (key) {
        entries.push({ kind: "prop", key, value });
        continue;
      }
    }
    // Shorthand property: `{ channels }` -> key "channels", value "channels"
    const shorthand = part.match(/^([A-Za-z_$][\w$]*)$/);
    if (shorthand) {
      entries.push({ kind: "prop", key: shorthand[1], value: shorthand[1] });
      continue;
    }
    entries.push({ kind: "unknown", raw: part });
  }
  return entries;
}

/**
 * Extracts `"childTable.fieldName" -> "parentTable"` mappings from `schema.ts`.
 * Resolves local variables, shorthand properties, and `as` / `satisfies`
 * wrappers, and records any constructs that couldn't be statically parsed.
 */
export function extractSchemaIdTargets(
  schemaSource: string,
  reasons: string[] = [],
): Map<string, string> {
  const clean = stripComments(schemaSource);
  const bindings = extractLocalBindings(clean);
  const targets = new Map<string, string>();

  const schemaCall = clean.match(/\bdefineSchema\s*\(/);
  if (!schemaCall || schemaCall.index === undefined) {
    reasons.push("could not find defineSchema(...) in schema.ts");
    return targets;
  }
  const openParen = schemaCall.index + schemaCall[0].length - 1;
  const closeParen = findMatching(clean, openParen, "(", ")");
  if (closeParen === -1) {
    reasons.push("could not parse defineSchema(...) in schema.ts");
    return targets;
  }

  const args = splitTopLevel(clean.slice(openParen + 1, closeParen));
  if (args.length === 0) {
    reasons.push("defineSchema(...) has no arguments in schema.ts");
    return targets;
  }

  const resolvedSchema = resolveExpr(args[0], bindings);
  const schemaObj = resolvedSchema.expr;
  if (!schemaObj.startsWith("{") || !schemaObj.endsWith("}")) {
    reasons.push(
      `could not resolve schema tables expression "${args[0].slice(0, 40)}" in schema.ts`,
    );
    return targets;
  }

  for (const entry of parseObjectEntries(schemaObj.slice(1, -1))) {
    if (entry.kind !== "prop") {
      reasons.push(`could not statically parse schema entry "${entry.raw.slice(0, 40)}"`);
      continue;
    }
    const { key: tableName, value: rawTableExpr } = entry;
    const resolvedTable = resolveExpr(rawTableExpr, bindings);
    const tableExpr = resolvedTable.expr;

    const dtMatch = tableExpr.match(/\bdefineTable\s*\(/);
    if (!dtMatch || dtMatch.index === undefined) {
      reasons.push(`could not resolve table definition for "${tableName}" in schema.ts`);
      continue;
    }
    const dtOpen = dtMatch.index + dtMatch[0].length - 1;
    const dtClose = findMatching(tableExpr, dtOpen, "(", ")");
    if (dtClose === -1) {
      reasons.push(`could not parse defineTable(...) for "${tableName}" in schema.ts`);
      continue;
    }

    const dtArgRaw = tableExpr.slice(dtOpen + 1, dtClose).trim();
    const resolvedFields = resolveExpr(dtArgRaw, bindings);
    const dtArg = resolvedFields.expr;
    // Also support `defineTable(v.object({ ... }))`
    let fieldsBody: string | null = null;
    if (dtArg.startsWith("{") && dtArg.endsWith("}")) {
      fieldsBody = dtArg.slice(1, -1);
    } else {
      const vObjMatch = dtArg.match(/^v\.object\s*\(/);
      if (vObjMatch) {
        const vOpen = vObjMatch[0].length - 1;
        const vClose = findMatching(dtArg, vOpen, "(", ")");
        if (vClose !== -1) {
          const inner = resolveExpr(dtArg.slice(vOpen + 1, vClose), bindings).expr;
          if (inner.startsWith("{") && inner.endsWith("}")) {
            fieldsBody = inner.slice(1, -1);
          }
        }
      }
    }

    if (fieldsBody === null) {
      reasons.push(`could not statically parse fields of table "${tableName}" in schema.ts`);
      continue;
    }

    for (const fieldEntry of parseObjectEntries(fieldsBody)) {
      if (fieldEntry.kind !== "prop") {
        reasons.push(
          `could not statically parse field "${fieldEntry.raw.slice(0, 40)}" in table "${tableName}"`,
        );
        continue;
      }
      const { key: fieldName, value: validatorExpr } = fieldEntry;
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
  reasons: string[] = [],
): Array<{ table: string; field: string }> {
  const clean = stripComments(cascadeSource);
  const bindings = extractLocalBindings(clean);
  const active: Array<{ table: string; field: string }> = [];

  const callMatch = clean.match(/\bdefineCascade\s*\(/);
  if (!callMatch || callMatch.index === undefined) {
    reasons.push("could not find defineCascade(...)");
    return active;
  }
  const openParen = callMatch.index + callMatch[0].length - 1;
  const closeParen = findMatching(clean, openParen, "(", ")");
  if (closeParen === -1) {
    reasons.push("could not parse defineCascade(...) arguments");
    return active;
  }

  const args = splitTopLevel(clean.slice(openParen + 1, closeParen));
  const rawRulesArg = (args[2] ?? args[args.length - 1] ?? "").trim();
  const resolvedRules = resolveExpr(rawRulesArg, bindings);
  const rulesObj = resolvedRules.expr;

  if (!rulesObj.startsWith("{") || !rulesObj.endsWith("}")) {
    reasons.push(
      `could not resolve rules argument "${rawRulesArg.slice(0, 40)}" in defineCascade(...)`,
    );
    return active;
  }

  for (const tableEntry of parseObjectEntries(rulesObj.slice(1, -1))) {
    if (tableEntry.kind !== "prop") {
      reasons.push(
        `could not statically parse rules entry "${tableEntry.raw.slice(0, 40)}" in defineCascade(...)`,
      );
      continue;
    }
    const childTable = tableEntry.key;
    const resolvedTableObj = resolveExpr(tableEntry.value, bindings);
    const tableObj = resolvedTableObj.expr;
    if (!tableObj.startsWith("{") || !tableObj.endsWith("}")) {
      reasons.push(
        `could not resolve rules for table "${childTable}" in defineCascade(...)`,
      );
      continue;
    }

    for (const fieldEntry of parseObjectEntries(tableObj.slice(1, -1))) {
      if (fieldEntry.kind !== "prop") {
        reasons.push(
          `could not statically parse rule "${fieldEntry.raw.slice(0, 40)}" on table "${childTable}"`,
        );
        continue;
      }
      const resolvedSpec = resolveExpr(fieldEntry.value, bindings);
      const spec = resolvedSpec.expr;
      const actionMatch =
        spec.match(/^["'](cascade|setNull|restrict|noAction)["']$/) ??
        spec.match(/\baction\s*:\s*["'](cascade|setNull|restrict|noAction)["']/);
      if (!actionMatch) {
        reasons.push(
          `could not statically determine rule action for "${childTable}.${fieldEntry.key}"`,
        );
        continue;
      }
      if (actionMatch[1] === "noAction") continue;
      active.push({ table: childTable, field: fieldEntry.key });
    }
  }
  return active;
}

/**
 * Analyzes `schema.ts` and `cascade.ts` source strings and returns both the
 * discovered protected tables and any constructs that could not be resolved.
 */
export function analyzeProtectedTables(
  schemaSource: string,
  cascadeSource: string,
): DiscoveryResult {
  const reasons: string[] = [];
  const targets = extractSchemaIdTargets(schemaSource, reasons);
  const activeFields = extractActiveCascadeFields(cascadeSource, reasons);
  const tables = new Set<string>();
  for (const { table, field } of activeFields) {
    const parent = targets.get(`${table}.${field}`);
    if (parent) {
      tables.add(parent);
    } else {
      reasons.push(`could not resolve target table for "${table}.${field}" in schema.ts`);
    }
  }
  return {
    status: reasons.length > 0 ? "incomplete" : "ok",
    tables,
    reasons,
  };
}

export function computeProtectedTables(
  schemaSource: string,
  cascadeSource: string,
): Set<string> {
  return analyzeProtectedTables(schemaSource, cascadeSource).tables;
}

type CacheEntry = {
  schemaMtime: number;
  cascadeMtime: number;
  result: DiscoveryResult;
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
 * Discovers protected parent tables from `convex/schema.ts` and `convex/cascade.ts`,
 * returning `"incomplete"` with reasons whenever `defineCascade(...)` exists but
 * cannot be fully parsed statically.
 */
export function discoverProtectedTablesDetailed(
  fromFile: string,
  opts?: { schemaFile?: string; cascadeFile?: string; cwd?: string },
): DiscoveryResult {
  const cwd = opts?.cwd ?? process.cwd();
  const resolveOpt = (p: string) => (path.isAbsolute(p) ? p : path.resolve(cwd, p));

  let schemaPath = opts?.schemaFile ? resolveOpt(opts.schemaFile) : null;
  let cascadePath = opts?.cascadeFile ? resolveOpt(opts.cascadeFile) : null;

  if (!schemaPath || !cascadePath) {
    const convexDir = schemaPath ? path.dirname(schemaPath) : findConvexDir(fromFile);
    if (!convexDir) {
      if (opts?.schemaFile || opts?.cascadeFile) {
        return {
          status: "incomplete",
          tables: new Set(),
          reasons: ["configured schemaFile or cascadeFile could not be found"],
        };
      }
      return { status: "none", tables: new Set(), reasons: [] };
    }
    if (!schemaPath) schemaPath = path.join(convexDir, "schema.ts");
    if (!cascadePath) cascadePath = findCascadeFile(convexDir);
  }

  if (!cascadePath || !fs.existsSync(cascadePath)) {
    if (opts?.cascadeFile) {
      return {
        status: "incomplete",
        tables: new Set(),
        reasons: [`cascadeFile "${opts.cascadeFile}" does not exist`],
      };
    }
    return { status: "none", tables: new Set(), reasons: [] };
  }

  if (!schemaPath || !fs.existsSync(schemaPath)) {
    return {
      status: "incomplete",
      tables: new Set(),
      reasons: [`schema.ts not found alongside "${path.basename(cascadePath)}"`],
    };
  }

  const schemaMtime = fs.statSync(schemaPath).mtimeMs;
  const cascadeMtime = fs.statSync(cascadePath).mtimeMs;
  const key = `${schemaPath}\0${cascadePath}`;
  const cached = discoveryCache.get(key);
  if (cached && cached.schemaMtime === schemaMtime && cached.cascadeMtime === cascadeMtime) {
    return cached.result;
  }

  const result = analyzeProtectedTables(
    fs.readFileSync(schemaPath, "utf8"),
    fs.readFileSync(cascadePath, "utf8"),
  );
  discoveryCache.set(key, { schemaMtime, cascadeMtime, result });
  return result;
}

/** Convenience wrapper returning only the set of discovered protected tables. */
export function discoverProtectedTables(
  fromFile: string,
  opts?: { schemaFile?: string; cascadeFile?: string; cwd?: string },
): Set<string> {
  return discoverProtectedTablesDetailed(fromFile, opts).tables;
}
