import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type ts from "typescript";

type TypeScript = typeof ts;

export type DiscoveryResult = {
  /**
   * - `"ok"`: every `defineCascade(...)` call and the schema fields its rules
   *   name were read. `tables` is the full set of protected tables (it can be empty).
   * - `"incomplete"`: something could not be read (see `reasons`). `tables` holds
   *   what was found, and more tables may be protected.
   * - `"none"`: no `defineCascade(...)` call was found at all (see `reasons`).
   *
   * Only `"ok"` means the rule knows which tables are protected. The lint rule
   * reports every database delete it cannot verify under the other two.
   */
  status: "none" | "ok" | "incomplete";
  tables: Set<string>;
  reasons: string[];
};

/** One parsed source file, and what its top-level names stand for. */
export type SourceModule = {
  compiler: TypeScript;
  /** The name used in messages, such as `convex/schema.ts`. */
  label: string;
  /** The absolute path when the source came from disk, so relative imports can be followed. */
  filePath: string | null;
  sourceFile: ts.SourceFile;
  /** The first syntax error, if the file does not parse. */
  syntaxError: string | null;
  /** Top-level `const name = <initializer>`. */
  consts: Map<string, ts.Expression>;
  /** Local name -> where it was imported from. `imported` is a name, `"default"` or `"*"`. */
  imports: Map<string, { specifier: string; imported: string }>;
  /** Exported name -> the expression it stands for in this file. */
  exports: Map<string, ts.Expression>;
  /** Exported name -> `export { imported as name } from specifier`. */
  reexports: Map<string, { specifier: string; imported: string }>;
  /** Specifiers of `export * from specifier`. */
  starReexports: string[];
  defaultExport: ts.Expression | null;
};

/** Finds the module a relative import points at, or null when it cannot be read. */
export type ModuleLoader = (
  fromFile: string,
  specifier: string,
) => SourceModule | null;

type Located<N extends ts.Node = ts.Expression> = {
  node: N;
  module: SourceModule;
};
type Context = { loader: ModuleLoader | null };
type Hops = { left: number };

/** How many references one lookup may follow before it gives up (guards against cycles). */
const MAX_HOPS = 200;

export const TYPESCRIPT_MISSING =
  'the "typescript" package could not be loaded, and it is needed to read schema.ts and the defineCascade(...) rules; install it as a devDependency';

const compilers = new Map<string, TypeScript | null>();

/**
 * Loads the TypeScript compiler, from next to this package or from the linted
 * project. Returns null when neither has one with a parser API.
 */
export function findTypeScript(cwd: string = process.cwd()): TypeScript | null {
  const cached = compilers.get(cwd);
  if (cached !== undefined) return cached;
  let found: TypeScript | null = null;
  for (const base of [
    import.meta.url,
    pathToFileURL(path.join(cwd, "package.json")).href,
  ]) {
    try {
      const candidate = createRequire(base)("typescript");
      if (typeof candidate?.createSourceFile === "function") {
        found = candidate;
        break;
      }
    } catch {
      // Not installed here: try the next place.
    }
  }
  compilers.set(cwd, found);
  return found;
}

function findSyntaxError(
  compiler: TypeScript,
  sourceFile: ts.SourceFile,
): string | null {
  const diagnostics: ts.DiagnosticWithLocation[] | undefined = (
    sourceFile as any
  ).parseDiagnostics;
  const first = diagnostics?.[0];
  if (!first) return null;
  const { line } = sourceFile.getLineAndCharacterOfPosition(first.start);
  return `line ${line + 1}: ${compiler.flattenDiagnosticMessageText(first.messageText, " ")}`;
}

