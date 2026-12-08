/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { isRestrictedError } from "@convex-dev/cascade";
import { api, components, internal } from "./_generated/api";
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

  test("heavy rows shrink batchSize down to 1 and finish cleanly", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, {
      name: "heavy-ws",
      users: 0,
      channels: 2,
      messagesPerChannel: 0,
    });
    const channels = await t.run((ctx) =>
      ctx.db
        .query("channels")
        .withIndex("by_workspaceId", (q) => q.eq("workspaceId", a.workspaceId))
        .collect(),
    );
    // Fill the first channel with 140 normal messages so the inline step hands
    // off to the background, and the second channel with 10 "heavy" messages
    // that fail whenever a single step tries to delete more than 2 of them.
    await t.run(async (ctx) => {
      for (let i = 0; i < 140; i++) {
        await ctx.db.insert("messages", { body: `m${i}`, channelId: channels[1]._id });
      }
      for (let i = 0; i < 10; i++) {
        await ctx.db.insert("messages", { body: "heavy", channelId: channels[0]._id });
      }
    });

    const r = await t.mutation(api.workspaces.remove, { id: a.workspaceId });
    expect(r.status).toBe("running");
    await settle(t);

    const status = await t.query(api.workspaces.deleteStatus, { id: a.workspaceId });
    expect(status?.state).toBe("done");
    expect(await counts(t)).toMatchObject({ workspaces: 0, channels: 0, messages: 0 });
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

describe("cycles & no-progress guard", () => {
  test("resolves both short (A <-> B) and deep (>64) folder cycles", async () => {
    const t = initConvexTest();
    const ws = await t.mutation(internal.seed.workspace, {
      name: "cycles",
      users: 0,
      channels: 0,
      messagesPerChannel: 0,
    });
    await t.run(async (ctx) => {
      // Short 2-node cycle
      const a = await ctx.db.insert("folders", {
        name: "a",
        workspaceId: ws.workspaceId,
        parentId: null,
      });
      const b = await ctx.db.insert("folders", {
        name: "b",
        workspaceId: ws.workspaceId,
        parentId: a,
      });
      await ctx.db.patch("folders", a, { parentId: b });

      // Deep 75-node cycle (deeper than MAX_FRAMES = 64)
      const ring = [];
      for (let i = 0; i < 75; i++) {
        ring.push(
          await ctx.db.insert("folders", {
            name: `ring-${i}`,
            workspaceId: ws.workspaceId,
            parentId: null,
          }),
        );
      }
      for (let i = 0; i < ring.length; i++) {
        await ctx.db.patch("folders", ring[i], {
          parentId: ring[(i + 1) % ring.length],
        });
      }
    });

    await t.mutation(api.workspaces.remove, { id: ws.workspaceId });
    await settle(t);
    expect(await counts(t)).toMatchObject({ workspaces: 0, folders: 0 });
  });

  test("fails cleanly after 3 consecutive steps with no progress", async () => {
    const t = initConvexTest();
    const jobId = await t.run(async (ctx) => {
      return await ctx.runMutation(components.cascade.jobs.start, {
        target: { kind: "row", table: "workspaces", id: "fake-ws" },
        dedupKey: "row:fake-ws",
        stepHandle: "function://noop",
        frames: [{ kind: "row", table: "workspaces", id: "fake-ws", root: true }],
        counts: { deleted: 1, nulled: 0, byTable: { workspaces: 1 } },
      });
    });

    const emptyCounts = { deleted: 0, nulled: 0, byTable: {} };
    // Pushing a fresh frame (deep descent) counts as progress and does not fail.
    for (let i = 0; i < 4; i++) {
      const state = await t.run((ctx) =>
        ctx.runMutation(components.cascade.jobs.commit, {
          jobId,
          gen: 0,
          popped: [],
          pushed: [{ kind: "row", table: "folders", id: `f${i}`, root: false }],
          counts: emptyCounts,
        }),
      );
      expect(state).toBe("running");
    }

    // Re-pushing a frame already on the stack or doing nothing 3 times fails.
    const s1 = await t.run((ctx) =>
      ctx.runMutation(components.cascade.jobs.commit, {
        jobId,
        gen: 0,
        popped: [],
        pushed: [{ kind: "row", table: "folders", id: "f0", root: false }],
        counts: emptyCounts,
      }),
    );
    expect(s1).toBe("running");

    const s2 = await t.run((ctx) =>
      ctx.runMutation(components.cascade.jobs.commit, {
        jobId,
        gen: 0,
        popped: [],
        pushed: [],
        counts: emptyCounts,
      }),
    );
    expect(s2).toBe("running");

    const s3 = await t.run((ctx) =>
      ctx.runMutation(components.cascade.jobs.commit, {
        jobId,
        gen: 0,
        popped: [],
        pushed: [],
        counts: emptyCounts,
      }),
    );
    expect(s3).toBe("failed");

    const status = await t.run((ctx) =>
      ctx.runQuery(components.cascade.jobs.status, { jobId }),
    );
    expect(status?.state).toBe("failed");
    expect(status?.error).toContain("no progress");
  });
});

