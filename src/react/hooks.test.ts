// @vitest-environment node
//
// The hooks, rendered by real React with the two Convex hooks mocked. There is
// no DOM here: a hook-only component renders nothing, so a bare container is
// all React needs.
import { beforeEach, describe, expect, test, vi } from "vitest";
import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConvexError } from "convex/values";
import type { BlockedBy, Status } from "../component/shared.js";
import { useCascadeDelete, useCascadeJobs, useCascadeProgress } from "./index.js";

const convex = vi.hoisted(() => ({
  mutations: new Map<string, (args: any) => Promise<any>>(),
  queries: new Map<string, (args: any) => unknown>(),
  stableMutations: new Map<string, (args: any) => Promise<any>>(),
}));

vi.mock("convex/react", () => ({
  // Like the real one: the same function for the same reference on every render.
  useMutation: (ref: string) => {
    let run = convex.stableMutations.get(ref);
    if (!run) {
      run = (args: any) => convex.mutations.get(ref)!(args);
      convex.stableMutations.set(ref, run);
    }
    return run;
  },
  useQuery: (ref: string, args: any) =>
    args === "skip" ? undefined : convex.queries.get(ref)!(args),
}));

function makeContainer() {
  const listeners = { addEventListener() {}, removeEventListener() {} };
  const document: any = { nodeType: 9, activeElement: null, ...listeners };
  document.ownerDocument = document;
  document.defaultView = { document, HTMLIFrameElement: class {}, ...listeners };
  (globalThis as any).window = document.defaultView;
  (globalThis as any).document = document;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  return {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    ...listeners,
  } as any;
}

function renderHook<T>(useHook: () => T, { isStrict = false } = {}) {
  const result = { current: undefined as T };
  function Probe() {
    result.current = useHook();
    return null;
  }
  const root = createRoot(makeContainer());
  const render = () =>
    act(() =>
      root.render(isStrict ? createElement(StrictMode, null, createElement(Probe)) : createElement(Probe)),
    );
  render();
  return { result, rerender: render };
}

function defer<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStatus(overrides: Partial<Status> = {}): Status {
  return {
    jobId: "job-1",
    state: "running",
    target: { kind: "row", table: "workspaces", id: "ws-1" },
    deleted: 500,
    nulled: 4,
    byTable: { workspaces: 1, messages: 499 },
    steps: 3,
    startedAt: 1000,
    ...overrides,
  };
}

const blocker: BlockedBy = {
  table: "invoices",
  id: "inv-1",
  field: "workspaceId",
  parentTable: "workspaces",
  parentId: "ws-1",
};

const api = { delete: "delete", status: "status", retry: "retry", cancel: "cancel" } as any;

/** What the app's `status` query returns for each job id; a missing id is still loading. */
let statusByJob: Map<string, Status | null>;
let deleteCalls: any[];
let retryCalls: any[];
let cancelCalls: any[];
/** Results for successive delete calls: a value resolves, an Error rejects, a deferred waits. */
let deleteResults: any[];

beforeEach(() => {
  statusByJob = new Map();
  deleteCalls = [];
  retryCalls = [];
  cancelCalls = [];
  deleteResults = [];
  convex.mutations.set("delete", async (args) => {
    deleteCalls.push(args);
    const next = deleteResults.shift();
    if (next === undefined) throw new Error("test: no delete result queued");
    if (next instanceof Error) throw next;
    return await next;
  });
  convex.mutations.set("retry", async (args) => {
    retryCalls.push(args);
    return null;
  });
  convex.mutations.set("cancel", async (args) => {
    cancelCalls.push(args);
    return null;
  });
  convex.queries.set("status", ({ jobId }) => statusByJob.get(jobId));
});

function renderDelete(hookApi = api, options?: { isStrict: boolean }) {
  const hook = renderHook(() => useCascadeDelete(hookApi), options);
  const remove = async (args: any = { id: "ws-1" }) => {
    let outcome: any;
    await act(async () => {
      outcome = await hook.result.current.remove(args);
    });
    return outcome;
  };
  const setStatus = (jobId: string, status: Status | null) => {
    statusByJob.set(jobId, status);
    hook.rerender();
  };
  return { ...hook, remove, setStatus };
}

const runningResult = {
  status: "running",
  jobId: "job-1",
  deleted: 128,
  nulled: 2,
  byTable: { workspaces: 1, messages: 127 },
};

