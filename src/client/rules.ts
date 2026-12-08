import type {
  DataModelFromSchemaDefinition,
  DocumentByName,
  GenericDataModel,
  GenericSchema,
  SchemaDefinition,
  TableNamesInDataModel,
} from "convex/server";
import type { GenericId } from "convex/values";

/** What happens to a child row when the row its field points at is deleted. */
export type OnDelete = "cascade" | "setNull" | "restrict" | "noAction";

/** A rule: the action, or the action plus options. */
export type RuleSpec<A extends OnDelete = OnDelete> =
  | A
  | {
      action: A;
      /** Which index to find children by. Default: the shortest index whose first field is this field. */
      index?: string;
      /**
       * For `restrict` under a cascade: allow a big delete to stop part-way
       * (the job goes `blocked`) when it reaches a row this rule protects.
       */
      allowPartialBlock?: boolean;
    };

type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never;

/** The table a field's `v.id` points at, if it's a single, non-system table. */
type IdTarget<V> =
  NonNullable<V> extends GenericId<infer N>
    ? IsUnion<N> extends true
      ? never
      : N extends `_${string}`
        ? never
        : N
    : never;

type IdFields<Doc> = {
  [K in keyof Doc]-?: K extends "_id"
    ? never
    : [IdTarget<Doc[K]>] extends [never]
      ? never
      : K;
}[keyof Doc];

type Nullable<V> = null extends V ? true : undefined extends V ? true : false;

type TablesWithIds<DM extends GenericDataModel> = {
  [T in TableNamesInDataModel<DM>]: [IdFields<DocumentByName<DM, T>>] extends [never]
    ? never
    : T;
}[TableNamesInDataModel<DM>];

/**
 * One rule for every `v.id` field in the schema. Leaving one out is a type
 * error, so a port can't forget an ON DELETE. `setNull` is only allowed on
 * fields that can be null or missing.
 */
export type CascadeRules<DM extends GenericDataModel> = {
  [T in TablesWithIds<DM>]: {
    [F in IdFields<DocumentByName<DM, T>>]: Nullable<
      DocumentByName<DM, T>[F]
    > extends true
      ? RuleSpec
      : RuleSpec<Exclude<OnDelete, "setNull">>;
  };
};

export type DataModelOf<S> =
  S extends SchemaDefinition<GenericSchema, boolean>
    ? DataModelFromSchemaDefinition<S>
    : never;

/** A resolved relation: rows of `child` point at `parent` through `field`. */
export type Relation = {
  child: string;
  field: string;
  parent: string;
  action: Exclude<OnDelete, "noAction">;
  index: string;
  /** How setNull clears the field: write null, or remove it. */
  clear: "null" | "unset" | null;
};

export type Plan = {
  /** Relations pointing at each parent table: restrict first, then setNull, then cascade. */
  into: Map<string, Relation[]>;
  /** Max number of incoming relations on any single table, for sizing range budgets. */
  maxRelations: number;
};

type FieldInfo =
  | { kind: "id"; table: string; clear: "null" | "unset" | null }
  | { kind: "unsupported"; why: string }
  | null;

function flattenUnion(members: any[]): any[] {
  const out: any[] = [];
  for (const m of members) {
    if (m.kind === "union") out.push(...flattenUnion(m.members));
    else out.push(m);
  }
  return out;
}

function fieldInfo(validator: any): FieldInfo {
  const optional = validator.isOptional === "optional";
  if (validator.kind === "id") {
    return { kind: "id", table: validator.tableName, clear: optional ? "unset" : null };
  }
  if (validator.kind === "union") {
    const members = flattenUnion(validator.members);
    const ids = members.filter((m) => m.kind === "id");
    if (ids.length === 0) return null;
    const tables = new Set(ids.map((m) => m.tableName));
    const others = members.filter((m) => m.kind !== "id");
    if (tables.size > 1 || others.some((m) => m.kind !== "null")) {
      return { kind: "unsupported", why: "it's a union of different types" };
    }
    const hasNull = others.length > 0;
    return {
      kind: "id",
      table: ids[0].tableName,
      clear: hasNull ? "null" : optional ? "unset" : null,
    };
  }
  if (validator.kind === "array" && validator.element.kind === "id") {
    return {
      kind: "unsupported",
      why: "it's an array of ids, and Convex can't index arrays. Use a join table with one v.id field per side instead",
    };
  }
  return null;
}

const ORDER = { restrict: 0, setNull: 1, cascade: 2 } as const;

/**
 * Checks the rules against the schema and works out which index finds each
 * relation's children. Throws when the module loads, with how to fix it.
 */
