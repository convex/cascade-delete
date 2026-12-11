import {
  analyzeProtectedTables,
  computeProtectedTables,
  type DiscoveryResult,
} from "./analyze.js";
import {
  discoverProtectedTables,
  discoverProtectedTablesDetailed,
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
   * Globs of the files to check, replacing the default (every source file
   * under a `convex/` folder). Set this when your functions live somewhere
   * else, for example `["backend/**\/*.{ts,js}"]`.
   */
  files?: string[];
  /** Globs to skip, on top of `_generated` folders and `*.test.*` files. */
  ignores?: string[];
};

const SOURCE_EXTENSIONS = "{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
/** Names a database writer usually has when there are no types to go by. */
const DATABASE_NAMES = new Set(["db", "innerDb"]);
/** The Convex interfaces that declare a document `delete`. */
const WRITER_INTERFACES = new Set(["GenericDatabaseWriter", "BaseTableWriter"]);
const WRITER_METHODS = ["delete", "insert", "patch", "replace", "get", "query"];

type TypeInfo = { checker: any; tsNodeMap: any };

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

/** The property a member expression reads: `x.name`, or `x["name"]`. */
function readMemberName(node: any): string | null {
  if (node?.type !== "MemberExpression") return null;
  if (!node.computed)
    return node.property?.type === "Identifier" ? node.property.name : null;
  return readStaticString(node.property);
}

