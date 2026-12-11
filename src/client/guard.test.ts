/// <reference types="vite/client" />
import { describe, expect, test } from "vitest";
import { convexTest } from "convex-test";
import {
  anyApi,
  componentsGeneric,
  defineSchema,
  defineTable,
  internalMutationGeneric,
  mutationGeneric,
  type DataModelFromSchemaDefinition,
  type GenericDatabaseWriterWithTable,
  type GenericMutationCtx,
  type MutationBuilder,
} from "convex/server";
import { ConvexError, v } from "convex/values";
import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { wrapDatabaseWriter } from "convex-helpers/server/rowLevelSecurity";
import { Triggers } from "convex-helpers/server/triggers";
import { defineCascade, DirectDeleteError, isDirectDeleteError } from "./index.js";
import type { ComponentApi } from "../component/_generated/component.js";
import component from "../test.js";

/**
 * The guard against the real thing: convex-helpers' row-level security and
 * Triggers wrappers, custom functions that pass on only `{ db }`, and errors
 * that cross `ctx.runMutation`. The oracle (`guard.oracle.ts`) owns the law;
 * these pin it to the libraries people stack the guard under.
 */

const schema = defineSchema({
  users: defineTable({ name: v.string() }),
  notes: defineTable({ userId: v.id("users"), body: v.string() }).index("by_userId", ["userId"]),
});
type DataModel = DataModelFromSchemaDefinition<typeof schema>;
type MutationCtx = GenericMutationCtx<DataModel>;

const rules = defineCascade(componentsGeneric().cascadeDelete as unknown as ComponentApi, schema, {
  notes: { userId: "cascade" },
});

const triggers = new Triggers<DataModel>();
// A trigger that does what the guard exists to stop.
triggers.register("notes", async (ctx, change) => {
  if (change.operation === "delete" && change.oldDoc.body === "rogue") {
    await ctx.db.delete("users", change.oldDoc.userId);
  }
});

const rawMutation = mutationGeneric as MutationBuilder<DataModel, "public">;
const rawInternalMutation = internalMutationGeneric as MutationBuilder<DataModel, "internal">;

/** Each way an app might stack wrappers over the guard. */
const stacks = {
  // The guard alone.
  guard: (ctx: MutationCtx) => rules.wrapDB(ctx),
  // Triggers outside the guard, passing on the whole ctx (what the README shows).
  triggers: (ctx: MutationCtx) => triggers.wrapDB(rules.wrapDB(ctx)),
  // The row-level-security pattern: the wrapper returns only `{ db }`.
  rlsDbOnly: (ctx: MutationCtx) => ({ db: wrapDatabaseWriter(ctx, rules.wrapDB(ctx).db, {}) }),
  // Triggers, but only its db is passed on.
  triggersDbOnly: (ctx: MutationCtx) => ({ db: triggers.wrapDB(rules.wrapDB(ctx)).db }),
  // Both, each passing on only its db.
  rlsOverTriggersDbOnly: (ctx: MutationCtx) => ({
    db: wrapDatabaseWriter(ctx, triggers.wrapDB(rules.wrapDB(ctx)).db, {}),
  }),
  // Passes on only db, and answers normalizeId itself: the step can't reach the guard.
  hidesGuard: (ctx: MutationCtx) => ({
    db: { ...rules.wrapDB(ctx).db, normalizeId: (_table: string, id: string) => id },
  }),
} as const;
type Stack = keyof typeof stacks;
const STACKS = Object.keys(stacks) as Stack[];

const describeError = (e: any) => ({
  isDirect: isDirectDeleteError(e),
  table: e?.table,
  relations: e?.relations,
});
const blocked = {
  isDirect: true,
  table: "users",
  relations: [{ child: "notes", field: "userId", action: "cascade" }],
};

