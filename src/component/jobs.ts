import { v } from "convex/values";
import { Workpool, vOnCompleteArgs } from "@convex-dev/workpool";
import {
  internalMutation,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server.js";
import { components, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  canMove,
  DEFAULT_BATCH_SIZE,
  DEFAULT_RETENTION_MS,
  MAX_FAILURES,
  MAX_NO_PROGRESS,
  vBlockedBy,
  vCounts,
  vFrame,
  vStatus,
  vTarget,
  type Counts,
  type Frame,
  type State,
} from "./shared.js";

const pool = new Workpool(components.workpool, { maxParallelism: 4 });

const ACTIVE: State[] = ["running", "blocked", "failed"];
const CLEANUP_STATES: State[] = ["done", "canceled"];

function rowKeyOf(frame: Frame): string | undefined {
  return frame.kind === "row" ? `${frame.table}:${frame.id}` : undefined;
}

async function activeJob(ctx: QueryCtx, dedupKey: string) {
  const recent = await ctx.db
    .query("jobs")
    .withIndex("by_dedupKey", (q) => q.eq("dedupKey", dedupKey))
    .order("desc")
    .take(20);
  return recent.find((j) => ACTIVE.includes(j.state)) ?? null;
}

async function enqueueStep(
  ctx: MutationCtx,
  job: Pick<Doc<"jobs">, "_id" | "gen" | "stepHandle">,
  runAfter = 0,
) {
  // Workpool accepts a function handle string in place of a reference.
  await pool.enqueueMutation(
    ctx,
    job.stepHandle as any,
    { jobId: job._id, gen: job.gen },
    {
      name: "cascade:step",
      runAfter,
      onComplete: internal.jobs.onStepComplete,
      context: { jobId: job._id, gen: job.gen },
    },
  );
}

function move(job: Doc<"jobs">, to: State) {
  if (!canMove(job.state, to)) {
    throw new Error(`Cascade job ${job._id} can't go from ${job.state} to ${to}`);
  }
}

function addCounts(p: Doc<"progress">, c: Counts) {
  const byTable = { ...p.byTable };
  for (const [t, n] of Object.entries(c.byTable)) byTable[t] = (byTable[t] ?? 0) + n;
  return { deleted: p.deleted + c.deleted, nulled: p.nulled + c.nulled, byTable };
}

async function progressOf(ctx: QueryCtx, jobId: Id<"jobs">) {
  const p = await ctx.db
    .query("progress")
    .withIndex("by_job", (q) => q.eq("jobId", jobId))
    .unique();
  if (!p) throw new Error(`Cascade job ${jobId} has no progress row`);
  return p;
}

async function topFrame(ctx: QueryCtx, jobId: Id<"jobs">) {
  return await ctx.db
    .query("frames")
    .withIndex("by_job_seq", (q) => q.eq("jobId", jobId))
    .order("desc")
    .first();
}

/** The active job for a key, if any, so a second delete joins it. */
export const active = query({
  args: { dedupKey: v.string() },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { dedupKey }) => (await activeJob(ctx, dedupKey))?._id ?? null,
});

/**
 * Called by the app's step after its first, inline batch didn't finish: saves
 * what's left of the stack and queues the next step. Joins an active job for
 * the same key instead of starting a second one.
 */
export const start = mutation({
  args: {
    target: vTarget,
    dedupKey: v.string(),
    stepHandle: v.string(),
    frames: v.array(vFrame),
    counts: vCounts,
    metadata: v.optional(v.any()),
  },
  returns: v.string(),
  handler: async (ctx, args) => {
    const existing = await activeJob(ctx, args.dedupKey);
    if (existing) return existing._id;
    const jobId = await ctx.db.insert("jobs", {
      target: args.target,
      dedupKey: args.dedupKey,
      state: "running",
      gen: 0,
      stepHandle: args.stepHandle,
      batchSize: DEFAULT_BATCH_SIZE,
      failures: 0,
      noProgress: 0,
      metadata: args.metadata,
      startedAt: Date.now(),
    });
    for (const [seq, frame] of args.frames.entries()) {
      await ctx.db.insert("frames", { jobId, seq, frame, rowKey: rowKeyOf(frame) });
    }
    await ctx.db.insert("progress", { jobId, ...args.counts, steps: 1 });
    await enqueueStep(ctx, { _id: jobId, gen: 0, stepHandle: args.stepHandle });
    return jobId;
  },
});

/**
 * What a background step needs: the job's batch size and the top of its
 * stack, bottom first. Null if the job isn't running or `gen` is stale.
 */
