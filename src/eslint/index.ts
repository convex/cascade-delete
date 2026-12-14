import path from "node:path";
import {
  analyzeProtectedTables,
  computeProtectedTables,
  type DiscoveryResult,
} from "./analyze.js";
import {
  discoverProtectedTables,
  discoverProtectedTablesDetailed,
  findConfiguredFunctionsDir,
} from "./discover.js";

export type NoDirectDeleteOptions = {
  /**
   * Explicit list of parent tables that must be deleted via `cascade.delete`.
   * If omitted, tables are auto-discovered from `convex/schema.ts` and the
   * files calling `defineCascade(...)`. Pass `[]` to say that no table has
   * ON DELETE rules, which switches the rule off.
   */
  tables?: string[];
  /** Optional path to `schema.ts` (absolute or relative to ESLint cwd). */
  schemaFile?: string;
  /** Optional path to the file calling `defineCascade(...)`. */
  cascadeFile?: string;
};

export type RecommendedOptions = NoDirectDeleteOptions & {
  /**
   * Globs of the files to check, replacing the default: every source file
   * under a `convex/` folder, under the `functions` folder that a `convex.json`
   * in the working directory names, and next to `schemaFile`. Set this when
   * your functions live somewhere else, for example `["backend/**\/*.{ts,js}"]`.
   */
  files?: string[];
  /** Globs to skip, on top of `_generated` folders and `*.test.*` / `*.spec.*` files. */
  ignores?: string[];
};

const SOURCE_EXTENSIONS = "{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
/** Names a database writer usually has when there are no types to go by. */
const DATABASE_NAMES = new Set(["db", "innerDb"]);
/** The Convex interfaces that declare a document `delete`. */
const WRITER_INTERFACES = new Set(["GenericDatabaseWriter", "BaseTableWriter"]);
const WRITER_METHODS = ["delete", "insert", "patch", "replace", "get", "query"];

type TypeInfo = { checker: any; tsNodeMap: any; program: any };

/** Strips wrappers that do not change the value: `x!`, `x as T`, `x satisfies T`, `<T>x`, `x?.y`. */
function unwrapExpression(node: any): any {
  let current = node;
  while (
    current?.type === "TSNonNullExpression" ||
    current?.type === "TSAsExpression" ||
    current?.type === "TSSatisfiesExpression" ||
    current?.type === "TSTypeAssertion" ||
    current?.type === "ChainExpression"
  ) {
    current = current.expression;
  }
  return current;
}

function readStaticString(node: any): string | null {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string")
    return node.value;
  if (
    node.type === "TemplateLiteral" &&
    Array.isArray(node.expressions) &&
    node.expressions.length === 0 &&
    node.quasis?.length === 1
  ) {
    return node.quasis[0].value?.cooked ?? null;
  }
  return null;
}

/** The key of a property in an object pattern or literal: `{ name: ... }`, or `{ "name": ... }`. */
function readPropertyKey(node: any): string | null {
  if (node?.type !== "Property") return null;
  if (!node.computed && node.key?.type === "Identifier") return node.key.name;
  return readStaticString(node.key);
}

/** The property a member expression reads: `x.name`, or `x["name"]`. */
function readMemberName(node: any): string | null {
  if (node?.type !== "MemberExpression") return null;
  if (!node.computed)
    return node.property?.type === "Identifier" ? node.property.name : null;
  return readStaticString(node.property);
}

/** How many variables one lookup follows (`const a = b; const b = c; ...`). */
const MAX_ALIASES = 5;

/** The variable an identifier refers to, from ESLint's scope analysis. Null for a global. */
function findVariable(identifier: any, sourceCode: any): any | null {
  let scope: any;
  try {
    scope = sourceCode?.getScope?.(identifier) ?? null;
  } catch {
    return null;
  }
  for (; scope; scope = scope.upper) {
    const variable = scope.set?.get(identifier.name);
    if (variable) return variable;
  }
  return null;
}

/**
 * Where an identifier gets its value: the one definition of the variable it
 * refers to. Null for a global, an import seen from another file, or a name
 * declared more than once.
 */