describe("cleanup", () => {
  test("prunes old done/canceled jobs and their frames while keeping recent and active ones", async () => {
    const t = initConvexTest();
    const DAY = 24 * 60 * 60 * 1000;
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));

    // 1) Old done job
    const oldDoneWs = await t.mutation(internal.seed.workspace, {
      name: "old-done",
      users: 0,
      channels: 1,
      messagesPerChannel: 200,
    });
    const oldDone = await t.mutation(api.workspaces.remove, { id: oldDoneWs.workspaceId });
    await settle(t);

    // 2) Old canceled job (leaves frames behind until cleanup)
    const oldCanceledWs = await t.mutation(internal.seed.workspace, {
      name: "old-canceled",
      users: 0,
      channels: 1,
      messagesPerChannel: 300,
    });
    const oldCanceled = await t.mutation(api.workspaces.remove, {
      id: oldCanceledWs.workspaceId,
    });
    await t.mutation(api.workspaces.cancelDelete, { jobId: oldCanceled.jobId! });
    await settle(t);

    // 3) Old blocked job (must NOT be deleted by cleanup)
    const oldBlockedWs = await t.mutation(internal.seed.workspace, {
      name: "old-blocked",
      users: 2,
      channels: 0,
      messagesPerChannel: 0,
      eventsPerUser: 200,
    });
    await t.run((ctx) =>
      ctx.db.insert("payouts", { amount: 5, userId: oldBlockedWs.userIds[0] }),
    );
    const oldBlocked = await t.mutation(api.workspaces.remove, {
      id: oldBlockedWs.workspaceId,
    });
    await settle(t);

    // Advance 10 days and create a recent done job.
    vi.setSystemTime(new Date("2026-11-11T00:00:00Z"));
    const recentDoneWs = await t.mutation(internal.seed.workspace, {
      name: "recent-done",
      users: 0,
      channels: 1,
      messagesPerChannel: 200,
    });
    const recentDone = await t.mutation(api.workspaces.remove, {
      id: recentDoneWs.workspaceId,
    });
    await settle(t);

    // Clean up with a small maxDeletes to exercise multi-batch cleanup.
    let totalJobs = 0;
    let hasMore = true;
    while (hasMore) {
      const res = await t.mutation(api.workspaces.cleanupJobs, {
        olderThanMs: 7 * DAY,
        maxDeletes: 2,
      });
      totalJobs += res.deletedJobs;
      hasMore = res.hasMore;
    }
    expect(totalJobs).toBe(2);

    expect(
      await t.run((ctx) =>
        ctx.runQuery(components.cascade.jobs.status, { jobId: oldDone.jobId! }),
      ),
    ).toBeNull();
    expect(
      await t.run((ctx) =>
        ctx.runQuery(components.cascade.jobs.status, { jobId: oldCanceled.jobId! }),
      ),
    ).toBeNull();
    // Blocked and recent jobs are preserved.
    expect(
      (
        await t.run((ctx) =>
          ctx.runQuery(components.cascade.jobs.status, { jobId: oldBlocked.jobId! }),
        )
      )?.state,
    ).toBe("blocked");
    expect(
      (
        await t.run((ctx) =>
          ctx.runQuery(components.cascade.jobs.status, { jobId: recentDone.jobId! }),
        )
      )?.state,
    ).toBe("done");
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

describe("direct-delete guard (cascade.wrapDB)", () => {
  test("blocks 2-arg ctx.db.delete on a protected parent table", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, {
      name: "guarded",
      users: 1,
      channels: 1,
      messagesPerChannel: 1,
    });
    const before = await counts(t);
    await expect(
      t.mutation(api.guardHelpers.rawDeleteWorkspaceTwoArg, { id: a.workspaceId }),
    ).rejects.toThrow(/Cannot call ctx\.db\.delete\(\) directly on "workspaces".*cascade\.delete/);
    expect(await counts(t)).toEqual(before);
  });

  test("blocks 1-arg ctx.db.delete(id) on a protected parent table", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, {
      name: "guarded-1arg",
      users: 1,
      channels: 0,
      messagesPerChannel: 0,
    });
    const before = await counts(t);
    await expect(
      t.mutation(api.guardHelpers.rawDeleteWorkspaceOneArg, { id: a.workspaceId }),
    ).rejects.toThrow(/Cannot call ctx\.db\.delete\(\) directly on "workspaces".*cascade\.delete/);
    expect(await counts(t)).toEqual(before);
  });

  test("allows direct ctx.db.delete on a leaf table and keeps Triggers firing", async () => {
    const t = initConvexTest();
    await t.mutation(internal.seed.workspace, {
      name: "leaf",
      users: 1,
      channels: 1,
      messagesPerChannel: 1,
      reactionsPerMessage: 2,
    });
    const reactions = await t.run((ctx) => ctx.db.query("reactions").collect());
    expect(reactions).toHaveLength(2);
    await t.mutation(api.guardHelpers.deleteLeafReaction, { id: reactions[0]._id });
    expect((await counts(t)).reactions).toBe(1);
    expect((await rowCounts(t)).reactions).toBe(1);
  });

  test("cascade.step works with triggers.wrapDB(cascade.wrapDB(ctx)) and keeps Triggers firing", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, {
      name: "through-guarded-step",
      users: 2,
      channels: 2,
      messagesPerChannel: 5,
      reactionsPerMessage: 1,
    });
    const r = await t.mutation(api.guardHelpers.removeViaGuardedStep, { id: a.workspaceId });
    expect(r.status).toBe("done");
    await settle(t);
    const tracked = await rowCounts(t);
    const actual = await counts(t);
    for (const table of TABLES) expect(tracked[table] ?? 0).toBe(actual[table]);
  });

  test("cascade.step also works with cascade.wrapDB(triggers.wrapDB(ctx))", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, {
      name: "outer-guard",
      users: 1,
      channels: 1,
      messagesPerChannel: 2,
    });
    const r = await t.mutation(api.guardHelpers.removeViaOuterGuardStep, { id: a.workspaceId });
    expect(r.status).toBe("done");
    await settle(t);
    expect((await counts(t)).workspaces).toBe(0);
    expect((await rowCounts(t)).messages).toBe(0);
  });

  test("blocks direct ctx.db.delete inside a trigger handler during an app mutation", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, {
      name: "trigger-guard-app",
      users: 1,
      channels: 1,
      messagesPerChannel: 1,
    });
    const [msg] = await t.run((ctx) => ctx.db.query("messages").collect());
    const rogueReaction = await t.run((ctx) =>
      ctx.db.insert("reactions", { emoji: "rogue", messageId: msg._id, userId: a.userIds[0] }),
    );
    const before = await counts(t);
    await expect(
      t.mutation(api.guardHelpers.deleteLeafReaction, { id: rogueReaction }),
    ).rejects.toThrow(/Cannot call ctx\.db\.delete\(\) directly on "messages".*cascade\.delete/);
    expect(await counts(t)).toEqual(before);
  });

  test("blocks direct ctx.db.delete inside a trigger handler fired during cascade.step", async () => {
    const t = initConvexTest();
    const a = await t.mutation(internal.seed.workspace, {
      name: "trigger-guard-step",
      users: 1,
      channels: 1,
      messagesPerChannel: 1,
    });
    await t.run((ctx) => ctx.db.patch("users", a.userIds[0], { name: "rogue-trigger" }));
    const before = await counts(t);
    await expect(
      t.mutation(api.workspaces.remove, { id: a.workspaceId }),
    ).rejects.toThrow(/Cannot call ctx\.db\.delete\(\) directly on "workspaces".*cascade\.delete/);
    // Inline step rolled back completely.
    expect(await counts(t)).toEqual(before);
  });
});

