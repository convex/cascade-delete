import { describe, expect, test } from "vitest";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { defineCascade } from "./index.js";
import { resolvePlan } from "./rules.js";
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
  members: { teamId: "cascade", managerId: "setNull" },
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

  test("arrays of ids and storage ids can't have rules", () => {
    expect(problems({ ...ok, members: { ...ok.members, tagIds: "cascade" } })).toContain(
      "Use a join table",
    );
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
      defineCascade(component, schema, { ...ok, members: { teamId: "setNull", managerId: "setNull" } });
      // @ts-expect-error "delete" isn't an action
      defineCascade(component, schema, { ...ok, members: { teamId: "delete", managerId: "setNull" } });
    };
    expect(check).toBeTypeOf("function");
  });
});
