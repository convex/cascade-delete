/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { isRestrictedError } from "@convex-dev/cascade";
import { api, internal } from "./_generated/api";
import { initConvexTest } from "./setup.test";

const TABLES = [
  "workspaces",
  "users",
  "channels",
  "messages",
  "reactions",
  "folders",
  "invoices",
  "payouts",
  "events",
] as const;

async function counts(t: ReturnType<typeof initConvexTest>) {
  return await t.run(async (ctx) => {
    const out: Record<string, number> = {};
    for (const table of TABLES) out[table] = (await ctx.db.query(table).collect()).length;
    return out;
  });
}

async function rowCounts(t: ReturnType<typeof initConvexTest>) {
  return await t.run(async (ctx) => {
    const out: Record<string, number> = {};
    for (const r of await ctx.db.query("rowCounts").collect()) out[r.table] = r.count;
    return out;
  });
}

async function settle(t: ReturnType<typeof initConvexTest>) {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("small deletes", () => {
  test("finish in the caller's transaction, with setNull applied elsewhere", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, {
      name: "a",
      users: 2,
      channels: 2,
      messagesPerChannel: 3,
      reactionsPerMessage: 1,
      folderDepth: 3,
    });
    const b = await t.mutation(internal.seed.workspace, {
      name: "b",
      users: 1,
      channels: 1,
      messagesPerChannel: 0,
    });
    // A message in workspace b written by a user of workspace a.
    const [channelB] = await t.run((ctx) =>
      ctx.db
        .query("channels")
        .withIndex("by_workspaceId", (q) => q.eq("workspaceId", b.workspaceId))
        .collect(),
    );
    const crossId = await t.run((ctx) =>
      ctx.db.insert("messages", { body: "hi", channelId: channelB._id, authorId: a.userIds[0] }),
    );

    const r = await t.mutation(api.workspaces.remove, { id: a.workspaceId });
    expect(r.status).toBe("done");
    expect(r.jobId).toBeUndefined();
    // 1 workspace + 2 users + 2 channels + 6 messages + 6 reactions + 3 folders
    expect(r.deleted).toBe(20);
    // Users go before channels, so their messages are nulled before they're deleted.
    expect(r.nulled).toBe(7);

    const c = await counts(t);
    expect(c).toMatchObject({ workspaces: 1, users: 1, channels: 1, messages: 1, reactions: 0, folders: 0 });
    const cross = await t.run((ctx) => ctx.db.get("messages", crossId));
    expect(cross).not.toBeNull();
    expect(cross!.authorId).toBeUndefined();
  });

  test("deleting a row that's already gone is skipped", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, { name: "a", users: 0, channels: 0, messagesPerChannel: 0 });
    await t.mutation(api.workspaces.remove, { id: a.workspaceId });
    const again = await t.mutation(api.workspaces.remove, { id: a.workspaceId });
    expect(again.status).toBe("skipped");
  });
});

