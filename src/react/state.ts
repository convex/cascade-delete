import type { BlockedBy, State, Status } from "../component/shared.js";
import type { DeleteResult } from "../client/index.js";

/**
 * What a Convex `useQuery` call has to show: its result, `undefined` while it
 * loads, or `"skip"` when the caller passed `"skip"` (which `useQuery` also
 * reports as `undefined`, so the hooks pass it on by name).
 */
type QueryResult<T> = T | undefined | "skip";

export type CascadeProgress = {
  /** The query's result: `undefined` while loading or skipped, `null` if there is no job. */
  status: Status | null | undefined;
  /**
   * The job's state, or why there is none to show: `"loading"` (the query has
   * not answered yet), `"skipped"` (you passed `"skip"`, so nothing was
   * asked), `"idle"` (the query answered: there is no job).
   */
  state: State | "loading" | "skipped" | "idle";
  isLoading: boolean;
  /** You passed `"skip"`: the query is not running, and never will with these args. */
  isSkipped: boolean;
  isIdle: boolean;
  isRunning: boolean;
  isBlocked: boolean;
  isFailed: boolean;
  isCanceled: boolean;
  isDone: boolean;
  deleted: number;
  nulled: number;
  byTable: Record<string, number>;
  steps: number;
  blockedBy?: BlockedBy;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
};

/** Derives ergonomic flags and counters from a `cascade.status` / `cascade.statusFor` query result. */
export function deriveCascadeProgress(result: QueryResult<Status | null>): CascadeProgress {
  if (result === "skip" || result === undefined || result === null) {
    const state = result === "skip" ? "skipped" : result === undefined ? "loading" : "idle";
    return {
      status: result === "skip" ? undefined : result,
      state,
      isLoading: state === "loading",
      isSkipped: state === "skipped",
      isIdle: state === "idle",
      isRunning: false,
      isBlocked: false,
      isFailed: false,
      isCanceled: false,
      isDone: false,
      deleted: 0,
      nulled: 0,
      byTable: {},
      steps: 0,
    };
  }
  const status = result;
  return {
    status,
    state: status.state,
    isLoading: false,
    isSkipped: false,
    isIdle: false,
    isRunning: status.state === "running",
    isBlocked: status.state === "blocked",
    isFailed: status.state === "failed",
    isCanceled: status.state === "canceled",
    isDone: status.state === "done",
    deleted: status.deleted,
    nulled: status.nulled,
    byTable: status.byTable,
    steps: status.steps,
    blockedBy: status.blockedBy,
    error: status.error,
    startedAt: status.startedAt,
    finishedAt: status.finishedAt,
    durationMs:
      status.finishedAt !== undefined ? Math.max(0, status.finishedAt - status.startedAt) : undefined,
  };
}

/**
 * What `remove` resolves with. It never rejects.
 *
 * - A `DeleteResult`: the delete ran. `"done"` and `"skipped"` finished in the
 *   call. `"running"`, `"blocked"` and `"failed"` come with a `jobId`: a
 *   background job owns the delete, and the hook follows it.
 * - `"restricted"`: a restrict rule stopped the delete in its first
 *   transaction. Nothing was deleted and there is no job.
 * - `"error"`: the mutation threw something else, so this call deleted
 *   nothing. (Or it did not return `cascade.delete`'s result, which `error`
 *   then says.) A job that failed in the background is `"failed"`, with a
 *   `jobId`.
 * - `"busy"`: this call did nothing, because an earlier `remove` from the same
 *   hook is still in flight. The hook shows that earlier call.
 */
export type CascadeRemoveOutcome =
  | DeleteResult
  | { status: "restricted"; blockedBy: BlockedBy }
  | { status: "error"; error: string }
  | { status: "busy" };

type Counts = { deleted: number; nulled: number; byTable: Record<string, number> };

/**
 * Where one `useCascadeDelete` hook stands. A hook follows one delete at a time.
 *
 * - `job`: a background job owns the delete. `start` is what the delete result
 *   said. `seen` is the last status the app's status query returned for it.
 *   `isGone` is true while that query answers `null` (no such job), and for a
 *   job the result named without a `jobId` (`jobId: null`), which can't be
 *   asked about at all.
 */
export type LocalDeletePhase =
  | { kind: "idle" }
  | { kind: "submitting" }
  | ({ kind: "inlineDone" } & Counts)
  | { kind: "skipped" }
  | { kind: "restricted"; blockedBy: BlockedBy }
  | { kind: "error"; error: string }
  | {
      kind: "job";
      jobId: string | null;
      start: Counts & { state: State };
      seen: Status | null;
      isGone: boolean;
    };

export type LocalDeleteEvent =
  /** `remove` was called. */
  | { type: "removeStarted" }
  /** The delete mutation returned or threw. */
  | { type: "removeSettled"; outcome: CascadeRemoveOutcome }
  /** The status query answered for `jobId`: its status, or `null` for "no such job". */
  | { type: "statusChanged"; jobId: string; status: Status | null }
  /** `reset` was called. */
  | { type: "reset" };

