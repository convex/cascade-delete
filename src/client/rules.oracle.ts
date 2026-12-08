/**
 * This oracle owns `resolvePlan`'s schema and rule validation promises—exhaustive
 * valid rules, `setNull` nullability and clearing mode, shortest-prefix index
 * selection, incoming relation ordering, `maxRelations`, and the nested `restrict`
 * opt-in guard—checked on the returned `Plan` or thrown validation error. It owns
 * `src/client/rules.ts`.
 *
 * ```ts
 * resolvePlan(schema, { notes: { userId: "cascade" } })
 * // → into["users"] = [{ child: "notes", field: "userId", action: "cascade", index: "by_userId", clear: null }]
 * resolvePlan(schema, { notes: { userId: "drop" } })
 * // → throws validation error (unknown action)
 * resolvePlan(schemaWithGhostId, { notes: { ghostId: "cascade" } })
 * // → throws validation error (target table missing from schema)
 * resolvePlan(schema, { notes: { authorId: "setNull" } })
 * // → clear: "unset" for v.optional(v.id), clear: "null" for v.union(v.id, v.null())
 * resolvePlan(schema, { payouts: { userId: "restrict" } })
 * // → throws unless allowPartialBlock: true when users is also a cascade child
 * ```
 *
 * Why do runtime typos slip past TypeScript? JavaScript callers, `as any` casts,
 * and Convex's `v.id("...")` (which accepts any string literal, even a misspelled
 * table name) can feed `resolvePlan` an unknown action like `"drop"` or a
 * `v.id("ghost")` pointing at no table in the schema. Without runtime checks,
 * an unknown action falls through to `cascade` in `walk` and a ghost target
 * silently never triggers.
 *
 * Four moving parts govern every plan: **field classification** (single-table
 * app `v.id`, optional/nullable `clear` mode, unsupported arrays/unions, system
 * tables), **rule validation** (exhaustive coverage, valid action strings, known
 * schema tables/fields), **index resolution** (explicit valid prefix index or
 * shortest prefix index on the child table), and **graph checks** (`restrict`
 * under `cascade` opt-in, `restrict → setNull → cascade` sort order, and
 * `maxRelations`).
 *
 * For every schema and rules object, every single-table non-system `v.id` field
 * requires one of `"cascade" | "setNull" | "restrict" | "noAction"`, and any
 * missing rule, invalid action string, unknown table/field in `rules`, rule on a
 * non-ID/unsupported/system field, or `v.id` targeting a table missing from the
 * schema causes `resolvePlan` to throw (README.md:46-58; DESIGN.md:53-68;
 * Decision by Mike Cann, GitHub mikecann, 2026-12-08: reject unknown action
 * strings and missing `v.id` target tables). For every `"setNull"` rule, the
 * field must accept `null` (`clear: "null"`) or be optional (`clear: "unset"`);
 * non-nullable fields throw (README.md:52-53; DESIGN.md:63-64). For every active
 * rule, an explicit `index` must exist on the child table and start with the
 * field, otherwise the shortest index starting with the field is selected, and
 * missing indexes throw (README.md:49-51; DESIGN.md:61-62). In every valid plan,
 * `"noAction"` is omitted from `into`, each parent's incoming relations are
 * ordered `restrict → setNull → cascade`, `maxRelations` equals the maximum
 * incoming relation count across parents, and a `restrict` targeting a table that
 * is also a `cascade` child throws unless `allowPartialBlock: true`
 * (DESIGN.md:66-68, 259).
 *
 * The model computes field classification, errors, index selection, ordering, and
 * `maxRelations` directly from the declarative history spec without importing
 * `src/client/rules.ts`. The driver builds real Convex `defineSchema`/`defineTable`
 * objects, invokes `resolvePlan`, and records either `{ ok: true, plan }` or
 * `{ ok: false, message }`.
 *
 * Limits: top-level union tables (`defineTable(v.union(...))`), nested object IDs
 * (`v.object({ id: v.id(...) })`), and extra properties on `"noAction"` specs are
 * outside this oracle's domain.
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
  | "stringUnion";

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

type RulesHistory = {
  tables: ReadonlyArray<TableDef>;
  rules: ReadonlyArray<RuleEntry>;
  useUnionTable: boolean;
  inheritedRuleTable: boolean;
};

const TABLE_NAMES = ["t0", "t1", "t2"] as const;
const FIELD_NAMES = ["f0", "f1", "f2"] as const;
const TARGET_NAMES = ["t0", "t1", "t2", "ghost", "toString"] as const;

const fieldDefArb: fc.Arbitrary<FieldDef> = fc.record({
  name: fc.constantFrom<string>("f0", "f1", "f2"),
  kind: fc.constantFrom<FieldKind>(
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
  ),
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
  fields: NormField[];
  indexes: NormIndex[];
  isUnionTable: boolean;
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

    tables.push({
      name: t.name,
      fields,
      indexes,
      isUnionTable: h.useUnionTable && ti === 0 && fields.length === 0,
    });
  }

  // Ensure at least one table exists in the schema.
  if (tables.length === 0) {
    tables.push({ name: TABLE_NAMES[0], fields: [], indexes: [], isUnionTable: false });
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

function classifyModelField(
  f: NormField,
):
  | { kind: "id"; table: string; clear: "null" | "unset" | null }
  | { kind: "unsupported"; hint: string }
  | { kind: "none" } {
  switch (f.kind) {
    case "string":
    case "stringArray":
    case "stringUnion":
      return { kind: "none" };
    case "systemId":
    case "nullSystemId":
      return { kind: "id", table: "_storage", clear: f.kind === "nullSystemId" ? "null" : null };
    case "id":
      return { kind: "id", table: f.target, clear: null };
    case "optId":
      return { kind: "id", table: f.target, clear: "unset" };
    case "nullId":
    case "optNullId":
    case "nestedNullId":
      return { kind: "id", table: f.target, clear: "null" };
    case "dupIdUnion":
      return { kind: "id", table: f.target, clear: null };
    case "optDupIdUnion":
      return { kind: "id", table: f.target, clear: "unset" };
    case "multiTableUnion":
    case "mixedUnion":
      return { kind: "unsupported", hint: "union of different types" };
    case "idArray":
      return { kind: "unsupported", hint: "array of ids" };
  }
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
    const fieldMap = new Map(table.fields.map((f) => [f.name, f]));
    const tableRules = Object.hasOwn(plan.rulesObj, table.name) ? plan.rulesObj[table.name] : {};

    if (!table.isUnionTable) {
      for (const f of table.fields) {
        const info = classifyModelField(f);
        const spec = Object.hasOwn(tableRules, f.name) ? tableRules[f.name] : undefined;

        if (info.kind === "unsupported") {
          if (spec !== undefined) {
            addProblem(`unsupported:${table.name}.${f.name}`, `${table.name}.${f.name}`, info.hint);
          }
          continue;
        }
        if (info.kind === "none" || info.table.startsWith("_")) {
          if (spec !== undefined) {
            addProblem(
              `non-id:${table.name}.${f.name}`,
              `${table.name}.${f.name}`,
              "isn't a v.id field",
            );
          }
          continue;
        }
        if (!schemaTableNames.has(info.table)) {
          addProblem(
            `missing-target:${table.name}.${f.name}->${info.table}`,
            `${table.name}.${f.name}`,
            `isn't a table in the schema`,
          );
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
        const s =
          typeof spec === "string"
            ? { action: spec }
            : spec && typeof spec === "object"
              ? spec
              : { action: spec };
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
    }

    for (const ruleField of Object.keys(tableRules)) {
      if (table.isUnionTable || !fieldMap.has(ruleField)) {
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
  }
}

function runResolvePlanDriver(plan: ResolvedRulesPlan) {
  const tablesDef: Record<string, any> = {};
  for (const t of plan.tables) {
    let td: any;
    if (t.isUnionTable) {
      td = defineTable(
        v.union(v.object({ kind: v.literal("a") }), v.object({ kind: v.literal("b") })),
      );
    } else {
      const fieldsObj: Record<string, any> = {};
      for (const f of t.fields) {
        fieldsObj[f.name] = buildValidator(f);
      }
      td = defineTable(fieldsObj);
    }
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
      "For every schema and rules object, resolvePlan accepts iff every single-table non-system v.id field targets a table in schema.tables and has a valid action ('cascade' | 'setNull' | 'restrict' | 'noAction'), with no unknown tables/fields and no rules on non-ID, unsupported, or system fields.",
    authority:
      "README.md:46-58; DESIGN.md:53-68; Decision by Mike Cann (GitHub mikecann), 2026-12-08: reject unknown action strings and missing v.id target tables",
    limits: "Top-level union tables and nested object IDs are ignored.",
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
    if (expected.ok) observe("reach", "valid-plan");
    else {
      if (expected.reasons.some((r) => r.startsWith("missing-rule:"))) observe("reach", "missing-rule");
      if (expected.reasons.some((r) => r.startsWith("invalid-action:"))) observe("reach", "invalid-action");
      if (expected.reasons.some((r) => r.startsWith("missing-target:"))) observe("reach", "missing-target-table");
      if (expected.reasons.some((r) => r.startsWith("unknown-table:") || r.startsWith("unknown-field:"))) {
        observe("reach", "unknown-table-or-field");
      }
      if (expected.reasons.some((r) => r.startsWith("unsupported:") || r.startsWith("non-id:"))) {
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
      "For every setNull rule, resolvePlan accepts iff the field is optional (clear: 'unset') or accepts null via union (clear: 'null', taking precedence over optional); non-nullable fields throw.",
    authority: "README.md:52-53; DESIGN.md:63-64",
    limits: "Applies to top-level single-table v.id fields.",
  },
  histories: {
    arbitrary: rulesHistoryArb,
    states: ["setNull-unset", "setNull-null", "setNull-opt-null", "setNull-rejected"],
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
          const fld = tbl?.fields.find((f) => f.name === r.field);
          return fld?.kind === "optNullId";
        });
        observe("reach", hasOptNull ? "setNull-opt-null" : "setNull-null");
      }
    } else if (expected.reasons.some((r) => r.startsWith("non-nullable-setNull:"))) {
      observe("reach", "setNull-rejected");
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
    authority: "README.md:49-51; DESIGN.md:61-62",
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
    authority: "DESIGN.md:66-68, 259",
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
