/// <reference types="vite/client" />
import { describe, expect, expectTypeOf, test } from "vitest";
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
import { ConvexError, convexToJson, v } from "convex/values";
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
// The same mistake through a guard the handler put on its own ctx, on another
// row of the table being deleted from.
triggers.register("users", async (ctx, change) => {
  if (change.operation === "delete" && change.oldDoc.name === "takes a friend along") {
    const friend = await ctx.db.query("users").first();
    if (friend) await rules.wrapDB(ctx).db.delete("users", friend._id);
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

/** All a client gets of a `DirectDeleteError`, and all that crosses `ctx.runMutation`. */
const TAG = { kind: "@convex-dev/cascade-delete:directDelete" } as const;
const describeError = (e: any) => ({ isDirect: isDirectDeleteError(e), data: e?.data });
const blocked = { isDirect: true, data: TAG };
/** What the function that made the error has on top: the instance, and what it names. */
const describeInstance = (e: unknown) =>
  e instanceof DirectDeleteError ? { table: e.table, relations: e.relations, message: e.message } : null;
const usersRelations = [{ child: "notes", field: "userId", action: "cascade" }];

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
    [`${stack}_directAndInspect`]: mutation({
      args,
      handler: async (ctx, { id }) => {
        try {
          await ctx.db.delete("users", id);
          return null;
        } catch (e) {
          return describeInstance(e);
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

const filteredMutation = customMutation(
  rawMutation,
  customCtx((ctx) => ({
    db: wrapDatabaseWriter(ctx, rules.wrapDB(ctx).db, { notes: { read: async () => false } }),
  })),
);
const fns = Object.assign({
  removeWithFilteredReads: filteredMutation({
    args: { id: v.id("users") },
    handler: async (ctx, { id }) => {
      const user = await ctx.db.get("users", id);
      if (!user || user.name !== "u") throw new Error("Permission denied");
      const visible = await ctx.db.query("notes").first();
      const cascade = rules.client(anyApi.fns.triggers_step as any);
      return { visible, result: await cascade.delete(ctx, "users", id) };
    },
  }),
}, ...STACKS.map(functionsFor));
const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/fns.ts": async () => fns,
};

async function setup(noteBodies: string[] = ["a", "b"], name = "u") {
  const t = convexTest(schema, modules);
  component.register(t);
  const id = await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", { name });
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

test("the step builder requires an internal mutation", () => {
  expectTypeOf(rawMutation).not.toMatchTypeOf<Parameters<typeof rules.step>[0]>();
  expect(() => rules.step(rawMutation as any)).toThrow("internalMutation");
  expect(rules.step(rawInternalMutation).isInternal).toBe(true);
});

test("filter reads on the caller while the internal step sees all children", async () => {
  const { t, id, counts } = await setup();
  const result = await t.mutation(anyApi.fns.removeWithFilteredReads, { id });
  expect(result).toMatchObject({ visible: null, result: { status: "done", deleted: 3 } });
  expect(await counts()).toEqual({ users: 0, notes: 0 });
  const denied = await setup(["hidden"], "other");
  await expect(denied.t.mutation(anyApi.fns.removeWithFilteredReads, { id: denied.id }))
    .rejects.toThrow("Permission denied");
  expect(await denied.counts()).toEqual({ users: 1, notes: 1 });
});

describe("copying a guarded db", () => {
  /** A db with a getter that can't be reconfigured and a setter with no getter, neither of them the guard's business. */
  const fakeDb = () => {
    const deleted: unknown[][] = [];
    const db: Record<string, unknown> = {
      normalizeId: (table: string, id: string) => (id.startsWith(`${table}:`) ? id : null),
      delete: async (...args: unknown[]) => {
        deleted.push(args);
      },
    };
    Object.defineProperty(db, "system", { get: () => "system reader", enumerable: true });
    Object.defineProperty(db, "onWrite", { set: () => {}, enumerable: true, configurable: true });
    return { db, deleted };
  };
  const REFUSAL = (prop: string) =>
    new RegExp(
      `^cascade\\.wrapDB can't guard .*"${prop}".*non-configurable getter.*configurable: true`,
      "s",
    );

  test("a spread, Object.assign and a descriptor copy leave the db's other properties as they are", async () => {
    const { db, deleted } = fakeDb();
    const guarded = rules.wrapDB({ db } as any).db as any;
    expect({ ...guarded }.system).toBe("system reader");
    expect(Object.assign({}, guarded).system).toBe("system reader");
    const own = Object.getOwnPropertyDescriptors(guarded);
    expect(own.system).toEqual(Object.getOwnPropertyDescriptor(db, "system"));
    expect(own.onWrite).toEqual(Object.getOwnPropertyDescriptor(db, "onWrite"));
    expect(own.onWrite.get).toBeUndefined();
    // The copies are as guarded as the db.
    for (const copy of [{ ...guarded }, Object.assign({}, guarded), Object.defineProperties({}, own)]) {
      await expect(copy.delete("users", "users:1")).rejects.toSatisfy(isDirectDeleteError);
      expect(copy.system).toBe("system reader");
    }
    expect(deleted).toEqual([]);
  });

  test("a db whose delete the guard can't stand in for is refused by name, not wrapped", async () => {
    // Behind a getter that isn't configurable: a copy would get that getter, and the unguarded delete.
    const { db: locked } = fakeDb();
    const lockedDelete = locked.delete;
    delete locked.delete;
    Object.defineProperty(locked, "delete", { get: () => lockedDelete, enumerable: true });
    expect(() => rules.wrapDB({ db: locked } as any)).toThrow(REFUSAL("delete"));
    // Frozen: a Proxy may not answer for a frozen method with another one.
    const { db: frozen } = fakeDb();
    expect(() => rules.wrapDB({ db: Object.freeze(frozen) } as any)).toThrow(REFUSAL("delete"));
    // A getter that is configurable is replaced, and its copies are guarded.
    const { db: open, deleted } = fakeDb();
    const openDelete = open.delete;
    Object.defineProperty(open, "delete", { get: () => openDelete, enumerable: true, configurable: true });
    const guarded = rules.wrapDB({ db: open } as any).db as any;
    const copy: any = Object.defineProperties({}, Object.getOwnPropertyDescriptors(guarded));
    await expect(copy.delete("users", "users:1")).rejects.toSatisfy(isDirectDeleteError);
    expect(deleted).toEqual([]);
  });

  test("a table writer whose delete the guard can't stand in for is refused when db.table(name) is called", () => {
    const { db } = fakeDb();
    db.table = () => Object.defineProperty({}, "delete", { get: () => async () => {}, enumerable: true });
    const guarded = rules.wrapDB({ db } as any).db as any;
    expect(() => guarded.table("users")).toThrow(REFUSAL("delete"));
  });
});

describe("isDirectDeleteError", () => {
  const relations = [
    { child: "notes", field: "userId", parent: "users", action: "cascade", index: "by_userId", clear: null },
  ] as const;

  test("never throws and never changes the error, even a frozen one", () => {
    const thrown = Object.freeze(new DirectDeleteError("users", relations));
    expect(isDirectDeleteError(thrown)).toBe(true);
    expect(thrown.table).toBe("users");
    // What arrives after ctx.runMutation or on a client: a plain ConvexError with the data.
    for (const received of [new ConvexError(thrown.data), Object.freeze(new ConvexError(thrown.data))]) {
      const keys = Reflect.ownKeys(received);
      expect(isDirectDeleteError(received)).toBe(true);
      expect(Reflect.ownKeys(received)).toEqual(keys);
      expect(received.data).toEqual(TAG);
    }
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(isDirectDeleteError(revoked.proxy)).toBe(false);
  });

  test("the data, which is what clients get, is the tag and names nothing in the schema", () => {
    const thrown = new DirectDeleteError("users", relations);
    expect(JSON.stringify(convexToJson(thrown.data))).toBe(JSON.stringify(TAG));
    // The detail is in the message (the function logs) and on the instance.
    expect(thrown.message).toMatch(
      /Cannot call ctx\.db\.delete\(\) directly on "users".*notes\.userId: cascade.*cascade\.delete\(ctx, "users", id\)/,
    );
    expect([thrown.name, thrown.table, thrown.relations]).toEqual([
      "DirectDeleteError",
      "users",
      usersRelations,
    ]);
  });

  test("an app's own ConvexError is not taken for it", () => {
    for (const data of [
      { kind: "directDelete", table: "users", relations: usersRelations },
      { kind: "directDelete" },
      { tag: TAG.kind },
      TAG.kind,
    ]) {
      expect([data, isDirectDeleteError(new ConvexError(data))]).toEqual([data, false]);
    }
  });

  test("narrows to the tagged ConvexError, not to a DirectDeleteError", () => {
    const received: unknown = new ConvexError(new DirectDeleteError("users", relations).data);
    if (!isDirectDeleteError(received)) throw new Error("not recognized");
    expectTypeOf(received).toEqualTypeOf<
      ConvexError<{ kind: "@convex-dev/cascade-delete:directDelete" }>
    >();
    // @ts-expect-error table and relations are only on a DirectDeleteError instance
    expect(received.table).toBeUndefined();
    const thrown: unknown = new DirectDeleteError("users", relations);
    if (!(thrown instanceof DirectDeleteError)) throw new Error("not an instance");
    expectTypeOf(thrown.relations).toEqualTypeOf<
      ReadonlyArray<{ child: string; field: string; action: "cascade" | "setNull" | "restrict" }>
    >();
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
    // with its data intact. What a client receives is the oracle's
    // serialization round trip (`crossFunctionBoundary` in guard.oracle.ts).
    const outOfTheMutation = await t.mutation(fn("direct"), { id }).catch((e) => e);
    expect(describeError(outOfTheMutation)).toEqual(blocked);
  });

  test("the mutation that made the direct delete can read what was protected off the error", async () => {
    const { t, id } = await setup();
    expect(await t.mutation(fn("directAndInspect"), { id })).toEqual({
      table: "users",
      relations: usersRelations,
      message: expect.stringMatching(/directly on "users".*notes\.userId: cascade/),
    });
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

  test.runIf(stack.startsWith("triggers") || stack === "rlsOverTriggersDbOnly")(
    "a trigger's direct delete of another row, through a guard of its own, is a DirectDeleteError too",
    async () => {
      const { t, id, counts } = await setup([], "takes a friend along");
      await t.run(async (ctx) => {
        await ctx.db.insert("users", { name: "friend" });
      });
      expect(await t.mutation(fn("removeAndCatch"), { id })).toEqual(blocked);
      const err: Error = await t.mutation(fn("remove"), { id }).catch((e) => e);
      expect(describeError(err)).toEqual(blocked);
      expect(err.message).toMatch(/Cannot call ctx\.db\.delete\(\) directly on "users"/);
      expect(await counts()).toEqual({ users: 2, notes: 0 });
    },
  );
});