export const load = query({
  args: { jobId: v.string(), gen: v.number(), maxFrames: v.number() },
  returns: v.union(
    v.null(),
    v.object({
      batchSize: v.number(),
      frames: v.array(v.object({ frameId: v.string(), frame: vFrame })),
      hasMoreBelow: v.boolean(),
    }),
  ),
  handler: async (ctx, args) => {
    const jobId = ctx.db.normalizeId("jobs", args.jobId);
    const job = jobId && (await ctx.db.get("jobs", jobId));
    if (!job || job.state !== "running" || job.gen !== args.gen) return null;
    const top = await ctx.db
      .query("frames")
      .withIndex("by_job_seq", (q) => q.eq("jobId", job._id))
      .order("desc")
      .take(args.maxFrames + 1);
    const hasMoreBelow = top.length > args.maxFrames;
    const frames = top
      .slice(0, args.maxFrames)
      .reverse()
      .map((f) => ({ frameId: f._id as string, frame: f.frame }));
    return { batchSize: job.batchSize, frames, hasMoreBelow };
  },
});

/**
 * Saves a background step's work, in the same transaction as the app's
 * deletes: pops and pushes frames, adds counters, and marks the job done or
 * blocked. Queuing the next step is onStepComplete's job.
 */
export const commit = mutation({
  args: {
    jobId: v.string(),
    gen: v.number(),
    popped: v.array(v.string()),
    pushed: v.array(vFrame),
    counts: vCounts,
    blockedBy: v.optional(vBlockedBy),
  },
  returns: vStatus.fields.state,
  handler: async (ctx, args) => {
    const jobId = ctx.db.normalizeId("jobs", args.jobId);
    const job = jobId && (await ctx.db.get("jobs", jobId));
    if (!job) throw new Error(`No cascade job ${args.jobId}`);
    if (job.state !== "running" || job.gen !== args.gen) {
      throw new Error(`Cascade job ${job._id} moved on while a step ran`);
    }
    for (const id of args.popped) {
      const frameId = ctx.db.normalizeId("frames", id);
      if (frameId) await ctx.db.delete("frames", frameId);
    }
    const strictProgress =
      args.counts.deleted > 0 || args.counts.nulled > 0 || args.popped.length > 0;
    let madeProgress = strictProgress;
    if (!madeProgress && !args.blockedBy && args.pushed.length > 0) {
      // Only check the stack when a step did no writes/pops: descending a deep
      // tree pushes fresh frames, while a cycle deeper than MAX_FRAMES re-pushes
      // rows already on the stack.
      for (const frame of args.pushed) {
        const key = rowKeyOf(frame);
        if (!key) {
          madeProgress = true;
          break;
        }
        const existing = await ctx.db
          .query("frames")
          .withIndex("by_job_rowKey", (q) => q.eq("jobId", job._id).eq("rowKey", key))
          .first();
        if (!existing) {
          madeProgress = true;
          break;
        }
      }
    }
    const top = await topFrame(ctx, job._id);
    let seq = top ? top.seq + 1 : 0;
    for (const frame of args.pushed) {
      await ctx.db.insert("frames", { jobId: job._id, seq: seq++, frame, rowKey: rowKeyOf(frame) });
    }
    const p = await progressOf(ctx, job._id);
    await ctx.db.patch("progress", p._id, {
      ...addCounts(p, args.counts),
      steps: p.steps + 1,
    });
    if (args.blockedBy) {
      move(job, "blocked");
      await ctx.db.patch("jobs", job._id, { state: "blocked", blockedBy: args.blockedBy });
      return "blocked";
    }
    if (!(await topFrame(ctx, job._id))) {
      move(job, "done");
      await ctx.db.patch("jobs", job._id, {
        state: "done",
        error: undefined,
        finishedAt: Date.now(),
      });
      return "done";
    }
    if (madeProgress) {
      if ((job.noProgress ?? 0) !== 0) {
        await ctx.db.patch("jobs", job._id, { noProgress: 0 });
      }
    } else {
      const noProgress = (job.noProgress ?? 0) + 1;
      if (noProgress >= MAX_NO_PROGRESS) {
        move(job, "failed");
        await ctx.db.patch("jobs", job._id, {
          state: "failed",
          noProgress,
          error: `Cascade job made no progress for ${MAX_NO_PROGRESS} consecutive steps (check for cycles or concurrent inserts)`,
          finishedAt: Date.now(),
        });
        return "failed";
      }
      await ctx.db.patch("jobs", job._id, { noProgress });
    }
    return "running";
  },
});

/**
 * Workpool calls this after every step, even one that died on a limit (when
 * the step's own code never got to run its catch). Success queues the next
 * step; failure halves the batch size and backs off, then gives up after
 * MAX_FAILURES in a row.
 */