/** The functions of one stack: its cascade step, and mutations that delete a user each way. */
function functionsFor(stack: Stack) {
  const wrap = customCtx(stacks[stack] as (ctx: MutationCtx) => { db: MutationCtx["db"] });
  const mutation = customMutation(rawMutation, wrap);
  const cascade = rules.client(anyApi.fns[`${stack}_step`] as any);
  const args = { id: v.id("users") };
  return {
    [`${stack}_step`]: rules.step(customMutation(rawInternalMutation, wrap)),
    [`${stack}_remove`]: mutation({
      args,
      handler: async (ctx, { id }) => await cascade.delete(ctx, "users", id),
    }),
    [`${stack}_removeAndCatch`]: mutation({
      args,
      handler: async (ctx, { id }) => {
        try {
          await cascade.delete(ctx, "users", id);
          return null;
        } catch (e) {
          return describeError(e);
        }
      },
    }),
    [`${stack}_direct`]: mutation({
      args,
      handler: async (ctx, { id }) => {
        await ctx.db.delete("users", id);
      },
    }),
    [`${stack}_directOneArg`]: mutation({
      args,
      handler: async (ctx, { id }) => {
        // eslint-disable-next-line @convex-dev/explicit-table-ids -- the 1-arg form is the point
        await ctx.db.delete(id);
      },
    }),
    [`${stack}_directAndCatch`]: mutation({
      args,
      handler: async (ctx, { id }) => {
        try {
          await ctx.db.delete("users", id);
          return null;
        } catch (e) {
          return describeError(e);
        }
      },
    }),
    [`${stack}_tableWriter`]: mutation({
      args,
      handler: async (ctx, { id }) => {
        // Convex types `table()` on the WithTable writer; the runtime writer always has it.
        const db = ctx.db as unknown as GenericDatabaseWriterWithTable<DataModel>;
        await db.table("users").delete(id);
      },
    }),
    // A table argument that isn't a name: Convex then deletes the row its id says.
    [`${stack}_noTable`]: mutation({
      args: { ...args, table: v.union(v.literal("undefined"), v.literal("null")) },
      handler: async (ctx, { id, table }) => {
        await (ctx.db.delete as any)(table === "null" ? null : undefined, id);
      },
    }),
    [`${stack}_tableWriterNoTable`]: mutation({
      args: { ...args, table: v.union(v.literal("undefined"), v.literal("null")) },
      handler: async (ctx, { id, table }) => {
        await (ctx.db as any).table(table === "null" ? null : undefined).delete(id);
      },
    }),
    [`${stack}_copiedDelete`]: mutation({
      args,
      handler: async (ctx, { id }) => {
        const copied = Object.getOwnPropertyDescriptor(ctx.db, "delete")?.value ?? { ...ctx.db }.delete;
        await copied("users", id);
      },
    }),
    [`${stack}_runAndCatch`]: mutation({
      args,
      handler: async (ctx, { id }) => {
        try {
          await ctx.runMutation(anyApi.fns[`${stack}_direct`], { id });
          return null;
        } catch (e) {
          return describeError(e);
        }
      },
    }),
  };
}

const fns = Object.assign({}, ...STACKS.map(functionsFor));
const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/fns.ts": async () => fns,
};

async function setup(noteBodies: string[] = ["a", "b"]) {
  const t = convexTest(schema, modules);
  component.register(t);
  const id = await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", { name: "u" });
    for (const body of noteBodies) await ctx.db.insert("notes", { userId, body });
    return userId;
  });
  const counts = () =>
    t.run(async (ctx) => ({
      users: (await ctx.db.query("users").collect()).length,
      notes: (await ctx.db.query("notes").collect()).length,
    }));
  return { t, id, counts };
}

describe("isDirectDeleteError", () => {
  const relations = [
    { child: "notes", field: "userId", parent: "users", action: "cascade", index: "by_userId", clear: null },
  ] as const;

  test("never throws, even for a frozen error", () => {
    const thrown = Object.freeze(new DirectDeleteError("users", relations));
    expect(isDirectDeleteError(thrown)).toBe(true);
    expect(thrown.table).toBe("users");
    // What arrives after ctx.runMutation or on a client: a plain ConvexError with the data.
    const received = Object.freeze(new ConvexError(thrown.data));
    expect(isDirectDeleteError(received)).toBe(true);
    expect(received.data).toEqual({
      kind: "directDelete",
      table: "users",
      relations: blocked.relations,
    });
  });

  test("puts table and relations back on the error a far side receives", () => {
    const received: unknown = new ConvexError(new DirectDeleteError("users", relations).data);
    expect(isDirectDeleteError(received) && [received.table, received.relations]).toEqual([
      "users",
      blocked.relations,
    ]);
  });
});