/** Parses `text` and indexes its top-level consts, imports and exports. */
export function parseSourceModule(
  compiler: TypeScript,
  text: string,
  label: string,
  filePath: string | null,
): SourceModule {
  const sourceFile = compiler.createSourceFile(
    filePath ?? label,
    text,
    compiler.ScriptTarget.Latest,
    false,
  );
  const module: SourceModule = {
    compiler,
    label,
    filePath,
    sourceFile,
    syntaxError: findSyntaxError(compiler, sourceFile),
    consts: new Map(),
    imports: new Map(),
    exports: new Map(),
    reexports: new Map(),
    starReexports: [],
    defaultExport: null,
  };

  for (const statement of sourceFile.statements) {
    if (compiler.isImportDeclaration(statement)) {
      if (!compiler.isStringLiteral(statement.moduleSpecifier)) continue;
      const specifier = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (clause?.name)
        module.imports.set(clause.name.text, {
          specifier,
          imported: "default",
        });
      const bindings = clause?.namedBindings;
      if (bindings && compiler.isNamespaceImport(bindings)) {
        module.imports.set(bindings.name.text, { specifier, imported: "*" });
      } else if (bindings) {
        for (const element of bindings.elements) {
          module.imports.set(element.name.text, {
            specifier,
            imported: (element.propertyName ?? element.name).text,
          });
        }
      }
    } else if (compiler.isVariableStatement(statement)) {
      // Only `const`: a `let` or `var` can be reassigned, so its initializer proves nothing.
      if ((statement.declarationList.flags & compiler.NodeFlags.Const) === 0)
        continue;
      const exported = statement.modifiers?.some(
        (modifier) => modifier.kind === compiler.SyntaxKind.ExportKeyword,
      );
      for (const declaration of statement.declarationList.declarations) {
        if (
          !compiler.isIdentifier(declaration.name) ||
          !declaration.initializer
        )
          continue;
        module.consts.set(declaration.name.text, declaration.initializer);
        if (exported)
          module.exports.set(declaration.name.text, declaration.initializer);
      }
    } else if (compiler.isExportAssignment(statement)) {
      if (!statement.isExportEquals)
        module.defaultExport = statement.expression;
    } else if (compiler.isExportDeclaration(statement)) {
      const specifier =
        statement.moduleSpecifier &&
        compiler.isStringLiteral(statement.moduleSpecifier)
          ? statement.moduleSpecifier.text
          : null;
      const clause = statement.exportClause;
      if (!clause) {
        if (specifier !== null) module.starReexports.push(specifier);
      } else if (compiler.isNamedExports(clause)) {
        for (const element of clause.elements) {
          const local = element.propertyName ?? element.name;
          if (specifier !== null) {
            module.reexports.set(element.name.text, {
              specifier,
              imported: local.text,
            });
          } else if (compiler.isIdentifier(local)) {
            module.exports.set(element.name.text, local);
          }
        }
      }
    }
  }
  return module;
}