describe("a job whose record goes away (finding 30)", () => {
  test("stays done with its last counts once the finished job is cleaned up", async () => {
    deleteResults.push(runningResult);
    const hook = renderDelete();
    await hook.remove();
    hook.setStatus("job-1", makeStatus({ state: "done", deleted: 1848, nulled: 12, finishedAt: 5000 }));
    expect(hook.result.current).toMatchObject({ state: "done", isDone: true, deleted: 1848 });

    // The cleanup cron prunes the job: the status query now answers null.
    hook.setStatus("job-1", null);
    expect(hook.result.current).toMatchObject({
      state: "done",
      isDone: true,
      isRunning: false,
      isActive: false,
      jobId: "job-1",
      deleted: 1848,
      nulled: 12,
      durationMs: 4000,
    });
  });

  test("stays canceled once the canceled job is cleaned up", async () => {
    deleteResults.push(runningResult);
    const hook = renderDelete();
    await hook.remove();
    hook.setStatus("job-1", makeStatus({ state: "canceled", finishedAt: 2000 }));
    hook.setStatus("job-1", null);
    expect(hook.result.current).toMatchObject({
      state: "canceled",
      isCanceled: true,
      isRunning: false,
      deleted: 500,
    });
  });

  test("a job the status query never showed is missing, not running", async () => {
    deleteResults.push(runningResult);
    const hook = renderDelete();
    await hook.remove();
    // Still loading: the delete result is all there is to show.
    expect(hook.result.current).toMatchObject({ state: "running", isRunning: true, deleted: 128 });

    hook.setStatus("job-1", null);
    expect(hook.result.current).toMatchObject({
      state: "missing",
      isMissing: true,
      isRunning: false,
      isActive: false,
      isDone: false,
      jobId: "job-1",
      deleted: 128,
      nulled: 2,
      byTable: { workspaces: 1, messages: 127 },
    });
  });

  test("a job last seen running that vanishes is missing with its last counts", async () => {
    deleteResults.push(runningResult);
    const hook = renderDelete();
    await hook.remove();
    hook.setStatus("job-1", makeStatus({ state: "running", deleted: 900 }));
    hook.setStatus("job-1", null);
    expect(hook.result.current).toMatchObject({
      state: "missing",
      isMissing: true,
      isRunning: false,
      isActive: false,
      deleted: 900,
    });
  });

  test("a job that shows up again after being missing is followed again", async () => {
    deleteResults.push(runningResult);
    const hook = renderDelete();
    await hook.remove();
    hook.setStatus("job-1", null);
    hook.setStatus("job-1", makeStatus({ state: "blocked", blockedBy: blocker }));
    expect(hook.result.current).toMatchObject({
      state: "blocked",
      isBlocked: true,
      isMissing: false,
      blockedBy: blocker,
    });
  });

  test("in StrictMode, which renders twice, a cleaned-up job still stays done", async () => {
    deleteResults.push(runningResult);
    const hook = renderDelete(api, { isStrict: true });
    await hook.remove();
    hook.setStatus("job-1", makeStatus({ state: "running", deleted: 700 }));
    expect(hook.result.current).toMatchObject({ state: "running", deleted: 700 });
    hook.setStatus("job-1", makeStatus({ state: "done", deleted: 1848, finishedAt: 5000 }));
    hook.setStatus("job-1", null);
    expect(hook.result.current).toMatchObject({ state: "done", deleted: 1848, status: null });
  });
});

