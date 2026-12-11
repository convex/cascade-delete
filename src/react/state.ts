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
  /**
   * You passed `"skip"`, so the query was not asked. (Not the `isSkipped` of
   * `useCascadeDelete`, which means there was nothing to delete.)
   */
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
 *   nothing; or it returned something that is not a delete result, and then
 *   the delete may have run (`error` says which). A job that failed in the
 *   background is `"failed"`, with a `jobId`.
 */
export type CascadeRemoveOutcome =
  | DeleteResult
  | { status: "restricted"; blockedBy: BlockedBy }
  | { status: "error"; error: string };

type Counts = { deleted: number; nulled: number; byTable: Record<string, number> };

/** What a settled `remove` call has to show, before the hook says which call it was. */
type Settled =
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

/**
 * The call a phase is about.
 * - `call`: the latest `remove` call started. The hook numbers calls 1, 2, 3...
 * - `args`: what that call was called with.
 * - `run`: the first of the unbroken run of calls with these same arguments
 *   that `call` ends. `reset()` and a call with other arguments end a run.
 */
type Latest = { call: number; args: unknown; run: number };

/** A delete that did something: finished in the call, or handed to a job. */
type Success = Extract<Settled, { kind: "inlineDone" | "job" }> & Latest;

/**
 * Where one `useCascadeDelete` hook stands. It shows the latest call started.
 *
 * - `submitting`: that call is in flight. `kept` is the success the hook showed
 *   before, or one an older call of the same run has come back with since:
 *   what a `skipped` result must not replace, and the job whose counts a
 *   result naming the same job must not reset.
 * - `job`: a background job owns the delete. `start` is what the delete result
 *   said. `seen` is the last status the app's status query returned for it.
 *   `isGone` is true while that query answers `null` (no such job), and for a
 *   job the result named without a `jobId` (`jobId: null`), which can't be
 *   asked about at all.
 */
export type LocalDeletePhase =
  | { kind: "idle" }
  | ({ kind: "submitting"; kept: Success | null } & Latest)
  | (Settled & Latest);

