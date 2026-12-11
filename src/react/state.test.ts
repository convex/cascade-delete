import { describe, expect, test } from "vitest";
import type { BlockedBy, Status } from "../component/shared.js";
import {
  deriveCascadeDeleteState,
  deriveCascadeJobsSummary,
  deriveCascadeProgress,
  moveLocalDelete,
  type CascadeDeleteState,
  type CascadeRemoveOutcome,
  type LocalDeleteEvent,
  type LocalDeletePhase,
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
    const inlineDone = deriveCascadeDeleteState({
      kind: "inlineDone",
      deleted: 14,
      nulled: 2,
      byTable: { workspaces: 1, messages: 13 },
    });
    expect(inlineDone).toMatchObject({
      state: "done",
      isDone: true,
      isActive: false,
      deleted: 14,
      nulled: 2,
      steps: 1,
    });

    const restricted = deriveCascadeDeleteState({
      kind: "restricted",
      blockedBy: {
        table: "invoices",
        id: "inv-1",
        field: "workspaceId",
        parentTable: "workspaces",
        parentId: "ws-1",
      },
    });
    expect(restricted).toMatchObject({
      state: "restricted",
      isRestricted: true,
      isBlocked: true,
      isActive: false,
    });
    expect(restricted.blockedBy?.table).toBe("invoices");

    const skipped = deriveCascadeDeleteState({ kind: "skipped" });
    expect(skipped.isSkipped).toBe(true);

    // A thrown error is "error", told apart from a job that "failed"; both are isFailed.
    const errored = deriveCascadeDeleteState({ kind: "error", error: "boom" });
    expect(errored).toMatchObject({ state: "error", isError: true, isFailed: true, error: "boom" });
  });

  test("transitions cleanly from initial job handoff to live status updates", () => {
    const started = moveLocalDelete(
      { kind: "submitting" },
      {
        type: "removeSettled",
        outcome: { status: "running", jobId: "job-1", deleted: 128, nulled: 0, byTable: {} },
      },
    );
    const handoff = deriveCascadeDeleteState(started);
    expect(handoff).toMatchObject({
      state: "running",
      jobId: "job-1",
      isActive: true,
      isRunning: true,
      deleted: 128,
    });

    const liveDone = deriveCascadeDeleteState(
      moveLocalDelete(started, {
        type: "statusChanged",
        jobId: "job-1",
        status: makeStatus({ state: "done", deleted: 1848, nulled: 12, finishedAt: 5000 }),
      }),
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

describe("a skipped query", () => {
  test("deriveCascadeProgress tells skipped from loading and from no job", () => {
    expect(deriveCascadeProgress("skip")).toMatchObject({
      state: "skipped",
      isSkipped: true,
      isLoading: false,
      isIdle: false,
      status: undefined,
      deleted: 0,
    });
    expect(deriveCascadeProgress(undefined)).toMatchObject({ isLoading: true, isSkipped: false });
    expect(deriveCascadeProgress(null)).toMatchObject({ isIdle: true, isSkipped: false });
    expect(deriveCascadeProgress(makeStatus())).toMatchObject({
      isRunning: true,
      isSkipped: false,
      isLoading: false,
    });
  });

  test("deriveCascadeJobsSummary tells skipped from loading and from an empty list", () => {
    expect(deriveCascadeJobsSummary("skip")).toEqual({
      jobs: undefined,
      isLoading: false,
      isSkipped: true,
      running: [],
      blocked: [],
      failed: [],
      activeCount: 0,
    });
    expect(deriveCascadeJobsSummary(undefined)).toMatchObject({ isLoading: true, isSkipped: false });
    expect(deriveCascadeJobsSummary([])).toMatchObject({
      jobs: [],
      isLoading: false,
      isSkipped: false,
    });
  });
});

const blocker: BlockedBy = {
  table: "invoices",
  id: "inv-1",
  field: "workspaceId",
  parentTable: "workspaces",
  parentId: "ws-1",
};
const counts = { deleted: 128, nulled: 2, byTable: { workspaces: 1, messages: 127 } };
const idle: LocalDeletePhase = { kind: "idle" };
const submitting: LocalDeletePhase = { kind: "submitting" };

function settle(outcome: CascadeRemoveOutcome) {
  return moveLocalDelete(submitting, { type: "removeSettled", outcome });
}
function see(phase: LocalDeletePhase, status: Status | null, jobId = "job-1") {
  return moveLocalDelete(phase, { type: "statusChanged", jobId, status });
}

/** One phase of every kind, and the job phase in each of its shapes. */
const phases: Record<string, LocalDeletePhase> = {
  idle,
  submitting,
  inlineDone: settle({ status: "done", ...counts }),
  skipped: settle({ status: "skipped", deleted: 0, nulled: 0, byTable: {} }),
  restricted: settle({ status: "restricted", blockedBy: blocker }),
  error: settle({ status: "error", error: "boom" }),
  jobUnseen: settle({ status: "running", jobId: "job-1", ...counts }),
  jobSeenRunning: see(settle({ status: "running", jobId: "job-1", ...counts }), makeStatus()),
  jobSeenDone: see(
    settle({ status: "running", jobId: "job-1", ...counts }),
    makeStatus({ state: "done", finishedAt: 3000 }),
  ),
  jobGone: see(settle({ status: "running", jobId: "job-1", ...counts }), null),
  jobWithoutId: settle({ status: "running", ...counts }),
};

describe("moveLocalDelete", () => {
  test("the phases under test are of every kind", () => {
    expect(new Set(Object.values(phases).map((p) => p.kind))).toEqual(
      new Set(["idle", "submitting", "inlineDone", "skipped", "restricted", "error", "job"]),
    );
  });

  test.each(Object.entries(phases))("remove from %s starts a call, unless one is in flight", (name, phase) => {
    const next = moveLocalDelete(phase, { type: "removeStarted" });
    if (name === "submitting") expect(next).toBe(phase);
    else expect(next).toEqual({ kind: "submitting" });
  });

  test.each(Object.entries(phases))("reset from %s goes idle, unless a call is in flight", (name, phase) => {
    const next = moveLocalDelete(phase, { type: "reset" });
    if (name === "submitting" || name === "idle") expect(next).toBe(phase);
    else expect(next).toEqual({ kind: "idle" });
  });

  test.each(Object.entries(phases))("a settled call moves %s only while submitting", (name, phase) => {
    const next = moveLocalDelete(phase, {
      type: "removeSettled",
      outcome: { status: "skipped", deleted: 0, nulled: 0, byTable: {} },
    });
    if (name === "submitting") expect(next).toEqual({ kind: "skipped" });
    else expect(next).toBe(phase);
  });

  test.each(Object.entries(phases))("a status answer moves %s only if it follows that job", (name, phase) => {
    const status = makeStatus({ state: "blocked", blockedBy: blocker });
    const next = see(phase, status);
    if (phase.kind === "job" && phase.jobId === "job-1") {
      expect(next).toEqual({ ...phase, seen: status, isGone: false });
    } else {
      expect(next).toBe(phase);
    }
    // An answer about some other job never moves anything.
    expect(see(phase, status, "job-other")).toBe(phase);
    expect(see(phase, null, "job-other")).toBe(phase);
    expect(name).toBeTypeOf("string");
  });

  test("a repeated status answer is not a move", () => {
    const status = makeStatus();
    const seen = see(phases.jobUnseen, status);
    expect(see(seen, status)).toBe(seen);
    const gone = see(seen, null);
    expect(gone).toEqual({ ...seen, isGone: true });
    expect(see(gone, null)).toBe(gone);
    // The same status object after a null answer is news again: the job is back.
    expect(see(gone, status)).toEqual(seen);
  });

  test("a call settles to the phase its outcome names", () => {
    const zero = { deleted: 0, nulled: 0, byTable: {} };
    expect(settle({ status: "done", ...counts })).toEqual({ kind: "inlineDone", ...counts });
    expect(settle({ status: "skipped", ...zero })).toEqual({ kind: "skipped" });
    expect(settle({ status: "restricted", blockedBy: blocker })).toEqual({
      kind: "restricted",
      blockedBy: blocker,
    });
    expect(settle({ status: "error", error: "boom" })).toEqual({ kind: "error", error: "boom" });
    // "busy" means the call ran nothing, so it settles nothing.
    expect(settle({ status: "busy" })).toBe(submitting);

    // Any result that names a job is followed as that job, whatever its status.
    for (const [status, state] of [
      ["running", "running"],
      ["blocked", "blocked"],
      ["failed", "failed"],
      ["done", "done"],
      ["skipped", "canceled"],
    ] as const) {
      expect(settle({ status, jobId: "job-1", ...counts })).toEqual({
        kind: "job",
        jobId: "job-1",
        start: { state, ...counts },
        seen: null,
        isGone: false,
      });
    }
    // A job the result did not name can't be asked about: it starts out gone.
    for (const status of ["running", "blocked", "failed"] as const) {
      expect(settle({ status, ...counts })).toEqual({
        kind: "job",
        jobId: null,
        start: { state: status, ...counts },
        seen: null,
        isGone: true,
      });
    }
  });
});

describe("deriveCascadeDeleteState", () => {
  const flagNames = [
    "isActive",
    "isSubmitting",
    "isRunning",
    "isBlocked",
    "isRestricted",
    "isFailed",
    "isError",
    "isCanceled",
    "isDone",
    "isSkipped",
    "isMissing",
    "canRetry",
    "canCancel",
  ] as const;
  function trueFlags(state: CascadeDeleteState) {
    return flagNames.filter((name) => state[name]);
  }

  test.each([
    ["idle", "idle", null, []],
    ["submitting", "submitting", null, ["isActive", "isSubmitting"]],
    ["inlineDone", "done", null, ["isDone"]],
    ["skipped", "skipped", null, ["isSkipped"]],
    ["restricted", "restricted", null, ["isBlocked", "isRestricted", "canRetry"]],
    ["error", "error", null, ["isFailed", "isError", "canRetry"]],
    ["jobUnseen", "running", "job-1", ["isActive", "isRunning", "canCancel"]],
    ["jobSeenRunning", "running", "job-1", ["isActive", "isRunning", "canCancel"]],
    ["jobSeenDone", "done", "job-1", ["isDone"]],
    ["jobGone", "missing", "job-1", ["isMissing"]],
    ["jobWithoutId", "missing", null, ["isMissing"]],
  ] as const)("%s reads as %s", (name, state, jobId, flags) => {
    const derived = deriveCascadeDeleteState(phases[name]);
    expect(derived.state).toBe(state);
    expect(derived.jobId).toBe(jobId);
    expect(trueFlags(derived)).toEqual(flags);
  });

  test.each([
    ["running", ["isActive", "isRunning", "canCancel"]],
    ["blocked", ["isBlocked", "canRetry", "canCancel"]],
    ["failed", ["isFailed", "canRetry", "canCancel"]],
    ["canceled", ["isCanceled"]],
    ["done", ["isDone"]],
  ] as const)("a job seen %s, and one a delete result said was %s, read the same", (state, flags) => {
    const seen = deriveCascadeDeleteState(see(phases.jobUnseen, makeStatus({ state })));
    expect(seen.state).toBe(state);
    expect(trueFlags(seen)).toEqual(flags);
    expect(seen).toMatchObject({ deleted: 120, steps: 2, status: makeStatus({ state }) });

    const status = state === "canceled" ? "skipped" : state;
    const joined = deriveCascadeDeleteState(settle({ status, jobId: "job-1", ...counts }));
    expect(joined.state).toBe(state);
    expect(trueFlags(joined)).toEqual(flags);
    expect(joined).toMatchObject({ ...counts, steps: 1, status: undefined });
  });

  test("an inline delete and a job before its first status carry the result's breakdown", () => {
    expect(deriveCascadeDeleteState(phases.inlineDone)).toMatchObject(counts);
    expect(deriveCascadeDeleteState(phases.jobUnseen)).toMatchObject(counts);
    expect(deriveCascadeDeleteState(phases.jobSeenRunning).byTable).toEqual({
      workspaces: 1,
      messages: 119,
    });
  });

  test.each(["done", "canceled"] as const)(
    "a job seen %s stays %s with its last counts after its record is gone",
    (state) => {
      const finished = see(phases.jobUnseen, makeStatus({ state, deleted: 1848, finishedAt: 5000 }));
      const before = deriveCascadeDeleteState(finished);
      const after = deriveCascadeDeleteState(see(finished, null));
      expect(after).toEqual({ ...before, status: null });
      expect(after).toMatchObject({ state, deleted: 1848, durationMs: 4000, isRunning: false });
    },
  );

  test.each(["done", "skipped"] as const)(
    "a job a delete result said was finished (%s) stays finished when its record is gone",
    (status) => {
      const gone = deriveCascadeDeleteState(see(settle({ status, jobId: "job-1", ...counts }), null));
      expect(gone.state).toBe(status === "done" ? "done" : "canceled");
      expect(gone.isMissing).toBe(false);
    },
  );

  test.each(["running", "blocked", "failed"] as const)(
    "a job last seen %s whose record is gone is missing: no retry, no cancel, no stale blocker",
    (state) => {
      const stopped = see(
        phases.jobUnseen,
        makeStatus({ state, deleted: 900, blockedBy: blocker, error: "boom" }),
      );
      const gone = deriveCascadeDeleteState(see(stopped, null));
      expect(gone.state).toBe("missing");
      expect(trueFlags(gone)).toEqual(["isMissing"]);
      expect(gone).toMatchObject({ jobId: "job-1", status: null, deleted: 900, steps: 2 });
      expect(gone.blockedBy).toBeUndefined();
      expect(gone.error).toBeUndefined();
    },
  );
});

// Every sequence of events up to this length, checked against what the events
// themselves say happened. The model below knows nothing of phases: it keeps
// the facts (is a call in flight, what did the last call settle to, what has
// the status query said about its job) and states what a UI may then be told.
describe("the hook's state never contradicts what happened", () => {
  const zero = { deleted: 0, nulled: 0, byTable: {} };
  const events: LocalDeleteEvent[] = [
    { type: "removeStarted" },
    { type: "reset" },
    { type: "removeSettled", outcome: { status: "done", ...counts } },
    { type: "removeSettled", outcome: { status: "skipped", ...zero } },
    { type: "removeSettled", outcome: { status: "restricted", blockedBy: blocker } },
    { type: "removeSettled", outcome: { status: "error", error: "boom" } },
    { type: "removeSettled", outcome: { status: "running", jobId: "job-1", ...counts } },
    { type: "removeSettled", outcome: { status: "blocked", jobId: "job-1", ...zero } },
    { type: "statusChanged", jobId: "job-1", status: makeStatus({ state: "running", deleted: 300 }) },
    { type: "statusChanged", jobId: "job-1", status: makeStatus({ state: "failed", error: "boom" }) },
    { type: "statusChanged", jobId: "job-1", status: makeStatus({ state: "done", finishedAt: 9000 }) },
    { type: "statusChanged", jobId: "job-1", status: null },
  ];

  type Facts = {
    isInFlight: boolean;
    /** What the last call that ran settled to, until reset or the next call. */
    settled: CascadeRemoveOutcome | null;
    /** Every answer the status query gave about the settled call's job, oldest first. */
    answers: Array<Status | null>;
  };

  /** The hook only ever sends a settle for a call it started, and a status for the job it follows. */
  function isPossible(facts: Facts, event: LocalDeleteEvent) {
    if (event.type === "removeSettled") return facts.isInFlight;
    if (event.type === "statusChanged") {
      return !facts.isInFlight && facts.settled !== null && "jobId" in facts.settled;
    }
    return true;
  }

  function record(facts: Facts, event: LocalDeleteEvent): Facts {
    if (event.type === "removeStarted") {
      return facts.isInFlight ? facts : { isInFlight: true, settled: null, answers: [] };
    }
    if (event.type === "removeSettled") {
      return { isInFlight: false, settled: event.outcome, answers: [] };
    }
    if (event.type === "statusChanged") return { ...facts, answers: [...facts.answers, event.status] };
    return facts.isInFlight ? facts : { isInFlight: false, settled: null, answers: [] };
  }

  function check(facts: Facts, shown: CascadeDeleteState) {
    expect(shown.isSubmitting).toBe(facts.isInFlight);
    if (facts.isInFlight) return;
    const { settled, answers } = facts;
    if (settled === null) return expect(shown.state).toBe("idle");
    if (!("jobId" in settled) || settled.jobId === undefined) {
      // No job: the hook shows exactly what the call returned.
      expect(shown.state).toBe(settled.status);
      expect(shown.jobId).toBeNull();
      if (settled.status === "done") expect(shown).toMatchObject(counts);
      return;
    }
    expect(shown.jobId).toBe(settled.jobId);
    const latest = answers.at(-1);
    const lastSeen = answers.findLast((answer) => answer !== null);
    if (latest === undefined) {
      // The status query has not answered: all there is to go on is the result.
      expect(shown).toMatchObject({ state: settled.status, deleted: settled.deleted });
    } else if (latest !== null) {
      expect(shown).toMatchObject({ state: latest.state, deleted: latest.deleted, status: latest });
    } else {
      // No such job (any more). It is never shown as going on or as waiting for a retry.
      expect(shown.isActive).toBe(false);
      expect(shown.canRetry).toBe(false);
      expect(shown.canCancel).toBe(false);
      expect(shown.state).toBe(lastSeen?.state === "done" ? "done" : "missing");
      expect(shown.deleted).toBe((lastSeen ?? settled).deleted);
    }
  }

  test("for every possible sequence of up to 5 events", () => {
    let sequences = 0;
    function walk(phase: LocalDeletePhase, facts: Facts, depth: number) {
      check(facts, deriveCascadeDeleteState(phase));
      sequences++;
      if (depth === 5) return;
      for (const event of events) {
        if (!isPossible(facts, event)) {
          // Even an event the hook would never send is not a move.
          if (depth < 2) expect(moveLocalDelete(phase, event)).toBe(phase);
          continue;
        }
        walk(moveLocalDelete(phase, event), record(facts, event), depth + 1);
      }
    }
    walk({ kind: "idle" }, { isInFlight: false, settled: null, answers: [] }, 0);
    expect(sequences).toBeGreaterThan(1000);
  });
});
