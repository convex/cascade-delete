import { describe, expect, expectTypeOf, test } from "vitest";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { defineCascade } from "./index.js";
import { resolvePlan, type CascadeRules, type DataModelOf, type OnDelete } from "./rules.js";
import type { ComponentApi } from "../component/_generated/component.js";

const schema = defineSchema({
  teams: defineTable({ name: v.string() }),
  members: defineTable({
    teamId: v.id("teams"),
    managerId: v.optional(v.id("members")),
    avatar: v.optional(v.id("_storage")),
    tagIds: v.array(v.id("teams")),
  })
    .index("by_teamId", ["teamId"])
    .index("by_managerId", ["managerId"]),
  notes: defineTable({
    memberId: v.id("members"),
    editorId: v.id("members"),
    at: v.number(),
  })
    .index("by_memberId_and_at", ["memberId", "at"])
    // Both on purpose: the test checks the shorter one is picked.
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_memberId", ["memberId"]),
});

const ok = {
  members: { teamId: "cascade", managerId: "setNull", tagIds: "noAction" },
  notes: { memberId: "cascade", editorId: "noAction" },
} as const;

function problems(rules: any) {
  try {
    resolvePlan(schema, rules);
    return "";
  } catch (e) {
    return (e as Error).message;
  }
}

describe("resolvePlan", () => {
  test("finds the shortest index starting with each field", () => {
    const plan = resolvePlan(schema, ok as any);
    expect(plan.into.get("teams")).toEqual([
      expect.objectContaining({ child: "members", field: "teamId", index: "by_teamId" }),
    ]);
    const intoMembers = plan.into.get("members")!;
    // setNull sorts before cascade; noAction is left out.
    expect(intoMembers.map((r) => `${r.child}.${r.field}:${r.action}`)).toEqual([
      "members.managerId:setNull",
      "notes.memberId:cascade",
    ]);
    expect(intoMembers[0].clear).toBe("unset");
  });

  test("every v.id field needs a rule", () => {
    expect(problems({ members: ok.members })).toContain(
      `notes.memberId (v.id("members")) has no ON DELETE rule`,
    );
  });

  test("a field that acts needs an index, and the error says which to add", () => {
    expect(problems({ ...ok, notes: { memberId: "cascade", editorId: "cascade" } })).toContain(
      `.index("by_editorId", ["editorId"])`,
    );
  });

  test("setNull needs a field that can be null or missing", () => {
    expect(problems({ ...ok, members: { teamId: "setNull", managerId: "setNull" } })).toContain(
      "members.teamId uses setNull",
    );
  });

  test("ids nothing can act on have to be declared noAction", () => {
    const { tagIds: _tagIds, ...withoutTagIds } = ok.members;
    const missing = problems({ ...ok, members: withoutTagIds });
    expect(missing).toContain(`members.tagIds holds "teams" ids but has no ON DELETE rule`);
    expect(missing).toContain(`the only rule it can have is "noAction": it's an array of ids`);
    expect(missing).toContain(`Add members: { tagIds: "noAction" }`);
    const acting = problems({ ...ok, members: { ...ok.members, tagIds: "cascade" } });
    expect(acting).toContain(`members.tagIds can only be "noAction": it's an array of ids`);
    expect(acting).toContain("Use a join table");
  });

  test("storage ids can't have rules", () => {
    expect(problems({ ...ok, members: { ...ok.members, avatar: "cascade" } })).toContain(
      "isn't a v.id field of an app table",
    );
  });

  test("restrict under a cascade has to be allowed on purpose", () => {
    const rules = { ...ok, notes: { memberId: "cascade", editorId: "restrict" } };
    const withIndex = defineSchema({
      ...schema.tables,
      notes: defineTable({ memberId: v.id("members"), editorId: v.id("members"), at: v.number() })
        .index("by_memberId", ["memberId"])
        .index("by_editorId", ["editorId"]),
    });
    expect(() => resolvePlan(withIndex, rules as any)).toThrow("allowPartialBlock");
    expect(() =>
      resolvePlan(withIndex, {
        ...rules,
        notes: { memberId: "cascade", editorId: { action: "restrict", allowPartialBlock: true } },
      } as any),
    ).not.toThrow();
  });

  test("rules for fields or tables that don't exist are caught", () => {
    expect(problems({ ...ok, notes: { ...ok.notes, typo: "cascade" } })).toContain(
      "notes.typo has a rule but isn't a field",
    );
    expect(problems({ ...ok, ghosts: {} })).toContain(`"ghosts" has rules`);
  });

  test("tracks maxRelations across wide schemas", () => {
    const tables: Record<string, any> = {
      users: defineTable({ name: v.string() }),
    };
    const wideRules: Record<string, Record<string, "cascade">> = {};
    for (let i = 0; i < 20; i++) {
      tables[`child_${i}`] = defineTable({ userId: v.id("users") }).index("by_userId", [
        "userId",
      ]);
      wideRules[`child_${i}`] = { userId: "cascade" };
    }
    const plan = resolvePlan(defineSchema(tables), wideRules);
    expect(plan.maxRelations).toBe(20);
  });
});