/** The node's source text on one line, shortened for a message. */
function describeNode(node: ts.Node, module: SourceModule): string {
  const text = node.getText(module.sourceFile).replace(/\s+/g, " ");
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

function describeLocation(node: ts.Node, module: SourceModule): string {
  const start = node.getStart(module.sourceFile);
  return `${module.label}:${module.sourceFile.getLineAndCharacterOfPosition(start).line + 1}`;
}

function isObjectLiteral(
  value: Located<ts.Node>,
): value is Located<ts.ObjectLiteralExpression> {
  return value.module.compiler.isObjectLiteralExpression(value.node);
}

function findExport(
  from: SourceModule,
  specifier: string,
  name: string,
  context: Context,
  hops: Hops,
): Located | null {
  if (hops.left-- <= 0 || !context.loader || !from.filePath) return null;
  const target = context.loader(from.filePath, specifier);
  if (!target) return null;
  const local =
    (name === "default" ? target.defaultExport : null) ??
    target.exports.get(name);
  if (local) return { node: local, module: target };
  const reexport = target.reexports.get(name);
  if (reexport)
    return findExport(
      target,
      reexport.specifier,
      reexport.imported,
      context,
      hops,
    );
  for (const star of target.starReexports) {
    const found = findExport(target, star, name, context, hops);
    if (found) return found;
  }
  return null;
}

/** What `name` stands for at the top level of `module`: a const's initializer or an import. */
function findBinding(
  module: SourceModule,
  name: string,
  context: Context,
  hops: Hops,
): Located | null {
  const initializer = module.consts.get(name);
  if (initializer) return { node: initializer, module };
  const binding = module.imports.get(name);
  if (!binding || binding.imported === "*") return null;
  return findExport(module, binding.specifier, binding.imported, context, hops);
}

/** What `object.name` stands for, when `object` is a namespace import or an object literal. */
function findMember(
  object: Located,
  name: string,
  context: Context,
  hops: Hops,
): Located | null {
  const compiler = object.module.compiler;
  if (compiler.isIdentifier(object.node)) {
    const binding = object.module.imports.get(object.node.text);
    if (binding?.imported === "*") {
      return findExport(object.module, binding.specifier, name, context, hops);
    }
  }
  const target = resolveExpression(object, context, hops);
  if (!isObjectLiteral(target)) return null;
  return readObject(target, context, hops).certain.get(name) ?? null;
}

/**
 * Follows an expression to the value it stands for: through parentheses and
 * type-only wrappers (`as`, `satisfies`, `!`, `<T>x`), `const` names, relative
 * imports, and members of object literals. Stops at the first thing it cannot
 * follow and returns that.
 */
function resolveExpression(
  value: Located,
  context: Context,
  hops: Hops = { left: MAX_HOPS },
): Located {
  let { node, module } = value;
  while (hops.left-- > 0) {
    const compiler = module.compiler;
    if (
      compiler.isParenthesizedExpression(node) ||
      compiler.isAsExpression(node) ||
      compiler.isNonNullExpression(node) ||
      compiler.isTypeAssertionExpression(node) ||
      compiler.isSatisfiesExpression?.(node)
    ) {
      node = (node as ts.ParenthesizedExpression).expression;
      continue;
    }
    let next: Located | null = null;
    if (compiler.isIdentifier(node)) {
      next = findBinding(module, node.text, context, hops);
    } else if (compiler.isPropertyAccessExpression(node)) {
      next = findMember(
        { node: node.expression, module },
        node.name.text,
        context,
        hops,
      );
    } else if (compiler.isElementAccessExpression(node)) {
      const key = readString(
        { node: node.argumentExpression, module },
        context,
        hops,
      );
      if (key !== null)
        next = findMember(
          { node: node.expression, module },
          key,
          context,
          hops,
        );
    }
    if (!next) break;
    ({ node, module } = next);
  }
  return { node, module };
}

/** The string an expression stands for, or null when it is not a plain string. */
function readString(
  value: Located,
  context: Context,
  hops?: Hops,
): string | null {
  const { node, module } = resolveExpression(value, context, hops);
  const compiler = module.compiler;
  return compiler.isStringLiteral(node) ||
    compiler.isNoSubstitutionTemplateLiteral(node)
    ? node.text
    : null;
}

type ObjectShape = {
  /** Keys whose value is settled: nothing written after them can replace it. */
  certain: Map<string, Located | null>;
  /** Keys written before a hole, which that hole may replace. */
  shadowed: Map<string, Located | null>;
  /** Source text of spreads and computed keys that could not be read. */
  holes: string[];
};

/**
 * Reads an object literal's keys in order, following spreads of readable
 * objects. A value of null is a key that is there but is not an expression
 * (a method or accessor).
 */
function readObject(
  object: Located<ts.ObjectLiteralExpression>,
  context: Context,
  hops: Hops = { left: MAX_HOPS },
): ObjectShape {
  const { module } = object;
  const compiler = module.compiler;
  const shape: ObjectShape = {
    certain: new Map(),
    shadowed: new Map(),
    holes: [],
  };
  const setKey = (key: string, value: Located | null) => {
    shape.shadowed.delete(key);
    shape.certain.set(key, value);
  };
  const addHoles = (holes: string[]) => {
    for (const [key, value] of shape.certain) shape.shadowed.set(key, value);
    shape.certain.clear();
    shape.holes.push(...holes);
  };

  for (const property of object.node.properties) {
    if (compiler.isSpreadAssignment(property)) {
      const spread = resolveExpression(
        { node: property.expression, module },
        context,
        hops,
      );
      if (!isObjectLiteral(spread)) {
        addHoles([describeNode(property, module)]);
        continue;
      }
      const inner = readObject(spread, context, hops);
      if (inner.holes.length > 0) addHoles(inner.holes);
      for (const [key, value] of inner.shadowed) {
        shape.certain.delete(key);
        shape.shadowed.set(key, value);
      }
      for (const [key, value] of inner.certain) setKey(key, value);
      continue;
    }
    const name = property.name;
    const key =
      compiler.isIdentifier(name) ||
      compiler.isStringLiteral(name) ||
      compiler.isNoSubstitutionTemplateLiteral(name) ||
      compiler.isNumericLiteral(name)
        ? name.text
        : compiler.isComputedPropertyName(name)
          ? readString({ node: name.expression, module }, context, hops)
          : null;
    if (key === null) {
      addHoles([describeNode(name, module)]);
    } else if (compiler.isPropertyAssignment(property)) {
      setKey(key, { node: property.initializer, module });
    } else if (compiler.isShorthandPropertyAssignment(property)) {
      setKey(key, { node: property.name, module });
    } else {
      setKey(key, null);
    }
  }
  return shape;
}

type Lookup =
  | { kind: "found"; value: Located | null }
  | { kind: "uncertain"; hole: string }
  | { kind: "missing" };

function lookUpKey(shape: ObjectShape, key: string): Lookup {
  if (shape.certain.has(key))
    return { kind: "found", value: shape.certain.get(key) ?? null };
  if (shape.holes.length > 0)
    return { kind: "uncertain", hole: shape.holes[0] };
  return { kind: "missing" };
}

/**
 * The function a call names: `defineTable(...)`, an import alias of it, or
 * `anything.defineTable(...)`. Null for any other kind of callee.
 */
function readCalleeName(
  call: ts.CallExpression,
  module: SourceModule,
): string | null {
  const compiler = module.compiler;
  const callee = call.expression;
  if (compiler.isIdentifier(callee)) {
    const binding = module.imports.get(callee.text);
    return binding && binding.imported !== "default" && binding.imported !== "*"
      ? binding.imported
      : callee.text;
  }
  return compiler.isPropertyAccessExpression(callee) ? callee.name.text : null;
}

/** Every call to `name` in the file's code (never one in a comment or a string). */
export function listCalls(
  module: SourceModule,
  name: string,
): ts.CallExpression[] {
  const compiler = module.compiler;
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (
      compiler.isCallExpression(node) &&
      readCalleeName(node, module) === name
    )
      calls.push(node);
    compiler.forEachChild(node, visit);
  };
  visit(module.sourceFile);
  return calls;
}