describe("big deletes", () => {
  test("carry on in the background until everything is gone", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, {
      name: "big",
      users: 3,
      channels: 4,
      messagesPerChannel: 150,
      reactionsPerMessage: 2,
      folderDepth: 40,
    });
    const keep = await t.mutation(internal.seed.workspace, {
      name: "keep",
      users: 1,
      channels: 1,
      messagesPerChannel: 5,
    });
    const before = await counts(t);

    const r = await t.mutation(api.workspaces.remove, { id: a.workspaceId });
    expect(r.status).toBe("running");
    expect(r.jobId).toBeDefined();
    // Root first: the workspace is gone straight away.
    expect(await t.run((ctx) => ctx.db.get("workspaces", a.workspaceId))).toBeNull();
    const mid = await t.query(api.workspaces.deleteStatus, { id: a.workspaceId });
    expect(mid?.state).toBe("running");

    await settle(t);

    const status = await t.query(api.workspaces.deleteStatus, { id: a.workspaceId });
    expect(status?.state).toBe("done");
    // 1 + 3 users + 4 channels + 600 messages + 1200 reactions + 40 folders
    expect(status?.deleted).toBe(1848);
    expect(status?.byTable).toMatchObject({ messages: 600, reactions: 1200, folders: 40 });

    const after = await counts(t);
    expect(after.workspaces).toBe(1);
    expect(after.messages).toBe(5);
    expect(after.folders).toBe(0);
    expect(before.reactions - after.reactions).toBe(1200);
    const left = await t.run((ctx) =>
      ctx.db
        .query("channels")
        .withIndex("by_workspaceId", (q) => q.eq("workspaceId", keep.workspaceId))
        .collect(),
    );
    expect(left).toHaveLength(1);
  });

  test("every delete goes through the app's own mutation wrapper (triggers stay right)", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, {
      name: "big",
      users: 2,
      channels: 3,
      messagesPerChannel: 120,
      reactionsPerMessage: 1,
    });
    await t.mutation(api.workspaces.remove, { id: a.workspaceId });
    await settle(t);
    const tracked = await rowCounts(t);
    const actual = await counts(t);
    for (const table of TABLES) expect(tracked[table] ?? 0).toBe(actual[table]);
  });

  test("a second delete of the same row joins the running job", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, {
      name: "big",
      users: 1,
      channels: 2,
      messagesPerChannel: 200,
    });
    const first = await t.mutation(api.workspaces.remove, { id: a.workspaceId });
    expect(first.status).toBe("running");
    const second = await t.mutation(api.workspaces.remove, { id: a.workspaceId });
    expect(second).toMatchObject({ status: "running", jobId: first.jobId });
    await settle(t);
  });

  test("rows added under a parent mid-delete are swept up too", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, {
      name: "big",
      users: 1,
      channels: 1,
      messagesPerChannel: 400,
    });
    const [channel] = await t.run((ctx) =>
      ctx.db
        .query("channels")
        .withIndex("by_workspaceId", (q) => q.eq("workspaceId", a.workspaceId))
        .collect(),
    );
    await t.mutation(api.workspaces.remove, { id: a.workspaceId });
    await t.run((ctx) => ctx.db.insert("messages", { body: "late", channelId: channel._id }));
    await settle(t);
    expect((await counts(t)).messages).toBe(0);
  });
});

describe("restrict", () => {
  test("on the row you delete: throws and changes nothing", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, { name: "a", users: 1, channels: 1, messagesPerChannel: 2 });
    await t.run((ctx) => ctx.db.insert("invoices", { amount: 10, workspaceId: a.workspaceId }));
    const before = await counts(t);
    const err = await t.mutation(api.workspaces.remove, { id: a.workspaceId }).catch((e) => e);
    expect(isRestrictedError(err)).toBe(true);
    expect(err.data).toMatchObject({ table: "invoices", parentTable: "workspaces", field: "workspaceId" });
    expect(await counts(t)).toEqual(before);
  });

  test("deep in a small delete: rolls the whole delete back", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, { name: "a", users: 2, channels: 1, messagesPerChannel: 2 });
    await t.run((ctx) => ctx.db.insert("payouts", { amount: 5, userId: a.userIds[1] }));
    const before = await counts(t);
    const err = await t.mutation(api.workspaces.remove, { id: a.workspaceId }).catch((e) => e);
    expect(isRestrictedError(err)).toBe(true);
    expect(await counts(t)).toEqual(before);
  });

  test("deep in a big delete: the job blocks, then carries on after retry", async () => {
    const t = initConvexTest();
    // The second user has more events than the inline step can delete, so
    // the cascade reaches the first user (who has a payout) in the background.
    const a = await t.mutation(internal.seed.workspace, {
      name: "big",
      users: 2,
      channels: 0,
      messagesPerChannel: 0,
      eventsPerUser: 200,
    });
    const [blocker, other] = a.userIds;
    const payout = await t.run((ctx) => ctx.db.insert("payouts", { amount: 5, userId: blocker }));
    const r = await t.mutation(api.workspaces.remove, { id: a.workspaceId });
    expect(r.status).toBe("running");
    await settle(t);

    const blocked = await t.query(api.workspaces.deleteStatus, { id: a.workspaceId });
    expect(blocked?.state).toBe("blocked");
    expect(blocked?.blockedBy).toMatchObject({ table: "payouts", id: payout, parentId: blocker });
    // The protected user and everything under it is untouched.
    expect(await t.run((ctx) => ctx.db.get("users", blocker))).not.toBeNull();
    expect(await t.run((ctx) => ctx.db.get("users", other))).toBeNull();
    expect((await counts(t)).events).toBe(200);

    await t.run((ctx) => ctx.db.delete("payouts", payout));
    await t.mutation(api.workspaces.retryDelete, { jobId: blocked!.jobId });
    await settle(t);
    const done = await t.query(api.workspaces.deleteStatus, { id: a.workspaceId });
    expect(done?.state).toBe("done");
    expect(await counts(t)).toMatchObject({ users: 0, events: 0 });
  });
});

