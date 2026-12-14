import { describe, expect, test } from "vitest";
import type { BlockedBy, Status } from "../component/shared.js";
import {
  deriveCascadeDeleteState,
  deriveCascadeJobsSummary,
  deriveCascadeProgress,
  isSameArgs,
  moveLocalDelete,
  parseDeleteResult,
  type CascadeDeleteState,
  type CascadeRemoveOutcome,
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

/** The call a phase is about: the first call, for one workspace. */
const latest = { call: 1, args: { id: "ws-1" }, run: 1 };
const submitting: LocalDeletePhase = { kind: "submitting", kept: null, ...latest };

describe("deriveCascadeDeleteState", () => {
  test("unifies inline done, skipped, inline restrict, and unexpected error", () => {
    const inlineDone = deriveCascadeDeleteState({
      ...latest,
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
      ...latest,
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

    const skipped = deriveCascadeDeleteState({ ...latest, kind: "skipped" });
    expect(skipped.isSkipped).toBe(true);

    // A thrown error is "error", told apart from a job that "failed"; both are isFailed.
    const errored = deriveCascadeDeleteState({ ...latest, kind: "error", error: "boom" });
    expect(errored).toMatchObject({ state: "error", isError: true, isFailed: true, error: "boom" });
  });

  test("transitions cleanly from initial job handoff to live status updates", () => {
    const started = moveLocalDelete(submitting, {
      type: "removeSettled",
      call: 1,
      outcome: { status: "running", jobId: "job-1", deleted: 128, nulled: 0, byTable: {} },
    });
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
const zero = { deleted: 0, nulled: 0, byTable: {} };
const idle: LocalDeletePhase = { kind: "idle" };
const doneResult: CascadeRemoveOutcome = { status: "done", ...counts };
const skippedResult: CascadeRemoveOutcome = { status: "skipped", ...zero };
const runningResult: CascadeRemoveOutcome = { status: "running", jobId: "job-1", ...counts };
const joinedResult: CascadeRemoveOutcome = { status: "running", jobId: "job-1", ...zero };

function start(phase: LocalDeletePhase, call: number, args: unknown = { id: "ws-1" }) {
  return moveLocalDelete(phase, { type: "removeStarted", call, args });
}
function settle(phase: LocalDeletePhase, call: number, outcome: CascadeRemoveOutcome) {
  return moveLocalDelete(phase, { type: "removeSettled", call, outcome });
}
/** The phase the first call settles to. */
function settleFirst(outcome: CascadeRemoveOutcome) {
  return settle(submitting, 1, outcome);
}
function see(phase: LocalDeletePhase, status: Status | null, jobId = "job-1") {
  return moveLocalDelete(phase, { type: "statusChanged", jobId, status });
}

/** One phase of every kind, and the job phase in each of its shapes. */
const phases: Record<string, LocalDeletePhase> = {
  idle,
  submitting,
  inlineDone: settleFirst(doneResult),
  skipped: settleFirst(skippedResult),
  restricted: settleFirst({ status: "restricted", blockedBy: blocker }),
  error: settleFirst({ status: "error", error: "boom" }),
  jobUnseen: settleFirst(runningResult),
  jobSeenRunning: see(settleFirst(runningResult), makeStatus()),
  jobSeenDone: see(settleFirst(runningResult), makeStatus({ state: "done", finishedAt: 3000 })),
  jobGone: see(settleFirst(runningResult), null),
  jobWithoutId: settleFirst({ status: "running", ...counts }),
  submittingAgain: start(settleFirst(doneResult), 2),
};

describe("isSameArgs", () => {
  test.each([
    ["the same field", { id: "a" }, { id: "a" }],
    ["another key order", { id: "a", n: 1 }, { n: 1, id: "a" }],
    ["nested values", { id: "a", opts: { deep: [1, { x: null }] } }, { opts: { deep: [1, { x: null }] }, id: "a" }],
    ["a field set to undefined and one left out", { id: "a", note: undefined }, { id: "a" }],
    ["bigints and NaN", { big: 10n, nan: NaN }, { big: 10n, nan: NaN }],
    ["equal bytes", { bytes: new Uint8Array([1, 2]).buffer }, { bytes: new Uint8Array([1, 2]).buffer }],
    ["no arguments", {}, {}],
    ["nothing at all", undefined, undefined],
  ])("%s: the same", (_label, a, b) => {
    expect(isSameArgs(a, b)).toBe(true);
    expect(isSameArgs(b, a)).toBe(true);
  });

  test.each([
    ["another id", { id: "a" }, { id: "b" }],
    ["an extra field", { id: "a" }, { id: "a", n: 1 }],
    ["a number and a string", { id: "a", n: 1 }, { id: "a", n: "1" }],
    ["another order in a list", { list: [1, 2] }, { list: [2, 1] }],
    ["a longer list", { list: [1, 2] }, { list: [1, 2, 3] }],
    ["a list and an object", { list: [1] }, { list: { 0: 1 } }],
    ["null and an object", { x: null }, { x: {} }],
    ["null and a field left out", { x: null }, {}],
    ["other bytes", { bytes: new Uint8Array([1, 2]).buffer }, { bytes: new Uint8Array([1, 3]).buffer }],
    ["bytes and a list", { bytes: new Uint8Array([1, 2]).buffer }, { bytes: [1, 2] }],
    ["a bigint and a number", { big: 10n }, { big: 10 }],
    ["no arguments and nothing at all", {}, undefined],
  ])("%s: not the same", (_label, a, b) => {
    expect(isSameArgs(a, b)).toBe(false);
    expect(isSameArgs(b, a)).toBe(false);
  });

  test("values that contain themselves are compared without running out of stack", () => {
    const makeLoop = (id: string) => {
      const loop: any = { id, list: [{ n: 1 }] };
      loop.self = loop;
      loop.list.push(loop);
      return loop;
    };
    expect(isSameArgs(makeLoop("a"), makeLoop("a"))).toBe(true);
    expect(isSameArgs(makeLoop("a"), makeLoop("b"))).toBe(false);
    // One loop of one object and one of two: the same value, however far you read.
    const one: any = { id: "a" };
    one.next = one;
    const two: any = { id: "a", next: { id: "a" } };
    two.next.next = two;
    expect(isSameArgs(one, two)).toBe(true);
    two.next.id = "b";
    expect(isSameArgs(one, two)).toBe(false);
    expect(isSameArgs(two, one)).toBe(false);
  });

  test("values nested very deep are compared without running out of stack", () => {
    const makeDeep = (innermost: unknown) => {
      let value: unknown = innermost;
      for (let depth = 0; depth < 200_000; depth++) value = depth % 2 === 0 ? { value } : [value];
      return value;
    };
    expect(isSameArgs(makeDeep("a"), makeDeep("a"))).toBe(true);
    expect(isSameArgs(makeDeep("a"), makeDeep("b"))).toBe(false);
  });

  test("a value that can't be read is not the same as anything, and does not throw", () => {
    const makeUnreadable = () => ({
      get id(): string {
        throw new Error("test: can't read id");
      },
    });
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(isSameArgs(makeUnreadable(), makeUnreadable())).toBe(false);
    expect(isSameArgs({ id: "a" }, makeUnreadable())).toBe(false);
    expect(isSameArgs(proxy, {})).toBe(false);
    expect(isSameArgs({ list: [proxy] }, { list: [{}] })).toBe(false);
  });
});

describe("parseDeleteResult", () => {
  const messageFor = (value: unknown) => {
    try {
      parseDeleteResult(value);
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error("test: parseDeleteResult did not throw");
  };
  const expected = (shown: string) =>
    "useCascadeDelete: `api.delete` must return the result of cascade.delete or cascade.deleteRange, " +
    `but it returned ${shown}. The delete may have run.`;

  test("passes a delete result on, with counts that were left out read as zero", () => {
    expect(parseDeleteResult({ status: "running", jobId: "job-1", deleted: 3, extra: true })).toEqual({
      status: "running",
      jobId: "job-1",
      deleted: 3,
      nulled: 0,
      byTable: {},
    });
  });

  test.each([
    ["null", null, "null"],
    ["nothing", undefined, "undefined"],
    ["a string", "done", '"done"'],
    ["a document", { _id: "ws-1", n: 1 }, '{"_id":"ws-1","n":1}'],
    ["another status", { status: "finished" }, '{"status":"finished"}'],
  ])("says what the mutation returned instead: %s", (_label, value, shown) => {
    expect(messageFor(value)).toBe(expected(shown));
  });

  // None of these can be written as JSON; a bigint is a value Convex returns.
  test("says what the mutation returned when that is a bigint", () => {
    expect(messageFor(10n)).toBe(expected("10n"));
    expect(messageFor({ _id: "ws-1", size: 10n, sizes: [1n] })).toBe(
      expected('{"_id":"ws-1","size":"10n","sizes":["1n"]}'),
    );
  });

  test("still says the mutation returned the wrong thing when that can't be written out at all", () => {
    const loop: any = { status: "finished" };
    loop.self = loop;
    const bare: any = Object.create(null);
    bare.self = bare;
    const values = [
      loop,
      bare,
      {
        toJSON() {
          throw new Error("test: no JSON");
        },
      },
      {
        get size(): number {
          throw new Error("test: can't read size");
        },
      },
      Symbol("result"),
      () => "done",
    ];
    for (const value of values) {
      expect(messageFor(value)).toMatch(
        /^useCascadeDelete: `api\.delete` must return the result of cascade\.delete or cascade\.deleteRange, but it returned .+\. The delete may have run\.$/,
      );
    }
  });
});

describe("moveLocalDelete", () => {
  test("the phases under test are of every kind", () => {
    expect(new Set(Object.values(phases).map((p) => p.kind))).toEqual(
      new Set(["idle", "submitting", "inlineDone", "skipped", "restricted", "error", "job"]),
    );
  });

  test.each(Object.entries(phases))("remove from %s starts a call that the hook then shows", (_name, phase) => {
    const sameAgain = start(phase, 7);
    expect(sameAgain).toMatchObject({ kind: "submitting", call: 7, args: { id: "ws-1" } });
    // The same arguments carry the run on; from idle (or after reset) a run starts.
    expect(sameAgain).toMatchObject({ run: phase.kind === "idle" ? 7 : 1 });

    const other = start(phase, 7, { id: "ws-2" });
    expect(other).toMatchObject({ kind: "submitting", call: 7, args: { id: "ws-2" }, run: 7 });
  });

  test.each(Object.entries(phases))("remove from %s keeps the success it showed, and nothing else", (name, phase) => {
    const next = start(phase, 7);
    const kept = next.kind === "submitting" ? next.kept : undefined;
    if (phase.kind === "inlineDone" || phase.kind === "job") expect(kept).toBe(phase);
    else if (name === "submittingAgain") expect(kept).toEqual(phases.inlineDone);
    else expect(kept).toBeNull();
  });

  test.each(Object.entries(phases))("reset from %s goes idle", (_name, phase) => {
    const next = moveLocalDelete(phase, { type: "reset" });
    if (phase.kind === "idle") expect(next).toBe(phase);
    else expect(next).toEqual({ kind: "idle" });
  });

  test.each(Object.entries(phases))("the latest call's result moves %s only while submitting", (_name, phase) => {
    const call = phase.kind === "idle" ? 1 : phase.call;
    const next = settle(phase, call, { status: "error", error: "boom" });
    if (phase.kind === "submitting") expect(next).toMatchObject({ kind: "error", error: "boom", call });
    else expect(next).toBe(phase);
  });

  test.each(Object.entries(phases))("events the hook never sends are not moves from %s", (_name, phase) => {
    const latestCall = phase.kind === "idle" ? 0 : phase.call;
    const outcomes: CascadeRemoveOutcome[] = [
      doneResult,
      skippedResult,
      runningResult,
      { status: "restricted", blockedBy: blocker },
      { status: "error", error: "boom" },
    ];
    for (const outcome of outcomes) {
      // A result for a call that was never started, and for one from before the run.
      expect(settle(phase, latestCall + 1, outcome)).toBe(phase);
      expect(settle(phase, 0, outcome)).toBe(phase);
      // A second result for a call that already settled.
      const settled = settle(phase, latestCall, outcome);
      expect(settle(settled, latestCall, { status: "error", error: "twice" })).toBe(settled);
    }
    // A call numbered at or below one already started.
    if (phase.kind !== "idle") {
      expect(start(phase, phase.call, { id: "ws-2" })).toBe(phase);
      expect(start(phase, phase.call - 1)).toBe(phase);
    }
    // A status answer about a job the hook does not follow.
    expect(see(phase, makeStatus({ jobId: "job-other" }), "job-other")).toBe(phase);
    expect(see(phase, null, "job-other")).toBe(phase);
  });

  test.each(Object.entries(phases))("a status answer moves %s only if it follows that job", (_name, phase) => {
    const status = makeStatus({ state: "blocked", blockedBy: blocker });
    const next = see(phase, status);
    if (phase.kind === "job" && phase.jobId === "job-1") {
      expect(next).toEqual({ ...phase, seen: status, isGone: false });
    } else {
      expect(next).toBe(phase);
    }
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
    expect(settleFirst(doneResult)).toEqual({ kind: "inlineDone", ...counts, ...latest });
    expect(settleFirst(skippedResult)).toEqual({ kind: "skipped", ...latest });
    expect(settleFirst({ status: "restricted", blockedBy: blocker })).toEqual({
      kind: "restricted",
      blockedBy: blocker,
      ...latest,
    });
    expect(settleFirst({ status: "error", error: "boom" })).toEqual({
      kind: "error",
      error: "boom",
      ...latest,
    });

    // Any result that names a job is followed as that job, whatever its status.
    for (const [status, state] of [
      ["running", "running"],
      ["blocked", "blocked"],
      ["failed", "failed"],
      ["done", "done"],
      ["skipped", "canceled"],
    ] as const) {
      expect(settleFirst({ status, jobId: "job-1", ...counts })).toEqual({
        kind: "job",
        jobId: "job-1",
        start: { state, ...counts },
        seen: null,
        isGone: false,
        ...latest,
      });
    }
    // A job the result did not name can't be asked about: it starts out gone.
    for (const status of ["running", "blocked", "failed"] as const) {
      expect(settleFirst({ status, ...counts })).toEqual({
        kind: "job",
        jobId: null,
        start: { state: status, ...counts },
        seen: null,
        isGone: true,
        ...latest,
      });
    }
  });
});

describe("moveLocalDelete with more than one call", () => {
  const other = { id: "ws-2" };

  test("skipped after a success for the same arguments leaves the success, as the latest call", () => {
    const done = settleFirst(doneResult);
    expect(settle(start(done, 2), 2, skippedResult)).toEqual({ ...done, call: 2 });
    // And again, however often it is clicked.
    const third = settle(start(settle(start(done, 2), 2, skippedResult), 3), 3, skippedResult);
    expect(third).toEqual({ ...done, call: 3 });

    const job = see(settleFirst(runningResult), makeStatus({ state: "done", deleted: 1848 }));
    expect(settle(start(job, 2), 2, skippedResult)).toEqual({ ...job, call: 2 });
  });

  test("skipped is shown when there is no success for the same arguments to keep", () => {
    // Nothing before it.
    expect(settleFirst(skippedResult)).toMatchObject({ kind: "skipped" });
    // A success for other arguments.
    const done = settleFirst(doneResult);
    expect(settle(start(done, 2, other), 2, skippedResult)).toEqual({
      kind: "skipped",
      call: 2,
      args: other,
      run: 2,
    });
    // The same arguments, but a call for something else came between.
    const between = settle(start(done, 2, other), 2, { status: "error", error: "boom" });
    expect(settle(start(between, 3), 3, skippedResult)).toMatchObject({ kind: "skipped", run: 3 });
    // The same arguments, but reset() came between.
    const afterReset = start(moveLocalDelete(done, { type: "reset" }), 2);
    expect(settle(afterReset, 2, skippedResult)).toMatchObject({ kind: "skipped", run: 2 });
    // What came before for these arguments was not a success.
    for (const outcome of [
      skippedResult,
      { status: "restricted", blockedBy: blocker },
      { status: "error", error: "boom" },
    ] as const) {
      expect(settle(start(settleFirst(outcome), 2), 2, skippedResult)).toMatchObject({ kind: "skipped" });
    }
  });

  test("any other result of the latest call replaces a success for the same arguments", () => {
    const done = settleFirst(doneResult);
    const again = start(done, 2);
    expect(settle(again, 2, { status: "done", ...zero })).toEqual({
      kind: "inlineDone",
      ...zero,
      ...latest,
      call: 2,
    });
    expect(settle(again, 2, { status: "error", error: "boom" })).toMatchObject({ kind: "error" });
    expect(settle(again, 2, { status: "restricted", blockedBy: blocker })).toMatchObject({
      kind: "restricted",
    });
    expect(settle(again, 2, runningResult)).toMatchObject({ kind: "job", start: { deleted: 128 } });
  });

  test("a double click in flight: the older call's success is kept for the newer call's skipped", () => {
    const both = start(submitting, 2);
    const firstBack = settle(both, 1, doneResult);
    // The hook still shows the latest call, in flight.
    expect(firstBack).toMatchObject({ kind: "submitting", call: 2, kept: { kind: "inlineDone", ...counts } });
    expect(settle(firstBack, 2, skippedResult)).toEqual({ kind: "inlineDone", ...counts, ...latest, call: 2 });

    // Even if the two results come back the other way round.
    const secondBack = settle(both, 2, skippedResult);
    expect(secondBack).toMatchObject({ kind: "skipped", call: 2 });
    expect(settle(secondBack, 1, doneResult)).toEqual({ kind: "inlineDone", ...counts, ...latest, call: 2 });
    expect(settle(secondBack, 1, runningResult)).toMatchObject({ kind: "job", jobId: "job-1", call: 2 });
  });

  test("no other result of an older call changes what is shown", () => {
    const both = start(submitting, 2);
    for (const outcome of [
      skippedResult,
      { status: "restricted", blockedBy: blocker },
      { status: "error", error: "boom" },
    ] as const) {
      expect(settle(both, 1, outcome)).toBe(both);
    }
    // Once the latest call has shown anything but skipped, an older success does not replace it.
    for (const shown of [
      settle(both, 2, { status: "error", error: "boom" }),
      settle(both, 2, { status: "restricted", blockedBy: blocker }),
      settle(both, 2, { status: "done", ...zero }),
      settle(both, 2, { ...runningResult, jobId: "job-2" }),
    ]) {
      expect(settle(shown, 1, doneResult)).toBe(shown);
      expect(settle(shown, 1, skippedResult)).toBe(shown);
    }
    // An older call for other arguments is not part of the run at all.
    const mixed = start(start(idle, 1, other), 2);
    expect(settle(mixed, 1, doneResult)).toBe(mixed);
    expect(settle(settle(mixed, 2, skippedResult), 1, doneResult)).toMatchObject({ kind: "skipped" });
  });

  test("after reset, calls still in flight are not moves", () => {
    const afterReset = moveLocalDelete(start(submitting, 2), { type: "reset" });
    expect(settle(afterReset, 1, doneResult)).toBe(afterReset);
    expect(settle(afterReset, 2, doneResult)).toBe(afterReset);
    // Nor do they count for a call made after the reset.
    const next = start(afterReset, 3);
    expect(settle(next, 1, doneResult)).toBe(next);
    expect(settle(next, 2, doneResult)).toBe(next);
    expect(settle(next, 3, skippedResult)).toMatchObject({ kind: "skipped", call: 3 });
  });

  test("a result that names the job already followed leaves that job as it is", () => {
    const status = makeStatus({ state: "blocked", deleted: 900, blockedBy: blocker });
    const job = see(settleFirst(runningResult), status);
    // The same arguments, and other arguments that land on the same job.
    expect(settle(start(job, 2), 2, joinedResult)).toEqual({ ...job, call: 2 });
    expect(settle(start(job, 2, other), 2, joinedResult)).toEqual({ ...job, call: 2, args: other, run: 2 });
    // An older call that comes back with that job does not reset it either.
    const twice = start(start(job, 2), 3);
    expect(settle(twice, 2, joinedResult)).toBe(twice);
    expect(settle(settle(twice, 2, joinedResult), 3, joinedResult)).toEqual({ ...job, call: 3 });
    // A job gone from the status query stays gone until the query shows it again.
    const gone = see(job, null);
    expect(settle(start(gone, 2), 2, joinedResult)).toEqual({ ...gone, call: 2 });
    // Two results that name no job are not known to be the same job: the newer one shows.
    const unnamed = settleFirst({ status: "running", ...counts });
    expect(settle(start(unnamed, 2), 2, { status: "blocked", ...zero })).toMatchObject({
      kind: "job",
      jobId: null,
      start: { state: "blocked", deleted: 0 },
    });
    // Another job is another job.
    expect(settle(start(job, 2), 2, { ...joinedResult, jobId: "job-2" })).toMatchObject({
      kind: "job",
      jobId: "job-2",
      seen: null,
      start: { deleted: 0 },
    });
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
    ["submittingAgain", "submitting", null, ["isActive", "isSubmitting"]],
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
    const joined = deriveCascadeDeleteState(settleFirst({ status, jobId: "job-1", ...counts }));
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

  test("while the same delete is sent again its counts stay; a delete of something else starts at zero", () => {
    expect(deriveCascadeDeleteState(phases.submitting)).toMatchObject(zero);
    expect(deriveCascadeDeleteState(phases.submittingAgain)).toMatchObject({ ...counts, jobId: null });
    expect(deriveCascadeDeleteState(start(phases.inlineDone, 2, { id: "ws-2" }))).toMatchObject(zero);
    const again = deriveCascadeDeleteState(start(see(phases.jobUnseen, makeStatus({ deleted: 900 })), 2));
    expect(again).toMatchObject({ state: "submitting", deleted: 900, jobId: null, canCancel: false });
    expect(again.blockedBy).toBeUndefined();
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
      const gone = deriveCascadeDeleteState(see(settleFirst({ status, jobId: "job-1", ...counts }), null));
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