function findDefinition(identifier: any, sourceCode: any): any | null {
  const variable = findVariable(identifier, sourceCode);
  return variable?.defs?.length === 1 ? variable.defs[0] : null;
}

/** The initializer of `const name = <init>`, when `identifier` is that name. */
function findConstInitializer(identifier: any, sourceCode: any): any | null {
  const definition = findDefinition(identifier, sourceCode);
  if (definition?.type !== "Variable" || definition.parent?.kind !== "const")
    return null;
  const declarator = definition.node;
  return declarator?.id === definition.name ? (declarator.init ?? null) : null;
}

type AssignedValues = {
  /** What the variable is set to: its initializer, and the right side of every `name = value`. */
  values: any[];
  /** False when it is also set in a way that leaves no expression to read (`+=`, a loop head, destructuring). */
  complete: boolean;
};

function isNullish(node: any): boolean {
  return (
    (node?.type === "Literal" && node.value === null && node.raw === "null") ||
    (node?.type === "Identifier" && node.name === "undefined")
  );
}

/**
 * Every value the variable `identifier` names is given, anywhere in the file: a
 * `let` can be assigned again after it is declared, and a `var` declared again,
 * so one initializer alone says little. A parameter is followed too, and is
 * never `complete`, since the caller's value is out of sight. `null` and
 * `undefined` are left out. Null when no declaration of the name can be read
 * (an import, a function, a destructured name).
 */
function findAssignedValues(
  identifier: any,
  sourceCode: any,
): AssignedValues | null {
  const variable = findVariable(identifier, sourceCode);
  const definitions: any[] = variable?.defs ?? [];
  // `var name = value`, once or several times over.
  const declarators = definitions
    .filter((each) => each.type === "Variable" && each.node?.id === each.name)
    .map((each) => each.node);
  // `name`, or `name = fallback`, straight in a function's parameter list.
  const parameters = definitions.flatMap((each) =>
    each.type === "Parameter"
      ? (each.node?.params ?? []).filter(
          (parameter: any) =>
            parameter === each.name ||
            (parameter.type === "AssignmentPattern" &&
              parameter.left === each.name),
        )
      : [],
  );
  if (declarators.length === 0 && parameters.length === 0) return null;

  const assigned: AssignedValues = {
    values: [],
    // A declaration of another kind (destructured, a function) gives it a value this cannot read.
    complete:
      parameters.length === 0 && declarators.length === definitions.length,
  };
  for (const reference of variable.references ?? []) {
    if (!reference.isWrite?.()) continue;
    const target = reference.identifier;
    const parent = target?.parent;
    let value: any = null;
    if (declarators.includes(parent)) value = parent.init;
    else if (parameters.includes(parent)) value = parent.right;
    else if (
      parent?.type === "AssignmentExpression" &&
      parent.operator === "=" &&
      parent.left === target
    )
      value = parent.right;
    if (value) assigned.values.push(value);
    else assigned.complete = false;
  }
  assigned.values = assigned.values.filter((value) => !isNullish(value));
  return assigned;
}

/** A string written out, or a `const` that holds one. */
function readConstantString(
  node: any,
  sourceCode: any,
  depth = 0,
): string | null {
  const expression = unwrapExpression(node);
  const literal = readStaticString(expression);
  if (literal !== null) return literal;
  if (expression?.type !== "Identifier" || depth >= MAX_ALIASES) return null;
  // A `let` can be given another value later, so only a `const` is read.
  const initializer = findConstInitializer(expression, sourceCode);
  return initializer
    ? readConstantString(initializer, sourceCode, depth + 1)
    : null;
}

/**
 * Going by how it is written: is this the database? `ctx.db`, `db`, or a
 * variable that was given one (`const writer = ctx.db`, `const { db: writer } = ctx`,
 * a `{ db: writer }` parameter). A variable given several values counts when
 * any of them is the database.
 */