describe("types", () => {
  const component = {} as ComponentApi;
  test("the rules are checked against the schema at compile time", () => {
    // Only type-checked, never run.
    const check = () => {
      defineCascade(component, schema, ok);
      // @ts-expect-error notes.editorId is missing
      defineCascade(component, schema, { ...ok, notes: { memberId: "cascade" } });
      // @ts-expect-error teamId can't be null, so no setNull
      defineCascade(component, schema, { ...ok, members: { ...ok.members, teamId: "setNull" } });
      // @ts-expect-error "delete" isn't an action
      defineCascade(component, schema, { ...ok, members: { ...ok.members, teamId: "delete" } });
    };
    expect(check).toBeTypeOf("function");
  });
});

/**
 * One field of every kind, to hold the `CascadeRules` type and `resolvePlan`
 * to the same answer: which fields need a rule, and which actions each takes.
 */
const kinds = defineSchema({
  users: defineTable({ name: v.string() }),
  teams: defineTable({ name: v.string() }),
  holders: defineTable({
    // One table's id: any action; setNull only when it can be null or missing.
    direct: v.id("users"),
    optional: v.optional(v.id("users")),
    nullable: v.union(v.id("users"), v.null()),
    sameTwice: v.union(v.id("users"), v.id("users")),
    // Ids nothing can act on: only "noAction".
    list: v.array(v.id("users")),
    optionalList: v.optional(v.array(v.id("users"))),
    eitherTable: v.union(v.id("users"), v.id("teams")),
    idOrText: v.union(v.id("users"), v.string()),
    idOrLiteral: v.union(v.id("users"), v.literal("nobody"), v.null()),
    idOrFile: v.union(v.id("users"), v.id("_storage")),
    nested: v.object({ ownerId: v.id("users"), blob: v.any() }),
    deep: v.array(v.object({ refs: v.optional(v.array(v.id("teams"))) })),
    byName: v.record(v.string(), v.id("users")),
    byUser: v.record(v.id("users"), v.number()),
    // No app-table id TypeScript can see: no rule.
    text: v.string(),
    flag: v.boolean(),
    big: v.int64(),
    blob: v.bytes(),
    nothing: v.null(),
    choice: v.union(v.literal("a"), v.literal("b")),
    words: v.array(v.string()),
    file: v.id("_storage"),
    files: v.array(v.union(v.id("_storage"), v.null())),
    anything: v.any(),
    maybeAnything: v.optional(v.any()),
    idOrAnything: v.union(v.id("users"), v.any()),
    listOfAnything: v.array(v.union(v.id("users"), v.any())),
    bag: v.object({ blob: v.any(), note: v.string() }),
    counts: v.record(v.string(), v.number()),
  })
    .index("by_direct", ["direct"])
    .index("by_optional", ["optional"])
    .index("by_nullable", ["nullable"])
    .index("by_sameTwice", ["sameTwice"]),
  // A table that is a union of objects: each field is the union of what its
  // members let it hold.
  events: defineTable(
    v.union(
      v.object({ kind: v.literal("joined"), userId: v.id("users"), teamId: v.id("teams") }),
      v.object({
        kind: v.literal("left"),
        userId: v.id("users"),
        teamId: v.optional(v.id("teams")),
        byId: v.union(v.id("users"), v.null()),
        subject: v.id("users"),
        witness: v.optional(v.id("users")),
      }),
      v.object({
        kind: v.literal("renamed"),
        byId: v.optional(v.union(v.id("users"), v.null())),
        subject: v.id("teams"),
        witness: v.union(v.id("users"), v.null()),
        note: v.string(),
      }),
    ),
  )
    .index("by_userId", ["userId"])
    .index("by_teamId", ["teamId"])
    .index("by_byId", ["byId"])
    .index("by_witness", ["witness"]),
  // Opaque to TypeScript, so no rules at all.
  loose: defineTable(v.any()),
  looseUnion: defineTable(v.union(v.object({ userId: v.id("users") }), v.any())),
});

