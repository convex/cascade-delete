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

type IsAny<T> = 0 extends 1 & T ? true : false;

type Flatten<T> = { [K in keyof T]: T[K] };

/**
 * What a value of this type can hold, at any depth: `"id"` for an app
 * table's id, and `"any"` for `any` (from `v.any()`), which hides whatever is
 * written beside it or stored in it.
 */
type Held<V> =
  IsAny<V> extends true
    ? "any"
    : V extends GenericId<infer N>
      ? N extends `_${string}`
        ? never
        : "id"
      : V extends ArrayBuffer
        ? never
        : V extends ReadonlyArray<infer E>
          ? Held<E>
          : V extends object
            ? Held<keyof V> | { [K in keyof V]-?: Held<V[K]> }[keyof V]
            : never;

/**
 * The rule a field is owed: `"one"` table's id (alone or with null) takes any
 * action, and ids held any `"other"` way take only `"noAction"`.
 * `resolvePlan` decides the same. Where no id is in sight but an `any` is,
 * the id may be `"hidden"`: a `v.id` written beside a `v.any()` is an id to
 * `resolvePlan` and `any` to TypeScript, so the type takes a `"noAction"`
 * there without asking for it. Anything else takes `"none"`.
 */
type RuleKind<V> = "id" extends Held<V>
  ? [Exclude<V, null | undefined>] extends [GenericId<infer N>]
    ? IsUnion<N> extends true
      ? "other"
      : "one"
    : "other"
  : "any" extends Held<V>
    ? "hidden"
    : "none";

/** A table's field names. A table defined as a union of objects has the fields of every member. */
type FieldsOf<Doc> = Doc extends unknown ? Exclude<keyof Doc, "_id" | "_creationTime"> : never;

/** What a field can hold: across the members of a union table, everything any of them lets it hold. */
type ValueOf<Doc, F> = Doc extends unknown ? (F extends keyof Doc ? Doc[F] : never) : never;

/** `true` for each union-table member whose id field can't take `X` (null, or missing). */
type Refuses<Doc, F, X> = Doc extends unknown
  ? F extends keyof Doc
    ? "id" extends Held<Doc[F]>
      ? X extends Doc[F]
        ? never
        : true
      : never
    : never
  : never;

/** setNull clears every row one way: null where every member takes null, else missing where every member is optional. */
type CanClear<Doc, F> = [Refuses<Doc, F, null>] extends [never]
  ? true
  : [Refuses<Doc, F, undefined>] extends [never]
    ? true
    : false;

type FieldRules<Doc> = {
  [F in FieldsOf<Doc> as RuleKind<ValueOf<Doc, F>> extends "one" | "other"
    ? F
    : never]: RuleKind<ValueOf<Doc, F>> extends "other"
    ? RuleSpec<"noAction">
    : CanClear<Doc, F> extends true
      ? RuleSpec
      : RuleSpec<Exclude<OnDelete, "setNull">>;
} & {
  [F in FieldsOf<Doc> as RuleKind<ValueOf<Doc, F>> extends "hidden" ? F : never]?: RuleSpec<"noAction">;
};

/** `true` for each key that isn't a name: `string`, or an id. */
type IsNameless<K> = K extends PropertyKey
  ? Record<never, never> extends Record<K, unknown>
    ? true
    : never
  : never;

/**
 * `true` when some of a table's rows have no named fields: a member of it is
 * a `v.record` or a `v.any()`, with a key that isn't a name. Each key is
 * judged alone, so a literal in a record's key hides none of the others. A
 * record whose keys are all literals is an object to TypeScript, and can't be
 * told from one here (Convex refuses to deploy it, like every record table).
 */
type HasFieldlessRows<Doc> = Doc extends unknown ? IsNameless<FieldsOf<Doc>> : never;

/** What a table's rows can hold, in their keys or under them. */
type HeldByRows<Doc> = Doc extends unknown
  ? Held<FieldsOf<Doc>> | Held<Doc[FieldsOf<Doc>]>
  : never;

/**
 * What `resolvePlan` says of a table that holds ids in rows with no named
 * fields, as a type no rules satisfy.
 */