function isDatabaseExpression(node: any, sourceCode: any, depth = 0): boolean {
  const expression = unwrapExpression(node);
  const member = readMemberName(expression);
  if (member !== null) return DATABASE_NAMES.has(member);
  if (expression?.type !== "Identifier") return false;
  if (DATABASE_NAMES.has(expression.name)) return true;
  if (depth >= MAX_ALIASES) return false;

  const definition = findDefinition(expression, sourceCode);
  // `{ db: writer }` in a declaration or a parameter list.
  let bound = definition?.name;
  if (
    bound?.parent?.type === "AssignmentPattern" &&
    bound.parent.left === bound
  )
    bound = bound.parent;
  const property = bound?.parent;
  if (property?.type === "Property" && property.value === bound)
    return DATABASE_NAMES.has(readPropertyKey(property) ?? "");
  const assigned = findAssignedValues(expression, sourceCode);
  return (
    assigned?.values.some((value) =>
      isDatabaseExpression(value, sourceCode, depth + 1),
    ) ?? false
  );
}

/** `receiver.table(argument)`, the Convex call that scopes a database to one table. */
function findTableCall(node: any): { receiver: any; argument: any } | null {
  const expression = unwrapExpression(node);
  if (
    expression?.type !== "CallExpression" ||
    expression.arguments.length === 0
  )
    return null;
  const callee = unwrapExpression(expression.callee);
  if (readMemberName(callee) !== "table") return null;
  return { receiver: callee.object, argument: expression.arguments[0] };
}

function findType(node: any, types: TypeInfo): any {
  try {
    const tsNode = types.tsNodeMap.get(node);
    return tsNode ? types.checker.getTypeAtLocation(tsNode) : null;
  } catch {
    return null;
  }
}

/**
 * What the type of `node` says about it being a database writer:
 * - a type: it is one (Convex's, or a wrapper with the same methods);
 * - "exempt": it is clearly something else, a `Map`, `Set` or other built-in with its own `delete`;
 * - "unsure": the type says nothing (`any`, `unknown`), or it is a hand-written
 *   type this rule does not know. The caller then goes by the name, as without types.
 */
function findWriterType(node: any, types: TypeInfo): any | "exempt" | "unsure" {
  const type = findType(node, types);
  try {
    if (isLooseType(type) || isLooseType(types.checker.getApparentType(type)))
      return "unsure";
    const tsNode = types.tsNodeMap.get(node);
    if (isWriterType(type, tsNode, types.checker)) return type;
    return isBuiltInCollection(type, types) ? "exempt" : "unsure";
  } catch {
    return "unsure";
  }
}

/** `any`, `unknown`, or a type TypeScript could not resolve: the type says nothing. */
function isLooseType(type: any): boolean {
  const name = type?.intrinsicName;
  return !type || name === "any" || name === "unknown" || name === "error";
}

function listTypeParts(type: any, checker: any): any[] {
  const present = checker.getNonNullableType(type);
  return present.isUnion?.() ? present.types : [present];
}

/**
 * Is this the type of a Convex database writer (or one scoped to a table)?
 * Decided by where its `delete` is declared, or failing that by its shape, so
 * a wrapper counts and a `Map<string, DatabaseWriter>` does not.
 */
function isWriterType(type: any, tsNode: any, checker: any): boolean {
  return listTypeParts(type, checker).some((part) => {
    const apparent = checker.getApparentType(part);
    const remove = apparent.getProperty?.("delete");
    if (!remove) return false;
    const signatures: any[] = checker.getSignaturesOfType(
      checker.getTypeOfSymbolAtLocation(remove, tsNode),
      0, // ts.SignatureKind.Call
    );
    const declaredOnWriter = signatures.some((signature) =>
      WRITER_INTERFACES.has(signature.declaration?.parent?.name?.text),
    );
    return (
      declaredOnWriter ||
      WRITER_METHODS.every((name) => apparent.getProperty(name))
    );
  });
}

/**
 * True when every `delete` the type has comes from TypeScript's own library
 * files: `Map`, `Set`, `WeakMap`, `URLSearchParams`, `Headers` and the like.
 */
