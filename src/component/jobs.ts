import { v } from "convex/values";
import { vOnCompleteArgs } from "@convex-dev/workpool";
import { internalMutation, mutation, query } from "./_generated/server.js";
import {
  vBlockedBy,
  vCounts,
  vFrame,
  vStatus,
  vTarget,
} from "./shared.js";
import {
  activeHandler,
  hasRowHandler,
  cancelHandler,
  cleanupHandler,
  cleanupScheduledHandler,
  commitHandler,
  listHandler,
  listPageHandler,
  loadHandler,
  onStepCompleteHandler,
  retryHandler,
  startHandler,
  statusForHandler,
  statusHandler,
} from "./jobsCore.js";

/**
 * Whether a row (`table:id`) is saved anywhere in a job's stack. A step loads
 * only the top frames, so it asks this to recognise a cycle that closes on a
 * row further down.
 */
export const hasRow = query({
  args: { jobId: v.string(), rowKey: v.string() },
  returns: v.boolean(),
  handler: hasRowHandler,
});

/** The active (running, blocked or failed) job for a key, if any, so a second delete joins it. */
export const active = query({
  args: { dedupKey: v.string() },
  returns: v.union(v.string(), v.null()),
  handler: activeHandler,
});

/**
 * Called by the app's step after its first, inline batch didn't finish: saves
 * what's left of the stack and queues the next step. If a job is already
 * active for the key, the frames go on top of its stack instead (a range it
 * already has queued is skipped) and its id is returned: nothing is dropped.
 * A stopped job (blocked or failed) is not restarted by this.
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
  handler: startHandler,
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
  handler: loadHandler,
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
  handler: commitHandler,
});

/**
 * Workpool reports the result here. If a transaction limit also kills the
 * worker, this can wait for Workpool's recovery scan. Success queues the next
 * step and grows the batch size back by half. Failure quarters the batch size
 * (256 → 64 → 16 → 4 → 1) and backs off; the fifth failure in a row
 * (MAX_FAILURES), by then at batch size 1, marks the job failed.
 */
export const onStepComplete = internalMutation({
  args: vOnCompleteArgs(v.object({ jobId: v.id("jobs"), gen: v.number() })),
  returns: v.null(),
  handler: onStepCompleteHandler,
});

/** A job's state and counters, by job id. */
export const status = query({
  args: { jobId: v.string() },
  returns: v.union(vStatus, v.null()),
  handler: statusHandler,
});

/** The latest job for a key (`row:<id>` or `range:<table>:<index>`). */
export const statusFor = query({
  args: { dedupKey: v.string() },
  returns: v.union(vStatus, v.null()),
  handler: statusForHandler,
});

/** Recent jobs, newest (latest started) first, optionally filtered by state and/or target table. */
export const list = query({
  args: {
    state: v.optional(vStatus.fields.state),
    table: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  returns: v.array(vStatus),
  handler: listHandler,
});

/** Cursor-paginated job listing, newest (latest started) first, optionally filtered by target table and/or state. */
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
  handler: listPageHandler,
});

/**
 * Stops a job. Rows already deleted stay deleted; the rest of the tree is
 * left as it is, still consistent below the root.
 */
export const cancel = mutation({
  args: { jobId: v.string() },
  returns: v.null(),
  handler: cancelHandler,
});

/** Starts a blocked or failed job again from where it stopped. */
export const retry = mutation({
  args: { jobId: v.string() },
  returns: v.null(),
  handler: retryHandler,
});

const vCleanupResult = v.object({
  deletedJobs: v.number(),
  deletedRows: v.number(),
  hasMore: v.boolean(),
});

/**
 * Prunes finished (done/canceled) jobs older than `olderThanMs` (default 7
 * days), deleting at most `maxDeletes` rows (default 256, clamped to 1..1000).
 */
export const cleanup = mutation({
  args: {
    olderThanMs: v.optional(v.number()),
    maxDeletes: v.optional(v.number()),
  },
  returns: vCleanupResult,
  handler: cleanupHandler,
});

/** Called by the component's daily cron; reschedules itself until caught up. */
export const cleanupScheduled = internalMutation({
  args: { olderThanMs: v.optional(v.number()) },
  returns: v.null(),
  handler: cleanupScheduledHandler,
});