describe.each(STACKS)("cascade.wrapDB under the %s stack", (stack) => {
  const fn = (name: string) => anyApi.fns[`${stack}_${name}`];
  const hasTableWriter = stack === "guard" || stack === "hidesGuard";
  // A `delete` that can be copied off the writer: an own property, not a class method.
  const hasOwnDelete = hasTableWriter || stack === "triggers" || stack === "triggersDbOnly";

  test("ctx.db.delete on a protected table throws DirectDeleteError, 2-arg and 1-arg", async () => {
    const { t, id, counts } = await setup();
    await expect(t.mutation(fn("direct"), { id })).rejects.toThrow(
      /Cannot call ctx\.db\.delete\(\) directly on "users".*notes\.userId: cascade.*cascade\.delete/,
    );
    await expect(t.mutation(fn("directOneArg"), { id })).rejects.toThrow(
      /Cannot call ctx\.db\.delete\(\) directly on "users"/,
    );
    expect(await counts()).toEqual({ users: 1, notes: 2 });
  });

  test.runIf(hasTableWriter)("ctx.db.table(name).delete(id) is guarded too", async () => {
    const { t, id, counts } = await setup();
    await expect(t.mutation(fn("tableWriter"), { id })).rejects.toSatisfy(isDirectDeleteError);
    expect(await counts()).toEqual({ users: 1, notes: 2 });
  });

  test.runIf(hasOwnDelete)("a delete function copied off the writer is guarded too", async () => {
    const { t, id, counts } = await setup();
    await expect(t.mutation(fn("copiedDelete"), { id })).rejects.toSatisfy(isDirectDeleteError);
    expect(await counts()).toEqual({ users: 1, notes: 2 });
  });

  test.each(["undefined", "null"] as const)(
    "ctx.db.delete(%s, id) doesn't delete a protected row",
    async (table) => {
      const { t, id, counts } = await setup();
      const err = await t.mutation(fn("noTable"), { id, table }).catch((e) => e);
      // Wrappers above the guard may refuse a missing table name themselves.
      expect(err).toBeInstanceOf(Error);
      if (hasTableWriter) expect(isDirectDeleteError(err)).toBe(true);
      expect(await counts()).toEqual({ users: 1, notes: 2 });
    },
  );

  test.runIf(hasTableWriter).each(["undefined", "null"] as const)(
    "ctx.db.table(%s).delete(id) doesn't delete a protected row",
    async (table) => {
      const { t, id, counts } = await setup();
      await expect(t.mutation(fn("tableWriterNoTable"), { id, table })).rejects.toSatisfy(
        isDirectDeleteError,
      );
      expect(await counts()).toEqual({ users: 1, notes: 2 });
    },
  );

  test("isDirectDeleteError holds in the mutation and across ctx.runMutation", async () => {
    const { t, id } = await setup();
    expect(await t.mutation(fn("directAndCatch"), { id })).toEqual(blocked);
    expect(await t.mutation(fn("runAndCatch"), { id })).toEqual(blocked);
    // convex-test hands the test the error object the mutation threw, not a
    // copy sent to a client, so this only shows the error leaves the mutation
    // intact. What a client receives is the oracle's serialization round trip
    // (`crossFunctionBoundary` in guard.oracle.ts).
    const outOfTheMutation = await t.mutation(fn("direct"), { id }).catch((e) => e);
    expect(describeError(outOfTheMutation)).toEqual(blocked);
  });

  test.runIf(stack !== "hidesGuard")("cascade.delete deletes the row and what's under it", async () => {
    const { t, id, counts } = await setup();
    expect(await t.mutation(fn("remove"), { id })).toMatchObject({ status: "done", deleted: 3 });
    expect(await counts()).toEqual({ users: 0, notes: 0 });
  });

  test.runIf(stack === "hidesGuard")(
    "cascade.delete says the wrapper hides the guard, not to call cascade.delete",
    async () => {
      const { t, id, counts } = await setup();
      const err: Error = await t.mutation(fn("remove"), { id }).catch((e) => e);
      expect(isDirectDeleteError(err)).toBe(false);
      expect(err.message).toMatch(/cascade\.delete can't delete from "users".*passed on only \{ db \}.*normalizeId/);
      expect(await counts()).toEqual({ users: 1, notes: 2 });
    },
  );

  test.runIf(stack.startsWith("triggers") || stack === "rlsOverTriggersDbOnly")(
    "a trigger's direct delete during cascade.delete is a DirectDeleteError the caller can recognize",
    async () => {
      const { t, id, counts } = await setup(["a", "rogue"]);
      expect(await t.mutation(fn("removeAndCatch"), { id })).toEqual(blocked);
      await expect(t.mutation(fn("remove"), { id })).rejects.toSatisfy(isDirectDeleteError);
      expect(await counts()).toEqual({ users: 1, notes: 2 });
    },
  );
});
