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
 * Where TypeScript sees only `any`, the type can't know whether a `v.id` is
 * written beside the `v.any()`: it accepts a `"noAction"` there without
 * demanding it. `resolvePlan` accepts it there too, and asks for it where a
 * `v.id` is written.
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
    // A v.id beside a v.any(): only "noAction", which the type can't demand.
    idOrAnything: v.union(v.id("users"), v.any()),
    nullableIdOrAnything: v.optional(v.union(v.id("users"), v.null(), v.any())),
    listOfAnything: v.array(v.union(v.id("users"), v.any())),
    // A v.any() with no v.id beside it: "noAction" if you like, and no rule owed.
    anything: v.any(),
    maybeAnything: v.optional(v.any()),
    listOfAnythingElse: v.array(v.any()),
    bag: v.object({ blob: v.any(), note: v.string() }),
    byAnything: v.record(v.string(), v.any()),
    fileOrAnything: v.union(v.id("_storage"), v.any()),
    // No id of an app table, and nothing hidden: no rule.
    text: v.string(),
    flag: v.boolean(),
    big: v.int64(),
    blob: v.bytes(),
    nothing: v.null(),
    choice: v.union(v.literal("a"), v.literal("b")),
    words: v.array(v.string()),
    file: v.id("_storage"),
    files: v.array(v.union(v.id("_storage"), v.null())),
    counts: v.record(v.string(), v.number()),
  })
    .index("by_direct", ["direct"])
    .index("by_optional", ["optional"])
    .index("by_nullable", ["nullable"])
    .index("by_sameTwice", ["sameTwice"])
    .index("by_idOrAnything", ["idOrAnything"]),
  // A table that is a union of objects: each field is the union of what its
  // members let it hold.
  events: defineTable(
    v.union(
      v.object({
        kind: v.literal("joined"),
        userId: v.id("users"),
        teamId: v.id("teams"),
        actor: v.id("users"),
        // A string here and v.any() in another member: still nothing but any.
        extra: v.optional(v.array(v.any())),
      }),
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
        actor: v.any(),
        payload: v.any(),
        extra: v.string(),
      }),
    ),
  )
    .index("by_userId", ["userId"])
    .index("by_teamId", ["teamId"])
    .index("by_byId", ["byId"])
    .index("by_witness", ["witness"])
    .index("by_actor", ["actor"]),
  // Opaque to TypeScript, and no v.id written in it: no rules at all.
  loose: defineTable(v.any()),
});

type KindRules = CascadeRules<DataModelOf<typeof kinds>>;
type Allows<Spec> = { [A in OnDelete]: A extends Spec ? true : false };
/** The fields whose rule the type accepts without demanding it. */
type NotDemanded<Rules> = {
  [F in keyof Rules]-?: Record<never, never> extends Pick<Rules, F> ? F : never;
}[keyof Rules];
type FieldNames<T extends "holders" | "events"> = T extends "holders"
  ? keyof (typeof kinds)["tables"]["holders"]["validator"]["fields"]
  : "kind" | "userId" | "teamId" | "byId" | "subject" | "witness" | "note" | "actor" | "payload" | "extra";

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
    idOrAnything: onlyNoAction,
    nullableIdOrAnything: onlyNoAction,
    listOfAnything: onlyNoAction,
    anything: onlyNoAction,
    maybeAnything: onlyNoAction,
    listOfAnythingElse: onlyNoAction,
    bag: onlyNoAction,
    byAnything: onlyNoAction,
    fileOrAnything: onlyNoAction,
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
    // A v.id in one member, v.any() in another.
    actor: onlyNoAction,
    payload: onlyNoAction,
    // v.any() inside an array in one member, a string in another.
    extra: onlyNoAction,
  },
} as const satisfies {
  [T in keyof KindRules]-?: { [F in keyof KindRules[T]]-?: Allows<NonNullable<KindRules[T][F]>> };
};

/**
 * The fields where TypeScript sees only `any`, so the type accepts a
 * `"noAction"` and can't demand it (every other field of `typeAllows` is
 * demanded). `resolvePlan` accepts the same `"noAction"` on every one of
 * them, and nothing else. The one thing it adds: the rule is `"owed"` where a
 * `v.id` of an app table is written beside the `v.any()`, and `"optional"`
 * where none is. A field missing here, or one the type demands, is a type
 * error.
 */
