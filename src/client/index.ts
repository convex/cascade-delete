import {
  createFunctionHandle,
  type FunctionReference,
  type GenericDataModel,
  type GenericDatabaseWriter,
  type GenericMutationCtx,
  type GenericQueryCtx,
  type GenericSchema,
  type RegisteredMutation,
  type SchemaDefinition,
  type TableNamesInDataModel,
  type DocumentByName,
  type IndexNames,
  type NamedTableInfo,
  type IndexRangeBuilder,
  type IndexRange,
} from "convex/server";
import { ConvexError, convexToJson, v, type GenericId, type Infer, type Value } from "convex/values";
import type { ComponentApi } from "../component/_generated/component.js";
import {
  vTarget,
  type BlockedBy,
  type Counts,
  type Frame,
  type Status,
  type Target,
} from "../component/shared.js";
import {
  DirectDeleteError,
  isDirectDeleteError,
  stepDBFor,
  wrapDBWithGuard,
  type ProtectedRelationSummary,
} from "./guard.js";
import {
  resolvePlan,
  type CascadeRules,
  type DataModelOf,
  type Plan,
} from "./rules.js";
import { recordOps, rootBlocker, walk, type Budget, type StackEntry } from "./walk.js";

export type { CascadeRules, OnDelete, RuleSpec } from "./rules.js";
export { vBlockedBy, vStatus, type BlockedBy, type Status } from "../component/shared.js";
export { DirectDeleteError, isDirectDeleteError, type ProtectedRelationSummary };

/**
 * Document data one step may read. Convex fails a transaction at 16 MiB, and
 * the first step shares that with whatever the caller's mutation has read.
 * Convex counts a document each time it is read, and patching or deleting one
 * reads it too, so a row about to be written counts three times: the query,
 * the re-read just before the write, and the write. A step stops at the first
 * row that takes it past this, so it can run over by three reads of one
 * document (3 MiB at most). Re-checking the rows saved by earlier steps is
 * never skipped, and comes out of the same budget. What the app's triggers
 * and wrappers read is not seen here: convex-helpers Triggers reads the row
 * once more for a delete and twice for a patch.
 */
const STEP_BYTES = 4 << 20;

/** Small deletes finish inside this budget, atomically with the caller. */
function inlineBudgetFor(maxRelations: number): Budget {
  return {
    writes: 128,
    reads: 2048,
    ranges: Math.max(256, maxRelations + 4),
    bytes: STEP_BYTES,
  };
}
/** How many of a job's stack frames one step loads. */
const MAX_FRAMES = 64;

const vStepArgs = {
  jobId: v.optional(v.string()),
  gen: v.optional(v.number()),
  start: v.optional(
    v.object({
      target: vTarget,
      stepHandle: v.string(),
      metadata: v.optional(v.any()),
    }),
  ),
};

/** Convex validator for the return value of `cascade.delete` and `cascade.deleteRange`. */
export const vDeleteResult = v.object({
  /**
   * - `done`: everything was deleted in this transaction.
   * - `running`: a background job (`jobId`) is carrying on.
   * - `blocked` / `failed`: the background job (`jobId`) that owns this delete
   *   has stopped and needs `cascade.retry` or `cascade.cancel`.
   * - `skipped`: there was nothing to delete.
   */
  status: v.union(
    v.literal("done"),
    v.literal("running"),
    v.literal("blocked"),
    v.literal("failed"),
    v.literal("skipped"),
  ),
  jobId: v.optional(v.string()),
  /** Rows this call deleted itself, before any background work. */
  deleted: v.number(),
  nulled: v.number(),
  /** `deleted`, split by table. */
  byTable: v.record(v.string(), v.number()),
});

const vStepResult = vDeleteResult;

type StepArgs = { jobId?: string; gen?: number; start?: { target: Target; stepHandle: string; metadata?: any } };
export type DeleteResult = Infer<typeof vStepResult>;

/** The data a restrict error carries. */
export type RestrictedError = { kind: "restricted" } & BlockedBy;

/** True if `e` is the error a delete throws when a restrict rule stops it. */
export function isRestrictedError(e: unknown): e is ConvexError<RestrictedError> {
  return e instanceof ConvexError && (e.data as any)?.kind === "restricted";
}

function restrictedError(b: BlockedBy) {
  return new ConvexError<RestrictedError>({ kind: "restricted", ...b });
}

function budgetFor(batchSize: number, maxRelations: number): Budget {
  return {
    writes: batchSize,
    reads: Math.max(64, batchSize * 16),
    ranges: Math.max(16, maxRelations + 4, batchSize * 2),
    bytes: STEP_BYTES,
  };
}