describe("failures", () => {
  test("a step that keeps failing marks the job failed; retry finishes it", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, {
      name: "big",
      users: 0,
      channels: 1,
      messagesPerChannel: 300,
    });
    const [channel] = await t.run((ctx) =>
      ctx.db
        .query("channels")
        .withIndex("by_workspaceId", (q) => q.eq("workspaceId", a.workspaceId))
        .collect(),
    );
    const bad = await t.run((ctx) =>
      ctx.db.insert("messages", { body: "explode", channelId: channel._id }),
    );
    const r = await t.mutation(api.workspaces.remove, { id: a.workspaceId });
    expect(r.status).toBe("running");
    await settle(t);

    const failed = await t.query(api.workspaces.deleteStatus, { id: a.workspaceId });
    expect(failed?.state).toBe("failed");
    expect(failed?.error).toContain("trigger failed");
    // Everything before the bad row was still deleted, in smaller batches.
    expect((await counts(t)).messages).toBe(1);

    await t.run((ctx) => ctx.db.patch("messages", bad, { body: "fine" }));
    await t.mutation(api.workspaces.retryDelete, { jobId: failed!.jobId });
    await settle(t);
    expect((await t.query(api.workspaces.deleteStatus, { id: a.workspaceId }))?.state).toBe("done");
    expect(await counts(t)).toMatchObject({ messages: 0, channels: 0 });
  });

  test("cancel stops a job and leaves the rest alone", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, {
      name: "big",
      users: 0,
      channels: 1,
      messagesPerChannel: 500,
    });
    const r = await t.mutation(api.workspaces.remove, { id: a.workspaceId });
    await t.mutation(api.workspaces.cancelDelete, { jobId: r.jobId! });
    await settle(t);
    const s = await t.query(api.workspaces.deleteStatus, { id: a.workspaceId });
    expect(s?.state).toBe("canceled");
    expect((await counts(t)).messages).toBe(500 - (r.deleted - 1));
  });
});

describe("deleteRange (TTL)", () => {
  test("deletes only the rows in the range, in batches", async () => {
    const t = initConvexTest();
    vi.setSystemTime(new Date("2026-11-24T00:00:00Z"));
    const old = Date.now() - 40 * 24 * 60 * 60 * 1000;
    await t.mutation(internal.seed.workspace, {
      name: "a",
      users: 3,
      channels: 0,
      messagesPerChannel: 0,
      eventsPerUser: 200,
      eventsAt: old,
    });
    await t.mutation(internal.seed.workspace, {
      name: "b",
      users: 1,
      channels: 0,
      messagesPerChannel: 0,
      eventsPerUser: 7,
      eventsAt: Date.now(),
    });
    const r = await t.mutation(internal.events.purgeOld, {});
    expect(r.status).toBe("running");
    // An overlapping cron run joins the sweep instead of starting another.
    const again = await t.mutation(internal.events.purgeOld, {});
    expect(again.jobId).toBe(r.jobId);
    await settle(t);
    expect((await counts(t)).events).toBe(7);
  });
});