function isBuiltInCollection(type: any, types: TypeInfo): boolean {
  const { checker, program } = types;
  const declarations: any[] = listTypeParts(type, checker).flatMap(
    (part) =>
      checker.getApparentType(part).getProperty?.("delete")?.declarations ?? [],
  );
  return (
    declarations.length > 0 &&
    declarations.every((declaration) => {
      const sourceFile = declaration.getSourceFile();
      return typeof program?.isSourceFileDefaultLibrary === "function"
        ? program.isSourceFileDefaultLibrary(sourceFile)
        : /(^|[\\/])lib\.[^\\/]*\.d\.ts$/.test(sourceFile.fileName);
    })
  );
}

/**
 * The table names a type allows, or null when it is not a closed set of string
 * literals (`string`, `any`, ...). A type parameter counts as its constraint.
 */
function readTableNames(
  type: any,
  checker: any,
  depth = 0,
): Set<string> | null {
  if (!type || depth > 8) return null;
  if (type.isStringLiteral?.()) return new Set([type.value]);
  if (type.isUnion?.()) {
    const names = new Set<string>();
    for (const member of type.types) {
      const memberNames = readTableNames(member, checker, depth + 1);
      if (!memberNames) return null;
      for (const name of memberNames) names.add(name);
    }
    return names;
  }
  const constraint = checker.getBaseConstraintOfType(type);
  return constraint && constraint !== type
    ? readTableNames(constraint, checker, depth + 1)
    : null;
}

/** The tables a document id type (`Id<"users">`) can belong to, or null when it does not say. */
function readIdTableNames(
  type: any,
  tsNode: any,
  checker: any,
  depth = 0,
): Set<string> | null {
  if (!type || depth > 8) return null;
  const present = checker.getNonNullableType(type);
  if (present.isUnion?.()) {
    const names = new Set<string>();
    for (const member of present.types) {
      const memberNames = readIdTableNames(member, tsNode, checker, depth + 1);
      if (!memberNames) return null;
      for (const name of memberNames) names.add(name);
    }
    return names;
  }
  const brand = present.getProperty?.("__tableName");
  if (brand)
    return readTableNames(
      checker.getTypeOfSymbolAtLocation(brand, tsNode),
      checker,
    );
  const constraint = checker.getBaseConstraintOfType(present);
  return constraint && constraint !== present
    ? readIdTableNames(constraint, tsNode, checker, depth + 1)
    : null;
}

/**
 * For a writer scoped to a table (`db.table("users")`), whose `delete` only
 * takes an id: the tables that id can belong to. Null for the whole database.
 */
function readScopedWriterTables(
  writerType: any,
  tsNode: any,
  checker: any,
): Set<string> | null {
  const names = new Set<string>();
  // Part by part: `writer?.delete(id)` has a writer that may be undefined, and
  // a union of two table writers has no single `delete` to read.
  for (const part of listTypeParts(writerType, checker)) {
    const remove = checker.getApparentType(part).getProperty?.("delete");
    if (!remove) return null;
    const signatures: any[] = checker.getSignaturesOfType(
      checker.getTypeOfSymbolAtLocation(remove, tsNode),
      0, // ts.SignatureKind.Call
    );
    if (signatures.length === 0) return null;
    for (const signature of signatures) {
      if (signature.parameters.length !== 1) return null;
      const id = checker.getTypeOfSymbolAtLocation(
        signature.parameters[0],
        tsNode,
      );
      const idNames = readIdTableNames(id, tsNode, checker);
      if (!idNames) return null;
      for (const name of idNames) names.add(name);
    }
  }
  return names;
}

type Receiver = {
  /** The type of the writer, when types are on and it resolved to one. */
  writerType: any;
  /**
   * The `name` of each `db.table(name)` the writer can be, when it is one scoped
   * to a table that way: one for the call itself, several for a variable that
   * is assigned more than once. A null entry is a value the variable is given
   * that could not be read as such a call. Null for the whole database.
   */
  tableArguments: Array<any | null> | null;
};

/** What the rule reads a file with: types when typed linting is on, and ESLint's scopes. */
type Sources = { types: TypeInfo | null; sourceCode: any };