/** Every `defineCascade(...)` call in the file, including `defineCascade<...>(` and import aliases. */
export function listCascadeCalls(module: SourceModule): ts.CallExpression[] {
  return listCalls(module, "defineCascade");
}

type SchemaModel = {
  label: string;
  /** Why no table can be read at all, if so. */
  problem: string | null;
  tables: ObjectShape | null;
  /** Table name -> its fields, or why they could not be read. Filled on demand. */
  fields: Map<string, ObjectShape | string>;
};

function readSchema(module: SourceModule, context: Context): SchemaModel {
  const { label, compiler } = module;
  const schema: SchemaModel = {
    label,
    problem: null,
    tables: null,
    fields: new Map(),
  };
  if (module.syntaxError) {
    schema.problem = `${label} has a syntax error (${module.syntaxError})`;
    return schema;
  }

  const calls = listCalls(module, "defineSchema");
  let call: Located<ts.CallExpression> | null =
    calls.length === 1 ? { node: calls[0], module } : null;
  if (!call && module.defaultExport) {
    const exported = resolveExpression(
      { node: module.defaultExport, module },
      context,
    );
    if (
      exported.module.compiler.isCallExpression(exported.node) &&
      readCalleeName(exported.node, exported.module) === "defineSchema"
    ) {
      call = exported as Located<ts.CallExpression>;
    }
  }
  if (!call) {
    schema.problem =
      calls.length === 0
        ? `could not find defineSchema(...) in ${label}`
        : `could not tell which of the ${calls.length} defineSchema(...) calls in ${label} is the schema`;
    return schema;
  }

  const tablesArgument = call.node.arguments[0];
  if (!tablesArgument || compiler.isSpreadElement(tablesArgument)) {
    schema.problem = `defineSchema(...) has no tables argument in ${label}`;
    return schema;
  }
  const tables = resolveExpression(
    { node: tablesArgument, module: call.module },
    context,
  );
  if (!isObjectLiteral(tables)) {
    schema.problem = `could not resolve schema tables expression "${describeNode(tablesArgument, call.module)}" in ${label}`;
    return schema;
  }
  schema.tables = readObject(tables, context);
  return schema;
}

