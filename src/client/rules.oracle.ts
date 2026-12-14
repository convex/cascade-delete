/**
 * This oracle owns `resolvePlan`'s promise that no id in the schema is left
 * without a deliberate ON DELETE rule, and that each rule it accepts resolves
 * to a relation the delete can follow, checked on the returned `Plan` or the
 * thrown validation error. It owns `src/client/rules.ts`.
 *
 * ```ts
 * resolvePlan(schema, { notes: { userId: "cascade" } })
 * // → into["users"] = [{ child: "notes", field: "userId", action: "cascade", index: "by_userId", clear: null }]
 * resolvePlan(schema, {})
 * // → throws: notes.userId has no ON DELETE rule
 * resolvePlan(schemaWithTagIds, { notes: { userId: "cascade" } })
 * // → throws: notes.tagIds (v.array(v.id("tags"))) has no rule, and only "noAction" is possible
 * resolvePlan(schemaWithUnionTable, { events: { userId: "cascade" } })
 * // → the same relation when `events` is defineTable(v.union(v.object(...), v.object(...)))
 * resolvePlan(schemaWithIdOrAny, {})
 * // → throws: notes.ref (v.union(v.id("users"), v.any())) has no rule, and only "noAction" is possible
 * resolvePlan(schemaWithAny, { notes: { meta: "noAction" } })
 * // → loads, the same plan as with no rule: meta is v.any(), so "noAction" may be said and isn't owed
 * resolvePlan(schemaWithAny, { notes: { meta: "cascade" } })
 * // → throws: notes.meta can only be "noAction"
 * resolvePlan(schema, { notes: { authorId: "setNull" } })
 * // → clear: "unset" for v.optional(v.id), clear: "null" for v.union(v.id, v.null())
 * resolvePlan(schema, { payouts: { userId: "restrict" } })
 * // → throws unless allowPartialBlock: true when users is also a cascade child
 * ```
 *
 * Which fields hold an id? `userId: v.id("users")` plainly does. So does
 * `tagIds: v.array(v.id("tags"))`, `owner: v.union(v.id("users"), v.id("teams"))`
 * and `meta: v.object({ editorId: v.id("users") })`, and so does `userId` when
 * the table is `defineTable(v.union(v.object({ userId: v.id("users") }), ...))`.
 * So does `ref: v.union(v.id("users"), v.any())`, although TypeScript sees
 * only `any` there. A check that looks only at the top-level `v.id` fields of
 * object tables, or that stops looking where it meets a `v.any()`, lets
 * those load without a rule, and their ids dangle after a delete.
 *
 * Five parts govern every plan. **What a field holds**: across the members of
 * its table (one for an object table, several for a union of objects), the
 * ids it holds itself, the ids nested in arrays, objects and records, whether
 * it takes `null` or may be missing, and whether it also takes `v.any()`.
 * **The rule it is owed**: any action for one table's id, only `"noAction"`
 * for ids the component cannot find by index, none where no `v.id` of an app
 * table is written. **The rule it may have**: where none is owed, a
 * `"noAction"` and nothing else if a `v.any()` is written in the field, and
 * no rule at all otherwise. **Index resolution**: an explicit prefix index, or the shortest
 * one. **Graph checks**: `restrict` under `cascade`, the `restrict → setNull
 * → cascade` order, and `maxRelations`.
 *
 * For every schema and rules object, `resolvePlan` accepts iff every field
 * that can hold an app-table id has a rule and no held id points at a table
 * missing from the schema: one table's `v.id` (alone, optional, or with null)
 * takes `"cascade" | "setNull" | "restrict" | "noAction"`; ids held any other
 * way, a `v.id` beside a `v.any()` included, take only `"noAction"`, and the
 * missing-rule and wrong-action errors say
 * why and point to a join table; a union table's field is the union of what
 * its members let it hold; a table with rows that have no named fields
 * (`v.record` rows, or `v.any()` rows beside object rows) is rejected when it
 * holds an app-table id; a field where no `v.id` of an app table is written
 * owes no rule, takes a `"noAction"` and no other action if a `v.any()` is
 * written in it at any depth (the same plan as with no rule), and takes no
 * rule at all otherwise; and rules name only
 * tables and fields that exist (README.md "Declare the rules";
 * Decision by Mike Cann, GitHub mikecann, 2026-12-08: reject unknown action
 * strings and missing `v.id` target tables; Decisions by Mike Cann, GitHub
 * mikecann, 2026-12-10: no id-bearing field is silently ignored, ids the
 * component cannot act on must be declared `"noAction"`, union tables are
 * supported with the same validation, and the rule type and the runtime agree
 * for every field kind; Decision made for Mike Cann, GitHub mikecann, by his
 * agent, 2026-12-11; he delegated these calls and they are listed in PR #5: a
 * `v.id` written beside a `v.any()` is not left without a rule, and a field
 * that takes a `v.any()` accepts an optional `"noAction"`, so the rule type
 * and the runtime agree there too). For every `"setNull"` rule, the field must accept
 * `null` (`clear: "null"`) or be optional (`clear: "unset"`), in every member
 * that holds the id; otherwise `resolvePlan` throws (README.md "Declare the rules"). For
 * every active rule, an explicit `index` must exist on the child table and
 * start with the field, otherwise the shortest index starting with the field
 * is selected, and a missing index throws. In every valid plan, `"noAction"`
 * is omitted from `into`, each parent's incoming relations are ordered
 * `restrict → setNull → cascade`, `maxRelations` is the largest incoming
 * count, and a `restrict` on a table that is also a `cascade` child throws
 * unless `allowPartialBlock: true` (DESIGN.md "Checks when the module loads").
 *
 * The model reads each field kind as what its validator lets the field hold,
 * merges the members of a union table, and derives the owed rule, the errors,
 * the index, the order and `maxRelations` from that, without importing
 * `src/client/rules.ts`. The driver builds real Convex `defineSchema` /
 * `defineTable` objects, calls `resolvePlan`, and records the plan or the
 * error message; the check compares validity, the plan, and the fragments
 * each error owes its reader.
 *
 * Limits: ids stored in a `v.any()` with no `v.id` written beside it (a
 * field, or a whole table) are owed no rule and get no error: nothing says
 * they are there, and a `"noAction"` on such a field changes nothing. A table
 * that is `v.any()` and nothing else has no fields, so it takes no rules at
 * all. Extra properties on a `"noAction"` spec are
 * not checked. For union tables the `setNull` rule is sufficient rather than
 * necessary. Whether the `CascadeRules` type demands exactly what
 * `resolvePlan` accepts is judged by `src/client/rules.test.ts`.
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { resolvePlan, type Plan } from "./rules.js";

// ---------------------------------------------------------------------------
// Declarative schema + rules grammar (primitive records for clean shrinking)
// ---------------------------------------------------------------------------

type FieldKind =
  | "string"
  | "id"
  | "optId"
  | "nullId"
  | "optNullId"
  | "nestedNullId"
  | "dupIdUnion"
  | "optDupIdUnion"
  | "multiTableUnion"
  | "mixedUnion"
  | "idArray"
  | "stringArray"
  | "systemId"
  | "nullSystemId"
  | "stringUnion"
  | "any"
  | "idOrAny"
  | "idOrSystemId"
  | "nestedObjectId"
  | "objectWithAnyAndId"
  | "recordOfIds"
  | "recordKeyedById"
  | "arrayOfIdOrAny"
  | "systemIdArray"
  | "anyArray"
  | "objectWithAny"
  | "recordOfAny"
  | "systemIdOrAny";

type FieldDef = {
  name: string;
  kind: FieldKind;
  target: number; // 0..2 => t0..t2, 3 => "ghost", 4 => "toString" (missing from schema)
};

type IndexDef = {
  name: string;
  firstField: string;
  extraFields: number; // 0..2 extra fields after firstField
};

type TableDef = {
  name: string;
  fields: ReadonlyArray<FieldDef>;
  indexes: ReadonlyArray<IndexDef>;
};

type RuleActionInput =
  | "cascade"
  | "setNull"
  | "restrict"
  | "noAction"
  | "drop"
  | "toString"
  | "arrayRestrict"
  | "nullSpec";

type RuleEntry = {
  table: string;
  field: string;
  action: RuleActionInput;
  asObject: boolean;
  explicitIndex: string; // "" => omit
  allowPartialBlock: boolean | "false";
};

/**
 * How member B of a union table differs from member A for one field. A field
 * with no entry is the same in both. `kind` and `target` are the field's
 * validator in member B.
 */
type MemberBField = {
  field: string;
  inA: boolean;
  inB: boolean;
  kind: FieldKind;
  target: number;
};

/** A second table (when there is one) defined with something other than objects. */
type OddTable =
  | "none"
  | "any"
  | "unionWithAny"
  | "recordOfIds"
  | "recordOfStrings"
  /** `v.union(v.object(fields), v.record(v.string(), v.string()))`: some rows have no named fields. */
  | "unionWithRecord";

type RulesHistory = {
  tables: ReadonlyArray<TableDef>;
  rules: ReadonlyArray<RuleEntry>;
  /** The first table is `defineTable(v.union(v.object(A), v.object(B)))`. */
  useUnionTable: boolean;
  memberB: ReadonlyArray<MemberBField>;
  oddTable: OddTable;
  inheritedRuleTable: boolean;
};

const TABLE_NAMES = ["t0", "t1", "t2"] as const;
const FIELD_NAMES = ["f0", "f1", "f2"] as const;
const TARGET_NAMES = ["t0", "t1", "t2", "ghost", "toString"] as const;

const fieldKindArb = fc.constantFrom<FieldKind>(
  "string",
  "id",
  "optId",
  "nullId",
  "optNullId",
  "nestedNullId",
  "dupIdUnion",
  "optDupIdUnion",
  "multiTableUnion",
  "mixedUnion",
  "idArray",
  "stringArray",
  "systemId",
  "nullSystemId",
  "stringUnion",
  "any",
  "idOrAny",
  "idOrSystemId",
  "nestedObjectId",
  "objectWithAnyAndId",
  "recordOfIds",
  "recordKeyedById",
  "arrayOfIdOrAny",
  "systemIdArray",
  "anyArray",
  "objectWithAny",
  "recordOfAny",
  "systemIdOrAny",
);