type FieldlessRowsHoldIds = {
  "this table holds ids, but it has rows with no named fields (v.record rows), so there's no field to put an ON DELETE rule on: define it with defineTable({ ... }) or a v.union of v.object(...)s": never;
};

type TableRules<Doc> = true extends HasFieldlessRows<Doc>
  ? "id" extends HeldByRows<Doc>
    ? FieldlessRowsHoldIds
    : Record<never, never>
  : Flatten<FieldRules<Doc>>;

type RulesOf<DM extends GenericDataModel, T extends TableNamesInDataModel<DM>> = TableRules<
  DocumentByName<DM, T>
>;

/**
 * One rule for every field that holds an app table's id. Leaving one out is a
 * type error, so a port can't forget an ON DELETE. `setNull` is only allowed
 * on fields that can be null or missing. A field that holds ids the component
 * can't find by index (an array of ids, a union of different tables or types,
 * ids nested in an object or record) only takes `"noAction"`.
 *
 * A `v.id` beside a `v.any()` only takes `"noAction"` too, but TypeScript
 * sees `any` there and can't ask for it: the startup error does. So a field
 * typed `any` (or holding one) takes an optional `"noAction"`. The startup
 * check takes it too, whether or not a `v.id` is written beside the
 * `v.any()`: the field may hold ids, and `"noAction"` says nothing is done
 * about them.
 */
export type CascadeRules<DM extends GenericDataModel> = Flatten<
  {
    [T in TableNamesInDataModel<DM> as Record<never, never> extends RulesOf<DM, T>
      ? never
      : T]: RulesOf<DM, T>;
  } & {
    [T in TableNamesInDataModel<DM> as Record<never, never> extends RulesOf<DM, T>
      ? [keyof RulesOf<DM, T>] extends [never]
        ? never
        : T
      : never]?: RulesOf<DM, T>;
  }
>;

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
  /** `tables` are the app tables whose ids it holds: with none, the rule isn't owed. */
  | { kind: "noActionOnly"; tables: string[]; why: string }
  | null;

function flattenUnion(members: any[]): any[] {
  const out: any[] = [];
  for (const m of members) {
    if (m.kind === "union") out.push(...flattenUnion(m.members));
    else out.push(m);
  }
  return out;
}

const isAppTable = (table: string) => !table.startsWith("_");

/** A validator and every validator written inside it, at any depth. */
function listValidators(validator: any): any[] {
  const inside: any[] =
    validator.kind === "union"
      ? validator.members
      : validator.kind === "array"
        ? [validator.element]
        : validator.kind === "record"
          ? [validator.key, validator.value]
          : validator.kind === "object"
            ? Object.values(validator.fields)
            : [];
  return [validator, ...inside.flatMap(listValidators)];
}

/**
 * The tables of every `v.id` written in a validator, at any depth. A `v.any()`
 * says nothing of what it holds, but hides nothing written beside it.
 */
const listHeldTables = (validator: any): string[] =>
  listValidators(validator)
    .filter((inner) => inner.kind === "id")
    .map((inner) => inner.tableName);

const holdsAppId = (validator: any) => listHeldTables(validator).some(isAppTable);

/** `true` when a `v.any()` is written in a validator, at any depth: it may hold ids nothing can see. */
const holdsAny = (validator: any) => listValidators(validator).some((inner) => inner.kind === "any");

/**
 * The rule one field is owed, from its validator in each member of its table
 * that has it (one for `defineTable({...})`, several for a union of objects).
 */
