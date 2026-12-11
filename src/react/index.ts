"use client";

import { useCallback, useEffect, useInsertionEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import type { FunctionArgs, FunctionReference } from "convex/server";
import { isRestrictedError, type DeleteResult, type Status } from "../client/index.js";
import {
  deriveCascadeDeleteState,
  deriveCascadeJobsSummary,
  deriveCascadeProgress,
  moveLocalDelete,
  parseDeleteResult,
  type CascadeDeleteState,
  type CascadeProgress,
  type CascadeRemoveOutcome,
  type LocalDeleteEvent,
  type LocalDeletePhase,
} from "./state.js";

export type {
  CascadeDeleteState,
  CascadeProgress,
  CascadeRemoveOutcome,
} from "./state.js";

/**
 * Subscribes to live progress for a cascade delete job from your own
 * auth-checked query (wrapping either `cascade.statusFor` or `cascade.status`).
 * It reports what the query says now: `"loading"` until it answers, `"idle"`
 * when it answers `null` (no job, or a finished job that was cleaned up), and
 * `"skipped"` when you pass `"skip"`. Here `isSkipped` means the query was
 * skipped; it does not mean there was nothing to delete.
 *
 * ```tsx
 * const progress = useCascadeProgress(
 *   api.workspaces.deleteStatus,
 *   workspaceId ? { id: workspaceId } : "skip",
 * );
 * ```
 */
export function useCascadeProgress<
  Query extends FunctionReference<"query", "public", any, Status | null>,
>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
): CascadeProgress {
  const status = useQuery(query, args as any) as Status | null | undefined;
  const result = args === "skip" ? "skip" : status;
  return useMemo(() => deriveCascadeProgress(result), [result]);
}

export type CascadeDeleteApi<
  DeleteMutation extends FunctionReference<"mutation", "public", any, DeleteResult>,
  StatusQuery extends FunctionReference<"query", "public", { jobId: string }, Status | null>,
> = {
  /** Mutation calling `cascade.delete(...)` or `cascade.deleteRange(...)`. */
  delete: DeleteMutation;
  /** Query calling `cascade.status(ctx, jobId)` (after your auth check). */
  status: StatusQuery;
  /** Optional mutation calling `cascade.retry(ctx, jobId)`. */
  retry?: FunctionReference<"mutation", "public", { jobId: string }, any>;
  /** Optional mutation calling `cascade.cancel(ctx, jobId)`. */
  cancel?: FunctionReference<"mutation", "public", { jobId: string }, any>;
};

export type UseCascadeDeleteResult<
  DeleteMutation extends FunctionReference<"mutation", "public", any, DeleteResult>,
> = CascadeDeleteState & {
  /**
   * Runs the delete mutation and follows it: a small delete to its result, a
   * big one through its background job. Resolves with what happened to this
   * call and never rejects. Your mutation must return the result of
   * `cascade.delete` / `cascade.deleteRange`; if it returns anything else the
   * outcome is `"error"`.
   *
   * Every call runs its mutation and resolves with its own outcome. The hook
   * shows the latest call started; the result of an older call no longer
   * changes what is shown. One exception keeps a double click honest: a
   * `"skipped"` result ("nothing to delete") never replaces a success the hook
   * has for the same arguments (compared by value), because then it was this
   * hook that deleted it. And a result that names the job the hook is already
   * following leaves that job showing as it is.
   */
  remove: (args: FunctionArgs<DeleteMutation>) => Promise<CascadeRemoveOutcome>;
  /**
   * Tries again, when `canRetry` is true:
   * - a `blocked` or `failed` job is resumed with `api.retry`;
   * - after `restricted` or `error` there is no job, so the delete is sent
   *   again with the arguments of the `remove` call the hook shows.
   *
   * Resolves when that went through. Rejects when it did not: with what
   * `api.retry` or the delete mutation threw (so `isRestrictedError(e)` tells
   * you it was restricted again), when there is nothing to retry, or when it
   * needs `api.retry` and you did not pass it.
   *
   * Because it re-sends the last arguments, a component that is reused for
   * another record must call `reset()` first, or be given a `key` per record.
   */
  retry: () => Promise<void>;
  /**
   * Stops a `running`, `blocked` or `failed` job (`canCancel`) with
   * `api.cancel`. What is deleted stays deleted. Rejects when there is no such
   * job (after `restricted` or `error` nothing was started: use `reset()`), or
   * when you did not pass `api.cancel`.
   */
  cancel: () => Promise<void>;
  /**
   * Forgets the delete and goes back to `"idle"`, at any time. A call still in
   * flight resolves for its caller but no longer changes what is shown, and a
   * job carries on in the background (`cancel()` is what stops it).
   */
  reset: () => void;
};