const fieldDefArb: fc.Arbitrary<FieldDef> = fc.record({
  name: fc.constantFrom<string>("f0", "f1", "f2"),
  kind: fieldKindArb,
  target: fc.integer({ min: 0, max: 4 }),
});

const memberBFieldArb: fc.Arbitrary<MemberBField> = fc.record({
  field: fc.constantFrom<string>("f0", "f1", "f2"),
  inA: fc.boolean(),
  inB: fc.boolean(),
  kind: fieldKindArb,
  target: fc.integer({ min: 0, max: 4 }),
});

const indexDefArb: fc.Arbitrary<IndexDef> = fc.record({
  name: fc.constantFrom<string>("idx_a", "idx_b", "idx_c"),
  firstField: fc.constantFrom<string>("f0", "f1", "f2"),
  extraFields: fc.integer({ min: 0, max: 2 }),
});

const tableDefArb: fc.Arbitrary<TableDef> = fc.record({
  name: fc.constantFrom<string>("t0", "t1", "t2"),
  fields: fc.array(fieldDefArb, { minLength: 0, maxLength: 3 }),
  indexes: fc.array(indexDefArb, { minLength: 0, maxLength: 3 }),
});

const ruleEntryArb: fc.Arbitrary<RuleEntry> = fc.record({
  table: fc.constantFrom<string>("t0", "t1", "t2", "unknownTable", "toString"),
  field: fc.constantFrom<string>("f0", "f1", "f2", "unknownField", "constructor"),
  action: fc.constantFrom<RuleActionInput>(
    "cascade",
    "setNull",
    "restrict",
    "noAction",
    "drop",
    "toString",
    "arrayRestrict",
    "nullSpec",
  ),
  asObject: fc.boolean(),
  explicitIndex: fc.constantFrom<string>("", "idx_a", "idx_b", "idx_c", "idx_missing"),
  allowPartialBlock: fc.constantFrom<boolean | "false">(false, true, "false"),
});

const rulesHistoryArb: fc.Arbitrary<RulesHistory> = fc.record({
  tables: fc.array(tableDefArb, { minLength: 1, maxLength: 3 }),
  rules: fc.array(ruleEntryArb, { minLength: 0, maxLength: 6 }),
  useUnionTable: fc.boolean(),
  memberB: fc.array(memberBFieldArb, { minLength: 0, maxLength: 2 }),
  oddTable: fc.constantFrom<OddTable>(
    "none",
    "any",
    "unionWithAny",
    "recordOfIds",
    "recordOfStrings",
    "unionWithRecord",
  ),
  inheritedRuleTable: fc.boolean(),
});

// ---------------------------------------------------------------------------
// Resolved normalized spec (deduplicates table/field/index/rule names cleanly)
// ---------------------------------------------------------------------------

type NormField = {
  name: string;
  kind: FieldKind;
  target: string;
};

type NormIndex = {
  name: string;
  fields: string[];
};

type NormTable = {
  name: string;
  /**
   * The table's object validators: one for `defineTable({...})`, two for a
   * union of objects, none when `odd` says the table isn't made of objects.
   */
  members: NormField[][];
  odd: OddTable;
  indexes: NormIndex[];
};

type NormRuleSpec =
  | string
  | null
  | {
      action: unknown;
      index?: string;
      allowPartialBlock?: unknown;
    };

type ResolvedRulesPlan = {
  tables: NormTable[];
  rulesObj: Record<string, Record<string, NormRuleSpec>>;
  inheritedRuleTable: boolean;
};

function resolveHistory(h: RulesHistory): ResolvedRulesPlan {
  const seenTables = new Set<string>();
  const tables: NormTable[] = [];

  for (let ti = 0; ti < h.tables.length; ti++) {
    const t = h.tables[ti];
    if (seenTables.has(t.name)) continue;
    seenTables.add(t.name);

    const seenFields = new Set<string>();
    const fields: NormField[] = [];
    for (const f of t.fields) {
      if (seenFields.has(f.name)) continue;
      seenFields.add(f.name);
      fields.push({
        name: f.name,
        kind: f.kind,
        target: TARGET_NAMES[f.target] ?? "t0",
      });
    }

    const seenIndexes = new Set<string>();
    const indexes: NormIndex[] = [];
    for (const idx of t.indexes) {
      if (seenIndexes.has(idx.name)) continue;
      seenIndexes.add(idx.name);
      const cols = [idx.firstField];
      for (let e = 0; e < idx.extraFields; e++) {
        cols.push(`extra_${e}`);
      }
      indexes.push({ name: idx.name, fields: cols });
    }

    const members: NormField[][] = [fields];
    if (h.useUnionTable && ti === 0) {
      // Member B starts as a copy of A; each entry (the first per field wins)
      // removes the field from A, from B, or gives B another validator.
      const memberA: NormField[] = [];
      const memberB: NormField[] = [];
      const firstEntry = (name: string) => h.memberB.find((o) => o.field === name);
      for (const f of fields) {
        const o = firstEntry(f.name);
        if (!o || o.inA) memberA.push(f);
        if (!o) memberB.push(f);
        else if (o.inB) memberB.push({ name: f.name, kind: o.kind, target: TARGET_NAMES[o.target] ?? "t0" });
      }
      for (const o of h.memberB) {
        if (o.inB && firstEntry(o.field) === o && !seenFields.has(o.field)) {
          memberB.push({ name: o.field, kind: o.kind, target: TARGET_NAMES[o.target] ?? "t0" });
        }
      }
      members.splice(0, 1, memberA, memberB);
    }
    tables.push({ name: t.name, members, odd: "none", indexes });
  }

  // Ensure at least one table exists in the schema.
  if (tables.length === 0) {
    tables.push({ name: TABLE_NAMES[0], members: [[]], odd: "none", indexes: [] });
  }
  // The odd table, when asked for, replaces the second table's validator.
  if (h.oddTable !== "none" && tables.length > 1) {
    tables[1] = { ...tables[1], members: tables[1].members.slice(0, 1), odd: h.oddTable };
  }

  const rulesObj: Record<string, Record<string, NormRuleSpec>> = {};
  for (const r of h.rules) {
    if (!Object.hasOwn(rulesObj, r.table)) rulesObj[r.table] = {};
    if (Object.hasOwn(rulesObj[r.table], r.field)) continue;
    if (r.action === "nullSpec") {
      rulesObj[r.table][r.field] = null;
      continue;
    }
    const actionVal: unknown = r.action === "arrayRestrict" ? ["restrict"] : r.action;
    if (
      r.asObject ||
      r.explicitIndex !== "" ||
      r.allowPartialBlock !== false ||
      typeof actionVal !== "string"
    ) {
      const spec: { action: unknown; index?: string; allowPartialBlock?: unknown } = {
        action: actionVal,
      };
      if (r.explicitIndex !== "") spec.index = r.explicitIndex;
      if (r.allowPartialBlock !== false) spec.allowPartialBlock = r.allowPartialBlock;
      rulesObj[r.table][r.field] = spec;
    } else {
      rulesObj[r.table][r.field] = actionVal;
    }
  }

  return { tables, rulesObj, inheritedRuleTable: Boolean(h.inheritedRuleTable) };
}

// ---------------------------------------------------------------------------
// Independent pure model (computes expected validity, relations, order,
// maxRelations without importing `src/client/rules.ts`).
// ---------------------------------------------------------------------------

type ExpectedRelation = {
  child: string;
  field: string;
  parent: string;
  action: "restrict" | "setNull" | "cascade";
  index: string;
  clear: "null" | "unset" | null;
};

type ExpectedProblem = {
  kind: string;
  fragments: string[];
  /** What the problem's own line of the error says, and doesn't. */
  line?: { anchor: string; has: string[]; lacks: string[] };
};

type ExpectedPlanResult =
  | {
      ok: true;
      into: Record<string, ExpectedRelation[]>;
      maxRelations: number;
    }
  | {
      ok: false;
      reasons: string[];
      problems: ExpectedProblem[];
    };

const VALID_ACTIONS = new Set(["cascade", "setNull", "restrict", "noAction"]);
const ACTION_RANK: Record<string, number> = { restrict: 0, setNull: 1, cascade: 2 };

/**
 * What a validator says a field can hold, as far as ids go. This is the
 * model's own reading of each `FieldKind`, written from the schema the kind
 * stands for, not from how `resolvePlan` walks validators.
 */
type Holds = {
  /** Takes `v.any()`, alone or in a union. TypeScript then sees only `any`, but a `v.id` written beside it is still an id the field holds. */
  any: boolean;
  /** A `v.any()` is written inside an array, object or record of the field. */
  anyInside: boolean;
  /** Tables of the ids the field holds itself (alone or in a union). */
  ids: string[];
  /** Tables of ids held inside an array, object or record. */
  nested: string[];
  /** The whole field is an array of ids. */
  arrayOfIds: boolean;
  /** Accepts `null`. */
  nullable: boolean;
  /** May be missing. */
  optional: boolean;
  /** Also accepts something that is neither an id nor `null`. */
  other: boolean;
};

const HOLDS_NOTHING: Holds = {
  any: false,
  anyInside: false,
  ids: [],
  nested: [],
  arrayOfIds: false,
  nullable: false,
  optional: false,
  other: false,
};