export const onStepComplete = internalMutation({
  args: vOnCompleteArgs(v.object({ jobId: v.id("jobs"), gen: v.number() })),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    const job = await ctx.db.get("jobs", context.jobId);
    if (!job || job.gen !== context.gen || job.state !== "running") return null;
    if (result.kind === "success") {
      const batchSize = Math.min(DEFAULT_BATCH_SIZE, Math.ceil(job.batchSize * 1.5));
      if (batchSize !== job.batchSize || job.failures !== 0 || job.error !== undefined) {
        await ctx.db.patch("jobs", job._id, {
          batchSize,
          failures: 0,
          error: undefined,
        });
      }
      await enqueueStep(ctx, job);
      return null;
    }
    if (result.kind === "canceled") return null;
    const failures = job.failures + 1;
    // Never give up before we have actually tried batchSize = 1.
    if (failures >= MAX_FAILURES && job.batchSize <= 1) {
      move(job, "failed");
      await ctx.db.patch("jobs", job._id, {
        state: "failed",
        failures,
        error: result.error,
        finishedAt: Date.now(),
      });
      return null;
    }
    await ctx.db.patch("jobs", job._id, {
      failures,
      batchSize: Math.max(1, Math.floor(job.batchSize / 4)),
      error: result.error,
    });
    await enqueueStep(ctx, job, 1000 * 2 ** Math.min(failures - 1, 4));
    return null;
  },
});

