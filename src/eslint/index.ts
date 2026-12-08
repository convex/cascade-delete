import {
  analyzeProtectedTables,
  computeProtectedTables,
  discoverProtectedTables,
  discoverProtectedTablesDetailed,
  type DiscoveryResult,
} from "./discover.js";

export type NoDirectDeleteOptions = {
  /**
   * Explicit list of parent tables that must be deleted via `cascade.delete`.
   * If omitted, tables are auto-discovered from `convex/schema.ts` and the
   * file calling `defineCascade(...)`.
   */
  tables?: string[];
  /** Optional path to `schema.ts` (absolute or relative to ESLint cwd). */
  schemaFile?: string;
  /** Optional path to the file calling `defineCascade(...)`. */
  cascadeFile?: string;
};

function isConvexDatabaseWriter(
  objectNode: any,
  checker: any,
  tsNodeMap: any,
): boolean {
  if (checker && tsNodeMap && typeof tsNodeMap.get === "function") {
    try {
      const tsNode = tsNodeMap.get(objectNode);
      if (tsNode) {
        const objectType = checker.getTypeAtLocation(tsNode);
        const typeStr = String(checker.typeToString(objectType));
        if (
          typeStr.includes("DatabaseWriter") ||
          typeStr.includes("GenericDatabaseWriter")
        ) {
          return true;
        }
        // Structural check for wrapped DB writers (e.g. convex-helpers Triggers):
        // Map/Set have `.delete` but never `.normalizeId` + `.query` + `.insert`.
        if (
          objectType.getProperty?.("delete") &&
          objectType.getProperty?.("insert") &&
          objectType.getProperty?.("query") &&
          objectType.getProperty?.("normalizeId")
        ) {
          return true;
        }
        return false;
      }
    } catch {
      // Fall through to AST heuristic below.
    }
  }

  // AST heuristic when type-aware linting is not enabled.
  if (objectNode.type === "Identifier") {
    return objectNode.name === "db" || objectNode.name === "innerDb";
  }
  if (
    objectNode.type === "MemberExpression" &&
    !objectNode.computed &&
    objectNode.property?.type === "Identifier"
  ) {
    return objectNode.property.name === "db" || objectNode.property.name === "innerDb";
  }
  return false;
}

function collectStringLiteralsFromType(type: any, out: Set<string>) {
  if (!type) return;
  if (typeof type.isStringLiteral === "function" && type.isStringLiteral()) {
    if (typeof type.value === "string") out.add(type.value);
    return;
  }
  if (typeof type.isUnion === "function" && type.isUnion() && Array.isArray(type.types)) {
    for (const member of type.types) collectStringLiteralsFromType(member, out);
  }
}

function collectTableNamesFromIdType(type: any, checker: any, tsNode: any, out: Set<string>) {
  if (!type) return;
  if (typeof type.isUnion === "function" && type.isUnion() && Array.isArray(type.types)) {
    for (const member of type.types) {
      collectTableNamesFromIdType(member, checker, tsNode, out);
    }
    return;
  }
  const tableProp = type.getProperty?.("__tableName");
  if (tableProp) {
    const tableType = checker.getTypeOfSymbolAtLocation(tableProp, tsNode);
    collectStringLiteralsFromType(tableType, out);
  }
}

function extractStaticString(node: any): string | null {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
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

/**
 * ESLint rule that flags direct `ctx.db.delete(...)` calls on tables with
 * active `@convex-dev/cascade-delete` ON DELETE rules.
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
      "discovery-incomplete":
        'Could not auto-discover all protected tables ({{reason}}). Pass explicit { tables: [...] } to "@convex-dev/cascade-delete/no-direct-delete" so direct deletes cannot go unchecked.',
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
    if (filename.includes("_generated")) return {};

    const options: NoDirectDeleteOptions = context.options?.[0] ?? {};
    const discovery: DiscoveryResult = options.tables
      ? { status: "ok", tables: new Set(options.tables), reasons: [] }
      : discoverProtectedTablesDetailed(filename, {
          schemaFile: options.schemaFile,
          cascadeFile: options.cascadeFile,
          cwd: context.cwd,
        });

    if (discovery.status === "none") return {};
    if (discovery.status === "ok" && discovery.tables.size === 0) return {};

    const protectedTables = discovery.tables;
    const incompleteReason =
      discovery.status === "incomplete" ? discovery.reasons.join("; ") : null;

    const services = context.sourceCode?.parserServices ?? context.parserServices;
    const checker = services?.program?.getTypeChecker?.();
    const tsNodeMap = services?.esTreeNodeToTSNodeMap;
    const hasTypeInfo = !!(checker && tsNodeMap && typeof tsNodeMap.get === "function");

    return {
      CallExpression(node: any) {
        // Surface incomplete discovery directly on `defineCascade(...)` too.
        if (
          incompleteReason &&
          node.callee?.type === "Identifier" &&
          node.callee.name === "defineCascade"
        ) {
          context.report({
            node,
            messageId: "discovery-incomplete",
            data: { reason: incompleteReason },
          });
          return;
        }

        if (
          node.callee?.type !== "MemberExpression" ||
          node.callee.computed ||
          node.callee.property?.type !== "Identifier" ||
          node.callee.property.name !== "delete"
        ) {
          return;
        }
        if (node.arguments.length === 0) return;

        if (!isConvexDatabaseWriter(node.callee.object, checker, tsNodeMap)) {
          return;
        }

        const tables = new Set<string>();
        const arg0 = node.arguments[0];

        if (node.arguments.length >= 2) {
          // 2-arg form: ctx.db.delete("workspaces", id)
          const lit = extractStaticString(arg0);
          if (lit !== null) {
            tables.add(lit);
          } else if (hasTypeInfo) {
            try {
              const tsArg = tsNodeMap.get(arg0);
              if (tsArg) {
                collectStringLiteralsFromType(checker.getTypeAtLocation(tsArg), tables);
              }
            } catch {
              // ignore type lookup errors
            }
          }
        } else if (hasTypeInfo) {
          // 1-arg form: ctx.db.delete(id)
          try {
            const tsArg = tsNodeMap.get(arg0);
            if (tsArg) {
              collectTableNamesFromIdType(
                checker.getTypeAtLocation(tsArg),
                checker,
                tsArg,
                tables,
              );
            }
          } catch {
            // ignore type lookup errors
          }
        }

        for (const table of tables) {
          if (protectedTables.has(table)) {
            context.report({
              node,
              messageId: "no-direct-delete",
              data: { table },
            });
            return;
          }
        }

        // Never quietly pass a direct delete when auto-discovery was incomplete.
        if (incompleteReason) {
          context.report({
            node,
            messageId: "discovery-incomplete",
            data: { reason: incompleteReason },
          });
        }
      },
    };
  },
};

function createRecommendedConfig(options?: NoDirectDeleteOptions) {
  return [
    {
      files: ["**/convex/**/*.ts"],
      ignores: ["**/_generated/**", "**/*.test.ts"],
      plugins: {
        "@convex-dev/cascade-delete": plugin,
      },
      rules: {
        "@convex-dev/cascade-delete/no-direct-delete": options ? (["error", options] as const) : "error",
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
  /** Flat-config preset with optional explicit `tables`, `schemaFile`, or `cascadeFile`. */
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