function holdsOf(f: NormField): Holds {
  switch (f.kind) {
    case "string":
    case "stringArray":
    case "stringUnion":
      return { ...HOLDS_NOTHING, other: true };
    case "any":
      return { ...HOLDS_NOTHING, any: true };
    case "idOrAny":
      return { ...HOLDS_NOTHING, any: true, ids: [f.target] };
    case "arrayOfIdOrAny":
      // An array whose elements are an id or anything: ids inside an array.
      return { ...HOLDS_NOTHING, anyInside: true, nested: [f.target], other: true };
    case "anyArray":
    case "objectWithAny":
    case "recordOfAny":
      return { ...HOLDS_NOTHING, anyInside: true, other: true };
    case "systemIdOrAny":
      return { ...HOLDS_NOTHING, any: true, ids: ["_storage"] };
    case "systemId":
      return { ...HOLDS_NOTHING, ids: ["_storage"] };
    case "nullSystemId":
      return { ...HOLDS_NOTHING, ids: ["_storage"], nullable: true };
    case "systemIdArray":
      return { ...HOLDS_NOTHING, nested: ["_storage"], other: true };
    case "id":
    case "dupIdUnion":
      return { ...HOLDS_NOTHING, ids: [f.target] };
    case "optId":
    case "optDupIdUnion":
      return { ...HOLDS_NOTHING, ids: [f.target], optional: true };
    case "nullId":
    case "nestedNullId":
      return { ...HOLDS_NOTHING, ids: [f.target], nullable: true };
    case "optNullId":
      return { ...HOLDS_NOTHING, ids: [f.target], nullable: true, optional: true };
    case "multiTableUnion":
      return { ...HOLDS_NOTHING, ids: ["t0", "t1"] };
    case "idOrSystemId":
      return { ...HOLDS_NOTHING, ids: [f.target, "_storage"] };
    case "mixedUnion":
      return { ...HOLDS_NOTHING, ids: [f.target], other: true };
    case "idArray":
      return { ...HOLDS_NOTHING, nested: [f.target], arrayOfIds: true, other: true };
    case "objectWithAnyAndId":
      return { ...HOLDS_NOTHING, anyInside: true, nested: [f.target], other: true };
    case "nestedObjectId":
    case "recordOfIds":
    case "recordKeyedById":
      return { ...HOLDS_NOTHING, nested: [f.target], other: true };
  }
}

const isAppTable = (table: string) => !table.startsWith("_");
const holdsAppIds = (h: Holds) => [...h.ids, ...h.nested].some(isAppTable);

type ModelFieldClass =
  | { kind: "id"; table: string; tables: string[]; clear: "null" | "unset" | null }
  | { kind: "noActionOnly"; tables: string[]; hint: string }
  | { kind: "noActionAllowed" }
  | { kind: "none" };

/**
 * The rule a user relies on, for one field name across a table's members
 * (a union table's field is the union of what each member lets it hold):
 * - no `v.id` of an app table written anywhere in it: no rule is owed. If a
 *   `v.any()` is written in it, at any depth, it may hold ids all the same,
 *   so a `"noAction"` may be declared, and nothing else. If none is, no rule
 *   is accepted;
 * - exactly one table's id, alone or with `null`: any action. `setNull` needs
 *   every member that holds the id to accept `null`, or every one of them to
 *   be optional;
 * - any other way of holding app-table ids, beside a `v.any()` included:
 *   only `"noAction"`.
 */
function classifyModelField(perMember: Holds[]): ModelFieldClass {
  const ids = new Set(perMember.flatMap((h) => h.ids));
  const nested = new Set(perMember.flatMap((h) => h.nested));
  const tables = [...ids, ...nested].filter(isAppTable);
  if (tables.length === 0) {
    return perMember.some((h) => h.any || h.anyInside) ? { kind: "noActionAllowed" } : { kind: "none" };
  }
  const holders = perMember.filter(holdsAppIds);
  if (nested.size === 0 && ids.size === 1 && !perMember.some((h) => h.other || h.any)) {
    const clear = holders.every((h) => h.nullable)
      ? "null"
      : holders.every((h) => h.optional)
        ? "unset"
        : null;
    return { kind: "id", table: tables[0], tables, clear };
  }
  const hint = holders.every((h) => h.arrayOfIds)
    ? "array of ids"
    : holders.some((h) => h.nested.some(isAppTable))
      ? "nested inside"
      : perMember.some((h) => h.any)
        ? "v.any()"
        : "union of different types";
  return { kind: "noActionOnly", tables, hint };
}

/** A table's fields by name, in the order its members first name them. */
function listModelFields(table: NormTable): Array<{ name: string; perMember: Holds[] }> {
  if (table.odd !== "none") return [];
  const byName = new Map<string, Holds[]>();
  for (const member of table.members) {
    for (const f of member) {
      const list = byName.get(f.name) ?? [];
      list.push(holdsOf(f));
      byName.set(f.name, list);
    }
  }
  return [...byName].map(([name, perMember]) => ({ name, perMember }));
}

function modelResolvePlan(plan: ResolvedRulesPlan): ExpectedPlanResult {
  const schemaTableNames = new Set(plan.tables.map((t) => t.name));
  const reasons: string[] = [];
  const problems: ExpectedProblem[] = [];
  const addProblem = (kind: string, ...fragments: string[]) => {
    reasons.push(kind);
    problems.push({ kind, fragments });
  };
  const relations: Array<ExpectedRelation & { allowPartialBlock: boolean }> = [];

  for (const table of plan.tables) {
    const fields = listModelFields(table);
    const fieldNames = new Set(fields.map((f) => f.name));
    const tableRules = Object.hasOwn(plan.rulesObj, table.name) ? plan.rulesObj[table.name] : {};

    // A table whose rows aren't all objects has no field to hang a rule on.
    // If an id is written in it all the same, that can't be left silent: the
    // error names the table and says its rows have no named fields. A table
    // that is `v.any()` and nothing else has no id written in it.
    const hasFieldlessRows =
      table.odd === "recordOfIds" || table.odd === "unionWithRecord" || table.odd === "unionWithAny";
    const holdsIdsAnywhere =
      table.odd === "recordOfIds" || table.members.some((m) => m.some((f) => holdsAppIds(holdsOf(f))));
    if (hasFieldlessRows && holdsIdsAnywhere) {
      addProblem(`fieldless-rows:${table.name}`, `"${table.name}"`, "named fields");
    }

    for (const f of fields) {
      const info = classifyModelField(f.perMember);
      const spec = Object.hasOwn(tableRules, f.name) ? tableRules[f.name] : undefined;

      if (info.kind === "none") {
        if (spec !== undefined) {
          addProblem(
            `non-id:${table.name}.${f.name}`,
            `${table.name}.${f.name}`,
            "isn't a v.id field",
          );
        }
        continue;
      }
      const s =
        typeof spec === "string"
          ? { action: spec }
          : spec && typeof spec === "object"
            ? spec
            : { action: spec };
      if (info.kind === "noActionAllowed") {
        // Decision 2026-12-11: a field that takes a v.any() may hold ids, so
        // saying "noAction" of it is honest and changes nothing. No rule is
        // owed, and any other action has nothing to follow.
        if (spec !== undefined && s.action !== "noAction") {
          addProblem(
            `any-action:${table.name}.${f.name}`,
            `${table.name}.${f.name}`,
            `can only be "noAction"`,
            "v.any()",
          );
        }
        continue;
      }
      if (info.tables.some((t) => !schemaTableNames.has(t))) {
        addProblem(
          `missing-target:${table.name}.${f.name}`,
          `${table.name}.${f.name}`,
          `isn't a table in the schema`,
        );
        continue;
      }
      if (info.kind === "noActionOnly") {
        // Decision 2026-12-10: ids the component can't act on are declared
        // "noAction" like any other opt-out; a missing rule says why, and any
        // other action points to a join table.
        if (spec === undefined) {
          addProblem(
            `opaque-missing-rule:${table.name}.${f.name}`,
            `${table.name}.${f.name}`,
            "has no ON DELETE rule",
            `"noAction"`,
            info.hint,
          );
        } else if (s.action !== "noAction") {
          addProblem(
            `opaque-action:${table.name}.${f.name}`,
            `${table.name}.${f.name}`,
            `can only be "noAction"`,
            info.hint,
            "join table",
          );
        }
        continue;
      }
      if (spec === undefined) {
        addProblem(
          `missing-rule:${table.name}.${f.name}`,
          `${table.name}.${f.name}`,
          "has no ON DELETE rule",
        );
        continue;
      }
      if (typeof s.action !== "string" || !VALID_ACTIONS.has(s.action)) {
        addProblem(
          `invalid-action:${table.name}.${f.name}:${String(s.action)}`,
          `${table.name}.${f.name}`,
          `unknown ON DELETE action "${String(s.action)}"`,
        );
        continue;
      }
      if (s.action === "noAction") continue;
      if (s.action === "setNull" && info.clear === null) {
        addProblem(
          `non-nullable-setNull:${table.name}.${f.name}`,
          `${table.name}.${f.name}`,
          "uses setNull",
        );
        // In a union table the members may each be clearable, but not the
        // same way, so the error has to say it's about every member. In an
        // object table there are no members to talk about.
        const isUnionTable = table.members.length > 1;
        problems[problems.length - 1].line = {
          anchor: `${table.name}.${f.name} uses setNull`,
          has: isUnionTable ? ["every member"] : [],
          lacks: isUnionTable ? [] : ["member"],
        };
        continue;
      }

      let chosenIndex: string | undefined;
      if (s.index) {
        const found = table.indexes.find((i) => i.name === s.index);
        if (!found || found.fields[0] !== f.name) {
          addProblem(
            `bad-explicit-index:${table.name}.${f.name}:${s.index}`,
            `${table.name}.${f.name}`,
            `names index "${s.index}"`,
          );
          continue;
        }
        chosenIndex = s.index;
      } else {
        chosenIndex = table.indexes
          .filter((i) => i.fields[0] === f.name)
          .sort((a, b) => a.fields.length - b.fields.length)[0]?.name;
      }
      if (!chosenIndex) {
        addProblem(
          `missing-index:${table.name}.${f.name}`,
          `${table.name}.${f.name}`,
          `needs an index starting with "${f.name}"`,
        );
        continue;
      }

      relations.push({
        child: table.name,
        field: f.name,
        parent: info.table,
        action: s.action as "restrict" | "setNull" | "cascade",
        index: chosenIndex,
        clear: info.clear,
        allowPartialBlock: s.allowPartialBlock === true,
      });
    }

    for (const ruleField of Object.keys(tableRules)) {
      if (!fieldNames.has(ruleField)) {
        addProblem(
          `unknown-field:${table.name}.${ruleField}`,
          `${table.name}.${ruleField}`,
          `isn't a field of ${table.name}`,
        );
      }
    }
  }

  for (const ruleTable of Object.keys(plan.rulesObj)) {
    if (!schemaTableNames.has(ruleTable)) {
      addProblem(`unknown-table:${ruleTable}`, `"${ruleTable}"`, "isn't a table in the schema");
    }
  }

  const cascadeChildren = new Set(
    relations.filter((r) => r.action === "cascade").map((r) => r.child),
  );
  for (const r of relations) {
    if (r.action === "restrict" && cascadeChildren.has(r.parent) && !r.allowPartialBlock) {
      addProblem(
        `nested-restrict:${r.child}.${r.field}->${r.parent}`,
        `${r.child}.${r.field}`,
        "allowPartialBlock",
      );
    }
  }

  if (reasons.length > 0) {
    return { ok: false, reasons, problems };
  }

  const into: Record<string, ExpectedRelation[]> = {};
  for (const r of relations) {
    const { allowPartialBlock: _, ...rel } = r;
    (into[r.parent] ??= []).push(rel);
  }
  let maxRelations = 0;
  for (const list of Object.values(into)) {
    list.sort((a, b) => ACTION_RANK[a.action] - ACTION_RANK[b.action]);
    if (list.length > maxRelations) maxRelations = list.length;
  }

  return { ok: true, into, maxRelations };
}