describe("overlapping remove calls (finding 44)", () => {
  test("a second call while the first is in flight never hides the first call's success", async () => {
    const first = defer<any>();
    deleteResults.push(first.promise, { status: "skipped", deleted: 0, nulled: 0, byTable: {} });
    const hook = renderDelete();

    let firstOutcome: any;
    let secondOutcome: any;
    await act(async () => {
      const a = hook.result.current.remove({ id: "ws-1" });
      const b = hook.result.current.remove({ id: "ws-1" });
      first.resolve({ status: "done", deleted: 3, nulled: 0, byTable: { workspaces: 1, members: 2 } });
      [firstOutcome, secondOutcome] = await Promise.all([a, b]);
    });

    expect(firstOutcome).toMatchObject({ status: "done", deleted: 3 });
    expect(hook.result.current).toMatchObject({
      state: "done",
      isDone: true,
      isSkipped: false,
      deleted: 3,
    });
    // The rule: one delete at a time. The second call ran nothing and says so.
    expect(secondOutcome).toEqual({ status: "busy" });
    expect(deleteCalls).toEqual([{ id: "ws-1" }]);
  });

  test("a call for another row while one is in flight is refused, not run and mislabelled", async () => {
    const first = defer<any>();
    deleteResults.push(first.promise);
    const hook = renderDelete();

    let secondOutcome: any;
    await act(async () => {
      const a = hook.result.current.remove({ id: "ws-1" });
      secondOutcome = await hook.result.current.remove({ id: "ws-2" });
      first.reject(new ConvexError({ kind: "restricted", ...blocker }));
      await a;
    });

    expect(secondOutcome).toEqual({ status: "busy" });
    expect(deleteCalls).toEqual([{ id: "ws-1" }]);
    expect(hook.result.current).toMatchObject({ state: "restricted", blockedBy: blocker });
  });

  test("once the first call settles, the next call runs and its result shows", async () => {
    deleteResults.push(
      { status: "done", deleted: 3, nulled: 0, byTable: { workspaces: 3 } },
      { status: "skipped", deleted: 0, nulled: 0, byTable: {} },
    );
    const hook = renderDelete();
    await hook.remove();
    expect(hook.result.current.state).toBe("done");
    expect(await hook.remove()).toMatchObject({ status: "skipped" });
    expect(hook.result.current).toMatchObject({ state: "skipped", isSkipped: true, deleted: 0 });
    expect(deleteCalls).toHaveLength(2);
  });

  test("reset while a call is in flight keeps showing the call until it settles", async () => {
    const first = defer<any>();
    deleteResults.push(first.promise);
    const hook = renderDelete();

    let pending!: Promise<any>;
    await act(async () => {
      pending = hook.result.current.remove({ id: "ws-1" });
    });
    expect(hook.result.current).toMatchObject({ state: "submitting", isSubmitting: true, isActive: true });
    act(() => hook.result.current.reset());
    expect(hook.result.current.state).toBe("submitting");

    await act(async () => {
      first.resolve({ status: "done", deleted: 1, nulled: 0, byTable: { workspaces: 1 } });
      await pending;
    });
    expect(hook.result.current.state).toBe("done");
    act(() => hook.result.current.reset());
    expect(hook.result.current).toMatchObject({ state: "idle", deleted: 0, byTable: {} });
  });
});