/**
 * What one job at a time works on: a row, or the sweeps of one index. Sweeps
 * whose `eq` bounds differ match different rows (one user's, another's), so
 * each gets a job of its own and neither waits for the other. Sweeps that
 * differ only in a `lt` or `gt` bound share one, so a cron with a moving
 * cutoff doesn't pile up jobs over the same rows.
 */
function dedupKey(target: Target) {
  if (target.kind === "row") return `row:${target.id}`;
  const fixed = target.ops
    .filter((o) => o.op === "eq")
    .map(({ field, value }) => ({ field, value }));
  const key = `range:${target.table}:${target.index}`;
  return fixed.length === 0 ? key : `${key}:${JSON.stringify(convexToJson(fixed as Value))}`;
}

type StepMutation = RegisteredMutation<"internal", StepArgs, Promise<DeleteResult>>;
// Loose on purpose: the exact type would be circular (cascade.ts exports both
// the step and the client that references it).
type StepRef = FunctionReference<"mutation", "internal", any, any>;
type RunMutationCtx = Pick<GenericMutationCtx<GenericDataModel>, "runMutation" | "runQuery">;
type RunQueryCtx = Pick<GenericQueryCtx<GenericDataModel>, "runQuery">;

/**
 * Declares ON DELETE for every `v.id` field in the schema, once.
 *
 * ```ts
 * // convex/cascade.ts
 * const rules = defineCascade(components.cascadeDelete, schema, {
 *   channels: { workspaceId: "cascade" },
 *   messages: { channelId: "cascade", authorId: "setNull" },
 *   invoices: { workspaceId: "restrict" },
 * });
 * export const step = rules.step(internalMutation);
 * export const cascade = rules.client(internal.cascade.step);
 * ```
 *
 * Every field that holds an id of one of your tables needs a rule (`"noAction"`
 * to opt out, and the only choice for ids held any other way than one `v.id`),
 * and each one
 * that acts needs an index starting with the field. Both are checked here,
 * when the module loads.
 */
export function defineCascade<S extends SchemaDefinition<GenericSchema, boolean>>(
  component: ComponentApi,
  schema: S,
  rules: CascadeRules<DataModelOf<S>>,
) {
  const plan = resolvePlan(schema, rules as any);
  const protectedTables: ReadonlyArray<string> = Object.freeze([...plan.into.keys()]);
  return {
    /** Tables that have at least one active ON DELETE rule pointing at them. */
    protectedTables,
    /**
     * Wraps `ctx.db` so direct `ctx.db.delete(...)` calls on protected parent
     * tables throw a `DirectDeleteError` pointing to `cascade.delete(...)`.
     * When using `convex-helpers` `Triggers`, wrap `triggers.wrapDB` outside
     * `cascade.wrapDB` (`triggers.wrapDB(cascade.wrapDB(ctx))`) so deletes
     * inside trigger handlers are guarded too.
     */
    wrapDB<C extends { db: GenericDatabaseWriter<DataModelOf<S>> }>(ctx: C): C {
      return wrapDBWithGuard(ctx, plan);
    },
    /**
     * The mutation that does the deleting, built with your own
     * `internalMutation` so triggers (convex-helpers `Triggers`, aggregates)
     * see every delete. Export it from the same file as `rules.client`.
     */
    step(internalMutation: (def: any) => RegisteredMutation<"internal", any, any>): StepMutation {
      const step = internalMutation({
        args: vStepArgs,
        returns: vStepResult,
        handler: (ctx: GenericMutationCtx<GenericDataModel>, args: StepArgs) =>
          runStep(ctx, component, plan, args),
      });
      if (!step.isInternal) {
        throw new Error("Build the cascade step with internalMutation, including any trigger wrapper.");
      }
      return step;
    },
    /** What the rest of your code calls: delete, deleteRange, status... */
    client(step: StepRef) {
      return new Cascade<DataModelOf<S>>(component, step, plan, protectedTables);
    },
  };
}

