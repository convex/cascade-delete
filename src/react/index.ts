"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import type { FunctionArgs, FunctionReference } from "convex/server";
import {
  isRestrictedError,
  type BlockedBy,
  type DeleteResult,
  type Status,
} from "../client/index.js";
import {
  deriveCascadeDeleteState,
  deriveCascadeJobsSummary,
  deriveCascadeProgress,
  type CascadeDeleteState,
  type CascadeProgress,
  type CascadeRemoveOutcome,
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
  return useMemo(() => deriveCascadeProgress(status), [status]);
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
  /** Triggers the delete mutation and tracks inline or background progress. */
  remove: (args: FunctionArgs<DeleteMutation>) => Promise<CascadeRemoveOutcome>;
  /** Resumes a `blocked` or `failed` background job (requires `api.retry`). */
  retry: () => Promise<void>;
  /** Cancels a running/blocked/failed background job (requires `api.cancel`). */
  cancel: () => Promise<void>;
  /** Resets local hook state back to `"idle"`. */
  reset: () => void;
};

/**
 * Unifies triggering a cascade delete with live progress tracking across both
 * small inline deletes (`status: "done"`) and large background jobs
 * (`status: "running"`), plus inline `restrict` error handling and optional
 * `retry` / `cancel` controls.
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

  const [local, setLocal] = useState<LocalDeletePhase>({ kind: "idle" });
  const attemptRef = useRef(0);

  const jobId = local.kind === "job" ? local.jobId : null;
  const liveStatus = useQuery(
    api.status,
    (jobId ? { jobId } : "skip") as any,
  ) as Status | null | undefined;

  const remove = useCallback(
    async (args: FunctionArgs<DeleteMutation>): Promise<CascadeRemoveOutcome> => {
      const attempt = ++attemptRef.current;
      setLocal({ kind: "submitting" });
      try {
        const res = await runDelete(args);
        if (attemptRef.current !== attempt) return res;
        if (res.status === "running" && res.jobId) {
          setLocal({
            kind: "job",
            jobId: res.jobId,
            initialDeleted: res.deleted,
            initialNulled: res.nulled,
          });
        } else if (res.status === "done") {
          setLocal({ kind: "inlineDone", deleted: res.deleted, nulled: res.nulled });
        } else {
          setLocal({ kind: "skipped" });
        }
        return res;
      } catch (err) {
        if (isRestrictedError(err)) {
          const blockedBy: BlockedBy = {
            table: err.data.table,
            id: err.data.id,
            field: err.data.field,
            parentTable: err.data.parentTable,
            parentId: err.data.parentId,
          };
          if (attemptRef.current === attempt) {
            setLocal({ kind: "restricted", blockedBy });
          }
          return { status: "restricted", blockedBy };
        }
        const message = err instanceof Error ? err.message : String(err);
        if (attemptRef.current === attempt) {
          setLocal({ kind: "error", error: message });
        }
        return { status: "failed", error: message };
      }
    },
    [runDelete],
  );

  const hasRetry = Boolean(api.retry);
  const hasCancel = Boolean(api.cancel);

  const retry = useCallback(async () => {
    if (!jobId) return;
    if (!hasRetry) {
      throw new Error("useCascadeDelete: pass `retry` in the api object to call retry()");
    }
    await runRetry({ jobId });
  }, [jobId, hasRetry, runRetry]);

  const cancel = useCallback(async () => {
    if (!jobId) return;
    if (!hasCancel) {
      throw new Error("useCascadeDelete: pass `cancel` in the api object to call cancel()");
    }
    await runCancel({ jobId });
  }, [jobId, hasCancel, runCancel]);

  const reset = useCallback(() => {
    attemptRef.current++;
    setLocal({ kind: "idle" });
  }, []);

  const derived = useMemo(
    () => deriveCascadeDeleteState(local, liveStatus),
    [local, liveStatus],
  );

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
 */
export function useCascadeJobs<
  Query extends FunctionReference<"query", "public", any, Status[]>,
>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
) {
  const jobs = useQuery(query, args as any) as Status[] | undefined;
  return useMemo(() => deriveCascadeJobsSummary(jobs), [jobs]);
}
