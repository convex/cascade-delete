import { Workpool } from "@convex-dev/workpool";
import { convexToJson, type Value } from "convex/values";
import type { MutationCtx, QueryCtx } from "./_generated/server.js";
import { components, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  canMove,
  DEFAULT_BATCH_SIZE,
  DEFAULT_RETENTION_MS,
  MAX_FAILURES,
  MAX_NO_PROGRESS,
  type BlockedBy,
  type Counts,
  type Frame,
  type State,
  type Target,
} from "./shared.js";

const pool = new Workpool(components.workpool, { maxParallelism: 4 });

const ACTIVE: State[] = ["running", "blocked", "failed"];
const CLEANUP_STATES: State[] = ["done", "canceled"];

function rowKeyOf(frame: Frame): string | undefined {
  return frame.kind === "row" ? `${frame.table}:${frame.id}` : undefined;
}

/**
 * Identifies a sweep's range within a job, so the same range isn't queued
 * twice. Bounds go through Convex's own encoding, which tells an int64 from a
 * float and can write bytes.
 */
function rangeKeyOf(frame: Frame): string | undefined {
  return frame.kind === "range"
    ? `range:${JSON.stringify(convexToJson(frame.ops as Value))}`
    : undefined;
}

/** Saves `frames` from `firstSeq` up, in order. */
async function saveFrames(ctx: MutationCtx, jobId: Id<"jobs">, frames: Frame[], firstSeq: number) {
  let seq = firstSeq;
  for (const frame of frames) {
    await ctx.db.insert("frames", {
      jobId,
      seq: seq++,
      frame,
      rowKey: rowKeyOf(frame) ?? rangeKeyOf(frame),
    });
  }
}

/** Puts `frames` on top of a job's stack: the next work a step does. */
async function pushFrames(ctx: MutationCtx, jobId: Id<"jobs">, frames: Frame[]) {
  const top = await topFrame(ctx, jobId);
  await saveFrames(ctx, jobId, frames, top ? top.seq + 1 : 0);
}

/**
 * Puts `frames` under a job's stack, to run once everything it already has is
 * finished. A joining delete goes here so the root the job is half-way through
 * is cleared before anything of the newcomer's can stop the job.
 */
async function queueFramesUnder(ctx: MutationCtx, jobId: Id<"jobs">, frames: Frame[]) {
  const bottom = await ctx.db
    .query("frames")
    .withIndex("by_job_seq", (q) => q.eq("jobId", jobId))
    .first();
  await saveFrames(ctx, jobId, frames, (bottom?.seq ?? 0) - frames.length);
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
  return (await ctx.db
    .query("progress")
    .withIndex("by_job", (q) => q.eq("jobId", jobId))
    .unique())!;
}

async function topFrame(ctx: QueryCtx, jobId: Id<"jobs">) {
  return await ctx.db
    .query("frames")
    .withIndex("by_job_seq", (q) => q.eq("jobId", jobId))
    .order("desc")
    .first();
}

export async function activeHandler(ctx: QueryCtx, args: { dedupKey: string }) {
  return (await activeJob(ctx, args.dedupKey))?._id ?? null;
}

/** Whether a row is saved anywhere in a job's stack, however deep. */
export async function hasRowHandler(ctx: QueryCtx, args: { jobId: string; rowKey: string }) {
  const jobId = ctx.db.normalizeId("jobs", args.jobId);
  if (!jobId) return false;
  const frame = await ctx.db
    .query("frames")
    .withIndex("by_job_rowKey", (q) => q.eq("jobId", jobId).eq("rowKey", args.rowKey))
    .first();
  return frame !== null;
}

export async function startHandler(
  ctx: MutationCtx,
  args: {
    target: Target;
    dedupKey: string;
    stepHandle: string;
    frames: Frame[];
    counts: Counts;
    metadata?: any;
  },
) {
  const existing = await activeJob(ctx, args.dedupKey);
  if (existing) {
    // Joining never drops work: the caller's frames are queued under the
    // job's stack, except a range the job is already going to sweep. A row
    // the caller saved under one of its roots is left out: the root finds it
    // again, and the walker relies on every frame above a saved child being
    // that child's own descendant.
    const fresh: Frame[] = [];
    for (const frame of args.frames) {
      if (frame.kind === "row" && !frame.root) continue;
      const key = rangeKeyOf(frame);
      const queued =
        key !== undefined &&
        (await ctx.db
          .query("frames")
          .withIndex("by_job_rowKey", (q) => q.eq("jobId", existing._id).eq("rowKey", key))
          .first());
      if (!queued) fresh.push(frame);
    }
    await queueFramesUnder(ctx, existing._id, fresh);
    if (args.counts.deleted > 0 || args.counts.nulled > 0) {
      const p = await progressOf(ctx, existing._id);
      await ctx.db.patch("progress", p._id, { ...addCounts(p, args.counts), steps: p.steps + 1 });
    }
    return existing._id;
  }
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
  await pushFrames(ctx, jobId, args.frames);
  await ctx.db.insert("progress", { jobId, ...args.counts, steps: 1 });
  await enqueueStep(ctx, { _id: jobId, gen: 0, stepHandle: args.stepHandle });
  return jobId;
}