// ---------------------------------------------------------------------------
// Driver: converts resolved spec to real Convex schema & calls `resolvePlan`
// ---------------------------------------------------------------------------

function buildValidator(f: NormField): any {
  switch (f.kind) {
    case "string":
      return v.string();
    case "id":
      return v.id(f.target);
    case "optId":
      return v.optional(v.id(f.target));
    case "nullId":
      return v.union(v.id(f.target), v.null());
    case "optNullId":
      return v.optional(v.union(v.id(f.target), v.null()));
    case "nestedNullId":
      return v.union(v.union(v.id(f.target), v.null()), v.null());
    case "dupIdUnion":
      return v.union(v.id(f.target), v.id(f.target));
    case "optDupIdUnion":
      return v.optional(v.union(v.id(f.target), v.id(f.target)));
    case "multiTableUnion":
      return v.union(v.id("t0"), v.id("t1"));
    case "mixedUnion":
      return v.union(v.id(f.target), v.string());
    case "idArray":
      return v.array(v.id(f.target));
    case "stringArray":
      return v.array(v.string());
    case "systemId":
      return v.id("_storage");
    case "nullSystemId":
      return v.union(v.id("_storage"), v.null());
    case "stringUnion":
      return v.union(v.literal("a"), v.literal("b"));
    case "any":
      return v.any();
    case "idOrAny":
      return v.union(v.id(f.target), v.any());
    case "idOrSystemId":
      return v.union(v.id(f.target), v.id("_storage"));
    case "nestedObjectId":
      return v.object({ ref: v.optional(v.id(f.target)), note: v.string() });
    case "objectWithAnyAndId":
      return v.object({ blob: v.any(), deep: v.array(v.object({ ref: v.id(f.target) })) });
    case "recordOfIds":
      return v.record(v.string(), v.union(v.id(f.target), v.null()));
    case "recordKeyedById":
      return v.record(v.id(f.target), v.number());
    case "arrayOfIdOrAny":
      return v.array(v.union(v.id(f.target), v.any()));
    case "systemIdArray":
      return v.array(v.id("_storage"));
    case "anyArray":
      return v.array(v.any());
    case "objectWithAny":
      return v.object({ blob: v.optional(v.any()), note: v.string() });
    case "recordOfAny":
      return v.record(v.string(), v.any());
    case "systemIdOrAny":
      return v.union(v.id("_storage"), v.any());
  }
}

function buildMember(fields: NormField[]) {
  const fieldsObj: Record<string, any> = {};
  for (const f of fields) fieldsObj[f.name] = buildValidator(f);
  return v.object(fieldsObj);
}

function buildTableValidator(t: NormTable): any {
  switch (t.odd) {
    case "any":
      return v.any();
    case "unionWithAny":
      return v.union(buildMember(t.members[0]), v.any());
    case "recordOfIds":
      return v.record(v.string(), v.id("t0"));
    case "recordOfStrings":
      return v.record(v.string(), v.string());
    case "unionWithRecord":
      return v.union(buildMember(t.members[0]), v.record(v.string(), v.string()));
    case "none":
      // One member is `defineTable({...})`; two are a union of objects,
      // nested once so that unions inside unions are covered too.
      return t.members.length === 1
        ? buildMember(t.members[0])
        : v.union(v.union(buildMember(t.members[0])), buildMember(t.members[1]));
  }
}