export type LocalDeleteEvent =
  /** `remove` was called: `call` is its number, one more than the call before it. */
  | { type: "removeStarted"; call: number; args: unknown }
  /** The delete mutation of call number `call` returned or threw. */
  | { type: "removeSettled"; call: number; outcome: CascadeRemoveOutcome }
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
 * Writes out a value for an error message, as JSON where it can. It never
 * throws, whatever it is given: a bigint (a value Convex returns, which JSON
 * can't write) reads as `10n`, or `"10n"` inside a document, and a value that
 * can't be written out at all (one that contains itself, say) is named by its
 * type.
 */
function describeValue(value: unknown): string {
  try {
    if (typeof value === "bigint") return `${value}n`;
    const written = JSON.stringify(value, (_key, item: unknown) =>
      typeof item === "bigint" ? `${item}n` : item,
    );
    // `undefined`, a function and a symbol have no JSON.
    return written ?? String(value);
  } catch {
    return value === null || typeof value !== "object" ? `a ${typeof value}` : "an object that can't be written out";
  }
}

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
        `but it returned ${describeValue(value)}. The delete may have run.`,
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

/**
 * True if two `remove` calls were given the same arguments, compared by value:
 * key order does not matter, and a field set to `undefined` is the same as a
 * field left out (Convex drops it).
 *
 * It answers for any value and never throws, because `remove` never rejects
 * and what it is given need not be arguments at all (`onClick={del.remove}`
 * passes a click event, which leads back to itself). Values that contain
 * themselves are the same if they read the same however far you follow them,
 * and a value that can't be read is not the same as anything.
 */
export function isSameArgs(a: unknown, b: unknown): boolean {
  try {
    return hasSameValue(a, b);
  } catch {
    return false;
  }
}

function hasSameValue(a: unknown, b: unknown): boolean {
  // The pairs still to compare are kept in a list, not on the call stack, so
  // a value nested very deep can't run out of stack.
  const pairs: Array<[unknown, unknown]> = [[a, b]];
  // The pairs of objects already taken up. Meeting one again means the values
  // lead back to themselves: nothing new to compare there.
  const met = new WeakMap<object, WeakSet<object>>();
  for (let pair = pairs.pop(); pair !== undefined; pair = pairs.pop()) {
    const [x, y] = pair;
    if (Object.is(x, y)) continue;
    if (typeof x !== "object" || typeof y !== "object" || x === null || y === null) return false;
    const metWithX = met.get(x) ?? new WeakSet<object>();
    if (metWithX.has(y)) continue;
    met.set(x, metWithX.add(y));
    if (x instanceof ArrayBuffer || y instanceof ArrayBuffer) {
      if (!(x instanceof ArrayBuffer && y instanceof ArrayBuffer)) return false;
      const [bytes, others] = [new Uint8Array(x), new Uint8Array(y)];
      if (bytes.length !== others.length || !bytes.every((byte, i) => byte === others[i])) return false;
    } else if (Array.isArray(x) || Array.isArray(y)) {
      if (!(Array.isArray(x) && Array.isArray(y)) || x.length !== y.length) return false;
      for (const [i, item] of x.entries()) pairs.push([item, y[i]]);
    } else {
      const [fields, others] = [x as Record<string, unknown>, y as Record<string, unknown>];
      for (const key of new Set([...Object.keys(fields), ...Object.keys(others)])) {
        pairs.push([fields[key], others[key]]);
      }
    }
  }
  return true;
}

function settle(outcome: CascadeRemoveOutcome): Settled {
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

function isSuccess<P extends { kind: string }>(phase: P): phase is Extract<P, { kind: "inlineDone" | "job" }> {
  return phase.kind === "inlineDone" || phase.kind === "job";
}

/** True if `result` names the job that `kept` already follows. */
function isSameJob(kept: Success | null, result: Settled): kept is Extract<Success, { kind: "job" }> {
  return kept?.kind === "job" && result.kind === "job" && kept.jobId !== null && kept.jobId === result.jobId;
}

/**
 * Every move a `useCascadeDelete` hook can make, in one place. An event that
 * is not an allowed move returns the same `phase` object.
 *
 * - any → submitting: `remove` was called. Every call runs; the hook shows
 *   the latest one started.
 * - submitting → inlineDone / skipped / restricted / error / job: the latest
 *   call settled. Two results do not replace a success the hook already has:
 *   - `skipped` ("nothing to delete") after a success of the same run of calls
 *     with the same arguments: this hook deleted it, so the success stays;
 *   - a result that names the job the hook was already following: that job
 *     stays as it is, with the counts and blocker seen so far.
 * - submitting → submitting, skipped → inlineDone / job: an older call of the
 *   same run came back with a success. It is kept for the rule above (in
 *   whichever order the calls settle). No other result of an older call is a
 *   move: it belongs to its caller only.
 * - job → job: the status query answered for that job (`seen` and `isGone` change).
 * - any → idle: `reset` was called. Calls still in flight then settle with no move.
 */
export function moveLocalDelete(phase: LocalDeletePhase, event: LocalDeleteEvent): LocalDeletePhase {
  switch (event.type) {
    case "removeStarted": {
      const { call, args } = event;
      if (phase.kind === "idle") return { kind: "submitting", call, args, run: call, kept: null };
      if (call <= phase.call) return phase;
      const kept = phase.kind === "submitting" ? phase.kept : isSuccess(phase) ? phase : null;
      const run = isSameArgs(phase.args, args) ? phase.run : call;
      return { kind: "submitting", call, args, run, kept };
    }
    case "removeSettled": {
      if (phase.kind === "idle" || event.call < phase.run || event.call > phase.call) return phase;
      const latest = { call: phase.call, args: phase.args, run: phase.run };
      const result = settle(event.outcome);
      if (event.call === phase.call) {
        if (phase.kind !== "submitting") return phase;
        const { kept } = phase;
        if (isSameJob(kept, result)) return { ...kept, ...latest };
        if (kept?.run === phase.run && result.kind === "skipped") return { ...kept, ...latest };
        return { ...result, ...latest };
      }
      if (!isSuccess(result)) return phase;
      if (phase.kind === "skipped") return { ...result, ...latest };
      if (phase.kind !== "submitting" || isSameJob(phase.kept, result)) return phase;
      return { ...phase, kept: { ...result, ...latest } };
    }
    case "statusChanged":
      if (phase.kind !== "job" || phase.jobId !== event.jobId) return phase;
      if (event.status === null) return phase.isGone ? phase : { ...phase, isGone: true };
      return phase.seen === event.status && !phase.isGone
        ? phase
        : { ...phase, seen: event.status, isGone: false };
    case "reset":
      return phase.kind === "idle" ? phase : { kind: "idle" };
  }
}

export type CascadeDeleteState = {
  /**
   * Exactly where the delete stands. The hook shows the latest `remove` call
   * started.
   *
   * Without a job (`jobId` is `null`):
   * - `"idle"`: nothing asked yet, or `reset()` was called.
   * - `"submitting"`: `remove` is in flight.
   * - `"done"`: everything was deleted in the call.
   * - `"skipped"`: there was nothing to delete.
   * - `"restricted"`: a restrict rule stopped the delete in its first
   *   transaction. Nothing was deleted. `blockedBy` names the row in the way.
   * - `"error"`: the delete mutation threw (`error` is its message), and then
   *   nothing was deleted; or it returned something that is not the result of
   *   `cascade.delete`, and then the delete may have run and `error` says so.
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
   *   counts are the last ones seen. None of `isActive`, `isDone`, `isFailed`,
   *   `canRetry` and `canCancel` is true: only `isMissing`.
   *
   * A job seen `"done"` or `"canceled"` stays that way, with its last counts,
   * after its record is cleaned up.
   */
  state: "idle" | "submitting" | "skipped" | "restricted" | "error" | "missing" | State;
  /** The background job that owns the delete, if there is one. */
  jobId: string | null;
  /** The status query's latest answer for the job: `undefined` before it answers (or with no job), `null` for "no such job". */
  status: Status | null | undefined;
  /**
   * `retry()` has something to do. Show a retry button on this, not on
   * `isBlocked` / `isFailed`: it is true for `restricted` and `error` (the
   * delete is sent again) and for a `blocked` / `failed` job when you passed
   * `api.retry`.
   */
  canRetry: boolean;
  /**
   * `cancel()` has something to do. Show a cancel button on this: it is true
   * for a `running`, `blocked` or `failed` job when you passed `api.cancel`,
   * and false for `restricted` and `error`, where there is no job.
   */
  canCancel: boolean;
  /** Work is in progress: `submitting` or `running`. */
  isActive: boolean;
  isSubmitting: boolean;
  isRunning: boolean;
  /**
   * A restrict rule is in the way. This covers two states: a `blocked` job,
   * and `restricted`, where nothing was deleted and there is no job, so
   * `cancel()` rejects. `isRestricted` and `canCancel` tell them apart.
   */
  isBlocked: boolean;
  /** `restricted`: the restrict rule stopped the delete before anything was deleted. */
  isRestricted: boolean;
  /**
   * The delete did not go through. This covers two states: a `failed` job, and
   * `error`, where the mutation itself failed and there is no job, so
   * `cancel()` rejects. `isError` and `canCancel` tell them apart.
   */
  isFailed: boolean;
  /** `error`: the delete mutation threw or returned no delete result, so there is no job to follow. */
  isError: boolean;
  isCanceled: boolean;
  isDone: boolean;
  /** `skipped`: there was nothing to delete. */
  isSkipped: boolean;
  /** `missing`: a job owns the delete but its record can't be seen. */
  isMissing: boolean;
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
    case "submitting": {
      // While the same delete is sent again, what it has deleted so far still counts.
      const { kept } = phase;
      if (kept?.run !== phase.run) return describe("submitting");
      const { deleted, nulled, byTable } = deriveCascadeDeleteState(kept);
      return { ...describe("submitting"), deleted, nulled, byTable };
    }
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
    /** You passed `"skip"`, so the query was not asked. */
    isSkipped: result === "skip",
    running,
    blocked,
    failed,
    activeCount: running.length + blocked.length + failed.length,
  };
}