async function runStep(
  ctx: GenericMutationCtx<GenericDataModel>,
  component: ComponentApi,
  plan: Plan,
  args: StepArgs,
): Promise<DeleteResult> {
  const db = stepDBFor(ctx);
  if (args.start) {
    const { target, stepHandle, metadata } = args.start;
    const key = dedupKey(target);
    const zero: Counts = { deleted: 0, nulled: 0, byTable: {} };
    /** Hands `frames` to the job for this key (a new one, or the active one) and reports its real state. */
    const handOver = async (frames: Frame[], counts: Counts): Promise<DeleteResult> => {
      const jobId = await ctx.runMutation(component.jobs.start, {
        target,
        dedupKey: key,
        stepHandle,
        frames,
        counts,
        metadata,
      });
      const job = await ctx.runQuery(component.jobs.status, { jobId });
      return { status: job!.state as "running" | "blocked" | "failed", jobId, ...counts };
    };
    if (await ctx.runQuery(component.jobs.active, { dedupKey: key })) {
      // A job already owns this key. A row's job has the whole subtree; a
      // sweep takes on this call's range too, so no caller's rows are dropped.
      return await handOver(target.kind === "range" ? [{ ...target }] : [], zero);
    }

    const stack: StackEntry[] = [];
    const counts: Counts = { deleted: 0, nulled: 0, byTable: {} };
    if (target.kind === "row") {
      const doc = await db.get(target.table as any, target.id as any);
      if (!doc) return { status: "skipped", deleted: 0, nulled: 0, byTable: {} };
      const blockedBy = await rootBlocker(db, plan, target.table, target.id);
      if (blockedBy) throw restrictedError(blockedBy);
      // Root first: the row the app deleted goes now; what's under it follows.
      await db.delete(target.table as any, target.id as any);
      counts.deleted = 1;
      counts.byTable[target.table] = 1;
      if (plan.into.has(target.table)) {
        stack.push({ frame: { kind: "row", table: target.table, id: target.id, root: true } });
      }
    } else {
      stack.push({ frame: { ...target } });
    }

    const r = await walk(db, plan, stack, inlineBudgetFor(plan.maxRelations));
    // In the first transaction a restrict anywhere rolls the whole delete back.
    if (r.blockedBy) throw restrictedError(r.blockedBy);
    const total = {
      deleted: counts.deleted + r.counts.deleted,
      nulled: r.counts.nulled,
      byTable: { ...r.counts.byTable },
    };
    for (const [t, n] of Object.entries(counts.byTable)) {
      total.byTable[t] = (total.byTable[t] ?? 0) + n;
    }
    if (r.stack.length === 0) {
      return { status: "done", ...total };
    }
    // A trigger fired by this step may have started a job for the same key
    // in the meantime; `start` adds this step's ranges and root rows to it
    // rather than dropping them.
    return await handOver(
      r.stack.map((e) => e.frame),
      total,
    );
  }

  if (args.jobId === undefined || args.gen === undefined) {
    throw new Error("cascade step needs { jobId, gen } or { start }");
  }
  const job = await ctx.runQuery(component.jobs.load, {
    jobId: args.jobId,
    gen: args.gen,
    maxFrames: MAX_FRAMES,
  });
  if (!job) return { status: "skipped", deleted: 0, nulled: 0, byTable: {} };
  const stack: StackEntry[] = job.frames.map((f) => ({ frame: f.frame, frameId: f.frameId }));
  const jobId = args.jobId;
  const r = await walk(
    db,
    plan,
    stack,
    budgetFor(job.batchSize, plan.maxRelations),
    job.hasMoreBelow
      ? (table, id) => ctx.runQuery(component.jobs.hasRow, { jobId, rowKey: `${table}:${id}` })
      : undefined,
  );
  const state = await ctx.runMutation(component.jobs.commit, {
    jobId: args.jobId,
    gen: args.gen,
    popped: r.popped,
    pushed: r.stack.filter((e) => !e.frameId).map((e) => e.frame),
    counts: r.counts,
    blockedBy: r.blockedBy,
  });
  return {
    // A background step reports where it left the job: done, blocked, failed or still running.
    status: state === "canceled" ? "skipped" : state,
    jobId: args.jobId,
    ...r.counts,
  };
}

type RangeBuilder<DM extends GenericDataModel, T extends TableNamesInDataModel<DM>, I extends IndexNames<NamedTableInfo<DM, T>>> = (
  q: IndexRangeBuilder<DocumentByName<DM, T>, NamedTableInfo<DM, T>["indexes"][I]>,
) => IndexRange;

/** The app-facing client. Get one from `defineCascade(...).client(...)`. */
export class Cascade<DM extends GenericDataModel> {
  /** Tables that have at least one active ON DELETE rule pointing at them. */
  readonly protectedTables: ReadonlyArray<string>;

  constructor(
    private component: ComponentApi,
    private step: StepRef,
    private plan: Plan,
    protectedTables: ReadonlyArray<string>,
  ) {
    this.protectedTables = protectedTables;
  }