describe("retry and cancel with no job (finding 45)", () => {
  test("after an inline restrict, retry() runs the same delete again", async () => {
    deleteResults.push(new ConvexError({ kind: "restricted", ...blocker }), {
      status: "done",
      deleted: 2,
      nulled: 0,
      byTable: { workspaces: 1, invoices: 1 },
    });
    const hook = renderDelete();
    expect(await hook.remove({ id: "ws-1" })).toEqual({ status: "restricted", blockedBy: blocker });
    expect(hook.result.current).toMatchObject({
      state: "restricted",
      isRestricted: true,
      isBlocked: true,
      canRetry: true,
      canCancel: false,
      jobId: null,
      blockedBy: blocker,
    });

    await act(async () => {
      await hook.result.current.retry();
    });
    expect(deleteCalls).toEqual([{ id: "ws-1" }, { id: "ws-1" }]);
    expect(retryCalls).toEqual([]);
    expect(hook.result.current).toMatchObject({ state: "done", isBlocked: false, deleted: 2 });
  });

  test("after a thrown error, retry() runs the same delete again", async () => {
    deleteResults.push(new Error("network down"), {
      status: "done",
      deleted: 1,
      nulled: 0,
      byTable: { workspaces: 1 },
    });
    const hook = renderDelete({ delete: "delete", status: "status" } as any);
    expect(await hook.remove({ id: "ws-9" })).toEqual({ status: "error", error: "network down" });
    expect(hook.result.current).toMatchObject({
      state: "error",
      isError: true,
      isFailed: true,
      canRetry: true,
      canCancel: false,
      error: "network down",
      jobId: null,
    });
    await act(async () => {
      await hook.result.current.retry();
    });
    expect(deleteCalls).toEqual([{ id: "ws-9" }, { id: "ws-9" }]);
    expect(hook.result.current.state).toBe("done");
  });

  test("cancel() after an inline restrict rejects: nothing was started", async () => {
    deleteResults.push(new ConvexError({ kind: "restricted", ...blocker }));
    const hook = renderDelete();
    await hook.remove();
    await expect(hook.result.current.cancel()).rejects.toThrow(/nothing to cancel/);
    expect(cancelCalls).toEqual([]);
  });

  test("retry() and cancel() reject in every state with nothing to act on", async () => {
    const hook = renderDelete();
    expect(hook.result.current).toMatchObject({ state: "idle", canRetry: false, canCancel: false });
    await expect(hook.result.current.retry()).rejects.toThrow(/nothing to retry.*idle/);
    await expect(hook.result.current.cancel()).rejects.toThrow(/nothing to cancel.*idle/);

    deleteResults.push({ status: "done", deleted: 1, nulled: 0, byTable: { workspaces: 1 } });
    await hook.remove();
    await expect(hook.result.current.retry()).rejects.toThrow(/nothing to retry.*done/);
    await expect(hook.result.current.cancel()).rejects.toThrow(/nothing to cancel.*done/);

    deleteResults.push(runningResult);
    await hook.remove();
    expect(hook.result.current).toMatchObject({ state: "running", canRetry: false, canCancel: true });
    await expect(hook.result.current.retry()).rejects.toThrow(/nothing to retry.*running/);

    hook.setStatus("job-1", null);
    expect(hook.result.current).toMatchObject({ state: "missing", canRetry: false, canCancel: false });
    await expect(hook.result.current.retry()).rejects.toThrow(/nothing to retry.*missing/);
    await expect(hook.result.current.cancel()).rejects.toThrow(/nothing to cancel.*missing/);
    expect(retryCalls).toEqual([]);
    expect(cancelCalls).toEqual([]);
  });

  test("a blocked job is retried and canceled through the job mutations", async () => {
    deleteResults.push(runningResult);
    const hook = renderDelete();
    await hook.remove();
    hook.setStatus("job-1", makeStatus({ state: "blocked", blockedBy: blocker }));
    expect(hook.result.current).toMatchObject({
      state: "blocked",
      isBlocked: true,
      isRestricted: false,
      canRetry: true,
      canCancel: true,
    });
    await act(async () => {
      await hook.result.current.retry();
      await hook.result.current.cancel();
    });
    expect(retryCalls).toEqual([{ jobId: "job-1" }]);
    expect(cancelCalls).toEqual([{ jobId: "job-1" }]);
    expect(deleteCalls).toHaveLength(1);
  });

  test("without retry/cancel mutations a stopped job offers neither, and says why", async () => {
    deleteResults.push(runningResult);
    const hook = renderDelete({ delete: "delete", status: "status" } as any);
    await hook.remove();
    hook.setStatus("job-1", makeStatus({ state: "failed", error: "boom" }));
    expect(hook.result.current).toMatchObject({
      state: "failed",
      isFailed: true,
      isError: false,
      canRetry: false,
      canCancel: false,
    });
    await expect(hook.result.current.retry()).rejects.toThrow(/pass `retry`/);
    await expect(hook.result.current.cancel()).rejects.toThrow(/pass `cancel`/);
  });

  test("retry() called from an old render still acts on what the hook shows now", async () => {
    deleteResults.push(new ConvexError({ kind: "restricted", ...blocker }), {
      status: "done",
      deleted: 1,
      nulled: 0,
      byTable: { workspaces: 1 },
    });
    const hook = renderDelete();
    // One event handler: both functions come from the render before the delete.
    const { remove, retry } = hook.result.current;
    await act(async () => {
      await remove({ id: "ws-1" });
      await retry();
    });
    expect(deleteCalls).toHaveLength(2);
    expect(hook.result.current.state).toBe("done");
  });
});