const whereTypeSeesAny = {
  holders: {
    idOrAnything: "owed",
    nullableIdOrAnything: "owed",
    listOfAnything: "owed",
    anything: "optional",
    maybeAnything: "optional",
    listOfAnythingElse: "optional",
    bag: "optional",
    byAnything: "optional",
    fileOrAnything: "optional",
  },
  events: { actor: "owed", payload: "optional", extra: "optional" },
} as const satisfies {
  [T in "holders" | "events"]: Record<NotDemanded<KindRules[T]>, "owed" | "optional">;
};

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
    idOrAnything: "noAction",
    nullableIdOrAnything: { action: "noAction" },
    listOfAnything: "noAction",
  },
  events: {
    userId: "cascade",
    teamId: "restrict",
    byId: "setNull",
    subject: "noAction",
    witness: "cascade",
    actor: "noAction",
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
    // Only type-checked: the tables with rules are exactly these two, and both are demanded.
    expectTypeOf<keyof KindRules>().toEqualTypeOf<"holders" | "events">();
    expectTypeOf<NotDemanded<KindRules>>().toEqualTypeOf<never>();
  });

  for (const table of ["holders", "events"] as const) {
    const seesAny: Record<string, "owed" | "optional"> = whereTypeSeesAny[table];
    const owed = Object.entries(typeAllows[table]).filter(([field]) => seesAny[field] !== "optional");
    const optional = Object.entries(typeAllows[table]).filter(([field]) => seesAny[field] === "optional");
    for (const [field, allows] of owed) {
      test(`${table}.${field}: a rule is required, and each action is accepted iff the type allows it`, () => {
        expect(accepts(withRule(table, field, undefined))).toBe(false);
        for (const action of ACTIONS) {
          expect([action, accepts(withRule(table, field, action))]).toEqual([action, allows[action]]);
          expect([action, accepts(withRule(table, field, { action }))]).toEqual([action, allows[action]]);
        }
      });
    }
    for (const [field, allows] of optional) {
      test(`${table}.${field}: no rule is owed, and each action is accepted iff the type allows it`, () => {
        expect(accepts(withRule(table, field, undefined))).toBe(true);
        for (const action of ACTIONS) {
          expect([action, accepts(withRule(table, field, action))]).toEqual([action, allows[action]]);
          expect([action, accepts(withRule(table, field, { action }))]).toEqual([action, allows[action]]);
        }
        // Saying "noAction" of it changes nothing about the plan.
        expect(resolvePlan(kinds, withRule(table, field, "noAction") as any)).toEqual(
          resolvePlan(kinds, validKindRules as any),
        );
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

  test("a missing rule for a v.id beside a v.any() names the table, the field and the fix", () => {
    const messageWithout = (table: "holders" | "events", field: string) => {
      try {
        resolvePlan(kinds, withRule(table, field, undefined) as any);
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(messageWithout("holders", "idOrAnything")).toContain(
      `holders.idOrAnything holds "users" ids but has no ON DELETE rule, and the only rule it can have is "noAction": it also takes v.any()`,
    );
    expect(messageWithout("holders", "idOrAnything")).toContain(
      `Add holders: { idOrAnything: "noAction" }`,
    );
    expect(messageWithout("events", "actor")).toContain(
      `events.actor holds "users" ids but has no ON DELETE rule`,
    );
    expect(messageWithout("holders", "listOfAnything")).toContain(
      `holders.listOfAnything holds "users" ids but has no ON DELETE rule`,
    );
  });

  test("any other action on a field that takes v.any() says why only \"noAction\" will do", () => {
    const messageWith = (table: "holders" | "events", field: string, spec: unknown) => {
      try {
        resolvePlan(kinds, withRule(table, field, spec) as any);
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(messageWith("holders", "anything", "cascade")).toContain(
      `holders.anything can only be "noAction": it takes v.any()`,
    );
    expect(messageWith("holders", "bag", { action: "setNull" })).toContain(
      `holders.bag can only be "noAction": it takes v.any()`,
    );
    expect(messageWith("events", "payload", "restrict")).toContain(
      `events.payload can only be "noAction": it takes v.any()`,
    );
    // A field with no v.any() in it still takes no rule at all.
    expect(messageWith("holders", "text", "noAction")).toContain(
      "holders.text isn't a v.id field of an app table, so remove its rule.",
    );
  });

  test("tables TypeScript can't see into take no rules", () => {
    expect(accepts({ ...validKindRules, loose: { userId: "cascade" } })).toBe(false);
    expect(accepts({ ...validKindRules, loose: { userId: "noAction" } })).toBe(false);
  });

  test("the type errors are the ones resolvePlan throws", () => {
    const component = {} as ComponentApi;
    // Only type-checked, never run.
    const check = () => {
      defineCascade(component, kinds, validKindRules);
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
      // @ts-expect-error not even "noAction"
      defineCascade(component, kinds, { ...validKindRules, loose: { userId: "noAction" } });
      // @ts-expect-error a field with no id and no v.any() has no rule
      defineCascade(component, kinds, { ...validKindRules, holders: { ...validKindRules.holders, text: "noAction" } });
    };
    expect(check).toBeTypeOf("function");
  });

  test("where TypeScript sees any, the type takes a \"noAction\" and can't demand it", () => {
    const component = {} as ComponentApi;
    // Only type-checked, never run: resolvePlan refuses the first of these.
    const check = () => {
      const { idOrAnything: _idOrAnything, ...withoutIdOrAnything } = validKindRules.holders;
      // The startup error asks for this one; the type can't.
      defineCascade(component, kinds, { ...validKindRules, holders: withoutIdOrAnything });
      // resolvePlan takes this one too: a v.any() may hold ids, and "noAction" says so.
      defineCascade(component, kinds, { ...validKindRules, holders: { ...validKindRules.holders, anything: "noAction" } });
      // @ts-expect-error a v.id beside a v.any() takes nothing but "noAction"
      defineCascade(component, kinds, { ...validKindRules, holders: { ...validKindRules.holders, idOrAnything: "cascade" } });
      // @ts-expect-error neither does a v.any() field
      defineCascade(component, kinds, { ...validKindRules, holders: { ...validKindRules.holders, anything: "setNull" } });
      // @ts-expect-error nor a union table's field that one member leaves to v.any()
      defineCascade(component, kinds, { ...validKindRules, events: { ...validKindRules.events, actor: "restrict" } });
    };
    expect(check).toBeTypeOf("function");
  });
});

/**
 * Tables whose rows aren't all objects with named fields. A Convex deployment
 * refuses to push these schemas (a table's validator must be an object, a
 * union of objects, or `v.any()`), but `defineTable` takes them and so does
 * convex-test, so the type and `resolvePlan` still have to agree: where a
 * `v.id` is written in such a table, the startup error is the answer, and no
 * rules object satisfies the type.
 *
 * Two cases TypeScript can't tell apart from tables that load, so only the
 * startup error speaks: `v.any()` rows beside rows with a `v.id` (the row type
 * is `any`), and a `v.id` beside a `v.any()` inside a record (the value type
 * is `any`).
 */
const fieldless = {
  users: defineTable({ name: v.string() }),
  // A v.id is written in rows that have no field to put a rule on.
  byName: defineTable(v.record(v.string(), v.id("users"))),
  byUser: defineTable(v.record(v.id("users"), v.number())),
  mixed: defineTable(
    v.union(v.object({ userId: v.id("users") }), v.record(v.string(), v.string())),
  ),
  mixedAny: defineTable(
    v.union(v.object({ userId: v.id("users") }), v.record(v.string(), v.any())),
  ),
  // The same when the record's key takes a literal as well: one named key
  // doesn't give the other rows a field.
  byUserOrGuest: defineTable(v.record(v.union(v.id("users"), v.literal("guest")), v.number())),
  ownerByUserOrGuest: defineTable(
    v.record(v.union(v.id("users"), v.literal("guest")), v.id("users")),
  ),
  mixedKeyed: defineTable(
    v.union(
      v.object({ userId: v.id("users") }),
      v.record(v.union(v.id("_storage"), v.literal("default")), v.string()),
    ),
  ),
  // The same, where TypeScript sees only `any`.
  looseUnion: defineTable(v.union(v.object({ userId: v.id("users") }), v.any())),
  hiddenInRecord: defineTable(v.record(v.string(), v.union(v.id("users"), v.any()))),
  // No v.id written in them: no rules, and they load.
  counts: defineTable(v.record(v.string(), v.number())),
  loose: defineTable(v.any()),
  notesOrCounts: defineTable(
    v.union(v.object({ note: v.string() }), v.record(v.string(), v.any())),
  ),
  byFileOrDefault: defineTable(
    v.record(v.union(v.id("_storage"), v.literal("default")), v.string()),
  ),
};
const fieldlessSchema = defineSchema(fieldless);
type FieldlessRules = CascadeRules<DataModelOf<typeof fieldlessSchema>>;
/** Whether a rules object for one table satisfies the type. */
type Satisfies<T extends keyof FieldlessRules, Rules> = Rules extends FieldlessRules[T] ? true : false;

describe("the rule type and resolvePlan agree on tables whose rows aren't all objects", () => {
  const REJECTED_BY_BOTH = [
    "byName",
    "byUser",
    "mixed",
    "mixedAny",
    "byUserOrGuest",
    "ownerByUserOrGuest",
    "mixedKeyed",
  ] as const;
  const REJECTED_AT_STARTUP_ONLY = ["looseUnion", "hiddenInRecord"] as const;
  const NO_RULES = ["counts", "loose", "notesOrCounts", "byFileOrDefault"] as const;
  const load = (table: keyof typeof fieldless, rules: unknown) => {
    const schema = defineSchema({ users: fieldless.users, [table]: fieldless[table] });
    try {
      resolvePlan(schema, rules as any);
      return "loads";
    } catch (e) {
      return (e as Error).message;
    }
  };

  test.each([...REJECTED_BY_BOTH, ...REJECTED_AT_STARTUP_ONLY])(
    "%s: a v.id is written in it, so it is a startup error whatever the rules",
    (table) => {
      for (const rules of [
        {},
        { [table]: {} },
        { [table]: { userId: "noAction" } },
        { [table]: { userId: "cascade" } },
      ]) {
        expect(load(table, rules)).toContain(`"${table}" holds ids`);
      }
    },
  );

  test("the startup error says which rows have no fields, and what to define instead", () => {
    expect(load("byName", {})).toContain("v.record");
    expect(load("mixed", {})).toContain("v.record");
    expect(load("looseUnion", {})).toContain("v.any()");
    for (const table of [...REJECTED_BY_BOTH, ...REJECTED_AT_STARTUP_ONLY]) {
      expect(load(table, {})).toContain("Define it with defineTable({ ... }) or a v.union of v.object(...)s");
    }
  });

  test.each(NO_RULES)("%s: no v.id is written in it, so it loads and takes no rules", (table) => {
    expect(load(table, {})).toBe("loads");
    expect(load(table, { [table]: { note: "noAction" } })).toContain(`${table}.note has a rule but isn't a field`);
  });

  test("no rules object satisfies the type for a table resolvePlan always rejects", () => {
    // Only type-checked. The demanded tables are exactly the ones TypeScript can see a v.id in.
    expectTypeOf<keyof FieldlessRules>().toEqualTypeOf<(typeof REJECTED_BY_BOTH)[number]>();
    expectTypeOf<
      {
        [T in keyof FieldlessRules]:
          | Satisfies<T, Record<never, never>>
          | Satisfies<T, { userId: "noAction" }>
          | Satisfies<T, { userId: "cascade" }>
          | Satisfies<T, { guest: "noAction" }>
          | Satisfies<T, { guest: "cascade" }>
          | Satisfies<T, { [field: string]: "noAction" }>;
      }[keyof FieldlessRules]
    >().toEqualTypeOf<false>();
    const component = {} as ComponentApi;
    const check = () => {
      // @ts-expect-error the tables are demanded
      defineCascade(component, fieldlessSchema, {});
      // @ts-expect-error and nothing satisfies them
      defineCascade(component, fieldlessSchema, { byName: {}, byUser: {}, mixed: {}, mixedAny: {} });
    };
    expect(check).toBeTypeOf("function");
  });
});