function fieldInfo(validators: any[]): FieldInfo {
  const members = validators.map((validator) => ({
    validator,
    parts: flattenUnion([validator]),
  }));
  const parts = members.flatMap((m) => m.parts);
  const tables = [...new Set(parts.flatMap(listHeldTables))];
  if (!tables.some(isAppTable)) {
    // No id of an app table in sight. A `v.any()` may hold one all the same:
    // a "noAction" may be said of it, and none is owed.
    return validators.some(holdsAny)
      ? {
          kind: "noActionOnly",
          tables: [],
          why: "it takes v.any(), which can hold ids where no index can find them",
        }
      : null;
  }
  if (tables.length === 1 && parts.every((p) => p.kind === "id" || p.kind === "null")) {
    const holders = members.filter((m) => m.parts.some((p) => p.kind === "id"));
    return {
      kind: "id",
      table: tables[0],
      clear: holders.every((m) => m.parts.some((p) => p.kind === "null"))
        ? "null"
        : holders.every((m) => m.validator.isOptional === "optional")
          ? "unset"
          : null,
    };
  }
  const holders = validators.filter(holdsAppId);
  return {
    kind: "noActionOnly",
    tables: tables.filter(isAppTable),
    why: holders.every((h) => h.kind === "array" && h.element.kind === "id")
      ? "it's an array of ids, and Convex can't index arrays"
      : holders.some((h) => flattenUnion([h]).some((p) => p.kind !== "id" && holdsAppId(p)))
        ? "its ids are nested inside an object, array or record, where no index can find them"
        : parts.some((p) => p.kind === "any")
          ? "it also takes v.any(), which can hold ids where no index can find them"
          : "it's a union of different types, so no single table's delete owns it",
  };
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
    // A table's rows are one object, or a union of objects: a field's
    // validators are the ones each member gives it. Rows with no named fields
    // (`v.record`, `v.any()`) have nothing to hang a rule on, so no `v.id`
    // can be written in a table that has them. A table that is `v.any()` and
    // nothing else has none written in it.
    const members = flattenUnion([def.validator]);
    const fields = new Map<string, any[]>();
    if (members.every((m) => m.kind === "object")) {
      for (const member of members) {
        for (const [field, validator] of Object.entries(member.fields)) {
          fields.set(field, [...(fields.get(field) ?? []), validator]);
        }
      }
    } else if (holdsAppId(def.validator)) {
      problems.push(
        `"${table}" holds ids, but it has rows with no named fields (v.record or v.any() rows), so there's no field to put an ON DELETE rule on. Define it with defineTable({ ... }) or a v.union of v.object(...)s.`,
      );
    }
    const tableRules = (Object.hasOwn(rules, table) ? rules[table] : undefined) ?? {};
    for (const [field, validators] of fields) {
      const info = fieldInfo(validators);
      const spec = Object.hasOwn(tableRules, field) ? tableRules[field] : undefined;
      if (info === null) {
        if (spec !== undefined) {
          problems.push(`${table}.${field} isn't a v.id field of an app table, so remove its rule.`);
        }
        continue;
      }
      const targets = info.kind === "id" ? [info.table] : info.tables;
      const missing = targets.find((target) => !Object.hasOwn(schema.tables, target));
      if (missing !== undefined) {
        problems.push(
          `${table}.${field} references v.id("${missing}"), but "${missing}" isn't a table in the schema.`,
        );
        continue;
      }
      const s: { action: unknown; index?: string; allowPartialBlock?: unknown } =
        typeof spec === "string"
          ? { action: spec }
          : spec && typeof spec === "object"
            ? spec
            : { action: spec };
      if (info.kind === "noActionOnly") {
        if (spec === undefined && info.tables.length > 0) {
          const ids = info.tables.map((t) => `"${t}"`).join(" and ");
          problems.push(
            `${table}.${field} holds ${ids} ids but has no ON DELETE rule, and the only rule it can have is "noAction": ${info.why}, so nothing can find or clear those ids when their row is deleted. Add ${table}: { ${field}: "noAction" } to defineCascade to say you'll clean them up yourself, or use a join table with one v.id field per side.`,
          );
        } else if (spec !== undefined && s.action !== "noAction") {
          problems.push(
            `${table}.${field} can only be "noAction": ${info.why}. Use a join table with one v.id field per side to cascade, setNull or restrict instead.`,
          );
        }
        continue;
      }
      if (spec === undefined) {
        problems.push(
          `${table}.${field} (v.id("${info.table}")) has no ON DELETE rule. Add ${table}: { ${field}: "cascade" | "setNull" | "restrict" | "noAction" } to defineCascade.`,
        );
        continue;
      }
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
          `${table}.${field} uses setNull, but the field can't be null or missing${members.length > 1 ? " the same way in every member of the union that has it" : ""}. Make it v.optional(v.id("${info.table}")) or v.union(v.id("${info.table}"), v.null()), or pick another action.`,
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
      if (!fields.has(field)) {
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