function runResolvePlanDriver(plan: ResolvedRulesPlan) {
  const tablesDef: Record<string, any> = {};
  for (const t of plan.tables) {
    let td: any = defineTable(buildTableValidator(t));
    for (const idx of t.indexes) {
      td = td.index(idx.name, idx.fields);
    }
    tablesDef[t.name] = td;
  }

  const schema = defineSchema(tablesDef);
  let rulesInput: any = plan.rulesObj;
  if (plan.inheritedRuleTable) {
    const proto: Record<string, any> = {};
    for (const t of plan.tables) {
      proto[t.name] = { f0: "cascade" };
    }
    rulesInput = Object.create(proto);
    for (const [k, v] of Object.entries(plan.rulesObj)) {
      rulesInput[k] = Object.assign(Object.create({ f0: "cascade" }), v);
    }
  } else if (plan.tables.length > 0 && !Object.hasOwn(plan.rulesObj, plan.tables[0].name)) {
    rulesInput = { ...plan.rulesObj, [plan.tables[0].name]: undefined };
  }
  try {
    const out: Plan = resolvePlan(schema, rulesInput as any);
    const into: Record<string, ExpectedRelation[]> = {};
    for (const [parent, list] of out.into.entries()) {
      into[parent] = list.map((r) => ({
        child: r.child,
        field: r.field,
        parent: r.parent,
        action: r.action,
        index: r.index,
        clear: r.clear,
      }));
    }
    return { ok: true as const, into, maxRelations: out.maxRelations };
  } catch (err) {
    return {
      ok: false as const,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Law 1: Exhaustive valid rules (rejects missing rules, invalid actions,
// missing v.id target tables, unknown tables/fields, unsupported/system rules)
// ---------------------------------------------------------------------------

oracleProperty({
  id: "rules-exhaustive-validation",
  owns: ["src/client/rules.ts"],
  law: {
    statement:
      "For every schema and rules object, resolvePlan accepts iff every field that can hold an app-table id has a rule and holds no id of a table missing from schema.tables: a field that is one table's v.id (alone, optional, or with null) takes 'cascade' | 'setNull' | 'restrict' | 'noAction'; a field that holds ids any other way (an array of ids, a union of different tables or types, a v.id beside a v.any(), ids nested in objects, arrays or records) takes only 'noAction', and its missing-rule and wrong-action errors say why and point to a join table; a field of a table defined as a union of objects is the union of what its members let it hold; a table with rows that have no named fields (v.record rows, alone or as a union member, or v.any() rows beside object rows) is rejected when a v.id of an app table is written in it; a field in which no v.id of an app table is written owes no rule: if a v.any() is written in it at any depth it accepts 'noAction' and no other action, and the plan is the same as with no rule, and otherwise it accepts no rule at all; and rules name only tables and fields that exist.",
    authority:
      "README.md 'Declare the rules'; DESIGN.md 'App-facing API', bullet 'Checks when the module loads'; Decision by Mike Cann (GitHub mikecann), 2026-12-08: reject unknown action strings and missing v.id target tables; Decision by Mike Cann (GitHub mikecann), 2026-12-10: no id-bearing field is silently ignored: a field that holds ids the component cannot act on must be declared \"noAction\" explicitly, any other action on it is a startup error pointing to a join table, and a missing rule is a startup error that names the field and says why only \"noAction\" is possible; Decision by Mike Cann (GitHub mikecann), 2026-12-10: tables defined with a top-level v.union(...) of objects are supported, a field that is a v.id in any member needs a rule, with differing validators treated as their union, and a case that cannot be handled soundly is a startup error, never silence; Decision by Mike Cann (GitHub mikecann), 2026-12-10: the TypeScript rule type and resolvePlan agree for every field kind; Decision made for Mike Cann (GitHub mikecann) by his agent, 2026-12-11; he delegated these calls and they are listed in PR #5: a v.id written beside a v.any() (in a field-level union, in another member of a union table, or nested) must be declared \"noAction\", with a startup error naming the table and field when the rule is missing, while a plain v.any() with no v.id beside it still owes no rule and gives no error; Decision made for Mike Cann (GitHub mikecann) by his agent, 2026-12-11, listed in PR #5: a field that takes a v.any() with no v.id beside it accepts \"noAction\" (and only that), optionally, with no change to how deletes behave, so the rule type and resolvePlan agree there, and any other action on it is a startup error",
    limits:
      "Ids stored in a v.any() field or a v.any() table with no v.id written beside it are owed no rule and get no error: nothing says they are there. A table that is v.any() and nothing else has no fields, so it takes no rules at all. Where a v.id is written beside a v.any(), TypeScript sees only any, so the CascadeRules type can accept the \"noAction\" but cannot demand it: only the startup error does. Extra properties on a \"noAction\" spec are not checked. Agreement with the CascadeRules type is judged by src/client/rules.test.ts, not here.",
  },
  histories: {
    arbitrary: rulesHistoryArb,
    states: [
      "valid-plan",
      "missing-rule",
      "invalid-action",
      "missing-target-table",
      "unknown-table-or-field",
      "rule-on-unsupported-or-system",
      "union-table-relation",
      "union-table-missing-rule",
      "no-action-only-missing-rule",
      "no-action-only-declared",
      "any-field-needs-no-rule",
      "any-field-declared-no-action",
      "any-field-other-action-rejected",
      "id-beside-any-missing-rule",
      "id-beside-any-declared",
      "record-table-rejected",
      "any-rows-beside-ids-rejected",
    ],
    runs: 80,
    fixedSeeds: [601],
    constructed: [
      {
        name: "valid-all-four-actions",
        enters: ["valid-plan"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [{ name: "f0", kind: "string", target: 0 }], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "id", target: 0 },
                { name: "f1", kind: "optId", target: 0 },
                { name: "f2", kind: "id", target: 0 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
              ],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f2", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "missing-rule-for-id-field",
        enters: ["missing-rule"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            { name: "t1", fields: [{ name: "f0", kind: "id", target: 0 }], indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }] },
          ],
          rules: [],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "invalid-action-string-drop",
        enters: ["invalid-action"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "id", target: 0 },
                { name: "f1", kind: "id", target: 0 },
                { name: "f2", kind: "id", target: 0 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
                { name: "idx_c", firstField: "f2", extraFields: 0 },
              ],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "drop", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "arrayRestrict", asObject: true, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f2", action: "nullSpec", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "id-referencing-missing-ghost-table",
        enters: ["missing-target-table"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "id", target: 3 },
                { name: "f1", kind: "nestedNullId", target: 4 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
              ],
            },
          ],
          rules: [
            { table: "t0", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "f1", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "unknown-table-and-field-in-rules",
        enters: ["unknown-table-or-field"],
        build: (): RulesHistory => ({
          tables: [{ name: "t0", fields: [{ name: "f0", kind: "string", target: 0 }], indexes: [] }],
          rules: [
            { table: "unknownTable", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "toString", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "unknownField", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "constructor", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "inherited-rules-on-prototype-ignored",
        enters: ["missing-rule"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "id", target: 0 },
                { name: "f1", kind: "id", target: 0 },
              ],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
            {
              name: "t2",
              fields: [{ name: "f0", kind: "id", target: 0 }],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
          ],
          rules: [
            { table: "t1", field: "f1", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: true,
        }),
      },
      {
        name: "rules-on-array-union-system-and-string-fields",
        enters: ["rule-on-unsupported-or-system"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "idArray", target: 0 },
                { name: "f1", kind: "nullSystemId", target: 0 },
                { name: "f2", kind: "multiTableUnion", target: 0 },
              ],
              indexes: [],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f2", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        // The reported defect: a union table's v.id fields loaded with no rule.
        name: "union-table-fields-need-rules-like-object-tables",
        enters: ["union-table-missing-rule", "missing-rule"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "id", target: 1 },
                { name: "f1", kind: "string", target: 0 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
              ],
            },
            { name: "t1", fields: [], indexes: [] },
          ],
          rules: [],
          useUnionTable: true,
          memberB: [
            { field: "f0", inA: true, inB: false, kind: "string", target: 0 },
            { field: "f1", inA: false, inB: true, kind: "optId", target: 1 },
          ],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        // The same union table with its rules: relations like any other table.
        name: "union-table-rules-resolve-to-relations",
        enters: ["union-table-relation", "valid-plan"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "id", target: 1 },
                { name: "f1", kind: "string", target: 0 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
              ],
            },
            { name: "t1", fields: [], indexes: [] },
          ],
          rules: [
            { table: "t0", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "f1", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: true,
          memberB: [
            { field: "f0", inA: true, inB: false, kind: "string", target: 0 },
            { field: "f1", inA: false, inB: true, kind: "optId", target: 1 },
          ],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        // Members that disagree about a field make it the union of the two.
        name: "union-members-that-disagree-leave-only-noAction",
        enters: ["union-table-missing-rule", "no-action-only-missing-rule", "rule-on-unsupported-or-system"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "id", target: 1 },
                { name: "f1", kind: "id", target: 1 },
                { name: "f2", kind: "id", target: 1 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
                { name: "idx_c", firstField: "f2", extraFields: 0 },
              ],
            },
            { name: "t1", fields: [], indexes: [] },
            { name: "t2", fields: [], indexes: [] },
          ],
          rules: [
            { table: "t0", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "f2", action: "restrict", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: true,
          memberB: [
            { field: "f0", inA: true, inB: true, kind: "string", target: 0 },
            { field: "f1", inA: true, inB: true, kind: "id", target: 2 },
          ],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        // The reported defect: arrays, unions and nested objects of ids
        // loaded with no rule.
        name: "ids-that-cannot-be-acted-on-need-a-declared-noAction",
        enters: ["no-action-only-missing-rule"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "idArray", target: 0 },
                { name: "f1", kind: "nestedObjectId", target: 0 },
                { name: "f2", kind: "multiTableUnion", target: 0 },
              ],
              indexes: [],
            },
            {
              name: "t2",
              fields: [
                { name: "f0", kind: "recordOfIds", target: 0 },
                { name: "f1", kind: "mixedUnion", target: 1 },
                { name: "f2", kind: "idOrSystemId", target: 0 },
              ],
              indexes: [],
            },
          ],
          rules: [],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "declared-noAction-on-ids-that-cannot-be-acted-on-loads",
        enters: ["no-action-only-declared", "valid-plan"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "idArray", target: 0 },
                { name: "f1", kind: "nestedObjectId", target: 0 },
                { name: "f2", kind: "multiTableUnion", target: 0 },
              ],
              indexes: [],
            },
            {
              name: "t2",
              fields: [
                { name: "f0", kind: "recordKeyedById", target: 0 },
                { name: "f1", kind: "objectWithAnyAndId", target: 1 },
                { name: "f2", kind: "mixedUnion", target: 0 },
              ],
              indexes: [],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "noAction", asObject: true, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f2", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t2", field: "f0", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t2", field: "f1", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t2", field: "f2", action: "noAction", asObject: true, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "any-other-action-on-ids-that-cannot-be-acted-on-points-to-a-join-table",
        enters: ["rule-on-unsupported-or-system"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "nestedObjectId", target: 0 },
                { name: "f1", kind: "recordOfIds", target: 0 },
                { name: "f2", kind: "idArray", target: 0 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
              ],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "drop", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f2", action: "nullSpec", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        // A v.any() with no v.id written beside it says nothing: no rule is
        // owed. A union table whose members all leave the field to v.any()
        // or a string is the same.
        name: "any-fields-need-no-rule",
        enters: ["any-field-needs-no-rule", "valid-plan"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "any", target: 0 },
                { name: "f1", kind: "string", target: 0 },
              ],
              indexes: [],
            },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "any", target: 0 },
                { name: "f1", kind: "stringArray", target: 0 },
              ],
              indexes: [],
            },
            { name: "t2", fields: [{ name: "f0", kind: "systemIdArray", target: 0 }], indexes: [] },
          ],
          rules: [],
          useUnionTable: true,
          memberB: [{ field: "f1", inA: true, inB: true, kind: "any", target: 0 }],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        // A v.id written beside a v.any() is an id the field holds: in a
        // field-level union, inside an array, and when one member of a union
        // table says v.id and another says v.any().
        name: "an-id-beside-any-needs-a-declared-noAction",
        enters: ["id-beside-any-missing-rule", "no-action-only-missing-rule", "union-table-missing-rule"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "id", target: 1 },
                { name: "f1", kind: "any", target: 0 },
              ],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "idOrAny", target: 0 },
                { name: "f1", kind: "arrayOfIdOrAny", target: 0 },
                { name: "f2", kind: "any", target: 0 },
              ],
              indexes: [],
            },
          ],
          rules: [],
          useUnionTable: true,
          memberB: [
            { field: "f0", inA: true, inB: true, kind: "any", target: 0 },
            { field: "f1", inA: true, inB: true, kind: "optNullId", target: 1 },
          ],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "declared-noAction-on-an-id-beside-any-loads",
        enters: ["id-beside-any-declared", "no-action-only-declared", "any-field-needs-no-rule", "valid-plan"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "id", target: 1 },
                { name: "f1", kind: "any", target: 0 },
              ],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "idOrAny", target: 0 },
                { name: "f1", kind: "arrayOfIdOrAny", target: 0 },
                { name: "f2", kind: "any", target: 0 },
              ],
              indexes: [],
            },
          ],
          rules: [
            { table: "t0", field: "f0", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "f1", action: "noAction", asObject: true, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f0", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: true,
          memberB: [
            { field: "f0", inA: true, inB: true, kind: "any", target: 0 },
            { field: "f1", inA: true, inB: true, kind: "optNullId", target: 1 },
          ],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        // An id beside a v.any() takes nothing but "noAction", even with an
        // index on the field, and its v.id must point at a schema table.
        name: "an-id-beside-any-takes-only-noAction-and-must-point-at-a-schema-table",
        enters: ["rule-on-unsupported-or-system", "missing-target-table"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "idOrAny", target: 0 },
                { name: "f1", kind: "idOrAny", target: 3 },
                { name: "f2", kind: "arrayOfIdOrAny", target: 0 },
              ],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "cascade", asObject: false, explicitIndex: "idx_a", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f2", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        // A field that takes a v.any() may hold ids nothing can see, so a
        // "noAction" may be said of it, as a string or as an object, wherever
        // the v.any() is written: alone, in an array, an object or a record,
        // or beside a system table's id. The plan is the one the same rules
        // give without them.
        name: "declared-noAction-on-any-fields-at-any-depth-loads",
        enters: ["any-field-declared-no-action", "valid-plan"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "id", target: 1 },
                { name: "f1", kind: "any", target: 0 },
                { name: "f2", kind: "anyArray", target: 0 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
              ],
            },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "objectWithAny", target: 0 },
                { name: "f1", kind: "recordOfAny", target: 0 },
                { name: "f2", kind: "systemIdOrAny", target: 0 },
              ],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
          ],
          rules: [
            { table: "t0", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "f1", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "f2", action: "noAction", asObject: true, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f0", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "noAction", asObject: true, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f2", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        // Nearby case that must keep passing: the same fields with no rule.
        name: "any-fields-at-any-depth-need-no-rule",
        enters: ["any-field-needs-no-rule", "valid-plan"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "id", target: 1 },
                { name: "f1", kind: "any", target: 0 },
                { name: "f2", kind: "anyArray", target: 0 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
              ],
            },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "objectWithAny", target: 0 },
                { name: "f1", kind: "recordOfAny", target: 0 },
                { name: "f2", kind: "systemIdOrAny", target: 0 },
              ],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
          ],
          rules: [
            { table: "t0", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        // "noAction" is all such a field takes: there is no id to follow, even
        // with an index on the field.
        name: "only-noAction-on-any-fields-at-any-depth",
        enters: ["any-field-other-action-rejected"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "id", target: 1 },
                { name: "f1", kind: "any", target: 0 },
                { name: "f2", kind: "anyArray", target: 0 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
              ],
            },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "objectWithAny", target: 0 },
                { name: "f1", kind: "recordOfAny", target: 0 },
                { name: "f2", kind: "systemIdOrAny", target: 0 },
              ],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
          ],
          rules: [
            { table: "t0", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "f1", action: "cascade", asObject: false, explicitIndex: "idx_b", allowPartialBlock: false },
            { table: "t0", field: "f2", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f0", action: "restrict", asObject: true, explicitIndex: "idx_a", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "drop", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f2", action: "nullSpec", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        // One wrong action on a v.any() field is enough to stop the load, and
        // so is one on a v.id beside a v.any().
        name: "another-action-on-an-any-field-is-rejected",
        enters: ["any-field-other-action-rejected", "rule-on-unsupported-or-system"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "any", target: 0 },
                { name: "f1", kind: "idOrAny", target: 0 },
                { name: "f2", kind: "any", target: 0 },
              ],
              indexes: [],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f2", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        // A union table's field that one member leaves to v.any() and no
        // member gives a v.id: an optional "noAction", like an object table's.
        name: "a-union-table-field-left-to-any-takes-an-optional-noAction",
        enters: ["any-field-declared-no-action", "any-field-needs-no-rule", "valid-plan"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "string", target: 0 },
                { name: "f1", kind: "systemId", target: 0 },
                { name: "f2", kind: "stringArray", target: 0 },
              ],
              indexes: [],
            },
          ],
          rules: [
            { table: "t0", field: "f0", action: "noAction", asObject: true, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: true,
          memberB: [
            { field: "f0", inA: true, inB: true, kind: "any", target: 0 },
            { field: "f1", inA: true, inB: true, kind: "anyArray", target: 0 },
          ],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        // Nearby case that must keep passing: where no v.any() is written,
        // nothing can hide an id, and "noAction" is refused like any rule.
        name: "noAction-on-a-field-with-no-any-in-it-is-still-refused",
        enters: ["rule-on-unsupported-or-system"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "string", target: 0 },
                { name: "f1", kind: "systemIdArray", target: 0 },
                { name: "f2", kind: "stringUnion", target: 0 },
              ],
              indexes: [],
            },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "stringArray", target: 0 },
                { name: "f1", kind: "systemId", target: 0 },
                { name: "f2", kind: "any", target: 0 },
              ],
              indexes: [],
            },
          ],
          rules: [
            { table: "t0", field: "f0", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "f1", action: "noAction", asObject: true, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "f2", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f0", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "noAction", asObject: true, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f2", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "a-record-table-of-ids-is-a-startup-error",
        enters: ["record-table-rejected"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            { name: "t1", fields: [{ name: "f0", kind: "id", target: 0 }], indexes: [] },
          ],
          rules: [],
          useUnionTable: false,
          memberB: [],
          oddTable: "recordOfIds",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "a-union-table-with-record-rows-and-ids-is-a-startup-error",
        enters: ["record-table-rejected"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "string", target: 0 },
                { name: "f1", kind: "nestedObjectId", target: 0 },
              ],
              indexes: [],
            },
          ],
          rules: [],
          useUnionTable: false,
          memberB: [],
          oddTable: "unionWithRecord",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "a-union-table-with-record-rows-and-no-ids-loads-without-rules",
        enters: ["valid-plan"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "string", target: 0 },
                { name: "f1", kind: "systemId", target: 0 },
                { name: "f2", kind: "any", target: 0 },
              ],
              indexes: [],
            },
          ],
          rules: [],
          useUnionTable: false,
          memberB: [],
          oddTable: "unionWithRecord",
          inheritedRuleTable: false,
        }),
      },
      {
        // A table that takes v.any() rows beside its object rows: the v.id
        // written in the object rows is an id no rule covers in the others.
        name: "any-rows-beside-object-rows-with-ids-are-a-startup-error",
        enters: ["any-rows-beside-ids-rejected"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "optId", target: 0 },
                { name: "f1", kind: "string", target: 0 },
              ],
              indexes: [],
            },
          ],
          rules: [],
          useUnionTable: false,
          memberB: [],
          oddTable: "unionWithAny",
          inheritedRuleTable: false,
        }),
      },
      {
        // Nearby cases that must keep passing: the same table with no v.id
        // written in it, and a table that is v.any() and nothing else.
        name: "any-rows-beside-object-rows-without-ids-load-without-rules",
        enters: ["valid-plan"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "string", target: 0 },
                { name: "f1", kind: "any", target: 0 },
                { name: "f2", kind: "systemId", target: 0 },
              ],
              indexes: [],
            },
          ],
          rules: [],
          useUnionTable: false,
          memberB: [],
          oddTable: "unionWithAny",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "a-table-of-any-loads-without-rules-whatever-it-holds",
        enters: ["valid-plan"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            { name: "t1", fields: [{ name: "f0", kind: "id", target: 0 }], indexes: [] },
          ],
          rules: [],
          useUnionTable: false,
          memberB: [],
          oddTable: "any",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "tables-of-any-or-plain-records-have-no-fields-to-rule",
        enters: ["unknown-table-or-field", "any-rows-beside-ids-rejected"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            { name: "t1", fields: [{ name: "f0", kind: "id", target: 0 }], indexes: [] },
          ],
          rules: [
            { table: "t1", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "unionWithAny",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "ids-nested-in-arrays-must-point-at-schema-tables-too",
        enters: ["missing-target-table"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "idArray", target: 3 },
                { name: "f1", kind: "multiTableUnion", target: 0 },
              ],
              indexes: [],
            },
          ],
          rules: [
            { table: "t0", field: "f0", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "f1", action: "noAction", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
    ],
  },
  resolve: resolveHistory,
  model: modelResolvePlan,
  driver: (plan, observe) => {
    const expected = modelResolvePlan(plan);
    const actual = runResolvePlanDriver(plan);
    const unionTables = plan.tables.filter((t) => t.odd === "none" && t.members.length === 2);
    const fieldClasses = plan.tables.flatMap((t) =>
      listModelFields(t).map((f) => ({ t, f, info: classifyModelField(f.perMember) })),
    );
    const takesAny = (c: (typeof fieldClasses)[number]) => c.f.perMember.some((h) => h.any);
    const idsBesideAny = fieldClasses.filter((c) => c.info.kind === "noActionOnly" && takesAny(c));
    const anyFields = fieldClasses.filter((c) => c.info.kind === "noActionAllowed");
    const hasRule = (c: (typeof fieldClasses)[number]) =>
      Object.hasOwn(plan.rulesObj, c.t.name) && Object.hasOwn(plan.rulesObj[c.t.name], c.f.name);
    const oddOf = (reason: string) =>
      plan.tables.find((t) => reason === `fieldless-rows:${t.name}`)?.odd;
    if (expected.ok) {
      observe("reach", "valid-plan");
      const children = new Set(Object.values(expected.into).flatMap((list) => list.map((r) => r.child)));
      if (unionTables.some((t) => children.has(t.name))) observe("reach", "union-table-relation");
      if (fieldClasses.some((c) => c.info.kind === "noActionOnly")) {
        observe("reach", "no-action-only-declared");
      }
      if (anyFields.some((c) => !hasRule(c))) observe("reach", "any-field-needs-no-rule");
      if (anyFields.some(hasRule)) observe("reach", "any-field-declared-no-action");
      if (idsBesideAny.length > 0) observe("reach", "id-beside-any-declared");
    } else {
      if (
        unionTables.some((t) =>
          expected.reasons.some(
            (r) =>
              r.startsWith(`missing-rule:${t.name}.`) ||
              r.startsWith(`opaque-missing-rule:${t.name}.`),
          ),
        )
      ) {
        observe("reach", "union-table-missing-rule");
      }
      if (expected.reasons.some((r) => r.startsWith("opaque-missing-rule:"))) {
        observe("reach", "no-action-only-missing-rule");
      }
      if (
        idsBesideAny.some((c) => expected.reasons.includes(`opaque-missing-rule:${c.t.name}.${c.f.name}`))
      ) {
        observe("reach", "id-beside-any-missing-rule");
      }
      if (expected.reasons.some((r) => oddOf(r) === "recordOfIds" || oddOf(r) === "unionWithRecord")) {
        observe("reach", "record-table-rejected");
      }
      if (expected.reasons.some((r) => oddOf(r) === "unionWithAny")) {
        observe("reach", "any-rows-beside-ids-rejected");
      }
      if (expected.reasons.some((r) => r.startsWith("any-action:"))) {
        observe("reach", "any-field-other-action-rejected");
      }
      if (expected.reasons.some((r) => r.startsWith("missing-rule:"))) observe("reach", "missing-rule");
      if (expected.reasons.some((r) => r.startsWith("invalid-action:"))) observe("reach", "invalid-action");
      if (expected.reasons.some((r) => r.startsWith("missing-target:"))) observe("reach", "missing-target-table");
      if (expected.reasons.some((r) => r.startsWith("unknown-table:") || r.startsWith("unknown-field:"))) {
        observe("reach", "unknown-table-or-field");
      }
      if (expected.reasons.some((r) => r.startsWith("opaque-action:") || r.startsWith("non-id:"))) {
        observe("reach", "rule-on-unsupported-or-system");
      }
    }
    observe("resolve", actual);
  },
  check: (_plan, observations, expected) => {
    const out = observations.find((o) => o.checkpoint === "resolve")?.value as any;
    if (!out) return violation("resolve", "missing resolve observation", "L1-exhaustive-validation");
    if (expected.ok !== out.ok) {
      return violation(
        "resolve",
        expected.ok
          ? `expected valid plan, but threw: ${out.message}`
          : `expected rejection (${expected.reasons.join(", ")}), but accepted`,
        "L1-exhaustive-validation",
        { actual: out, expected },
      );
    }
    if (expected.ok) {
      return (
        differs("resolve", "L1-exhaustive-validation", out.into, expected.into) ??
        differs("resolve", "L1-exhaustive-validation", out.maxRelations, expected.maxRelations) ??
        pass
      );
    }
    const msg = String(out.message ?? "");
    for (const prob of expected.problems) {
      for (const frag of prob.fragments) {
        if (!msg.includes(frag)) {
          return violation(
            "resolve",
            `error message missing expected fragment "${frag}" for ${prob.kind}`,
            "L1-exhaustive-validation",
            { actual: msg, expected: frag },
          );
        }
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects-false-acceptance-of-missing-rule",
      law: "L1-exhaustive-validation",
      history: { constructed: "missing-rule-for-id-field" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "resolve"
            ? { ...o, value: { ok: true, into: {}, maxRelations: 0 } }
            : o,
        ),
    },
    {
      // The reported defect: a union table's id fields load with no rule.
      name: "rejects-union-table-loaded-without-rules",
      law: "L1-exhaustive-validation",
      history: { constructed: "union-table-fields-need-rules-like-object-tables" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "resolve"
            ? { ...o, value: { ok: true, into: {}, maxRelations: 0 } }
            : o,
        ),
    },
    {
      // The reported defect: arrays, unions and nested ids load with no rule.
      name: "rejects-unactionable-ids-loaded-without-noAction",
      law: "L1-exhaustive-validation",
      history: { constructed: "ids-that-cannot-be-acted-on-need-a-declared-noAction" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "resolve"
            ? { ...o, value: { ok: true, into: {}, maxRelations: 0 } }
            : o,
        ),
    },
    {
      // The blind spot: a v.id beside a v.any() loads with no rule.
      name: "rejects-id-beside-any-loaded-without-a-rule",
      law: "L1-exhaustive-validation",
      history: { constructed: "an-id-beside-any-needs-a-declared-noAction" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "resolve"
            ? { ...o, value: { ok: true, into: {}, maxRelations: 0 } }
            : o,
        ),
    },
    {
      // The same blind spot a table wide: v.any() rows beside rows with a v.id.
      name: "rejects-any-rows-beside-ids-loaded-silently",
      law: "L1-exhaustive-validation",
      history: { constructed: "any-rows-beside-object-rows-with-ids-are-a-startup-error" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "resolve"
            ? { ...o, value: { ok: true, into: {}, maxRelations: 0 } }
            : o,
        ),
    },
    {
      // The disagreement with the rule type: "noAction" refused on a v.any() field.
      name: "rejects-declared-noAction-on-an-any-field-refused",
      law: "L1-exhaustive-validation",
      history: { constructed: "declared-noAction-on-any-fields-at-any-depth-loads" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "resolve"
            ? {
                ...o,
                value: {
                  ok: false,
                  message: "t0.f1 isn't a v.id field of an app table, so remove its rule.",
                },
              }
            : o,
        ),
    },
    {
      // The other way to get it wrong: a v.any() field that takes any action.
      name: "rejects-another-action-on-an-any-field-accepted",
      law: "L1-exhaustive-validation",
      history: { constructed: "only-noAction-on-any-fields-at-any-depth" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "resolve"
            ? { ...o, value: { ok: true, into: {}, maxRelations: 0 } }
            : o,
        ),
    },
    {
      // The old answer to a declared opt-out: "can't have an ON DELETE rule".
      name: "rejects-declared-noAction-refused",
      law: "L1-exhaustive-validation",
      history: { constructed: "declared-noAction-on-ids-that-cannot-be-acted-on-loads" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "resolve"
            ? {
                ...o,
                value: {
                  ok: false,
                  message: "t1.f0 can't have an ON DELETE rule: it's an array of ids",
                },
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 2: setNull nullability & clear mode (`unset` vs `null`)
// ---------------------------------------------------------------------------

oracleProperty({
  id: "rules-setnull-nullability",
  owns: ["src/client/rules.ts"],
  law: {
    statement:
      "For every setNull rule, resolvePlan accepts iff the field is optional (clear: 'unset') or accepts null via union (clear: 'null', taking precedence over optional); non-nullable fields throw. On a table defined as a union of objects, every member that holds the id must accept null (clear: 'null'), or else every one must be optional (clear: 'unset'); members that disagree throw, with an error that says every member has to clear the same way (an object table's error doesn't talk about members).",
    authority:
      "README.md 'Declare the rules'; DESIGN.md 'App-facing API', bullet 'Checks when the module loads'; Decision by Mike Cann (GitHub mikecann), 2026-12-10: union tables get the same validation as object tables, and a case that cannot be handled soundly is a startup error",
    limits:
      "Applies to top-level single-table v.id fields. For union tables the rule is sufficient, not necessary: a row cleared in a way its own member refuses could still match another member, and that is rejected too.",
  },
  histories: {
    arbitrary: rulesHistoryArb,
    states: [
      "setNull-unset",
      "setNull-null",
      "setNull-opt-null",
      "setNull-rejected",
      "setNull-union-members-agree",
      "setNull-union-members-disagree",
    ],
    runs: 60,
    fixedSeeds: [602],
    constructed: [
      {
        name: "setNull-on-optional-id-and-optional-dup-union",
        enters: ["setNull-unset"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "optId", target: 0 },
                { name: "f1", kind: "optDupIdUnion", target: 0 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
              ],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "setNull-on-nullable-union",
        enters: ["setNull-null"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "nullId", target: 0 },
                { name: "f1", kind: "nestedNullId", target: 0 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
              ],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "setNull-on-optional-nullable-union-prefers-null",
        enters: ["setNull-opt-null"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [{ name: "f0", kind: "optNullId", target: 0 }],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "setNull-rejected-on-non-nullable-id-and-dup-union",
        enters: ["setNull-rejected"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "id", target: 0 },
                { name: "f1", kind: "dupIdUnion", target: 0 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
              ],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "setNull-on-a-union-table-when-every-holder-can-clear-the-same-way",
        enters: ["setNull-union-members-agree", "setNull-opt-null", "setNull-unset"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "nullId", target: 1 },
                { name: "f1", kind: "optId", target: 1 },
                { name: "f2", kind: "optId", target: 1 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
                { name: "idx_c", firstField: "f2", extraFields: 0 },
              ],
            },
            { name: "t1", fields: [], indexes: [] },
          ],
          rules: [
            { table: "t0", field: "f0", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "f1", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "f2", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: true,
          memberB: [
            { field: "f0", inA: true, inB: true, kind: "optNullId", target: 1 },
            { field: "f1", inA: true, inB: false, kind: "string", target: 0 },
          ],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        // One member can only null the field, the other can only drop it:
        // no single way of clearing is valid for every row.
        name: "setNull-on-a-union-table-rejected-when-holders-disagree",
        enters: ["setNull-union-members-disagree", "setNull-rejected"],
        build: (): RulesHistory => ({
          tables: [
            {
              name: "t0",
              fields: [
                { name: "f0", kind: "nullId", target: 1 },
                { name: "f1", kind: "id", target: 1 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
              ],
            },
            { name: "t1", fields: [], indexes: [] },
          ],
          rules: [
            { table: "t0", field: "f0", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t0", field: "f1", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: true,
          memberB: [
            { field: "f0", inA: true, inB: true, kind: "optId", target: 1 },
            { field: "f1", inA: true, inB: true, kind: "optId", target: 1 },
          ],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
    ],
  },
  resolve: resolveHistory,
  model: modelResolvePlan,
  driver: (plan, observe) => {
    const actual = runResolvePlanDriver(plan);
    const expected = modelResolvePlan(plan);
    if (expected.ok) {
      const allRels = Object.values(expected.into).flat();
      if (allRels.some((r) => r.action === "setNull" && r.clear === "unset")) {
        observe("reach", "setNull-unset");
      }
      if (allRels.some((r) => r.action === "setNull" && r.clear === "null")) {
        const nullRels = allRels.filter((r) => r.action === "setNull" && r.clear === "null");
        const hasOptNull = nullRels.some((r) => {
          const tbl = plan.tables.find((t) => t.name === r.child);
          return tbl?.members.some((m) => m.some((f) => f.name === r.field && f.kind === "optNullId"));
        });
        observe("reach", hasOptNull ? "setNull-opt-null" : "setNull-null");
      }
    } else if (expected.reasons.some((r) => r.startsWith("non-nullable-setNull:"))) {
      observe("reach", "setNull-rejected");
    }
    for (const t of plan.tables.filter((t) => t.odd === "none" && t.members.length === 2)) {
      if (expected.ok) {
        const setNulls = Object.values(expected.into)
          .flat()
          .filter((r) => r.child === t.name && r.action === "setNull");
        if (setNulls.length > 0) observe("reach", "setNull-union-members-agree");
      } else {
        // Rejected although some member could clear the field: they disagree.
        const disagree = listModelFields(t).some(
          (f) =>
            expected.reasons.includes(`non-nullable-setNull:${t.name}.${f.name}`) &&
            f.perMember.some((h) => holdsAppIds(h) && (h.nullable || h.optional)),
        );
        if (disagree) observe("reach", "setNull-union-members-disagree");
      }
    }
    observe("setNull", actual);
  },
  check: (_plan, observations, expected) => {
    const out = observations.find((o) => o.checkpoint === "setNull")?.value as any;
    if (!out) return violation("setNull", "missing setNull observation", "L2-setnull-nullability");
    if (expected.ok !== out.ok) {
      return violation("setNull", "setNull validity disagreed with model", "L2-setnull-nullability", {
        actual: out,
        expected,
      });
    }
    if (expected.ok) {
      return differs("setNull", "L2-setnull-nullability", out.into, expected.into) ?? pass;
    }
    const lines = String(out.message ?? "").split("\n");
    for (const prob of expected.problems) {
      if (!prob.line) continue;
      const { anchor, has, lacks } = prob.line;
      const line = lines.find((l) => l.includes(anchor));
      const wrong =
        line === undefined
          ? `no line says "${anchor}"`
          : (has.find((frag) => !line.includes(frag)) ?? lacks.find((frag) => line.includes(frag)));
      if (wrong !== undefined) {
        return violation(
          "setNull",
          `the setNull error for ${prob.kind} is wrong about "${wrong}"`,
          "L2-setnull-nullability",
          { actual: line, expected: prob.line },
        );
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects-wrong-clear-mode",
      law: "L2-setnull-nullability",
      history: { constructed: "setNull-on-nullable-union" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "setNull"
            ? {
                ...o,
                value: {
                  ok: true,
                  into: {
                    t0: [
                      {
                        child: "t1",
                        field: "f0",
                        parent: "t0",
                        action: "setNull",
                        index: "idx_a",
                        clear: "unset",
                      },
                    ],
                  },
                  maxRelations: 1,
                },
              }
            : o,
        ),
    },
    {
      // Accepting setNull when one member can't be cleared that way.
      name: "rejects-setNull-accepted-for-disagreeing-union-members",
      law: "L2-setnull-nullability",
      history: { constructed: "setNull-on-a-union-table-rejected-when-holders-disagree" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "setNull"
            ? {
                ...o,
                value: {
                  ok: true,
                  into: {
                    t1: [
                      { child: "t0", field: "f0", parent: "t1", action: "setNull", index: "idx_a", clear: "null" },
                      { child: "t0", field: "f1", parent: "t1", action: "setNull", index: "idx_b", clear: "unset" },
                    ],
                  },
                  maxRelations: 2,
                },
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 3: Shortest-prefix index resolution & explicit index validation
// ---------------------------------------------------------------------------

oracleProperty({
  id: "rules-index-resolution",
  owns: ["src/client/rules.ts"],
  law: {
    statement:
      "For every active rule, an explicit index must exist on the child table and start with the rule field, otherwise the shortest index starting with that field is selected, and missing indexes throw.",
    authority:
      "README.md 'Declare the rules' ('Each rule that acts needs an index starting with its field'); DESIGN.md 'App-facing API', bullet 'Checks when the module loads' ('the child table has an index whose first field is the field')",
    limits: "Tie-breaking among two indexes of identical length starting with the same field follows schema declaration order.",
  },
  histories: {
    arbitrary: rulesHistoryArb,
    states: ["shortest-index", "explicit-index", "bad-explicit-index", "missing-index"],
    runs: 60,
    fixedSeeds: [603],
    constructed: [
      {
        name: "picks-shortest-prefix-index-over-longer-ones",
        enters: ["shortest-index"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [{ name: "f0", kind: "id", target: 0 }],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 2 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
                { name: "idx_c", firstField: "f0", extraFields: 0 },
              ],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "explicit-index-overrides-shortest",
        enters: ["explicit-index"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [{ name: "f0", kind: "id", target: 0 }],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 2 },
                { name: "idx_c", firstField: "f0", extraFields: 0 },
              ],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "cascade", asObject: true, explicitIndex: "idx_a", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "explicit-index-wrong-prefix-or-missing-throws",
        enters: ["bad-explicit-index"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "id", target: 0 },
                { name: "f1", kind: "id", target: 0 },
              ],
              indexes: [{ name: "idx_a", firstField: "f1", extraFields: 0 }],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "cascade", asObject: true, explicitIndex: "idx_a", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "cascade", asObject: true, explicitIndex: "idx_missing", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "missing-index-throws",
        enters: ["missing-index"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            { name: "t1", fields: [{ name: "f0", kind: "id", target: 0 }], indexes: [] },
          ],
          rules: [
            { table: "t1", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
    ],
  },
  resolve: resolveHistory,
  model: modelResolvePlan,
  driver: (plan, observe) => {
    const actual = runResolvePlanDriver(plan);
    const expected = modelResolvePlan(plan);
    if (expected.ok) {
      const hasExplicit = Object.values(plan.rulesObj).some((tr) =>
        Object.values(tr).some((s) => typeof s === "object" && s !== null && Boolean(s.index)),
      );
      if (hasExplicit) observe("reach", "explicit-index");
      else if (Object.keys(expected.into).length > 0) observe("reach", "shortest-index");
    } else {
      if (expected.reasons.some((r) => r.startsWith("bad-explicit-index:"))) {
        observe("reach", "bad-explicit-index");
      }
      if (expected.reasons.some((r) => r.startsWith("missing-index:"))) {
        observe("reach", "missing-index");
      }
    }
    observe("index", actual);
  },
  check: (_plan, observations, expected) => {
    const out = observations.find((o) => o.checkpoint === "index")?.value as any;
    if (!out) return violation("index", "missing index observation", "L3-index-resolution");
    if (expected.ok !== out.ok) {
      return violation("index", "index resolution validity disagreed with model", "L3-index-resolution", {
        actual: out,
        expected,
      });
    }
    if (expected.ok) {
      return differs("index", "L3-index-resolution", out.into, expected.into) ?? pass;
    }
    const msg = String(out.message ?? "");
    for (const prob of expected.problems) {
      for (const frag of prob.fragments) {
        if (!msg.includes(frag)) {
          return violation(
            "index",
            `error message missing expected fragment "${frag}" for ${prob.kind}`,
            "L3-index-resolution",
            { actual: msg, expected: frag },
          );
        }
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects-longer-index-when-shorter-exists",
      law: "L3-index-resolution",
      history: { constructed: "picks-shortest-prefix-index-over-longer-ones" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "index"
            ? {
                ...o,
                value: {
                  ok: true,
                  into: {
                    t0: [
                      {
                        child: "t1",
                        field: "f0",
                        parent: "t0",
                        action: "cascade",
                        index: "idx_a",
                        clear: null,
                      },
                    ],
                  },
                  maxRelations: 1,
                },
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 4: Ordering (restrict -> setNull -> cascade), maxRelations, and nested
// restrict allowPartialBlock opt-in
// ---------------------------------------------------------------------------

oracleProperty({
  id: "rules-ordering-and-nested-restrict",
  owns: ["src/client/rules.ts"],
  law: {
    statement:
      "For every valid plan, noAction is omitted from into, each parent's incoming relations are sorted restrict -> setNull -> cascade, maxRelations equals the largest incoming relation count across all parents, and a restrict targeting a cascade child throws unless allowPartialBlock is true.",
    authority:
      "DESIGN.md 'App-facing API', bullet 'Checks when the module loads' ('a `cascade` path that leads into a `restrict` throws unless it is marked { action: \"restrict\", allowPartialBlock: true }'); DESIGN.md 'Decided while building (2026-11-24)', bullet 'Per-step budget' (index ranges sized from maxRelations)",
    limits: "Relative order among two rules with the same action follows schema table/field order.",
  },
  histories: {
    arbitrary: rulesHistoryArb,
    states: ["ordered-all-actions", "nested-restrict-blocked", "nested-restrict-allowed"],
    runs: 60,
    fixedSeeds: [604],
    constructed: [
      {
        name: "sorts-cascade-setNull-restrict-into-restrict-setNull-cascade",
        enters: ["ordered-all-actions"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [
                { name: "f0", kind: "id", target: 0 },
                { name: "f1", kind: "optId", target: 0 },
                { name: "f2", kind: "id", target: 0 },
              ],
              indexes: [
                { name: "idx_a", firstField: "f0", extraFields: 0 },
                { name: "idx_b", firstField: "f1", extraFields: 0 },
                { name: "idx_c", firstField: "f2", extraFields: 0 },
              ],
            },
            {
              name: "t2",
              fields: [{ name: "f0", kind: "id", target: 1 }],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f1", action: "setNull", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t1", field: "f2", action: "restrict", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t2", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "restrict-under-cascade-without-opt-in-throws",
        enters: ["nested-restrict-blocked"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [{ name: "f0", kind: "id", target: 0 }],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
            {
              name: "t2",
              fields: [{ name: "f0", kind: "id", target: 1 }],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t2", field: "f0", action: "restrict", asObject: false, explicitIndex: "", allowPartialBlock: false },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "restrict-under-cascade-with-string-false-allowPartialBlock-throws",
        enters: ["nested-restrict-blocked"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [{ name: "f0", kind: "id", target: 0 }],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
            {
              name: "t2",
              fields: [{ name: "f0", kind: "id", target: 1 }],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t2", field: "f0", action: "restrict", asObject: true, explicitIndex: "", allowPartialBlock: "false" },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
      {
        name: "restrict-under-cascade-with-allowPartialBlock-accepted",
        enters: ["nested-restrict-allowed"],
        build: (): RulesHistory => ({
          tables: [
            { name: "t0", fields: [], indexes: [] },
            {
              name: "t1",
              fields: [{ name: "f0", kind: "id", target: 0 }],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
            {
              name: "t2",
              fields: [{ name: "f0", kind: "id", target: 1 }],
              indexes: [{ name: "idx_a", firstField: "f0", extraFields: 0 }],
            },
          ],
          rules: [
            { table: "t1", field: "f0", action: "cascade", asObject: false, explicitIndex: "", allowPartialBlock: false },
            { table: "t2", field: "f0", action: "restrict", asObject: true, explicitIndex: "", allowPartialBlock: true },
          ],
          useUnionTable: false,
          memberB: [],
          oddTable: "none",
          inheritedRuleTable: false,
        }),
      },
    ],
  },
  resolve: resolveHistory,
  model: modelResolvePlan,
  driver: (plan, observe) => {
    const actual = runResolvePlanDriver(plan);
    const expected = modelResolvePlan(plan);
    if (expected.ok) {
      const allRels = Object.values(expected.into).flat();
      const hasAllThree = Object.values(expected.into).some((list) => {
        const actions = new Set(list.map((r) => r.action));
        return actions.has("restrict") && actions.has("setNull") && actions.has("cascade");
      });
      if (hasAllThree) observe("reach", "ordered-all-actions");
      const cascadeChildren = new Set(
        allRels.filter((r) => r.action === "cascade").map((r) => r.child),
      );
      const hasNestedRestrictAllowed = allRels.some(
        (r) => r.action === "restrict" && cascadeChildren.has(r.parent),
      );
      if (hasNestedRestrictAllowed) observe("reach", "nested-restrict-allowed");
    } else if (expected.reasons.some((r) => r.startsWith("nested-restrict:"))) {
      observe("reach", "nested-restrict-blocked");
    }
    observe("order", actual);
  },
  check: (_plan, observations, expected) => {
    const out = observations.find((o) => o.checkpoint === "order")?.value as any;
    if (!out) return violation("order", "missing order observation", "L4-ordering-and-nested-restrict");
    if (expected.ok !== out.ok) {
      return violation("order", "ordering/restrict validity disagreed with model", "L4-ordering-and-nested-restrict", {
        actual: out,
        expected,
      });
    }
    if (expected.ok) {
      return (
        differs("order", "L4-ordering-and-nested-restrict", out.into, expected.into) ??
        differs("order", "L4-ordering-and-nested-restrict", out.maxRelations, expected.maxRelations) ??
        pass
      );
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects-wrong-maxRelations",
      law: "L4-ordering-and-nested-restrict",
      history: { constructed: "sorts-cascade-setNull-restrict-into-restrict-setNull-cascade" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "order"
            ? { ...o, value: { ...(o.value as any), maxRelations: 1 } }
            : o,
        ),
    },
  ],
});

void FIELD_NAMES;