type KindRules = CascadeRules<DataModelOf<typeof kinds>>;
type Allows<Spec> = { [A in OnDelete]: A extends Spec ? true : false };
type FieldNames<T extends "holders" | "events"> = T extends "holders"
  ? keyof (typeof kinds)["tables"]["holders"]["validator"]["fields"]
  : "kind" | "userId" | "teamId" | "byId" | "subject" | "witness" | "note";

const any4 = { cascade: true, setNull: true, restrict: true, noAction: true } as const;
const noSetNull = { cascade: true, setNull: false, restrict: true, noAction: true } as const;
const onlyNoAction = { cascade: false, setNull: false, restrict: false, noAction: true } as const;

/**
 * What the type allows, action by action. `satisfies` makes this table a
 * compile-time fact about `CascadeRules`: a wrong `true` or `false`, a
 * missing field, or an extra one is a type error.
 */
const typeAllows = {
  holders: {
    direct: noSetNull,
    optional: any4,
    nullable: any4,
    sameTwice: noSetNull,
    list: onlyNoAction,
    optionalList: onlyNoAction,
    eitherTable: onlyNoAction,
    idOrText: onlyNoAction,
    idOrLiteral: onlyNoAction,
    idOrFile: onlyNoAction,
    nested: onlyNoAction,
    deep: onlyNoAction,
    byName: onlyNoAction,
    byUser: onlyNoAction,
  },
  events: {
    // In every member that has it, and required: no setNull.
    userId: noSetNull,
    // Required in one member, optional in another: setNull can't clear both.
    teamId: noSetNull,
    // Every member that holds it accepts null.
    byId: any4,
    // users in one member, teams in another.
    subject: onlyNoAction,
    // One member can only drop it, the other can only null it.
    witness: noSetNull,
  },
} as const satisfies { [T in keyof KindRules]: { [F in keyof KindRules[T]]: Allows<KindRules[T][F]> } };

/** The fields the type gives no rule to. A field missing here, or one that has a rule, is a type error. */
const typeTakesNoRule = {
  holders: {
    text: null,
    flag: null,
    big: null,
    blob: null,
    nothing: null,
    choice: null,
    words: null,
    file: null,
    files: null,
    anything: null,
    maybeAnything: null,
    idOrAnything: null,
    listOfAnything: null,
    bag: null,
    counts: null,
  },
  events: { kind: null, note: null },
} as const satisfies {
  [T in "holders" | "events"]: Record<Exclude<FieldNames<T>, keyof KindRules[T]>, null>;
};

