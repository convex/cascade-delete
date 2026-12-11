"use client";

import { useCallback, useMemo, useRef, useState } from "react";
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
 * `"skipped"` when you pass `"skip"`.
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
   * big one through its background job. Resolves with what happened and never
   * rejects. Your mutation must return the result of `cascade.delete` /
   * `cascade.deleteRange`; if it returns anything else the outcome is `"error"`.
   *
   * One delete at a time: while a call is in flight (`isSubmitting`), another
   * call runs nothing and resolves `{ status: "busy" }`. To delete several
   * things at once, use one hook for each, or call your mutation directly.
   * A call made after the last one settled replaces what the hook shows.
   */
  remove: (args: FunctionArgs<DeleteMutation>) => Promise<CascadeRemoveOutcome>;
  /**
   * Tries again, when `canRetry` is true:
   * - a `blocked` or `failed` job is resumed with `api.retry`;
   * - after `restricted` or `error` there is no job (nothing was deleted), so
   *   the last `remove` call runs again with the same arguments.
   *
   * Rejects when there is nothing to retry, or when it needs `api.retry` and
   * you did not pass it.
   */
  retry: () => Promise<void>;
  /**
   * Stops a `running`, `blocked` or `failed` job (`canCancel`) with
   * `api.cancel`. What is deleted stays deleted. Rejects when there is no such
   * job (after `restricted` nothing was started: use `reset()`), or when you
   * did not pass `api.cancel`.
   */
  cancel: () => Promise<void>;
  /**
   * Forgets a settled delete and goes back to `"idle"`. A job carries on in
   * the background; `cancel()` is what stops it. While `remove` is in flight
   * this does nothing: the delete cannot be un-sent, so the hook keeps showing
   * `"submitting"` until it settles.
   */
  reset: () => void;
};

/**
 * Drives a delete button: runs your delete mutation and shows where the
 * delete stands, whether it finished in the call (`done`, `skipped`), was
 * stopped by a restrict rule (`restricted`), threw (`error`), or carries on as
 * a background job (`running`, `blocked`, `failed`, `canceled`, `done`), which
 * it follows through your status query. See `CascadeDeleteState.state` for
 * every state, and `remove`, `retry`, `cancel` and `reset` for the rules.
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

  // The ref is the phase as of the last event, so `remove`, `retry` and
  // `cancel` act on where the delete stands now, even when called twice in one
  // tick or from an older render. The state copy is what renders.
  const [phase, setPhase] = useState<LocalDeletePhase>({ kind: "idle" });
  const phaseRef = useRef(phase);
  const lastArgsRef = useRef<FunctionArgs<DeleteMutation> | null>(null);
  const send = useCallback((event: LocalDeleteEvent) => {
    const next = moveLocalDelete(phaseRef.current, event);
    if (next === phaseRef.current) return false;
    phaseRef.current = next;
    setPhase(next);
    return true;
  }, []);

  const jobId = phase.kind === "job" ? phase.jobId : null;
  const liveStatus = useQuery(
    api.status,
    (jobId !== null ? { jobId } : "skip") as any,
  ) as Status | null | undefined;
  // Remember each answer of the status query in the phase, so a job whose
  // record later goes away is still known by what was last seen of it. This
  // updates state while rendering, which React re-renders at once.
  if (jobId !== null && liveStatus !== undefined) {
    send({ type: "statusChanged", jobId, status: liveStatus });
  }

  const remove = useCallback(
    async (args: FunctionArgs<DeleteMutation>): Promise<CascadeRemoveOutcome> => {
      if (!send({ type: "removeStarted" })) return { status: "busy" };
      lastArgsRef.current = args;
      let outcome: CascadeRemoveOutcome;
      try {
        outcome = parseDeleteResult(await runDelete(args));
      } catch (err) {
        if (isRestrictedError(err)) {
          const { table, id, field, parentTable, parentId } = err.data;
          outcome = { status: "restricted", blockedBy: { table, id, field, parentTable, parentId } };
        } else {
          outcome = { status: "error", error: err instanceof Error ? err.message : String(err) };
        }
      }
      send({ type: "removeSettled", outcome });
      return outcome;
    },
    [runDelete, send],
  );

  const retry = useCallback(async () => {
    const now = deriveCascadeDeleteState(phaseRef.current);
    if (!now.canRetry) {
      throw new Error(
        `useCascadeDelete: nothing to retry: the delete is "${now.state}" (retry() works while canRetry is true)`,
      );
    }
    if (now.jobId === null) {
      // restricted or error: nothing was deleted and there is no job to resume.
      await remove(lastArgsRef.current as FunctionArgs<DeleteMutation>);
      return;
    }
    if (!hasRetry) {
      throw new Error("useCascadeDelete: pass `retry` in the api object to call retry()");
    }
    await runRetry({ jobId: now.jobId });
  }, [remove, hasRetry, runRetry]);

  const cancel = useCallback(async () => {
    const now = deriveCascadeDeleteState(phaseRef.current);
    if (!now.canCancel || now.jobId === null) {
      throw new Error(
        `useCascadeDelete: nothing to cancel: the delete is "${now.state}" (cancel() stops a background job, while canCancel is true)`,
      );
    }
    if (!hasCancel) {
      throw new Error("useCascadeDelete: pass `cancel` in the api object to call cancel()");
    }
    await runCancel({ jobId: now.jobId });
  }, [hasCancel, runCancel]);

  const reset = useCallback(() => {
    send({ type: "reset" });
  }, [send]);

  const derived = useMemo(() => {
    const state = deriveCascadeDeleteState(phase);
    return {
      ...state,
      // A job needs the matching mutation; running the delete again does not.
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
 * `isSkipped` instead.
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