/** What a delete result with a `jobId` says about that job. */
const jobStateFor: Record<DeleteResult["status"], State> = {
  running: "running",
  blocked: "blocked",
  failed: "failed",
  done: "done",
  // A background step reports the job it found canceled as "skipped".
  skipped: "canceled",
};

/**
 * Checks what the app's delete mutation returned. Throws if it is not a delete
 * result (a mutation that forgot to return `cascade.delete(...)`'s result
 * returns `null`), because the hook then can't tell what the delete did.
 * Counts the mutation left out read as zero.
 */
export function parseDeleteResult(value: unknown): DeleteResult {
  const result = (typeof value === "object" && value !== null ? value : {}) as Partial<DeleteResult>;
  if (typeof result.status !== "string" || !Object.hasOwn(jobStateFor, result.status)) {
    throw new Error(
      "useCascadeDelete: `api.delete` must return the result of cascade.delete or cascade.deleteRange, " +
        `but it returned ${JSON.stringify(value) ?? String(value)}. The delete may have run.`,
    );
  }
  return {
    status: result.status,
    ...(typeof result.jobId === "string" ? { jobId: result.jobId } : {}),
    deleted: result.deleted ?? 0,
    nulled: result.nulled ?? 0,
    byTable: result.byTable ?? {},
  };
}

function settle(outcome: CascadeRemoveOutcome): LocalDeletePhase | null {
  if (outcome.status === "busy") return null;
  if (outcome.status === "restricted") return { kind: "restricted", blockedBy: outcome.blockedBy };
  if (outcome.status === "error") return { kind: "error", error: outcome.error };
  const counts = { deleted: outcome.deleted, nulled: outcome.nulled, byTable: outcome.byTable };
  if (outcome.jobId === undefined) {
    if (outcome.status === "done") return { kind: "inlineDone", ...counts };
    if (outcome.status === "skipped") return { kind: "skipped" };
  }
  return {
    kind: "job",
    jobId: outcome.jobId ?? null,
    start: { state: jobStateFor[outcome.status], ...counts },
    seen: null,
    isGone: outcome.jobId === undefined,
  };
}

/**
 * Every move a `useCascadeDelete` hook can make, in one place. An event that
 * is not an allowed move returns the same `phase` object.
 *
 * - any but submitting → submitting: `remove` was called.
 * - submitting → inlineDone / skipped / restricted / error / job: the call settled.
 * - job → job: the status query answered for that job (`seen` and `isGone` change).
 * - any but submitting → idle: `reset` was called.
 *
 * While submitting, `removeStarted` and `reset` are not moves: one delete is in
 * flight, it cannot be un-sent, and the hook shows it until it settles. That is
 * what keeps the phase equal to what happened: every settled phase is the
 * result of the one call that ran.
 */
export function moveLocalDelete(phase: LocalDeletePhase, event: LocalDeleteEvent): LocalDeletePhase {
  switch (event.type) {
    case "removeStarted":
      return phase.kind === "submitting" ? phase : { kind: "submitting" };
    case "removeSettled":
      return phase.kind === "submitting" ? (settle(event.outcome) ?? phase) : phase;
    case "statusChanged":
      if (phase.kind !== "job" || phase.jobId !== event.jobId) return phase;
      if (event.status === null) return phase.isGone ? phase : { ...phase, isGone: true };
      return phase.seen === event.status && !phase.isGone
        ? phase
        : { ...phase, seen: event.status, isGone: false };
    case "reset":
      return phase.kind === "submitting" || phase.kind === "idle" ? phase : { kind: "idle" };
  }
}