describe("a skipped query (finding 46)", () => {
  test("useCascadeProgress reports a skipped query as skipped, not loading", () => {
    convex.queries.set("deleteStatus", () => undefined);
    const skipped = renderHook(() => useCascadeProgress("deleteStatus" as any, "skip"));
    expect(skipped.result.current).toMatchObject({
      state: "skipped",
      isSkipped: true,
      isLoading: false,
      isIdle: false,
      status: undefined,
    });

    const loading = renderHook(() => useCascadeProgress("deleteStatus" as any, { id: "ws-1" }));
    expect(loading.result.current).toMatchObject({
      state: "loading",
      isLoading: true,
      isSkipped: false,
    });
  });

  test("useCascadeJobs reports a skipped query as skipped, not loading", () => {
    convex.queries.set("listJobs", () => undefined);
    const skipped = renderHook(() => useCascadeJobs("listJobs" as any, "skip"));
    expect(skipped.result.current).toMatchObject({
      jobs: undefined,
      isLoading: false,
      isSkipped: true,
      activeCount: 0,
    });

    const loading = renderHook(() => useCascadeJobs("listJobs" as any, {}));
    expect(loading.result.current).toMatchObject({ isLoading: true, isSkipped: false });
  });

  test("a query that starts skipped and then runs moves through loading to its result", () => {
    let args: any = "skip";
    let answer: Status | null | undefined = undefined;
    convex.queries.set("deleteStatus", () => answer);
    const hook = renderHook(() => useCascadeProgress("deleteStatus" as any, args));
    expect(hook.result.current.state).toBe("skipped");
    args = { id: "ws-1" };
    hook.rerender();
    expect(hook.result.current.state).toBe("loading");
    answer = null;
    hook.rerender();
    expect(hook.result.current).toMatchObject({ state: "idle", isIdle: true, isSkipped: false });
  });
});

describe("the per-table breakdown (finding 47)", () => {
  test("a delete that finishes at once reports its per-table breakdown", async () => {
    deleteResults.push({
      status: "done",
      deleted: 14,
      nulled: 2,
      byTable: { workspaces: 1, messages: 13 },
    });
    const hook = renderDelete();
    await hook.remove();
    expect(hook.result.current).toMatchObject({
      state: "done",
      deleted: 14,
      nulled: 2,
      byTable: { workspaces: 1, messages: 13 },
    });
  });

  test("a job shows the first call's breakdown until its live status arrives", async () => {
    deleteResults.push(runningResult);
    const hook = renderDelete();
    await hook.remove();
    expect(hook.result.current).toMatchObject({
      state: "running",
      deleted: 128,
      byTable: { workspaces: 1, messages: 127 },
    });
    hook.setStatus("job-1", makeStatus());
    expect(hook.result.current).toMatchObject({
      deleted: 500,
      byTable: { workspaces: 1, messages: 499 },
    });
  });
});

describe("a delete that joins a stopped job", () => {
  test.each(["blocked", "failed"] as const)(
    "a %s result with a jobId shows that job, stopped, and follows it",
    async (status) => {
      deleteResults.push({ status, jobId: "job-7", deleted: 0, nulled: 0, byTable: {} });
      const hook = renderDelete();
      expect(await hook.remove()).toMatchObject({ status, jobId: "job-7" });
      expect(hook.result.current).toMatchObject({
        state: status,
        jobId: "job-7",
        isBlocked: status === "blocked",
        isFailed: status === "failed",
        isRestricted: false,
        isError: false,
        isSkipped: false,
        isActive: false,
        canRetry: true,
        canCancel: true,
      });

      await act(async () => {
        await hook.result.current.retry();
      });
      expect(retryCalls).toEqual([{ jobId: "job-7" }]);
      hook.setStatus("job-7", makeStatus({ jobId: "job-7", state: "running", deleted: 640 }));
      expect(hook.result.current).toMatchObject({ state: "running", isActive: true, deleted: 640 });
    },
  );

  test("a job result without a jobId cannot be followed and is missing, not skipped", async () => {
    deleteResults.push({ status: "running", deleted: 128, nulled: 0, byTable: { workspaces: 128 } });
    const hook = renderDelete();
    await hook.remove();
    expect(hook.result.current).toMatchObject({
      state: "missing",
      isMissing: true,
      isSkipped: false,
      jobId: null,
      deleted: 128,
    });
  });
});

describe("a delete mutation that does not return a delete result", () => {
  test.each([[null], [undefined], ["done"], [{ deleted: 3 }], [{ status: "finished" }]])(
    "returning %j settles as an error that says so, instead of hanging",
    async (returned) => {
      convex.mutations.set("delete", async () => returned);
      const hook = renderDelete();
      const outcome = await hook.remove();
      expect(outcome.status).toBe("error");
      expect(outcome.error).toMatch(/must return the result of cascade\.delete/);
      expect(hook.result.current).toMatchObject({ state: "error", isSubmitting: false });
    },
  );

  test("a result whose counts were left out still shows the delete as done", async () => {
    deleteResults.push({ status: "done" });
    const hook = renderDelete();
    expect(await hook.remove()).toEqual({ status: "done", deleted: 0, nulled: 0, byTable: {} });
    expect(hook.result.current).toMatchObject({ state: "done", deleted: 0, byTable: {} });
  });
});