  /**
   * Wraps `ctx.db` so direct `ctx.db.delete(...)` calls on protected parent
   * tables throw a `DirectDeleteError`. Bound as a property so you can pass
   * `customCtx(cascade.wrapDB)` directly, matching `triggers.wrapDB`.
   */
  wrapDB = <C extends { db: GenericDatabaseWriter<DM> }>(ctx: C): C =>
    wrapDBWithGuard(ctx, this.plan);

  /**
   * Deletes a row and applies every ON DELETE rule under it. The row itself
   * goes at once. Small trees finish in this transaction (`status: "done"`);
   * bigger ones carry on in the background (`status: "running"`, with a
   * `jobId` for `status`). Throws a restricted error (see
   * `isRestrictedError`) if a restrict rule stops it, rolling it all back.
   * `"skipped"` means the row was already gone.
   */
  async delete<T extends TableNamesInDataModel<DM>>(
    ctx: RunMutationCtx,
    table: T,
    id: GenericId<T>,
    opts?: { metadata?: unknown },
  ): Promise<DeleteResult> {
    return await ctx.runMutation(this.step, {
      start: {
        target: { kind: "row", table, id },
        stepHandle: await createFunctionHandle(this.step),
        metadata: opts?.metadata,
      },
    });
  }

  /**
   * Deletes every row in an index range, with ON DELETE rules applied to each,
   * in batches. For TTL clean-up, call it from a cron:
   *
   * ```ts
   * const result = await cascade.deleteRange(ctx, "events", "by_createdAt",
   *   (q) => q.lt("createdAt", Date.now() - 30 * DAY));
   * if (result.status === "failed" && result.jobId) await cascade.retry(ctx, result.jobId);
   * ```
   *
   * One job at a time sweeps a table and index with the same `q.eq(...)`
   * values. A call made while that job is active adds its range to the job
   * and returns it, with the job's real state: `running`, or `blocked` /
   * `failed` if it needs `retry` first. Calls whose `q.eq(...)` values differ
   * run as separate jobs.
   */
  async deleteRange<
    T extends TableNamesInDataModel<DM>,
    I extends IndexNames<NamedTableInfo<DM, T>>,
  >(
    ctx: RunMutationCtx,
    table: T,
    index: I,
    range: RangeBuilder<DM, T, I>,
    opts?: { metadata?: unknown },
  ): Promise<DeleteResult> {
    return await ctx.runMutation(this.step, {
      start: {
        target: { kind: "range", table, index: index as string, ops: recordOps(range as any) },
        stepHandle: await createFunctionHandle(this.step),
        metadata: opts?.metadata,
      },
    });
  }

  /** A job's state and counts. Call it from your own query, after your auth checks. */
  async status(ctx: RunQueryCtx, jobId: string): Promise<Status | null> {
    return await ctx.runQuery(this.component.jobs.status, { jobId });
  }

  /** The latest delete job for a row, if there was one. */
  async statusFor(ctx: RunQueryCtx, id: string): Promise<Status | null> {
    return await ctx.runQuery(this.component.jobs.statusFor, { dedupKey: `row:${id}` });
  }

  /** True while a background delete started from this row is unfinished. */
  async isDeleting(ctx: RunQueryCtx, id: string): Promise<boolean> {
    return (await ctx.runQuery(this.component.jobs.active, { dedupKey: `row:${id}` })) !== null;
  }

  /** Recent jobs, newest first, for an admin page. */
  async list(
    ctx: RunQueryCtx,
    opts?: { state?: Status["state"]; table?: string; limit?: number },
  ) {
    return await ctx.runQuery(this.component.jobs.list, opts ?? {});
  }

  /** Cursor-paginated jobs, newest first, optionally filtered by target table and/or state. */
  async listPage(
    ctx: RunQueryCtx,
    opts: {
      table?: string;
      state?: Status["state"];
      numItems: number;
      cursor: string | null;
    },
  ) {
    return await ctx.runQuery(this.component.jobs.listPage, opts);
  }

  /** Stops a job. What's deleted stays deleted. */
  async cancel(ctx: RunMutationCtx, jobId: string) {
    await ctx.runMutation(this.component.jobs.cancel, { jobId });
  }

  /** Carries on a blocked or failed job from where it stopped. */
  async retry(ctx: RunMutationCtx, jobId: string) {
    await ctx.runMutation(this.component.jobs.retry, { jobId });
  }

  /**
   * Prunes finished (`done` / `canceled`) jobs, their progress rows, and any
   * leftover frames older than `olderThanMs` (default 7 days). A daily
   * component cron also runs this automatically.
   */
  async cleanup(ctx: RunMutationCtx, opts?: { olderThanMs?: number; maxDeletes?: number }) {
    return await ctx.runMutation(this.component.jobs.cleanup, opts ?? {});
  }
}
