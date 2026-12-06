import type { BlockedBy, State, Status } from "../component/shared.js";
import type { DeleteResult } from "../client/index.js";

export type CascadeProgress = {
  /** Raw status returned by `useQuery` (`undefined` while loading, `null` if no job exists). */
  status: Status | null | undefined;
  state: State | "loading" | "idle";
  isLoading: boolean;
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
export function deriveCascadeProgress(status: Status | null | undefined): CascadeProgress {
  if (status === undefined) {
    return {
      status,
      state: "loading",
      isLoading: true,
      isIdle: false,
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
  if (status === null) {
    return {
      status,
      state: "idle",
      isLoading: false,
      isIdle: true,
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
  return {
    status,
    state: status.state,
    isLoading: false,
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

export type LocalDeletePhase =
  | { kind: "idle" }
  | { kind: "submitting" }
  | { kind: "inlineDone"; deleted: number; nulled: number }
  | { kind: "skipped" }
  | { kind: "restricted"; blockedBy: BlockedBy }
  | { kind: "error"; error: string }
  | { kind: "job"; jobId: string; initialDeleted: number; initialNulled: number };

export type CascadeDeleteState = {
  state: State | "idle" | "submitting" | "skipped" | "restricted";
  jobId: string | null;
  status: Status | null | undefined;
  isActive: boolean;
  isSubmitting: boolean;
  isRunning: boolean;
  isBlocked: boolean;
  isRestricted: boolean;
  isFailed: boolean;
  isCanceled: boolean;
  isDone: boolean;
  isSkipped: boolean;
  deleted: number;
  nulled: number;
  byTable: Record<string, number>;
  steps: number;
  blockedBy?: BlockedBy;
  error?: string;
  durationMs?: number;
};

/** Combines local mutation submission state with the live `cascade.status` subscription. */
export function deriveCascadeDeleteState(
  local: LocalDeletePhase,
  liveStatus: Status | null | undefined,
): CascadeDeleteState {
  const base: CascadeDeleteState = {
    state: "idle",
    jobId: null,
    status: liveStatus,
    isActive: false,
    isSubmitting: false,
    isRunning: false,
    isBlocked: false,
    isRestricted: false,
    isFailed: false,
    isCanceled: false,
    isDone: false,
    isSkipped: false,
    deleted: 0,
    nulled: 0,
    byTable: {},
    steps: 0,
  };

  switch (local.kind) {
    case "idle":
      return base;
    case "submitting":
      return { ...base, state: "submitting", isActive: true, isSubmitting: true };
    case "inlineDone":
      return {
        ...base,
        state: "done",
        isDone: true,
        deleted: local.deleted,
        nulled: local.nulled,
        steps: 1,
      };
    case "skipped":
      return { ...base, state: "skipped", isSkipped: true };
    case "restricted":
      return {
        ...base,
        state: "restricted",
        isRestricted: true,
        isBlocked: true,
        blockedBy: local.blockedBy,
      };
    case "error":
      return { ...base, state: "failed", isFailed: true, error: local.error };
    case "job": {
      if (!liveStatus) {
        // Subscription hasn't delivered the job row yet — show running with inline counts.
        return {
          ...base,
          state: "running",
          jobId: local.jobId,
          isActive: true,
          isRunning: true,
          deleted: local.initialDeleted,
          nulled: local.initialNulled,
          steps: 1,
        };
      }
      const p = deriveCascadeProgress(liveStatus);
      return {
        ...base,
        state: liveStatus.state,
        jobId: local.jobId,
        status: liveStatus,
        isActive: p.isRunning,
        isRunning: p.isRunning,
        isBlocked: p.isBlocked,
        isFailed: p.isFailed,
        isCanceled: p.isCanceled,
        isDone: p.isDone,
        deleted: p.deleted,
        nulled: p.nulled,
        byTable: p.byTable,
        steps: p.steps,
        blockedBy: p.blockedBy,
        error: p.error,
        durationMs: p.durationMs,
      };
    }
  }
}

export type CascadeRemoveOutcome =
  | DeleteResult
  | { status: "restricted"; blockedBy: BlockedBy }
  | { status: "failed"; error: string };

export function deriveCascadeJobsSummary(jobs: ReadonlyArray<Status> | undefined) {
  if (jobs === undefined) {
    return {
      jobs: undefined,
      isLoading: true,
      running: [] as Status[],
      blocked: [] as Status[],
      failed: [] as Status[],
      activeCount: 0,
    };
  }
  const running = jobs.filter((j) => j.state === "running");
  const blocked = jobs.filter((j) => j.state === "blocked");
  const failed = jobs.filter((j) => j.state === "failed");
  return {
    jobs,
    isLoading: false,
    running,
    blocked,
    failed,
    activeCount: running.length + blocked.length + failed.length,
  };
}