/**
 * The `name` of `db.table(name)` when `node` is that call on a database, or of
 * every such call a variable is given (`const users = ctx.db.table("users")`,
 * or a `let` that is assigned again later). A null entry stands for a value
 * of the variable that is something else, so the table is not known. Null when
 * `node` is not a table writer at all, going by how it is written.
 */
function listTableArguments(
  node: any,
  sources: Sources,
  depth: number,
): Array<any | null> | null {
  // `depth` counts every variable followed, here and in findReceiver, so a
  // variable defined in terms of itself cannot loop.
  if (depth >= MAX_ALIASES) return null;
  const tableCall = findTableCall(node);
  if (tableCall) {
    return findReceiver(tableCall.receiver, sources, depth + 1)
      ? [tableCall.argument]
      : null;
  }
  const expression = unwrapExpression(node);
  if (expression?.type !== "Identifier") return null;
  const assigned = findAssignedValues(expression, sources.sourceCode);
  if (!assigned) return null;
  const found: Array<any | null> = [];
  let allRead = assigned.complete;
  for (const value of assigned.values) {
    const names = listTableArguments(value, sources, depth + 1);
    if (names) found.push(...names);
    else allRead = false;
  }
  if (found.length === 0) return null;
  return allRead ? found : [...found, null];
}

/** Decides whether `.delete` is being called on a Convex database writer. */
function findReceiver(
  objectNode: any,
  sources: Sources,
  depth = 0,
): Receiver | null {
  const tableArguments = listTableArguments(objectNode, sources, depth);
  if (sources.types) {
    const writerType = findWriterType(objectNode, sources.types);
    if (writerType === "exempt") return null;
    if (writerType !== "unsure") return { writerType, tableArguments };
  }
  // No types, a receiver typed `any`, or a type of the app's own: go by how it is written.
  if (tableArguments) return { writerType: null, tableArguments };
  return isDatabaseExpression(objectNode, sources.sourceCode)
    ? { writerType: null, tableArguments: null }
    : null;
}

/**
 * The tables that table name arguments stand for: string literals, `const`
 * strings and, with types, a type that is a closed set of names. Null when any
 * of them does not say.
 */
function readNamedTables(
  nameArguments: Array<any | null>,
  { types, sourceCode }: Sources,
): Set<string> | null {
  const names = new Set<string>();
  for (const argument of nameArguments) {
    if (!argument) return null;
    const literal = readConstantString(argument, sourceCode);
    const read =
      literal !== null
        ? [literal]
        : types
          ? readTableNames(findType(argument, types), types.checker)
          : null;
    if (!read) return null;
    for (const name of read) names.add(name);
  }
  return names;
}

/**
 * The tables a delete call can hit, from the most specific thing that says:
 * the table name argument, then the id's type, then the table the writer is
 * scoped to. Null when nothing narrows it to specific tables.
 */
function findTargetTables(
  call: any,
  receiver: Receiver,
  sources: Sources,
): Set<string> | null {
  const { types } = sources;
  const [first, second] = call.arguments;
  // A table writer's delete takes the id alone. With two arguments on a
  // variable that is only sometimes a table writer, this is the database's
  // delete(table, id): on a table writer the call would throw, not delete.
  const scoped =
    second && receiver.tableArguments?.includes(null)
      ? null
      : receiver.tableArguments;
  const nameArguments = scoped ?? (second ? [first] : null);
  try {
    if (nameArguments) {
      const names = readNamedTables(nameArguments, sources);
      if (names) return names;
    }
    if (!types) return null;

    const { checker, tsNodeMap } = types;
    const callNode = tsNodeMap.get(call);
    const idArgument = scoped ? first : (second ?? first);
    const idNames = readIdTableNames(
      findType(idArgument, types),
      callNode,
      checker,
    );
    if (idNames) return idNames;
    return receiver.writerType
      ? readScopedWriterTables(receiver.writerType, callNode, checker)
      : null;
  } catch {
    return null;
  }
}

/**
 * Is `{ delete: ... }` in this object pattern taking the method off a database
 * writer? The pattern's value is `ctx.db` in `const { delete: d } = ctx.db`,
 * and the `db` property in `const { db: { delete: d } } = ctx`.
 */
