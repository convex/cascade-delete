import { describe, expect, test } from "vitest";
import type { Status } from "../component/shared.js";
import {
  deriveCascadeDeleteState,
  deriveCascadeJobsSummary,
  deriveCascadeProgress,
} from "./state.js";

function makeStatus(overrides: Partial<Status> = {}): Status {
  return {
    jobId: "job-1",
    state: "running",
    target: { kind: "row", table: "workspaces", id: "ws-1" },
    deleted: 120,
    nulled: 4,
    byTable: { workspaces: 1, messages: 119 },
    steps: 2,
    startedAt: 1000,
    ...overrides,
  };
}

describe("deriveCascadeProgress", () => {
  test("handles loading and idle states", () => {
    const loading = deriveCascadeProgress(undefined);
    expect(loading).toMatchObject({ state: "loading", isLoading: true, isIdle: false, deleted: 0 });

    const idle = deriveCascadeProgress(null);
    expect(idle).toMatchObject({ state: "idle", isLoading: false, isIdle: true, deleted: 0 });
  });

  test("derives running, blocked, failed, and done with durationMs", () => {
    const running = deriveCascadeProgress(makeStatus());
    expect(running).toMatchObject({
      state: "running",
      isRunning: true,
      isDone: false,
      deleted: 120,
      nulled: 4,
      durationMs: undefined,
    });

    const blocked = deriveCascadeProgress(
      makeStatus({
        state: "blocked",
        blockedBy: {
          table: "payouts",
          id: "p-1",
          field: "userId",
          parentTable: "users",
          parentId: "u-1",
        },
      }),
    );
    expect(blocked.isBlocked).toBe(true);
    expect(blocked.blockedBy?.table).toBe("payouts");

    const done = deriveCascadeProgress(makeStatus({ state: "done", finishedAt: 4250 }));
    expect(done.isDone).toBe(true);
    expect(done.durationMs).toBe(3250);
  });
});

describe("deriveCascadeDeleteState", () => {
  test("unifies inline done, skipped, inline restrict, and unexpected error", () => {
    const inlineDone = deriveCascadeDeleteState(
      { kind: "inlineDone", deleted: 14, nulled: 2 },
      undefined,
    );
    expect(inlineDone).toMatchObject({
      state: "done",
      isDone: true,
      isActive: false,
      deleted: 14,
      nulled: 2,
      steps: 1,
    });

    const restricted = deriveCascadeDeleteState(
      {
        kind: "restricted",
        blockedBy: {
          table: "invoices",
          id: "inv-1",
          field: "workspaceId",
          parentTable: "workspaces",
          parentId: "ws-1",
        },
      },
      undefined,
    );
    expect(restricted).toMatchObject({
      state: "restricted",
      isRestricted: true,
      isBlocked: true,
      isActive: false,
    });
    expect(restricted.blockedBy?.table).toBe("invoices");

    const skipped = deriveCascadeDeleteState({ kind: "skipped" }, undefined);
    expect(skipped.isSkipped).toBe(true);

    const errored = deriveCascadeDeleteState({ kind: "error", error: "boom" }, undefined);
    expect(errored).toMatchObject({ state: "failed", isFailed: true, error: "boom" });
  });

  test("transitions cleanly from initial job handoff to live status updates", () => {
    const handoff = deriveCascadeDeleteState(
      { kind: "job", jobId: "job-1", initialDeleted: 128, initialNulled: 0 },
      undefined,
    );
    expect(handoff).toMatchObject({
      state: "running",
      jobId: "job-1",
      isActive: true,
      isRunning: true,
      deleted: 128,
    });

    const liveDone = deriveCascadeDeleteState(
      { kind: "job", jobId: "job-1", initialDeleted: 128, initialNulled: 0 },
      makeStatus({ state: "done", deleted: 1848, nulled: 12, finishedAt: 5000 }),
    );
    expect(liveDone).toMatchObject({
      state: "done",
      jobId: "job-1",
      isActive: false,
      isDone: true,
      deleted: 1848,
      nulled: 12,
      durationMs: 4000,
    });
  });
});

describe("deriveCascadeJobsSummary", () => {
  test("groups running, blocked, and failed jobs", () => {
    expect(deriveCascadeJobsSummary(undefined).isLoading).toBe(true);
    const summary = deriveCascadeJobsSummary([
      makeStatus({ jobId: "j1", state: "running" }),
      makeStatus({ jobId: "j2", state: "blocked" }),
      makeStatus({ jobId: "j3", state: "failed", error: "oops" }),
      makeStatus({ jobId: "j4", state: "done" }),
      makeStatus({ jobId: "j5", state: "canceled" }),
    ]);
    expect(summary.isLoading).toBe(false);
    expect(summary.running.map((j) => j.jobId)).toEqual(["j1"]);
    expect(summary.blocked.map((j) => j.jobId)).toEqual(["j2"]);
    expect(summary.failed.map((j) => j.jobId)).toEqual(["j3"]);
    expect(summary.activeCount).toBe(3);
  });
});
