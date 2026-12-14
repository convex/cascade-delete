import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { vBlockedBy, vFrame, vState, vTarget } from "./shared.js";

export default defineSchema({
  jobs: defineTable({
    target: vTarget,
    /**
     * `row:<id>`, or `range:<table>:<index>` followed by the sweep's `eq`
     * bounds when it has any. At most one active job per key: a second sweep
     * with the same key adds its range to the first.
     */
    dedupKey: v.string(),
    state: vState,
    /** Bumped by cancel and retry, so a stale step or callback does nothing. */
    gen: v.number(),
    /** The app's step mutation, from createFunctionHandle. */
    stepHandle: v.string(),
    batchSize: v.number(),
    failures: v.number(),
    /** Consecutive steps with no writes, popped frames, or fresh pushed frames. */
    noProgress: v.optional(v.number()),
    blockedBy: v.optional(vBlockedBy),
    error: v.optional(v.string()),
    metadata: v.optional(v.any()),
    startedAt: v.number(),
    finishedAt: v.optional(v.number()),
  })
    .index("by_dedupKey", ["dedupKey"])
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- by_state lists newest first (_creationTime); by_state_finishedAt is cleanup's cutoff scan
    .index("by_state", ["state"])
    .index("by_state_finishedAt", ["state", "finishedAt"])
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- by_table sorts by _creationTime; by_table_state sorts by state
    .index("by_table", ["target.table"])
    .index("by_table_state", ["target.table", "state"]),

  /** The job's stack, one row per entry, top = highest seq. */
  frames: defineTable({
    jobId: v.id("jobs"),
    seq: v.number(),
    frame: vFrame,
    /**
     * `table:id` for row frames, used to detect deep cycles on commit;
     * `range:<ops>` for range frames, so a job never queues one range twice.
     */
    rowKey: v.optional(v.string()),
  })
    .index("by_job_seq", ["jobId", "seq"])
    .index("by_job_rowKey", ["jobId", "rowKey"]),

  /**
   * Counters, kept apart from jobs so readers of `jobs` alone (`active`, and
   * so `isDeleting`) don't re-run on every batch. `status`, `statusFor` and
   * the lists read these too, and do re-run as the counters move.
   */
  progress: defineTable({
    jobId: v.id("jobs"),
    deleted: v.number(),
    nulled: v.number(),
    byTable: v.record(v.string(), v.number()),
    steps: v.number(),
  }).index("by_job", ["jobId"]),
});