function isWriterPattern(pattern: any, sources: Sources): boolean {
  const { types } = sources;
  let holder = pattern;
  if (
    holder.parent?.type === "AssignmentPattern" &&
    holder.parent.left === holder
  )
    holder = holder.parent; // `{ delete: d } = fallback`
  const parent = holder.parent;
  if (parent?.type === "VariableDeclarator" && parent.id === holder) {
    if (parent.init) return findReceiver(parent.init, sources) !== null;
  } else if (
    parent?.type === "AssignmentExpression" &&
    parent.left === holder
  ) {
    return findReceiver(parent.right, sources) !== null;
  }
  // A nested pattern or a parameter: there is no expression, only a type and maybe a key.
  if (types) {
    const writerType = findWriterType(pattern, types);
    if (writerType === "exempt") return false;
    if (writerType !== "unsure") return true;
  }
  const key =
    parent?.type === "Property" && parent.value === holder
      ? readPropertyKey(parent)
      : null;
  return key !== null && DATABASE_NAMES.has(key);
}

function describeTables(tables: Set<string>): string {
  const names = [...tables].sort();
  const shown = names
    .slice(0, 5)
    .map((name) => `"${name}"`)
    .join(", ");
  return names.length > 5 ? `${shown} and ${names.length - 5} more` : shown;
}

function describeReasons(reasons: string[]): string {
  if (reasons.length <= 3) return reasons.join("; ");
  return `${reasons.slice(0, 3).join("; ")}; and ${reasons.length - 3} more`;
}

/** What to do about incomplete discovery, unless discovery itself knows better. */
const DEFAULT_ADVICE =
  'Fix that, or pass explicit { tables: [...] } to "@convex-dev/cascade-delete/no-direct-delete" ({ tables: [] } if no table has ON DELETE rules).';

/** True for a file inside a `_generated` folder (a path segment, not any name containing it). */
function isGeneratedPath(filename: string): boolean {
  return filename.split(/[\\/]/).includes("_generated");
}

/**
 * ESLint rule that flags direct `ctx.db.delete(...)` calls on tables with
 * active `@convex-dev/cascade-delete` ON DELETE rules.
 *
 * It fails closed: a database delete it cannot check, because the rules could
 * not be found or read, or because nothing says which table the delete hits,
 * is reported too.
 */