export type CascadeDeleteState = {
  /**
   * Exactly where the delete stands.
   *
   * Without a job (`jobId` is `null`):
   * - `"idle"`: nothing asked yet, or `reset()` was called.
   * - `"submitting"`: `remove` is in flight.
   * - `"done"`: everything was deleted in the call.
   * - `"skipped"`: there was nothing to delete.
   * - `"restricted"`: a restrict rule stopped the delete in its first
   *   transaction. Nothing was deleted. `blockedBy` names the row in the way.
   * - `"error"`: the delete mutation threw. `error` is its message. Nothing
   *   was deleted.
   *
   * With a background job:
   * - `"running"`, `"blocked"`, `"failed"`, `"canceled"`, `"done"`: the job's
   *   state, from your status query (or from the delete result until that
   *   query answers).
   * - `"missing"`: the job's record can't be seen. Your status query answered
   *   `null` before the hook saw the job finish, or the delete result named a
   *   job without a `jobId`. Finished jobs are cleaned up after a week, so it
   *   has most likely finished; the hook does not know how, so it does not say
   *   `"done"`, and it never says `"running"` for a job it can't see. The
   *   counts are the last ones seen.
   *
   * A job seen `"done"` or `"canceled"` stays that way, with its last counts,
   * after its record is cleaned up.
   */
  state: "idle" | "submitting" | "skipped" | "restricted" | "error" | "missing" | State;
  /** The background job that owns the delete, if there is one. */
  jobId: string | null;
  /** The status query's latest answer for the job: `undefined` before it answers (or with no job), `null` for "no such job". */
  status: Status | null | undefined;
  /** Work is in progress: `submitting` or `running`. */
  isActive: boolean;
  isSubmitting: boolean;
  isRunning: boolean;
  /** A restrict rule is in the way: `restricted` (nothing deleted, no job) or a `blocked` job. */
  isBlocked: boolean;
  /** `restricted`: the restrict rule stopped the delete before anything was deleted. */
  isRestricted: boolean;
  /** The delete did not go through: the mutation threw (`error`) or the job `failed`. */
  isFailed: boolean;
  /** `error`: the delete mutation threw, so there is no job. */
  isError: boolean;
  isCanceled: boolean;
  isDone: boolean;
  /** `skipped`: there was nothing to delete. */
  isSkipped: boolean;
  /** `missing`: a job owns the delete but its record can't be seen. */
  isMissing: boolean;
  /** `retry()` has something to do: `restricted`, `error`, or a `blocked` / `failed` job. */
  canRetry: boolean;
  /** `cancel()` has something to do: a `running`, `blocked` or `failed` job. */
  canCancel: boolean;
  deleted: number;
  nulled: number;
  /** `deleted`, split by table. */
  byTable: Record<string, number>;
  steps: number;
  blockedBy?: BlockedBy;
  error?: string;
  durationMs?: number;
};

/** Turns a hook's phase into the flags and counts a UI reads. */
export function deriveCascadeDeleteState(phase: LocalDeletePhase): CascadeDeleteState {
  switch (phase.kind) {
    case "idle":
      return describe("idle");
    case "submitting":
      return describe("submitting");
    case "inlineDone":
      return {
        ...describe("done"),
        deleted: phase.deleted,
        nulled: phase.nulled,
        byTable: phase.byTable,
        steps: 1,
      };
    case "skipped":
      return describe("skipped");
    case "restricted":
      return { ...describe("restricted"), blockedBy: phase.blockedBy };
    case "error":
      return { ...describe("error"), error: phase.error };
    case "job": {
      const { seen, start } = phase;
      const last = seen?.state ?? start.state;
      // Only finished jobs are cleaned up, so a job last known finished stays that way.
      const hasFinished = last === "done" || last === "canceled";
      const state = phase.isGone && !hasFinished ? "missing" : last;
      const base: CascadeDeleteState = {
        ...describe(state, phase.jobId),
        status: phase.isGone ? null : (seen ?? undefined),
        deleted: (seen ?? start).deleted,
        nulled: (seen ?? start).nulled,
        byTable: (seen ?? start).byTable,
        // A job has run its first step by the time a delete result names it.
        steps: seen?.steps ?? 1,
      };
      // What a missing job was last blocked by or failed with may no longer be true.
      if (seen === null || state === "missing") return base;
      return {
        ...base,
        blockedBy: seen.blockedBy,
        error: seen.error,
        durationMs: deriveCascadeProgress(seen).durationMs,
      };
    }
  }
}

function describe(state: CascadeDeleteState["state"], jobId: string | null = null): CascadeDeleteState {
  const isJobStopped = jobId !== null && (state === "blocked" || state === "failed");
  return {
    state,
    jobId,
    status: undefined,
    isActive: state === "submitting" || state === "running",
    isSubmitting: state === "submitting",
    isRunning: state === "running",
    isBlocked: state === "blocked" || state === "restricted",
    isRestricted: state === "restricted",
    isFailed: state === "failed" || state === "error",
    isError: state === "error",
    isCanceled: state === "canceled",
    isDone: state === "done",
    isSkipped: state === "skipped",
    isMissing: state === "missing",
    canRetry: state === "restricted" || state === "error" || isJobStopped,
    canCancel: (jobId !== null && state === "running") || isJobStopped,
    deleted: 0,
    nulled: 0,
    byTable: {},
    steps: 0,
  };
}

export function deriveCascadeJobsSummary(result: QueryResult<ReadonlyArray<Status>>) {
  const jobs = result === "skip" ? undefined : result;
  const running = jobs?.filter((j) => j.state === "running") ?? [];
  const blocked = jobs?.filter((j) => j.state === "blocked") ?? [];
  const failed = jobs?.filter((j) => j.state === "failed") ?? [];
  return {
    /** The query's result: `undefined` while loading or skipped. */
    jobs,
    isLoading: result === undefined,
    /** You passed `"skip"`: the query is not running. */
    isSkipped: result === "skip",
    running,
    blocked,
    failed,
    activeCount: running.length + blocked.length + failed.length,
  };
}