async function statusOf(ctx: QueryCtx, job: Doc<"jobs">) {
  const p = await progressOf(ctx, job._id);
  return {
    jobId: job._id as string,
    state: job.state,
    target: job.target,
    deleted: p.deleted,
    nulled: p.nulled,
    byTable: p.byTable,
    steps: p.steps,
    blockedBy: job.blockedBy,
    error: job.error,
    metadata: job.metadata,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

/** A job's state and counters, by job id. */
export const status = query({
  args: { jobId: v.string() },
  returns: v.union(vStatus, v.null()),
  handler: async (ctx, args) => {
    const jobId = ctx.db.normalizeId("jobs", args.jobId);
    const job = jobId && (await ctx.db.get("jobs", jobId));
    return job ? await statusOf(ctx, job) : null;
  },
});

/** The latest job for a key (`row:<id>` or `range:<table>:<index>`). */
export const statusFor = query({
  args: { dedupKey: v.string() },
  returns: v.union(vStatus, v.null()),
  handler: async (ctx, { dedupKey }) => {
    const job = await ctx.db
      .query("jobs")
      .withIndex("by_dedupKey", (q) => q.eq("dedupKey", dedupKey))
      .order("desc")
      .first();
    return job ? await statusOf(ctx, job) : null;
  },
});

/** Recent jobs, newest first, optionally filtered by state and/or target table. */
export const list = query({
  args: {
    state: v.optional(vStatus.fields.state),
    table: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  returns: v.array(vStatus),
  handler: async (ctx, { state, table, limit }) => {
    const n = Math.min(Math.max(0, Math.floor(limit ?? 50)), 200);
    if (n === 0) return [];
    const jobs =
      table !== undefined && state !== undefined
        ? await ctx.db
            .query("jobs")
            .withIndex("by_table_state", (q) =>
              q.eq("target.table", table).eq("state", state),
            )
            .order("desc")
            .take(n)
        : table !== undefined
          ? await ctx.db
              .query("jobs")
              .withIndex("by_table", (q) => q.eq("target.table", table))
              .order("desc")
              .take(n)
          : state !== undefined
            ? await ctx.db
                .query("jobs")
                .withIndex("by_state_finishedAt", (q) => q.eq("state", state))
                .order("desc")
                .take(n)
            : await ctx.db.query("jobs").order("desc").take(n);
    return await Promise.all(jobs.map((j) => statusOf(ctx, j)));
  },
});

/** Cursor-paginated job listing, optionally filtered by target table and/or state. */
export const listPage = query({
  args: {
    table: v.optional(v.string()),
    state: v.optional(vStatus.fields.state),
    numItems: v.number(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({
    page: v.array(vStatus),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, { table, state, numItems, cursor }) => {
    const clamped = Math.min(Math.max(1, Math.floor(numItems)), 200);
    const res =
      table !== undefined && state !== undefined
        ? await ctx.db
            .query("jobs")
            .withIndex("by_table_state", (q) =>
              q.eq("target.table", table).eq("state", state),
            )
            .order("desc")
            .paginate({ numItems: clamped, cursor })
        : table !== undefined
          ? await ctx.db
              .query("jobs")
              .withIndex("by_table", (q) => q.eq("target.table", table))
              .order("desc")
              .paginate({ numItems: clamped, cursor })
          : state !== undefined
            ? await ctx.db
                .query("jobs")
                .withIndex("by_state_finishedAt", (q) => q.eq("state", state))
                .order("desc")
                .paginate({ numItems: clamped, cursor })
            : await ctx.db.query("jobs").order("desc").paginate({ numItems: clamped, cursor });
    return {
      page: await Promise.all(res.page.map((j) => statusOf(ctx, j))),
      isDone: res.isDone,
      continueCursor: res.continueCursor,
    };
  },
});

/**
 * Stops a job. Rows already deleted stay deleted; the rest of the tree is
 * left as it is, still consistent below the root.
 */
export const cancel = mutation({
  args: { jobId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const jobId = ctx.db.normalizeId("jobs", args.jobId);
    const job = jobId && (await ctx.db.get("jobs", jobId));
    if (!job || !canMove(job.state, "canceled")) return null;
    await ctx.db.patch("jobs", job._id, {
      state: "canceled",
      gen: job.gen + 1,
      finishedAt: Date.now(),
    });
    return null;
  },
});

/** Starts a blocked or failed job again from where it stopped. */
export const retry = mutation({
  args: { jobId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const jobId = ctx.db.normalizeId("jobs", args.jobId);
    const job = jobId && (await ctx.db.get("jobs", jobId));
    if (!job) throw new Error(`No cascade job ${args.jobId}`);
    move(job, "running");
    const gen = job.gen + 1;
    await ctx.db.patch("jobs", job._id, {
      state: "running",
      gen,
      failures: 0,
      noProgress: 0,
      batchSize: DEFAULT_BATCH_SIZE,
      blockedBy: undefined,
      error: undefined,
      finishedAt: undefined,
    });
    await enqueueStep(ctx, { ...job, gen });
    return null;
  },
});

const vCleanupResult = v.object({
  deletedJobs: v.number(),
  deletedRows: v.number(),
  hasMore: v.boolean(),
});

async function cleanupBatch(
  ctx: MutationCtx,
  olderThanMs: number,
  maxDeletes: number,
) {
  const cutoff = Date.now() - olderThanMs;
  let deletedJobs = 0;
  let deletedRows = 0;
  let hasMore = false;

  for (const state of CLEANUP_STATES) {
    if (deletedRows >= maxDeletes) {
      hasMore = true;
      break;
    }
    const jobs = await ctx.db
      .query("jobs")
      .withIndex("by_state_finishedAt", (q) =>
        q.eq("state", state).gte("finishedAt", 0).lt("finishedAt", cutoff),
      )
      .take(50);
    if (jobs.length === 50) hasMore = true;

    for (const job of jobs) {
      if (deletedRows >= maxDeletes) {
        hasMore = true;
        break;
      }
      const frameLimit = Math.max(1, maxDeletes - deletedRows);
      const frames = await ctx.db
        .query("frames")
        .withIndex("by_job_seq", (q) => q.eq("jobId", job._id))
        .take(frameLimit + 1);
      const framesToDelete = frames.slice(0, frameLimit);
      for (const frame of framesToDelete) {
        await ctx.db.delete("frames", frame._id);
        deletedRows++;
      }
      if (frames.length > frameLimit) {
        hasMore = true;
        break;
      }
      const progress = await ctx.db
        .query("progress")
        .withIndex("by_job", (q) => q.eq("jobId", job._id))
        .unique();
      if (progress) {
        await ctx.db.delete("progress", progress._id);
        deletedRows++;
      }
      await ctx.db.delete("jobs", job._id);
      deletedRows++;
      deletedJobs++;
    }
  }

  return { deletedJobs, deletedRows, hasMore };
}

/** Prunes finished (done/canceled) jobs older than `olderThanMs` (default 7 days). */
export const cleanup = mutation({
  args: {
    olderThanMs: v.optional(v.number()),
    maxDeletes: v.optional(v.number()),
  },
  returns: vCleanupResult,
  handler: async (ctx, args) => {
    return await cleanupBatch(
      ctx,
      args.olderThanMs ?? DEFAULT_RETENTION_MS,
      Math.min(args.maxDeletes ?? 256, 1000),
    );
  },
});

/** Called by the component's daily cron; reschedules itself until caught up. */
export const cleanupScheduled = internalMutation({
  args: { olderThanMs: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const res = await cleanupBatch(ctx, args.olderThanMs ?? DEFAULT_RETENTION_MS, 256);
    if (res.hasMore) {
      await ctx.scheduler.runAfter(0, internal.jobs.cleanupScheduled, {
        olderThanMs: args.olderThanMs,
      });
    }
    return null;
  },
});
