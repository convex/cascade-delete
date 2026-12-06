import { v, type Infer } from "convex/values";

/** One link in a recorded index range: `q.eq("a", 1).lt("t", 5)` is two. */
export const vRangeOp = v.object({
  op: v.union(
    v.literal("eq"),
    v.literal("gt"),
    v.literal("gte"),
    v.literal("lt"),
    v.literal("lte"),
  ),
  field: v.string(),
  value: v.any(),
});
export type RangeOp = Infer<typeof vRangeOp>;

/** What a job deletes: one row and everything under it, or an index range. */
export const vTarget = v.union(
  v.object({ kind: v.literal("row"), table: v.string(), id: v.string() }),
  v.object({
    kind: v.literal("range"),
    table: v.string(),
    index: v.string(),
    ops: v.array(vRangeOp),
  }),
);
export type Target = Infer<typeof vTarget>;

/**
 * One entry on a job's stack.
 * - `row`: a row whose children are being cleared. A root row (one the app
 *   asked to delete, or one matched by a range) was deleted when it was
 *   reached; any other row is deleted once all its children are gone.
 * - `range`: the index range a `deleteRange` job is sweeping.
 */
export const vFrame = v.union(
  v.object({
    kind: v.literal("row"),
    table: v.string(),
    id: v.string(),
    root: v.boolean(),
  }),
  v.object({
    kind: v.literal("range"),
    table: v.string(),
    index: v.string(),
    ops: v.array(vRangeOp),
  }),
);
export type Frame = Infer<typeof vFrame>;

/** The row that stopped a job, and the restrict relation it's under. */
export const vBlockedBy = v.object({
  table: v.string(),
  id: v.string(),
  field: v.string(),
  parentTable: v.string(),
  parentId: v.string(),
});
export type BlockedBy = Infer<typeof vBlockedBy>;

export const vCounts = v.object({
  deleted: v.number(),
  nulled: v.number(),
  byTable: v.record(v.string(), v.number()),
});
export type Counts = Infer<typeof vCounts>;

export const vState = v.union(
  v.literal("running"),
  v.literal("blocked"),
  v.literal("failed"),
  v.literal("canceled"),
  v.literal("done"),
);
export type State = Infer<typeof vState>;

/**
 * Every move a job's state can make, in one place.
 * - running → done: the last step found nothing left.
 * - running → blocked: a step hit a restrict relation.
 * - running → failed: steps kept failing (5 in a row) even at batch size 1.
 * - running/blocked/failed → canceled: the app called cancel.
 * - blocked/failed → running: the app called retry.
 */
export const transitions: Record<State, State[]> = {
  running: ["done", "blocked", "failed", "canceled"],
  blocked: ["running", "canceled"],
  failed: ["running", "canceled"],
  canceled: [],
  done: [],
};

export function canMove(from: State, to: State) {
  return transitions[from].includes(to);
}

export const vStatus = v.object({
  jobId: v.string(),
  state: vState,
  target: vTarget,
  deleted: v.number(),
  nulled: v.number(),
  byTable: v.record(v.string(), v.number()),
  steps: v.number(),
  blockedBy: v.optional(vBlockedBy),
  error: v.optional(v.string()),
  metadata: v.optional(v.any()),
  startedAt: v.number(),
  finishedAt: v.optional(v.number()),
});
export type Status = Infer<typeof vStatus>;

/** Writes per step to start with; failures shrink it toward 1, successes grow it back. */
export const DEFAULT_BATCH_SIZE = 256;
/** Failed steps in a row before a job is marked failed (never before reaching batch size 1). */
export const MAX_FAILURES = 5;
/** Consecutive steps with no writes, pops, or fresh pushes before a job is marked failed. */
export const MAX_NO_PROGRESS = 3;
/** Finished (done/canceled) jobs older than this are pruned by the component cleanup cron. */
export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