export function resolvePlan(
  schema: SchemaDefinition<GenericSchema, boolean>,
  rules: Record<string, Record<string, RuleSpec>>,
): Plan {
  const into = new Map<string, Relation[]>();
  const relations: (Relation & { allowPartialBlock: boolean })[] = [];
  const problems: string[] = [];

  for (const [table, def] of Object.entries(schema.tables) as [string, any][]) {
    const fields: Record<string, any> =
      def.validator.kind === "object" ? def.validator.fields : {};
    const tableRules = (Object.hasOwn(rules, table) ? rules[table] : undefined) ?? {};
    for (const [field, validator] of Object.entries(fields)) {
      const info = fieldInfo(validator);
      const spec = Object.hasOwn(tableRules, field) ? tableRules[field] : undefined;
      if (info === null || (info.kind === "id" && info.table.startsWith("_"))) {
        if (spec !== undefined) {
          problems.push(`${table}.${field} isn't a v.id field of an app table, so remove its rule.`);
        }
        continue;
      }
      if (info.kind === "unsupported") {
        if (spec !== undefined) {
          problems.push(`${table}.${field} can't have an ON DELETE rule: ${info.why}.`);
        }
        continue;
      }
      if (!Object.hasOwn(schema.tables, info.table)) {
        problems.push(
          `${table}.${field} references v.id("${info.table}"), but "${info.table}" isn't a table in the schema.`,
        );
        continue;
      }
      if (spec === undefined) {
        problems.push(
          `${table}.${field} (v.id("${info.table}")) has no ON DELETE rule. Add ${table}: { ${field}: "cascade" | "setNull" | "restrict" | "noAction" } to defineCascade.`,
        );
        continue;
      }
      const s: { action: unknown; index?: string; allowPartialBlock?: unknown } =
        typeof spec === "string"
          ? { action: spec }
          : spec && typeof spec === "object"
            ? spec
            : { action: spec };
      if (s.action === "noAction") continue;
      if (typeof s.action !== "string" || !Object.hasOwn(ORDER, s.action)) {
        problems.push(
          `${table}.${field} has unknown ON DELETE action "${String(s.action)}". Use "cascade", "setNull", "restrict", or "noAction".`,
        );
        continue;
      }
      const action = s.action as Exclude<OnDelete, "noAction">;
      if (action === "setNull" && info.clear === null) {
        problems.push(
          `${table}.${field} uses setNull, but the field can't be null or missing. Make it v.optional(v.id("${info.table}")) or v.union(v.id("${info.table}"), v.null()), or pick another action.`,
        );
        continue;
      }
      const indexes: { indexDescriptor: string; fields: string[] }[] =
        def[" indexes"]?.() ?? [];
      let index: string | undefined;
      if (s.index) {
        const found = indexes.find((i) => i.indexDescriptor === s.index);
        if (!found || found.fields[0] !== field) {
          problems.push(
            `${table}.${field} names index "${s.index}", but ${table} has no index of that name starting with "${field}".`,
          );
          continue;
        }
        index = s.index;
      } else {
        index = indexes
          .filter((i) => i.fields[0] === field)
          .sort((a, b) => a.fields.length - b.fields.length)[0]?.indexDescriptor;
      }
      if (!index) {
        problems.push(
          `${table}.${field} needs an index starting with "${field}" so its rows can be found when a ${info.table} row is deleted. Add .index("by_${field}", ["${field}"]) to the ${table} table.`,
        );
        continue;
      }
      relations.push({
        child: table,
        field,
        parent: info.table,
        action,
        index,
        clear: info.clear,
        allowPartialBlock: s.allowPartialBlock === true,
      });
    }
    for (const field of Object.keys(tableRules)) {
      if (!Object.hasOwn(fields, field)) {
        problems.push(`${table}.${field} has a rule but isn't a field of ${table}.`);
      }
    }
  }
  for (const table of Object.keys(rules)) {
    if (!Object.hasOwn(schema.tables, table)) {
      problems.push(`"${table}" has rules but isn't a table in the schema.`);
    }
  }

  // A restrict on a table that a cascade can reach means a big delete could
  // stop half-way. Make that a deliberate choice.
  const cascadeChildren = new Set(
    relations.filter((r) => r.action === "cascade").map((r) => r.child),
  );
  for (const r of relations) {
    if (r.action === "restrict" && cascadeChildren.has(r.parent) && !r.allowPartialBlock) {
      problems.push(
        `${r.child}.${r.field} restricts deleting ${r.parent}, but ${r.parent} rows are also deleted by a cascade. A big cascade that reaches a protected ${r.parent} row would stop part-way. Use { action: "restrict", allowPartialBlock: true } if that's what you want, or "cascade" / "setNull" instead.`,
      );
    }
  }

  if (problems.length) {
    throw new Error(`defineCascade: fix these and try again:\n- ${problems.join("\n- ")}`);
  }
  for (const r of relations) {
    const { allowPartialBlock: _, ...rel } = r;
    const list = into.get(r.parent) ?? [];
    list.push(rel);
    into.set(r.parent, list);
  }
  let maxRelations = 0;
  for (const list of into.values()) {
    list.sort((a, b) => ORDER[a.action] - ORDER[b.action]);
    maxRelations = Math.max(maxRelations, list.length);
  }
  return { into, maxRelations };
}