/** What the app's status query answered for a job: its status, or `null` for "no such job". */
type StatusAnswer = { jobId: string; status: Status | null };

/** Moves a phase by the status query's answer, if it has answered. */
function applyStatusAnswer(phase: LocalDeletePhase, answer: StatusAnswer | null): LocalDeletePhase {
  return answer === null ? phase : moveLocalDelete(phase, { type: "statusChanged", ...answer });
}

/**
 * Drives a delete button: runs your delete mutation and shows where the
 * delete stands, whether it finished in the call (`done`, `skipped`), was
 * stopped by a restrict rule (`restricted`), threw (`error`), or carries on as
 * a background job (`running`, `blocked`, `failed`, `canceled`, `done`), which
 * it follows through your status query. See `CascadeDeleteState.state` for
 * every state, and `remove`, `retry`, `cancel` and `reset` for the rules.
 * Gate your buttons on `canRetry` and `canCancel`.
 */
export function useCascadeDelete<
  DeleteMutation extends FunctionReference<"mutation", "public", any, DeleteResult>,
  StatusQuery extends FunctionReference<"query", "public", { jobId: string }, Status | null>,
>(
  api: CascadeDeleteApi<DeleteMutation, StatusQuery>,
): UseCascadeDeleteResult<DeleteMutation> {
  const runDelete = useMutation(api.delete);
  // Hooks must be called unconditionally; use `api.delete` as an inert fallback
  // when optional retry/cancel mutations aren't supplied (guarded before calling).
  const runRetry = useMutation((api.retry ?? api.delete) as any);
  const runCancel = useMutation((api.cancel ?? api.delete) as any);
  const hasRetry = Boolean(api.retry);
  const hasCancel = Boolean(api.cancel);

  // The phase is moved by events only, and events are only sent from event
  // handlers, settled calls and effects: never while rendering, because React
  // may throw a render away. `storedRef` is the phase as of the last event,
  // and `stored` is the same phase, as state, to render from.
  const [stored, setStored] = useState<LocalDeletePhase>({ kind: "idle" });
  const storedRef = useRef(stored);
  const callsRef = useRef(0);

  const jobId = stored.kind === "job" ? stored.jobId : null;
  const liveStatus = useQuery(
    api.status,
    (jobId !== null ? { jobId } : "skip") as any,
  ) as Status | null | undefined;
  const answer = useMemo(
    () => (jobId !== null && liveStatus !== undefined ? { jobId, status: liveStatus } : null),
    [jobId, liveStatus],
  );
  // What to show is the stored phase moved by the status query's answer in
  // this render.
  const phase = useMemo(() => applyStatusAnswer(stored, answer), [stored, answer]);

  // `remove`, `retry` and `cancel` must act on what the latest committed
  // render showed (or on a later event), so they need that render's answer as
  // well. It is noted in an insertion effect: those run when a render is
  // committed, before every layout effect and passive effect in the tree, so
  // a child's effect or a click that comes before this hook's own passive
  // effect already finds it. (React forbids setting state there, which is why
  // storing the answer is left to the passive effect below.)
  const answerRef = useRef<StatusAnswer | null>(null);
  useInsertionEffect(() => {
    answerRef.current = answer;
  }, [answer]);
  /** Where the delete stands now: the phase as of the last event, moved by the last answer committed. */
  const readPhase = useCallback(() => applyStatusAnswer(storedRef.current, answerRef.current), []);
  const store = useCallback((next: LocalDeletePhase) => {
    if (next === storedRef.current) return;
    storedRef.current = next;
    setStored(next);
  }, []);
  const send = useCallback(
    (event: LocalDeleteEvent) => store(moveLocalDelete(readPhase(), event)),
    [store, readPhase],
  );
  // Stores the answer once its render is committed, so a job whose record
  // later goes away is still known by what was last seen of it.
  useEffect(() => {
    if (phase !== stored) store(readPhase());
  }, [phase, stored, store, readPhase]);

  /** Runs one delete call. `thrown` holds what the mutation threw, if it did. */
  const runRemove = useCallback(
    async (args: FunctionArgs<DeleteMutation>) => {
      const call = ++callsRef.current;
      send({ type: "removeStarted", call, args });
      let outcome: CascadeRemoveOutcome;
      let thrown: { error: unknown } | null = null;
      try {
        outcome = parseDeleteResult(await runDelete(args));
      } catch (error) {
        thrown = { error };
        if (isRestrictedError(error)) {
          const { table, id, field, parentTable, parentId } = error.data;
          outcome = { status: "restricted", blockedBy: { table, id, field, parentTable, parentId } };
        } else {
          outcome = { status: "error", error: error instanceof Error ? error.message : String(error) };
        }
      }
      send({ type: "removeSettled", call, outcome });
      return { outcome, thrown };
    },
    [runDelete, send],
  );

  const remove = useCallback(
    async (args: FunctionArgs<DeleteMutation>) => (await runRemove(args)).outcome,
    [runRemove],
  );

  const retry = useCallback(async () => {
    const current = readPhase();
    const now = deriveCascadeDeleteState(current);
    if (!now.canRetry) {
      throw new Error(
        `useCascadeDelete: nothing to retry: the delete is "${now.state}" (retry() works while canRetry is true)`,
      );
    }
    if (current.kind === "restricted" || current.kind === "error") {
      // Nothing was deleted and there is no job to resume: send the delete again.
      const { thrown } = await runRemove(current.args as FunctionArgs<DeleteMutation>);
      if (thrown) throw thrown.error;
      return;
    }
    if (!hasRetry) {
      throw new Error("useCascadeDelete: pass `retry` in the api object to call retry()");
    }
    await runRetry({ jobId: now.jobId });
  }, [readPhase, runRemove, hasRetry, runRetry]);

  const cancel = useCallback(async () => {
    const now = deriveCascadeDeleteState(readPhase());
    if (!now.canCancel) {
      throw new Error(
        `useCascadeDelete: nothing to cancel: the delete is "${now.state}" (cancel() stops a background job, while canCancel is true)`,
      );
    }
    if (!hasCancel) {
      throw new Error("useCascadeDelete: pass `cancel` in the api object to call cancel()");
    }
    await runCancel({ jobId: now.jobId });
  }, [readPhase, hasCancel, runCancel]);

  const reset = useCallback(() => {
    send({ type: "reset" });
  }, [send]);

  const derived = useMemo(() => {
    const state = deriveCascadeDeleteState(phase);
    return {
      ...state,
      // A job needs the matching mutation; sending the delete again does not.
      canRetry: state.canRetry && (state.jobId === null || hasRetry),
      canCancel: state.canCancel && hasCancel,
    };
  }, [phase, hasRetry, hasCancel]);

  return {
    ...derived,
    remove,
    retry,
    cancel,
    reset,
  };
}

/**
 * Subscribes to recent cascade delete jobs for an admin view, grouping active
 * (`running`, `blocked`, `failed`) jobs for quick filtering and badges.
 * `isLoading` is true until the query answers; pass `"skip"` and it is
 * `isSkipped` (the query was skipped) instead.
 */
export function useCascadeJobs<
  Query extends FunctionReference<"query", "public", any, Status[]>,
>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
) {
  const jobs = useQuery(query, args as any) as Status[] | undefined;
  const result = args === "skip" ? "skip" : jobs;
  return useMemo(() => deriveCascadeJobsSummary(result), [result]);
}