export async function loadHandler(
  ctx: QueryCtx,
  args: { jobId: string; gen: number; maxFrames: number },
) {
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
}

export async function commitHandler(
  ctx: MutationCtx,
  args: {
    jobId: string;
    gen: number;
    popped: string[];
    pushed: Frame[];
    counts: Counts;
    blockedBy?: BlockedBy;
  },
): Promise<State> {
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
  if (!madeProgress) {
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
  await pushFrames(ctx, job._id, args.pushed);
  const p = await progressOf(ctx, job._id);
  await ctx.db.patch("progress", p._id, {
    ...addCounts(p, args.counts),
    steps: p.steps + 1,
  });
  if (args.blockedBy) {
    await ctx.db.patch("jobs", job._id, {
      state: "blocked",
      blockedBy: args.blockedBy,
      error: undefined,
    });
    return "blocked";
  }
  if (!(await topFrame(ctx, job._id))) {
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
}

export async function onStepCompleteHandler(
  ctx: MutationCtx,
  args: {
    context: { jobId: Id<"jobs">; gen: number };
    result:
      | { kind: "success"; returnValue: any }
      | { kind: "failed"; error: string }
      | { kind: "canceled" };
  },
) {
  const { context, result } = args;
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
  if (result.kind === "canceled") {
    await ctx.db.patch("jobs", job._id, {
      state: "failed",
      error: "Cascade step was canceled before finishing",
      finishedAt: Date.now(),
    });
    return null;
  }
  const failures = job.failures + 1;
  // Never give up before we have actually tried batchSize = 1.
  if (failures >= MAX_FAILURES && job.batchSize <= 1) {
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
}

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

export async function statusHandler(ctx: QueryCtx, args: { jobId: string }) {
  const jobId = ctx.db.normalizeId("jobs", args.jobId);
  const job = jobId && (await ctx.db.get("jobs", jobId));
  return job ? await statusOf(ctx, job) : null;
}

export async function statusForHandler(ctx: QueryCtx, args: { dedupKey: string }) {
  const job = await ctx.db
    .query("jobs")
    .withIndex("by_dedupKey", (q) => q.eq("dedupKey", args.dedupKey))
    .order("desc")
    .first();
  return job ? await statusOf(ctx, job) : null;
}

export async function listHandler(
  ctx: QueryCtx,
  args: { state?: State; table?: string; limit?: number },
) {
  const { state, table, limit } = args;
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
              .withIndex("by_state", (q) => q.eq("state", state))
              .order("desc")
              .take(n)
          : await ctx.db.query("jobs").order("desc").take(n);
  return await Promise.all(jobs.map((j) => statusOf(ctx, j)));
}

export async function listPageHandler(
  ctx: QueryCtx,
  args: { table?: string; state?: State; numItems: number; cursor: string | null },
) {
  const { table, state, numItems, cursor } = args;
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
              .withIndex("by_state", (q) => q.eq("state", state))
              .order("desc")
              .paginate({ numItems: clamped, cursor })
          : await ctx.db.query("jobs").order("desc").paginate({ numItems: clamped, cursor });
  return {
    page: await Promise.all(res.page.map((j) => statusOf(ctx, j))),
    isDone: res.isDone,
    continueCursor: res.continueCursor,
  };
}

export async function cancelHandler(ctx: MutationCtx, args: { jobId: string }) {
  const jobId = ctx.db.normalizeId("jobs", args.jobId);
  const job = jobId && (await ctx.db.get("jobs", jobId));
  if (!job || !canMove(job.state, "canceled")) return null;
  await ctx.db.patch("jobs", job._id, {
    state: "canceled",
    gen: job.gen + 1,
    error: undefined,
    finishedAt: Date.now(),
  });
  return null;
}

export async function retryHandler(ctx: MutationCtx, args: { jobId: string }) {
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
}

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
      const progress = await progressOf(ctx, job._id);
      await ctx.db.delete("progress", progress._id);
      deletedRows++;
      await ctx.db.delete("jobs", job._id);
      deletedRows++;
      deletedJobs++;
    }
  }

  return { deletedJobs, deletedRows, hasMore };
}

export async function cleanupHandler(
  ctx: MutationCtx,
  args: { olderThanMs?: number; maxDeletes?: number },
) {
  return await cleanupBatch(
    ctx,
    args.olderThanMs ?? DEFAULT_RETENTION_MS,
    // At least 1: a batch that may delete nothing would report `hasMore` forever.
    Math.max(1, Math.min(Math.floor(args.maxDeletes ?? 256), 1000) || 1),
  );
}

export async function cleanupScheduledHandler(
  ctx: MutationCtx,
  args: { olderThanMs?: number },
) {
  const res = await cleanupBatch(ctx, args.olderThanMs ?? DEFAULT_RETENTION_MS, 256);
  if (res.hasMore) {
    await ctx.scheduler.runAfter(0, internal.jobs.cleanupScheduled, {
      olderThanMs: args.olderThanMs,
    });
  }
  return null;
}