/** Reads the fields of `defineTable({...})`, also through `.index(...)` chains and `v.object({...})`. */
function readTableFields(
  table: Located,
  name: string,
  label: string,
  context: Context,
): ObjectShape | string {
  const hops: Hops = { left: MAX_HOPS };
  let current = resolveExpression(table, context, hops);
  let definition: Located<ts.CallExpression> | null = null;
  while (hops.left-- > 0) {
    const { node, module } = current;
    const compiler = module.compiler;
    if (!compiler.isCallExpression(node)) break;
    if (readCalleeName(node, module) === "defineTable") {
      definition = { node, module };
      break;
    }
    // `defineTable({...}).index(...)`: step back to what the method was called on.
    if (!compiler.isPropertyAccessExpression(node.expression)) break;
    current = resolveExpression(
      { node: node.expression.expression, module },
      context,
      hops,
    );
  }
  if (!definition)
    return `could not resolve table definition for "${name}" in ${label}`;

  const { module } = definition;
  const compiler = module.compiler;
  const argument = definition.node.arguments[0];
  if (!argument || compiler.isSpreadElement(argument)) {
    return `could not statically parse fields of table "${name}" in ${label}`;
  }
  let fields = resolveExpression({ node: argument, module }, context, hops);
  if (
    fields.module.compiler.isCallExpression(fields.node) &&
    fields.module.compiler.isPropertyAccessExpression(fields.node.expression) &&
    fields.node.expression.name.text === "object" &&
    fields.node.arguments.length > 0
  ) {
    // `defineTable(v.object({...}))`
    fields = resolveExpression(
      { node: fields.node.arguments[0], module: fields.module },
      context,
      hops,
    );
  }
  if (!isObjectLiteral(fields))
    return `could not statically parse fields of table "${name}" in ${label}`;
  return readObject(fields, context, hops);
}

type IdTarget =
  | { kind: "id"; table: string }
  /** The field is known, and it is not a reference to exactly one table. */
  | { kind: "notId"; why: string }
  | { kind: "unknown"; why: string };

/** `v.<kind>(...)` validators that hold something other than a document id or null. */
const OTHER_VALIDATORS = new Set([
  "any",
  "array",
  "bigint",
  "boolean",
  "bytes",
  "float64",
  "int64",
  "literal",
  "number",
  "object",
  "record",
  "string",
]);

/**
 * Collects what a field validator can hold, the way the runtime does: the
 * tables of its `v.id(...)` members (through `v.optional`, `v.nullable` and
 * `v.union`), and whether anything other than an id or null is allowed.
 */
function collectIdTables(
  validator: Located,
  context: Context,
  hops: Hops,
  found: { tables: Set<string>; other: boolean; unknown: string | null },
): void {
  const resolved = resolveExpression(validator, context, hops);
  const { node, module } = resolved;
  const compiler = module.compiler;
  if (
    !compiler.isCallExpression(node) ||
    !compiler.isPropertyAccessExpression(node.expression) ||
    !compiler.isIdentifier(node.expression.expression)
  ) {
    found.unknown ??= describeNode(node, module);
    return;
  }
  const kind = node.expression.name.text;
  const members = node.arguments;
  if (kind === "null") return;
  if (OTHER_VALIDATORS.has(kind)) {
    found.other = true;
    return;
  }
  if (
    kind !== "id" &&
    kind !== "optional" &&
    kind !== "nullable" &&
    kind !== "union"
  ) {
    // Not a validator this reader knows, such as a helper that builds one.
    found.unknown ??= describeNode(node, module);
    return;
  }
  if (
    members.length === 0 ||
    members.some((member) => compiler.isSpreadElement(member))
  ) {
    found.unknown ??= describeNode(node, module);
    return;
  }
  if (kind === "id") {
    const table = readString({ node: members[0], module }, context, hops);
    if (table === null) found.unknown ??= describeNode(node, module);
    else found.tables.add(table);
    return;
  }
  for (const member of kind === "union" ? members : [members[0]]) {
    collectIdTables({ node: member, module }, context, hops, found);
  }
}