describe("file-system demo (fsFolders -> fsFiles -> fsLocks)", () => {
  test("seeds a nested locked tree, deletes root immediately, blocks on deep lock, and finishes after unlockAndRetry", async () => {
    const t = initConvexTest();
    const rootId = await t.mutation(api.fs.seedTree, {
      name: "legal-hold-test",
      count: 350,
      withDeepLock: true,
    });
    await settle(t);

    const before = await t.query(api.fs.summary, {});
    expect(before).toEqual({ folders: 4, files: 350, locks: 1 });

    const r = await t.mutation(api.fs.deleteFolder, { id: rootId });
    expect(r.status).toBe("running");
    expect(r.jobId).toBeDefined();
    // Root disappears immediately from the file system list.
    const rootsPage = await t.query(api.fs.listRoots, {
      paginationOpts: { numItems: 25, cursor: null },
    });
    expect(rootsPage.page).toHaveLength(0);

    await settle(t);

    const jobs = await t.query(api.fs.listJobs, { limit: 5 });
    const job = jobs.find((j) => j.jobId === r.jobId);
    expect(job?.state).toBe("blocked");
    expect(job?.blockedBy?.table).toBe("fsLocks");
    expect((job?.metadata as { name?: string })?.name).toBe("legal-hold-test");

    await t.mutation(api.fs.unlockAndRetry, { jobId: job!.jobId });
    await settle(t);

    const after = await t.query(api.fs.summary, {});
    expect(after).toEqual({ folders: 0, files: 0, locks: 0 });
    const finalJobs = await t.query(api.fs.listJobs, { limit: 5 });
    expect(finalJobs.find((j) => j.jobId === r.jobId)?.state).toBe("done");
  });

  test("rejects seeding into a deleted folder and ignores setLock on a deleted file", async () => {
    const t = initConvexTest();
    const rootId = await t.mutation(api.fs.seedTree, { name: "ephemeral", count: 5 });
    await settle(t);
    const subPage = await t.query(api.fs.listSubfolders, {
      folderId: rootId,
      paginationOpts: { numItems: 10, cursor: null },
    });
    const filePage = await t.query(api.fs.listFiles, {
      folderId: subPage.page[0]._id,
      paginationOpts: { numItems: 10, cursor: null },
    });
    const fileId = filePage.page[0]._id;

    // Idempotent setLock: calling locked: true twice creates only 1 lock.
    expect(await t.mutation(api.fs.setLock, { fileId, locked: true })).toBe(true);
    expect(await t.mutation(api.fs.setLock, { fileId, locked: true })).toBe(true);
    expect((await t.query(api.fs.summary, {})).locks).toBe(1);
    expect(await t.mutation(api.fs.setLock, { fileId, locked: false })).toBe(false);
    expect((await t.query(api.fs.summary, {})).locks).toBe(0);

    await t.mutation(api.fs.deleteFolder, { id: rootId });
    await settle(t);

    // Stale parentId rejected instead of creating unreachable shards.
    await expect(
      t.mutation(api.fs.seedTree, { parentId: rootId, count: 100 }),
    ).rejects.toThrow(/Folder no longer exists/);

    // Stale fileId does not insert a phantom lock.
    expect(await t.mutation(api.fs.setLock, { fileId, locked: true })).toBe(false);
    expect(await t.query(api.fs.summary, {})).toEqual({ folders: 0, files: 0, locks: 0 });
  });

  test("listJobs isolates file-system jobs and keeps older blocked jobs visible past limit", async () => {
    const t = initConvexTest();
    // Create an unrelated workspace background delete job.
    const ws = await t.mutation(internal.seed.workspace, {
      name: "other-ws",
      users: 1,
      channels: 1,
      messagesPerChannel: 200,
    });
    const wsJob = await t.mutation(api.workspaces.remove, { id: ws.workspaceId });
    expect(wsJob.status).toBe("running");

    // Create a blocked FS job.
    const blockedRoot = await t.mutation(api.fs.seedTree, {
      name: "stay-blocked",
      count: 350,
      withDeepLock: true,
    });
    await settle(t);
    const blockedRes = await t.mutation(api.fs.deleteFolder, { id: blockedRoot });
    await settle(t);

    // Finish 3 newer FS background jobs, then query with limit: 2.
    for (let i = 0; i < 3; i++) {
      const id = await t.mutation(api.fs.seedTree, { name: `done-${i}`, count: 250 });
      await settle(t);
      await t.mutation(api.fs.deleteFolder, { id });
      await settle(t);
    }

    const fsJobs = await t.query(api.fs.listJobs, { limit: 2 });
    // Workspace job is excluded.
    expect(fsJobs.some((j) => j.jobId === wsJob.jobId)).toBe(false);
    // Older blocked job is still returned even when limit is 2.
    expect(fsJobs.some((j) => j.jobId === blockedRes.jobId && j.state === "blocked")).toBe(true);
    // retryJob rejects unrelated workspace jobs.
    await expect(t.mutation(api.fs.retryJob, { jobId: wsJob.jobId! })).rejects.toThrow(
      /File-system cascade job not found/,
    );
  });

  test("paginates more than 200 files inside a single shard", async () => {
    const t = initConvexTest();
    const rootId = await t.mutation(api.fs.seedTree, { name: "big-shard", count: 1000 });
    await settle(t);
    const subs = await t.query(api.fs.listSubfolders, {
      folderId: rootId,
      paginationOpts: { numItems: 10, cursor: null },
    });
    const shardId = subs.page[0]._id;
    let cursor: string | null = null;
    let total = 0;
    let isDone = false;
    while (!isDone) {
      const page: { page: unknown[]; continueCursor: string; isDone: boolean } = await t.query(
        api.fs.listFiles,
        {
          folderId: shardId,
          paginationOpts: { numItems: 100, cursor },
        },
      );
      total += page.page.length;
      cursor = page.continueCursor;
      isDone = page.isDone;
    }
    expect(total).toBe(250);
  });
});