const validKindRules: KindRules = {
  holders: {
    direct: "cascade",
    optional: "setNull",
    nullable: { action: "setNull" },
    sameTwice: "restrict",
    list: "noAction",
    optionalList: "noAction",
    eitherTable: { action: "noAction" },
    idOrText: "noAction",
    idOrLiteral: "noAction",
    idOrFile: "noAction",
    nested: "noAction",
    deep: "noAction",
    byName: "noAction",
    byUser: "noAction",
  },
  events: {
    userId: "cascade",
    teamId: "restrict",
    byId: "setNull",
    subject: "noAction",
    witness: "cascade",
  },
};

describe("the rule type and resolvePlan agree, field kind by field kind", () => {
  const ACTIONS = ["cascade", "setNull", "restrict", "noAction"] as const;
  const accepts = (rules: unknown) => {
    try {
      resolvePlan(kinds, rules as any);
      return true;
    } catch {
      return false;
    }
  };
  const withRule = (table: "holders" | "events", field: string, spec: unknown) => {
    const tableRules: Record<string, unknown> = { ...validKindRules[table] };
    if (spec === undefined) delete tableRules[field];
    else tableRules[field] = spec;
    return { ...validKindRules, [table]: tableRules };
  };

  test("the rules the type accepts load", () => {
    expect(() => resolvePlan(kinds, validKindRules as any)).not.toThrow();
    // Only type-checked: the tables with rules are exactly these two.
    expectTypeOf<keyof KindRules>().toEqualTypeOf<"holders" | "events">();
  });

  for (const table of ["holders", "events"] as const) {
    for (const [field, allows] of Object.entries(typeAllows[table])) {
      test(`${table}.${field}: a rule is required, and each action is accepted iff the type allows it`, () => {
        expect(accepts(withRule(table, field, undefined))).toBe(false);
        for (const action of ACTIONS) {
          expect([action, accepts(withRule(table, field, action))]).toEqual([action, allows[action]]);
          expect([action, accepts(withRule(table, field, { action }))]).toEqual([action, allows[action]]);
        }
      });
    }
    for (const field of Object.keys(typeTakesNoRule[table])) {
      test(`${table}.${field}: no rule is owed, and none is accepted`, () => {
        expect(accepts(withRule(table, field, undefined))).toBe(true);
        for (const action of ACTIONS) {
          expect([action, accepts(withRule(table, field, action))]).toEqual([action, false]);
        }
      });
    }
  }

  test("tables TypeScript can't see into take no rules", () => {
    expect(accepts({ ...validKindRules, loose: { userId: "cascade" } })).toBe(false);
    expect(accepts({ ...validKindRules, looseUnion: { userId: "cascade" } })).toBe(false);
  });

  test("the type errors are the ones resolvePlan throws", () => {
    const component = {} as ComponentApi;
    // Only type-checked, never run.
    const check = () => {
      defineCascade(component, kinds, validKindRules);
      // @ts-expect-error a v.any() field has no rule
      defineCascade(component, kinds, { ...validKindRules, holders: { ...validKindRules.holders, anything: "noAction" } });
      const { list: _list, ...withoutList } = validKindRules.holders;
      // @ts-expect-error an array of ids needs its "noAction"
      defineCascade(component, kinds, { ...validKindRules, holders: withoutList });
      // @ts-expect-error an array of ids takes nothing but "noAction"
      defineCascade(component, kinds, { ...validKindRules, holders: { ...validKindRules.holders, list: "cascade" } });
      const { userId: _userId, ...withoutUserId } = validKindRules.events;
      // @ts-expect-error a union table's v.id field needs a rule
      defineCascade(component, kinds, { ...validKindRules, events: withoutUserId });
      // @ts-expect-error members disagree on how to clear witness, so no setNull
      defineCascade(component, kinds, { ...validKindRules, events: { ...validKindRules.events, witness: "setNull" } });
      // @ts-expect-error a v.any() table has no rules
      defineCascade(component, kinds, { ...validKindRules, loose: { userId: "cascade" } });
    };
    expect(check).toBeTypeOf("function");
  });
});