/** The table that `table.field` references, read from the schema. */
function findIdTarget(
  schema: SchemaModel,
  table: string,
  field: string,
  context: Context,
): IdTarget {
  const { label } = schema;
  if (!schema.tables) {
    return {
      kind: "unknown",
      why: schema.problem ?? `could not read ${label}`,
    };
  }
  const tableLookup = lookUpKey(schema.tables, table);
  if (tableLookup.kind === "missing") {
    return { kind: "notId", why: `table "${table}" is not in ${label}` };
  }
  if (tableLookup.kind === "uncertain") {
    return {
      kind: "unknown",
      why: `table "${table}" may be set by "${tableLookup.hole}", which could not be read`,
    };
  }
  if (!tableLookup.value) {
    return {
      kind: "unknown",
      why: `could not resolve table definition for "${table}"`,
    };
  }

  let fields = schema.fields.get(table);
  if (fields === undefined) {
    fields = readTableFields(tableLookup.value, table, label, context);
    schema.fields.set(table, fields);
  }
  if (typeof fields === "string") return { kind: "unknown", why: fields };

  const fieldLookup = lookUpKey(fields, field);
  if (fieldLookup.kind === "missing") {
    return {
      kind: "notId",
      why: `table "${table}" has no field "${field}" in ${label}`,
    };
  }
  if (fieldLookup.kind === "uncertain") {
    return {
      kind: "unknown",
      why: `the field may be set by "${fieldLookup.hole}", which could not be read`,
    };
  }
  if (!fieldLookup.value)
    return { kind: "unknown", why: "the field is not a plain value" };

  const found = {
    tables: new Set<string>(),
    other: false,
    unknown: null as string | null,
  };
  collectIdTables(fieldLookup.value, context, { left: MAX_HOPS }, found);
  if (found.unknown !== null) {
    return {
      kind: "unknown",
      why: `could not read the validator "${found.unknown}"`,
    };
  }
  const [target] = found.tables;
  if (found.tables.size !== 1 || found.other) {
    return {
      kind: "notId",
      why: "the field is not a v.id(...) of exactly one table",
    };
  }
  if (target.startsWith("_")) {
    return {
      kind: "notId",
      why: `the field references the system table "${target}"`,
    };
  }
  return { kind: "id", table: target };
}

type RuleSet = {
  /** How many `defineCascade(...)` calls the file has. */
  calls: number;
  /** `table.field` pairs with a rule other than `"noAction"`. */
  active: Array<{ table: string; field: string }>;
  reasons: string[];
};

/** The action of one rule: `"cascade"`, or `{ action: "cascade", ... }`. */
function readRuleAction(rule: Located, context: Context): string | null {
  const resolved = resolveExpression(rule, context);
  if (!isObjectLiteral(resolved)) return readString(resolved, context);
  const action = lookUpKey(readObject(resolved, context), "action");
  return action.kind === "found" && action.value
    ? readString(action.value, context)
    : null;
}