export const noDirectDelete = {
  meta: {
    type: "problem" as const,
    docs: {
      description:
        "Disallow direct ctx.db.delete() on tables that have @convex-dev/cascade-delete ON DELETE rules.",
    },
    messages: {
      "no-direct-delete":
        'Direct ctx.db.delete() on "{{table}}" bypasses @convex-dev/cascade-delete ON DELETE rules. Use cascade.delete(ctx, "{{table}}", id) instead.',
      "unverifiable-delete":
        'Cannot tell which table this direct delete targets ({{why}}), so it may bypass the @convex-dev/cascade-delete ON DELETE rules on {{tables}}. Use cascade.delete(ctx, table, id), or for a table without rules write its name as a string literal: ctx.db.delete("table", id).',
      "discovery-incomplete":
        "Could not auto-discover all protected tables ({{reason}}), so direct deletes cannot be checked against @convex-dev/cascade-delete ON DELETE rules. {{advice}}",
    },
    schema: [
      {
        type: "object",
        properties: {
          tables: {
            type: "array",
            items: { type: "string" },
          },
          schemaFile: { type: "string" },
          cascadeFile: { type: "string" },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context: any) {
    const filename: string = context.filename ?? context.getFilename?.() ?? "";
    if (isGeneratedPath(filename)) return {};

    const options: NoDirectDeleteOptions = context.options?.[0] ?? {};
    // Read on first use, so a file with no database delete costs nothing.
    let discovered: DiscoveryResult | undefined;
    const getDiscovery = (): DiscoveryResult =>
      (discovered ??= discoverProtectedTablesDetailed(filename, {
        tables: options.tables,
        schemaFile: options.schemaFile,
        cascadeFile: options.cascadeFile,
        cwd: context.cwd ?? context.getCwd?.(),
      }));

    const services =
      context.sourceCode?.parserServices ?? context.parserServices;
    const checker = services?.program?.getTypeChecker?.();
    const tsNodeMap = services?.esTreeNodeToTSNodeMap;
    const types: TypeInfo | null =
      checker && typeof tsNodeMap?.get === "function"
        ? { checker, tsNodeMap, program: services.program }
        : null;
    const sources: Sources = { types, sourceCode: context.sourceCode };

    const reportIncomplete = (node: any, discovery: DiscoveryResult) => {
      context.report({
        node,
        messageId: "discovery-incomplete",
        data: {
          reason: describeReasons(discovery.reasons),
          advice: discovery.advice ?? DEFAULT_ADVICE,
        },
      });
    };

    /** Reports a delete that cannot be checked: unknown protected tables, or an unknown target. */
    const reportUnverifiable = (node: any, why: string) => {
      const discovery = getDiscovery();
      if (discovery.status !== "ok") {
        // Never quietly pass a delete when the protected tables are not fully known.
        reportIncomplete(node, discovery);
      } else if (discovery.tables.size > 0) {
        context.report({
          node,
          messageId: "unverifiable-delete",
          data: { why, tables: describeTables(discovery.tables) },
        });
      }
    };

    return {
      // `ctx.db.delete` used as a value (`ids.map(ctx.db.delete)`, `.bind`, `.call`),
      // and `ctx.db[method]`: where a delete ends up being called, or whether
      // this is one, is out of sight.
      MemberExpression(node: any) {
        const name = readMemberName(node);
        const pickedAtRunTime =
          node.computed && name === null && node.property?.type !== "Literal";
        if (name !== "delete" && !pickedAtRunTime) return;
        let outer = node;
        while (unwrapExpression(outer.parent) === node) outer = outer.parent;
        const parent = outer.parent;
        if (parent?.type === "AssignmentExpression" && parent.left === outer)
          return;
        if (parent?.type === "UnaryExpression") return; // `typeof ctx.db.delete`
        const called =
          parent?.type === "CallExpression" && parent.callee === outer;
        if (called && !pickedAtRunTime) return; // a plain call: see CallExpression
        if (!findReceiver(node.object, sources)) return;
        if (!pickedAtRunTime) {
          reportUnverifiable(
            node,
            "delete is passed around instead of being called here",
          );
          return;
        }
        // With types, a key that can only be other method names is not a delete.
        const keys = types
          ? readTableNames(findType(node.property, types), types.checker)
          : null;
        if (keys && !keys.has("delete")) return;
        reportUnverifiable(
          node,
          "the method is picked at run time, so this may be a delete",
        );
      },

      // `const { delete: remove } = ctx.db`: the delete leaves the writer under another name.
      Property(node: any) {
        if (node.parent?.type !== "ObjectPattern") return;
        const key = readPropertyKey(node);
        const pickedAtRunTime =
          node.computed && key === null && node.key?.type !== "Literal";
        if (key !== "delete" && !pickedAtRunTime) return;
        if (!isWriterPattern(node.parent, sources)) return;
        if (pickedAtRunTime) {
          const keys = types
            ? readTableNames(findType(node.key, types), types.checker)
            : null;
          if (keys && !keys.has("delete")) return;
        }
        reportUnverifiable(
          node,
          pickedAtRunTime
            ? "the method is picked at run time, so this may be a delete"
            : "delete is taken off the writer by destructuring instead of being called on it",
        );
      },

      CallExpression(node: any) {
        const callee = unwrapExpression(node.callee);

        // Surface incomplete discovery on `defineCascade(...)` too, where the fix usually is.
        if (callee?.type === "Identifier" && callee.name === "defineCascade") {
          const discovery = getDiscovery();
          if (discovery.status === "incomplete")
            reportIncomplete(node, discovery);
          return;
        }

        if (readMemberName(callee) !== "delete" || node.arguments.length === 0)
          return;
        const receiver = findReceiver(callee.object, sources);
        if (!receiver) return;

        const discovery = getDiscovery();
        // Discovery succeeded and nothing is protected: there is nothing to bypass.
        if (discovery.status === "ok" && discovery.tables.size === 0) return;

        const targets = findTargetTables(node, receiver, sources);
        const hit = [...(targets ?? [])].find((table) =>
          discovery.tables.has(table),
        );
        if (hit !== undefined) {
          context.report({
            node,
            messageId: "no-direct-delete",
            data: { table: hit },
          });
        } else if (discovery.status !== "ok" || !targets) {
          reportUnverifiable(
            node,
            node.arguments.length === 1 &&
              receiver.tableArguments?.includes(null)
              ? 'the table writer is given more than one value, and not every one is a db.table("name") call'
              : types
                ? "its table and id types do not narrow to specific tables"
                : node.arguments.length === 1 && !receiver.tableArguments
                  ? "the one-argument form needs typed linting to read the table from the id"
                  : "the table name is not a string literal",
          );
        }
      },
    };
  },
};

/**
 * A glob for every source file under `dir`, relative to `cwd` as a flat
 * config's globs are. Null for a folder outside `cwd`, which they cannot
 * reach, and for one inside a `convex/` folder, which the default glob covers.
 */
function createFolderGlob(dir: string, cwd: string): string | null {
  const relative = path.relative(cwd, path.resolve(cwd, dir));
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  const segments = relative === "" ? [] : relative.split(path.sep);
  if (segments.includes("convex")) return null;
  // A folder name is not a pattern: `[x]` matches the character x itself.
  const folder = segments.join("/").replace(/[*?[\]{}]/g, "[$&]");
  return `${folder === "" ? "**" : `${folder}/**`}/*.${SOURCE_EXTENSIONS}`;
}

/**
 * The files the preset checks when `files` is not set: every `convex/` folder,
 * the functions folder a `convex.json` in the working directory names, and the
 * folder `schemaFile` is in. Without the last two, a project that keeps its
 * functions somewhere else would never be linted, and nothing would say so.
 */
function listDefaultFiles(schemaFile: string | undefined): string[] {
  const cwd = process.cwd();
  const globs = [`**/convex/**/*.${SOURCE_EXTENSIONS}`];
  for (const folder of [
    findConfiguredFunctionsDir(cwd),
    schemaFile === undefined
      ? null
      : path.dirname(path.resolve(cwd, schemaFile)),
  ]) {
    const glob = folder === null ? null : createFolderGlob(folder, cwd);
    if (glob !== null && !globs.includes(glob)) globs.push(glob);
  }
  return globs;
}

function createRecommendedConfig(options: RecommendedOptions = {}) {
  const { files, ignores, ...ruleOptions } = options;
  return [
    {
      files: files ?? listDefaultFiles(ruleOptions.schemaFile),
      ignores: [
        "**/_generated/**",
        `**/*.test.${SOURCE_EXTENSIONS}`,
        `**/*.spec.${SOURCE_EXTENSIONS}`,
        ...(ignores ?? []),
      ],
      plugins: {
        "@convex-dev/cascade-delete": plugin,
      },
      rules: {
        "@convex-dev/cascade-delete/no-direct-delete":
          Object.keys(ruleOptions).length > 0
            ? (["error", ruleOptions] as const)
            : "error",
      },
    },
  ];
}

const plugin = {
  meta: {
    name: "@convex-dev/cascade-delete/eslint",
    version: "0.0.1",
  },
  rules: {
    "no-direct-delete": noDirectDelete,
  },
  configs: {
    get recommended() {
      return createRecommendedConfig();
    },
  },
  /**
   * Flat-config preset with optional explicit `tables`, `schemaFile` or
   * `cascadeFile`, and `files` / `ignores` globs. Without `files` it checks
   * `convex/` folders, the folder `convex.json` names and the one `schemaFile`
   * is in, worked out when the config is loaded.
   */
  recommended: createRecommendedConfig,
};

export {
  analyzeProtectedTables,
  computeProtectedTables,
  discoverProtectedTables,
  discoverProtectedTablesDetailed,
  type DiscoveryResult,
};
export default plugin;