/** Without types: is this `db`, `ctx.db`, or the like? */
function isDatabaseName(node: any): boolean {
  const expression = unwrapExpression(node);
  if (expression?.type === "Identifier")
    return DATABASE_NAMES.has(expression.name);
  const name = readMemberName(expression);
  return name !== null && DATABASE_NAMES.has(name);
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

/** The writer's type when types are on and `node` resolves to one; "loose" when the type says nothing. */
function findWriterType(node: any, types: TypeInfo): any | "loose" | null {
  const type = findType(node, types);
  try {
    if (isLooseType(type) || isLooseType(types.checker.getApparentType(type)))
      return "loose";
    return isWriterType(type, types.tsNodeMap.get(node), types.checker)
      ? type
      : null;
  } catch {
    return "loose";
  }
}

/** `any`, `unknown`, or a type TypeScript could not resolve: the type says nothing. */
function isLooseType(type: any): boolean {
  const name = type?.intrinsicName;
  return !type || name === "any" || name === "unknown" || name === "error";
}

/**
 * Is this the type of a Convex database writer (or one scoped to a table)?
 * Decided by where its `delete` is declared, or failing that by its shape, so
 * a wrapper counts and a `Map<string, DatabaseWriter>` does not.
 */
function isWriterType(type: any, tsNode: any, checker: any): boolean {
  const parts: any[] = type.isUnion?.() ? type.types : [type];
  return parts.some((part) => {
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
  const remove = checker.getApparentType(writerType).getProperty?.("delete");
  if (!remove) return null;
  const signatures: any[] = checker.getSignaturesOfType(
    checker.getTypeOfSymbolAtLocation(remove, tsNode),
    0, // ts.SignatureKind.Call
  );
  if (signatures.length === 0) return null;
  const names = new Set<string>();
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
  return names;
}

type Receiver = {
  /** The type of the writer, when types are on and it resolved to one. */
  writerType: any;
  /** Without a usable type: the `name` in `db.table(name)`, when written that way. */
  tableArgument: any;
};

/** Decides whether `.delete` is being called on a Convex database writer. */
function findReceiver(
  objectNode: any,
  types: TypeInfo | null,
): Receiver | null {
  if (types) {
    const writerType = findWriterType(objectNode, types);
    if (writerType !== "loose")
      return writerType ? { writerType, tableArgument: null } : null;
  }
  // No types, or a receiver typed `any`: go by how it is written.
  const tableCall = findTableCall(objectNode);
  if (tableCall) {
    return isDatabaseName(tableCall.receiver)
      ? { writerType: null, tableArgument: tableCall.argument }
      : null;
  }
  return isDatabaseName(objectNode)
    ? { writerType: null, tableArgument: null }
    : null;
}

/**
 * The tables a delete call can hit, from the most specific thing that says:
 * the table name argument, then the id's type, then the table the writer is
 * scoped to. Null when nothing narrows it to specific tables.
 */
function findTargetTables(
  call: any,
  receiver: Receiver,
  types: TypeInfo | null,
): Set<string> | null {
  const [first, second] = call.arguments;
  const nameArgument = receiver.tableArgument ?? (second ? first : null);
  if (nameArgument) {
    const literal = readStaticString(nameArgument);
    if (literal !== null) return new Set([literal]);
  }
  if (!types) return null;

  const { checker, tsNodeMap } = types;
  try {
    const callNode = tsNodeMap.get(call);
    if (nameArgument) {
      const names = readTableNames(findType(nameArgument, types), checker);
      if (names) return names;
    }
    const idArgument = receiver.tableArgument ? first : (second ?? first);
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
        'Could not auto-discover all protected tables ({{reason}}), so direct deletes cannot be checked against @convex-dev/cascade-delete ON DELETE rules. Fix that, or pass explicit { tables: [...] } to "@convex-dev/cascade-delete/no-direct-delete" ({ tables: [] } if no table has ON DELETE rules).',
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
      (discovered ??= options.tables
        ? { status: "ok", tables: new Set(options.tables), reasons: [] }
        : discoverProtectedTablesDetailed(filename, {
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
        ? { checker, tsNodeMap }
        : null;

    /** Reports a delete that cannot be checked: unknown protected tables, or an unknown target. */
    const reportUnverifiable = (node: any, why: string) => {
      const discovery = getDiscovery();
      if (discovery.status !== "ok") {
        // Never quietly pass a delete when the protected tables are not fully known.
        context.report({
          node,
          messageId: "discovery-incomplete",
          data: { reason: describeReasons(discovery.reasons) },
        });
      } else if (discovery.tables.size > 0) {
        context.report({
          node,
          messageId: "unverifiable-delete",
          data: { why, tables: describeTables(discovery.tables) },
        });
      }
    };

    return {
      // `ctx.db.delete` used as a value (`ids.map(ctx.db.delete)`, `.bind`, `.call`):
      // where it ends up being called, and on what, is out of sight.
      MemberExpression(node: any) {
        if (readMemberName(node) !== "delete") return;
        let outer = node;
        while (unwrapExpression(outer.parent) === node) outer = outer.parent;
        const parent = outer.parent;
        if (parent?.type === "CallExpression" && parent.callee === outer)
          return;
        if (parent?.type === "AssignmentExpression" && parent.left === outer)
          return;
        if (parent?.type === "UnaryExpression") return; // `typeof ctx.db.delete`
        if (findReceiver(node.object, types)) {
          reportUnverifiable(
            node,
            "delete is passed around instead of being called here",
          );
        }
      },

      CallExpression(node: any) {
        const callee = unwrapExpression(node.callee);

        // Surface incomplete discovery on `defineCascade(...)` too, where the fix usually is.
        if (callee?.type === "Identifier" && callee.name === "defineCascade") {
          const discovery = getDiscovery();
          if (discovery.status === "incomplete") {
            context.report({
              node,
              messageId: "discovery-incomplete",
              data: { reason: describeReasons(discovery.reasons) },
            });
          }
          return;
        }

        if (readMemberName(callee) !== "delete" || node.arguments.length === 0)
          return;
        const receiver = findReceiver(callee.object, types);
        if (!receiver) return;

        const discovery = getDiscovery();
        // Discovery succeeded and nothing is protected: there is nothing to bypass.
        if (discovery.status === "ok" && discovery.tables.size === 0) return;

        const targets = findTargetTables(node, receiver, types);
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
            types
              ? "its table and id types do not narrow to specific tables"
              : node.arguments.length === 1 && !receiver.tableArgument
                ? "the one-argument form needs typed linting to read the table from the id"
                : "the table name is not a string literal",
          );
        }
      },
    };
  },
};

function createRecommendedConfig(options: RecommendedOptions = {}) {
  const { files, ignores, ...ruleOptions } = options;
  return [
    {
      files: files ?? [`**/convex/**/*.${SOURCE_EXTENSIONS}`],
      ignores: [
        "**/_generated/**",
        `**/*.test.${SOURCE_EXTENSIONS}`,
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
   * `cascadeFile`, and `files` / `ignores` globs for functions that do not
   * live in a `convex/` folder.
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