/** Reads the rules argument of every `defineCascade(...)` call in a file. */
function readRules(module: SourceModule, context: Context): RuleSet {
  const compiler = module.compiler;
  const calls = listCascadeCalls(module);
  const rules: RuleSet = { calls: calls.length, active: [], reasons: [] };
  if (module.syntaxError) {
    rules.reasons.push(
      `${module.label} has a syntax error (${module.syntaxError})`,
    );
  }

  for (const call of calls) {
    const where = describeLocation(call, module);
    const argument = call.arguments[2];
    if (
      !argument ||
      call.arguments.some((each) => compiler.isSpreadElement(each))
    ) {
      rules.reasons.push(
        `could not find the rules argument of defineCascade(...) (${where})`,
      );
      continue;
    }
    const tables = resolveExpression({ node: argument, module }, context);
    if (!isObjectLiteral(tables)) {
      rules.reasons.push(
        `could not resolve rules argument "${describeNode(argument, module)}" in defineCascade(...) (${where})`,
      );
      continue;
    }
    const tableShape = readObject(tables, context);
    for (const hole of tableShape.holes) {
      rules.reasons.push(
        `could not statically parse rules entry "${hole}" in defineCascade(...) (${where})`,
      );
    }
    // A shadowed entry is most likely still in force, and counting it can only protect more.
    for (const [table, value] of [
      ...tableShape.shadowed,
      ...tableShape.certain,
    ]) {
      const fields = value ? resolveExpression(value, context) : null;
      if (!fields || !isObjectLiteral(fields)) {
        rules.reasons.push(
          `could not resolve rules for table "${table}" in defineCascade(...) (${where})`,
        );
        continue;
      }
      const fieldShape = readObject(fields, context);
      for (const hole of fieldShape.holes) {
        rules.reasons.push(
          `could not statically parse rule "${hole}" on table "${table}" (${where})`,
        );
      }
      for (const [field, rule] of [
        ...fieldShape.shadowed,
        ...fieldShape.certain,
      ]) {
        const action = rule ? readRuleAction(rule, context) : null;
        if (action === null) {
          rules.reasons.push(
            `could not statically determine rule action for "${table}.${field}" (${where})`,
          );
        } else if (action !== "noAction") {
          rules.active.push({ table, field });
        }
      }
    }
  }
  return rules;
}

/**
 * Works out the protected tables from a parsed schema and the parsed files
 * that call `defineCascade(...)`: the tables referenced by a field whose rule
 * is anything other than `"noAction"`.
 *
 * The schema is only consulted for the fields that have such a rule, so a part
 * of it that cannot be read only matters when a rule needs it.
 */
export function analyzeModules(
  schemaModule: SourceModule,
  cascadeModules: SourceModule[],
  loader: ModuleLoader | null,
): DiscoveryResult {
  const context: Context = { loader };
  const reasons = new Set<string>();
  const tables = new Set<string>();
  const active: RuleSet["active"] = [];
  let calls = 0;

  for (const module of cascadeModules) {
    const rules = readRules(module, context);
    calls += rules.calls;
    active.push(...rules.active);
    for (const reason of rules.reasons) reasons.add(reason);
  }
  if (calls === 0) reasons.add("could not find defineCascade(...)");
  const rulesFullyRead = reasons.size === 0;

  const schema = readSchema(schemaModule, context);
  for (const { table, field } of active) {
    const target = findIdTarget(schema, table, field, context);
    if (target.kind === "id") tables.add(target.table);
    else {
      reasons.add(
        `could not resolve target table for "${table}.${field}" in ${schema.label}: ${target.why}`,
      );
    }
  }
  if (!rulesFullyRead) {
    // Unread rules may name any table, so every unread part of the schema counts too.
    if (schema.problem) reasons.add(schema.problem);
    for (const hole of schema.tables?.holes ?? []) {
      reasons.add(
        `could not statically parse schema entry "${hole}" in ${schema.label}`,
      );
    }
  }

  return {
    status: reasons.size > 0 ? "incomplete" : "ok",
    tables,
    reasons: [...reasons],
  };
}

/**
 * Analyzes `schema.ts` and `cascade.ts` source strings and returns both the
 * discovered protected tables and any constructs that could not be resolved.
 * Imports cannot be followed from a string: use `discoverProtectedTablesDetailed`
 * for files on disk.
 */
export function analyzeProtectedTables(
  schemaSource: string,
  cascadeSource: string,
): DiscoveryResult {
  const compiler = findTypeScript();
  if (!compiler)
    return {
      status: "incomplete",
      tables: new Set(),
      reasons: [TYPESCRIPT_MISSING],
    };
  return analyzeModules(
    parseSourceModule(compiler, schemaSource, "schema.ts", null),
    [parseSourceModule(compiler, cascadeSource, "cascade.ts", null)],
    null,
  );
}

export function computeProtectedTables(
  schemaSource: string,
  cascadeSource: string,
): Set<string> {
  return analyzeProtectedTables(schemaSource, cascadeSource).tables;
}
