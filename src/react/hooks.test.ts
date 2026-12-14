// @vitest-environment node
//
// The hooks, rendered by real React with the two Convex hooks mocked. There is
// no DOM here: a hook-only component renders nothing, so a bare container is
// all React needs.
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  act,
  Component,
  createElement,
  Fragment,
  lazy,
  StrictMode,
  Suspense,
  useEffect,
  useLayoutEffect,
  type ComponentType,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { ConvexError } from "convex/values";
import type { BlockedBy, Status } from "../component/shared.js";
import {
  useCascadeDelete,
  useCascadeJobs,
  useCascadeProgress,
  type UseCascadeDeleteResult,
} from "./index.js";
import {
  deriveCascadeDeleteState,
  moveLocalDelete,
  type CascadeDeleteState,
  type CascadeRemoveOutcome,
  type LocalDeletePhase,
} from "./state.js";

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

type RenderOptions = {
  isStrict?: boolean;
  /** Puts the component that calls the hook inside a tree of the test's own. */
  wrap?: (probe: ReactNode) => ReactNode;
  /** What the component that calls the hook renders, given what the hook returned. */
  child?: (result: any) => ReactNode;
};

function renderHook<T>(useHook: () => T, { isStrict = false, wrap, child }: RenderOptions = {}) {
  const result = { current: undefined as T };
  function Probe() {
    result.current = useHook();
    return child ? child(result.current) : null;
  }
  const root = createRoot(makeContainer());
  const render = () =>
    act(() => {
      const probe = createElement(Probe, { key: "probe" });
      const tree = wrap ? wrap(probe) : probe;
      root.render(isStrict ? createElement(StrictMode, null, tree) : tree);
    });
  render();
  return { result, rerender: render, unmount: () => act(() => root.unmount()) };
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

function renderDelete(hookApi = api, options?: RenderOptions) {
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

describe("a render React throws away", () => {
  const done = makeStatus({ state: "done", deleted: 1848, finishedAt: 5000 });

  test("a sibling that suspends in the pass that delivers a status does not leave the hook on the old one", async () => {
    deleteResults.push(runningResult);
    let Sibling: ComponentType | null = null;
    const hook = renderDelete(api, {
      wrap: (probe) =>
        createElement(Suspense, { fallback: null }, probe, Sibling ? createElement(Sibling) : null),
    });
    await hook.remove();
    hook.setStatus("job-1", makeStatus({ state: "running", deleted: 900 }));
    expect(hook.result.current).toMatchObject({ state: "running", deleted: 900 });

    // The status and a lazy sibling arrive in one pass: the sibling suspends,
    // so React throws that pass away and renders the hook again later.
    const loaded = defer<{ default: ComponentType }>();
    Sibling = lazy(() => loaded.promise);
    hook.setStatus("job-1", done);
    await act(async () => {
      loaded.resolve({ default: () => null });
      await loaded.promise;
    });
    expect(hook.result.current).toMatchObject({ state: "done", isDone: true, deleted: 1848 });

    hook.setStatus("job-1", null);
    expect(hook.result.current).toMatchObject({ state: "done", deleted: 1848 });
  });

  test("a sibling that throws to an error boundary in that pass does not either", async () => {
    // The hook's component sits beside the boundary, not under it (a boundary
    // remounts everything under it). React renders the whole pass a second
    // time before it gives the error to the boundary.
    class Boundary extends Component<{ children: ReactNode }, { hasFailed: boolean }> {
      state = { hasFailed: false };
      static getDerivedStateFromError() {
        return { hasFailed: true };
      }
      render() {
        return this.state.hasFailed ? null : this.props.children;
      }
    }
    let shouldThrow = false;
    function Thrower() {
      if (shouldThrow) throw new Error("test: sibling failed");
      return null;
    }
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    deleteResults.push(runningResult);
    const hook = renderDelete(api, {
      wrap: (probe) =>
        createElement(Fragment, null, probe, createElement(Boundary, null, createElement(Thrower))),
    });
    await hook.remove();
    hook.setStatus("job-1", makeStatus({ state: "running", deleted: 900 }));

    shouldThrow = true;
    hook.setStatus("job-1", done);
    logged.mockRestore();
    expect(hook.result.current).toMatchObject({ state: "done", isDone: true, deleted: 1848 });

    hook.setStatus("job-1", null);
    expect(hook.result.current).toMatchObject({ state: "done", deleted: 1848 });
  });

  test("retry() right after a discarded pass acts on the status that was delivered", async () => {
    deleteResults.push(runningResult);
    let Sibling: ComponentType | null = null;
    const hook = renderDelete(api, {
      wrap: (probe) =>
        createElement(Suspense, { fallback: null }, probe, Sibling ? createElement(Sibling) : null),
    });
    await hook.remove();
    hook.setStatus("job-1", makeStatus({ state: "running", deleted: 900 }));

    const loaded = defer<{ default: ComponentType }>();
    Sibling = lazy(() => loaded.promise);
    hook.setStatus("job-1", makeStatus({ state: "blocked", blockedBy: blocker }));
    await act(async () => {
      loaded.resolve({ default: () => null });
      await loaded.promise;
    });
    expect(hook.result.current).toMatchObject({ state: "blocked", canRetry: true });
    await act(async () => {
      await hook.result.current.retry();
    });
    expect(retryCalls).toEqual([{ jobId: "job-1" }]);
  });
});

// The hook stores a status answer in an effect of its own, and a child's
// effects run before its parent's, as layout effects run before passive ones.
// So these calls come after the render that shows the new status is committed
// and before the hook's own effect: they must act on what that render showed.
describe.each([
  ["a child's effect", useEffect, false],
  ["a child's effect in StrictMode", useEffect, true],
  ["a child's layout effect", useLayoutEffect, false],
  ["a child's layout effect in StrictMode", useLayoutEffect, true],
])("retry, cancel and remove called from %s of the render that shows a new status", (_label, useChildEffect, isStrict) => {
  type Shown = UseCascadeDeleteResult<any>;
  const blocked = makeStatus({ state: "blocked", blockedBy: blocker });
  const done = makeStatus({ state: "done", deleted: 1848, finishedAt: 5000 });

  /** Renders the hook in a component whose child calls `onCommit` in an effect of every commit. */
  function renderDeleteWithChild(onCommit: (shown: Shown) => void) {
    function Child({ shown }: { shown: Shown }) {
      useChildEffect(() => onCommit(shown));
      return null;
    }
    return renderDelete(api, { isStrict, child: (shown: Shown) => createElement(Child, { shown }) });
  }
  /** Says how a call ended: "sent", or the message it rejected with. */
  const describeCall = (call: Promise<void>) =>
    call.then(
      () => "sent",
      (error: Error) => error.message,
    );

  test("retry() on the render where canRetry turns true resumes the job", async () => {
    deleteResults.push(runningResult);
    const attempts: Array<Promise<string>> = [];
    const hook = renderDeleteWithChild((shown) => {
      if (shown.canRetry && attempts.length === 0) attempts.push(describeCall(shown.retry()));
    });
    await hook.remove();
    hook.setStatus("job-1", makeStatus({ state: "running" }));
    expect(attempts).toHaveLength(0);

    hook.setStatus("job-1", blocked);
    expect(hook.result.current).toMatchObject({ state: "blocked", canRetry: true });
    let results: string[] = [];
    await act(async () => {
      results = await Promise.all(attempts);
    });
    expect(results).toEqual(["sent"]);
    expect(retryCalls).toEqual([{ jobId: "job-1" }]);
  });

  test("cancel() on the render where canCancel turns true stops the job", async () => {
    deleteResults.push(runningResult);
    const attempts: Array<Promise<string>> = [];
    let wasMissing = false;
    const hook = renderDeleteWithChild((shown) => {
      if (wasMissing && shown.canCancel && attempts.length === 0) attempts.push(describeCall(shown.cancel()));
    });
    await hook.remove();
    // The status query can't see the job, then it can again.
    hook.setStatus("job-1", null);
    expect(hook.result.current).toMatchObject({ state: "missing", canCancel: false });
    wasMissing = true;

    hook.setStatus("job-1", makeStatus({ state: "running" }));
    expect(hook.result.current).toMatchObject({ state: "running", canCancel: true });
    let results: string[] = [];
    await act(async () => {
      results = await Promise.all(attempts);
    });
    expect(results).toEqual(["sent"]);
    expect(cancelCalls).toEqual([{ jobId: "job-1" }]);
  });

  test.each([
    ["finished", done, "done"],
    ["cleaned up", null, "missing"],
  ])(
    "retry() and cancel() on the render where a blocked job turns out %s reject, and send nothing",
    async (_ending, status, state) => {
      deleteResults.push(runningResult);
      const attempts: Array<Promise<string>> = [];
      const hook = renderDeleteWithChild((shown) => {
        if (shown.state === state && attempts.length === 0) {
          attempts.push(describeCall(shown.retry()), describeCall(shown.cancel()));
        }
      });
      await hook.remove();
      hook.setStatus("job-1", blocked);
      expect(hook.result.current).toMatchObject({ state: "blocked", canRetry: true, canCancel: true });

      hook.setStatus("job-1", status);
      expect(hook.result.current).toMatchObject({ state, canRetry: false, canCancel: false });
      let results: string[] = [];
      await act(async () => {
        results = await Promise.all(attempts);
      });
      expect(results).toEqual([
        expect.stringContaining(`nothing to retry: the delete is "${state}"`),
        expect.stringContaining(`nothing to cancel: the delete is "${state}"`),
      ]);
      expect(retryCalls).toEqual([]);
      expect(cancelCalls).toEqual([]);
    },
  );

  test("remove() with the same arguments on the render where the job turns out done keeps it done", async () => {
    const again = defer<any>();
    deleteResults.push(runningResult, again.promise);
    const outcomes: Array<Promise<CascadeRemoveOutcome>> = [];
    const hook = renderDeleteWithChild((shown) => {
      if (shown.isDone && outcomes.length === 0) outcomes.push(shown.remove({ id: "ws-1" }));
    });
    await hook.remove({ id: "ws-1" });
    hook.setStatus("job-1", makeStatus({ state: "running", deleted: 900 }));

    hook.setStatus("job-1", done);
    expect(outcomes).toHaveLength(1);
    expect(hook.result.current.state).toBe("submitting");
    // The job is cleaned up while the second call is in flight; that call finds nothing left to delete.
    statusByJob.set("job-1", null);
    await act(async () => {
      again.resolve({ status: "skipped", deleted: 0, nulled: 0, byTable: {} });
      await outcomes[0];
    });
    expect(hook.result.current).toMatchObject({
      state: "done",
      isDone: true,
      isMissing: false,
      jobId: "job-1",
      deleted: 1848,
    });
  });
});

describe("more than one remove call (finding 44)", () => {
  const doneResult = { status: "done", deleted: 3, nulled: 0, byTable: { workspaces: 1, members: 2 } };
  const skippedResult = { status: "skipped", deleted: 0, nulled: 0, byTable: {} };

  test("a double click while the first call is in flight: both run, and the skipped one does not hide the success", async () => {
    const first = defer<any>();
    deleteResults.push(first.promise, skippedResult);
    const hook = renderDelete();

    let outcomes: any[] = [];
    await act(async () => {
      const a = hook.result.current.remove({ id: "ws-1" });
      const b = hook.result.current.remove({ id: "ws-1" });
      first.resolve(doneResult);
      outcomes = await Promise.all([a, b]);
    });

    // Every call ran its mutation and got its own answer.
    expect(deleteCalls).toEqual([{ id: "ws-1" }, { id: "ws-1" }]);
    expect(outcomes).toEqual([doneResult, skippedResult]);
    expect(hook.result.current).toMatchObject({
      state: "done",
      isDone: true,
      isSkipped: false,
      deleted: 3,
      byTable: { workspaces: 1, members: 2 },
    });
  });

  test("a double click after the first call settled: the skipped one does not replace the success", async () => {
    deleteResults.push(doneResult, skippedResult);
    const hook = renderDelete();
    expect(await hook.remove({ id: "ws-1" })).toEqual(doneResult);
    expect(hook.result.current).toMatchObject({ state: "done", deleted: 3 });
    // The second call ran and got its own answer; the hook still shows the success.
    expect(await hook.remove({ id: "ws-1" })).toEqual(skippedResult);
    expect(hook.result.current).toMatchObject({ state: "done", isDone: true, isSkipped: false, deleted: 3 });
    expect(deleteCalls).toHaveLength(2);
  });

  test("the same arguments are the same by value, whatever the key order", async () => {
    deleteResults.push(doneResult, skippedResult, skippedResult);
    const hook = renderDelete();
    await hook.remove({ opts: { a: 1, b: [2] }, id: "ws-1" });
    await hook.remove({ id: "ws-1", opts: { b: [2], a: 1 } });
    expect(hook.result.current).toMatchObject({ state: "done", deleted: 3 });
    await hook.remove({ id: "ws-1", opts: { b: [3], a: 1 } });
    expect(hook.result.current).toMatchObject({ state: "skipped", deleted: 0 });
  });

  test("a skipped result for other arguments does replace what is shown", async () => {
    deleteResults.push(doneResult, skippedResult);
    const hook = renderDelete();
    await hook.remove({ id: "ws-1" });
    expect(await hook.remove({ id: "ws-2" })).toEqual(skippedResult);
    expect(hook.result.current).toMatchObject({ state: "skipped", isSkipped: true, deleted: 0 });
    expect(deleteCalls).toEqual([{ id: "ws-1" }, { id: "ws-2" }]);
  });

  test("a call for another row while one is in flight runs too, and the hook shows the latest call started", async () => {
    const first = defer<any>();
    const second = defer<any>();
    deleteResults.push(first.promise, second.promise);
    const hook = renderDelete();

    let a!: Promise<any>;
    let b!: Promise<any>;
    await act(async () => {
      a = hook.result.current.remove({ id: "ws-1" });
      b = hook.result.current.remove({ id: "ws-2" });
    });
    expect(deleteCalls).toEqual([{ id: "ws-1" }, { id: "ws-2" }]);

    // The older call's result is its caller's; it no longer changes what is shown.
    await act(async () => {
      first.reject(new ConvexError({ kind: "restricted", ...blocker }));
      expect(await a).toEqual({ status: "restricted", blockedBy: blocker });
    });
    expect(hook.result.current).toMatchObject({ state: "submitting", isSubmitting: true });

    await act(async () => {
      second.resolve(doneResult);
      expect(await b).toEqual(doneResult);
    });
    expect(hook.result.current).toMatchObject({ state: "done", deleted: 3 });
    expect(hook.result.current.blockedBy).toBeUndefined();
  });

  test("an older call that settles last does not change what the latest call showed", async () => {
    const first = defer<any>();
    deleteResults.push(first.promise, new Error("network down"));
    const hook = renderDelete();
    let a!: Promise<any>;
    await act(async () => {
      a = hook.result.current.remove({ id: "ws-1" });
      await hook.result.current.remove({ id: "ws-2" });
    });
    expect(hook.result.current).toMatchObject({ state: "error", error: "network down" });
    await act(async () => {
      first.resolve(doneResult);
      await a;
    });
    expect(hook.result.current).toMatchObject({ state: "error", error: "network down" });
  });

  test("reset() while a call is in flight goes idle at once, and the call's result is only its caller's", async () => {
    const first = defer<any>();
    deleteResults.push(first.promise);
    const hook = renderDelete();

    let pending!: Promise<any>;
    await act(async () => {
      pending = hook.result.current.remove({ id: "ws-1" });
    });
    expect(hook.result.current).toMatchObject({ state: "submitting", isSubmitting: true, isActive: true });
    act(() => hook.result.current.reset());
    expect(hook.result.current).toMatchObject({ state: "idle", isSubmitting: false });

    let outcome: any;
    await act(async () => {
      first.resolve(doneResult);
      outcome = await pending;
    });
    expect(outcome).toEqual(doneResult);
    expect(hook.result.current).toMatchObject({ state: "idle", deleted: 0, byTable: {} });
  });

  test("after reset(), a skipped result shows as skipped: the hook was told to forget the success", async () => {
    deleteResults.push(doneResult, skippedResult);
    const hook = renderDelete();
    await hook.remove({ id: "ws-1" });
    act(() => hook.result.current.reset());
    await hook.remove({ id: "ws-1" });
    expect(hook.result.current).toMatchObject({ state: "skipped", isSkipped: true });
  });

  test("while the same delete is sent again, the counts it already has stay", async () => {
    const second = defer<any>();
    deleteResults.push(doneResult, second.promise);
    const hook = renderDelete();
    await hook.remove({ id: "ws-1" });
    let pending!: Promise<any>;
    await act(async () => {
      pending = hook.result.current.remove({ id: "ws-1" });
    });
    expect(hook.result.current).toMatchObject({ state: "submitting", isDone: false, deleted: 3 });
    await act(async () => {
      second.resolve(skippedResult);
      await pending;
    });
    expect(hook.result.current).toMatchObject({ state: "done", deleted: 3 });
  });
});

describe("remove while following a job", () => {
  const joined = { status: "running", jobId: "job-1", deleted: 0, nulled: 0, byTable: {} };

  test("a result that names the job already followed keeps its counts and blocker", async () => {
    deleteResults.push(runningResult, { ...joined, status: "blocked" });
    const hook = renderDelete();
    await hook.remove({ id: "ws-1" });
    const blocked = makeStatus({ state: "blocked", deleted: 900, blockedBy: blocker });
    hook.setStatus("job-1", blocked);
    expect(hook.result.current).toMatchObject({ state: "blocked", deleted: 900, blockedBy: blocker });

    // The status query has nothing new to say while and after the second call.
    const seen: number[] = [];
    const second = defer<any>();
    deleteResults[0] = second.promise;
    let pending!: Promise<any>;
    await act(async () => {
      pending = hook.result.current.remove({ id: "ws-1" });
    });
    seen.push(hook.result.current.deleted);
    await act(async () => {
      second.resolve({ ...joined, status: "blocked" });
      expect(await pending).toMatchObject({ status: "blocked", jobId: "job-1", deleted: 0 });
    });
    seen.push(hook.result.current.deleted);
    expect(seen).toEqual([900, 900]);
    expect(hook.result.current).toMatchObject({
      state: "blocked",
      jobId: "job-1",
      deleted: 900,
      blockedBy: blocker,
      status: blocked,
    });
  });

  test("a result for other arguments that names the same job keeps its counts too", async () => {
    deleteResults.push(runningResult, joined);
    const hook = renderDelete();
    await hook.remove({ before: 100 });
    hook.setStatus("job-1", makeStatus({ state: "running", deleted: 900 }));
    await hook.remove({ before: 200 });
    expect(hook.result.current).toMatchObject({ state: "running", jobId: "job-1", deleted: 900 });
  });

  test("a skipped result for the same arguments leaves the job showing, even after it finished and was cleaned up", async () => {
    deleteResults.push(runningResult, { status: "skipped", deleted: 0, nulled: 0, byTable: {} });
    const hook = renderDelete();
    await hook.remove({ id: "ws-1" });
    hook.setStatus("job-1", makeStatus({ state: "done", deleted: 1848, finishedAt: 5000 }));
    await hook.remove({ id: "ws-1" });
    expect(hook.result.current).toMatchObject({ state: "done", jobId: "job-1", deleted: 1848 });
    hook.setStatus("job-1", null);
    expect(hook.result.current).toMatchObject({ state: "done", jobId: "job-1", deleted: 1848 });
  });

  test("a call for other arguments replaces the job: the hook shows the latest call started", async () => {
    deleteResults.push(runningResult, { status: "done", deleted: 3, nulled: 0, byTable: { workspaces: 3 } });
    const hook = renderDelete();
    await hook.remove({ id: "ws-1" });
    hook.setStatus("job-1", makeStatus({ state: "running", deleted: 900 }));
    await hook.remove({ id: "ws-2" });
    expect(hook.result.current).toMatchObject({ state: "done", jobId: null, deleted: 3 });
    // An answer about the job no longer followed changes nothing.
    hook.setStatus("job-1", makeStatus({ state: "failed", error: "boom" }));
    expect(hook.result.current).toMatchObject({ state: "done", jobId: null, deleted: 3 });
  });
});

describe("unmounting", () => {
  test("a call still in flight when the component unmounts resolves for its caller, quietly", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = defer<any>();
    deleteResults.push(first.promise);
    const hook = renderDelete();
    let pending!: Promise<any>;
    await act(async () => {
      pending = hook.result.current.remove({ id: "ws-1" });
    });
    const { retry, cancel, reset } = hook.result.current;
    hook.unmount();
    let outcome: any;
    await act(async () => {
      first.resolve({ status: "running", jobId: "job-1", deleted: 128, nulled: 0, byTable: {} });
      outcome = await pending;
    });
    expect(outcome).toMatchObject({ status: "running", jobId: "job-1" });
    // The functions of the unmounted hook still tell the truth about the delete.
    await expect(retry()).rejects.toThrow(/nothing to retry.*running/);
    await act(async () => {
      await cancel();
    });
    expect(cancelCalls).toEqual([{ jobId: "job-1" }]);
    act(() => reset());
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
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

  test("retry() rejects in every state with nothing to retry, and cancel() in every state with no job to stop", async () => {
    const hook = renderDelete();
    const expectNothingTo = async (verbs: Array<"retry" | "cancel">, state: string) => {
      expect(hook.result.current.state).toBe(state);
      for (const verb of verbs) {
        expect(hook.result.current[verb === "retry" ? "canRetry" : "canCancel"]).toBe(false);
        await expect(hook.result.current[verb]()).rejects.toThrow(
          new RegExp(`nothing to ${verb}: the delete is "${state}"`),
        );
      }
    };
    const zero = { deleted: 0, nulled: 0, byTable: {} };

    await expectNothingTo(["retry", "cancel"], "idle");

    const inFlight = defer<any>();
    deleteResults.push(inFlight.promise);
    let pending!: Promise<any>;
    await act(async () => {
      pending = hook.result.current.remove({ id: "ws-1" });
    });
    await expectNothingTo(["retry", "cancel"], "submitting");
    await act(async () => {
      inFlight.resolve({ status: "done", deleted: 1, nulled: 0, byTable: { workspaces: 1 } });
      await pending;
    });
    await expectNothingTo(["retry", "cancel"], "done");

    deleteResults.push({ status: "skipped", ...zero });
    await hook.remove({ id: "ws-2" });
    await expectNothingTo(["retry", "cancel"], "skipped");

    // restricted and error can be retried (the delete is sent again), never canceled.
    deleteResults.push(new ConvexError({ kind: "restricted", ...blocker }));
    await hook.remove({ id: "ws-3" });
    await expectNothingTo(["cancel"], "restricted");
    deleteResults.push(new Error("network down"));
    await hook.remove({ id: "ws-4" });
    await expectNothingTo(["cancel"], "error");

    deleteResults.push(runningResult);
    await hook.remove({ id: "ws-5" });
    expect(hook.result.current).toMatchObject({ canRetry: false, canCancel: true });
    await expectNothingTo(["retry"], "running");

    hook.setStatus("job-1", makeStatus({ state: "canceled", finishedAt: 2000 }));
    await expectNothingTo(["retry", "cancel"], "canceled");
    hook.setStatus("job-1", makeStatus({ state: "done", finishedAt: 2000 }));
    await expectNothingTo(["retry", "cancel"], "done");

    deleteResults.push({ ...runningResult, jobId: "job-2" });
    await hook.remove({ id: "ws-6" });
    hook.setStatus("job-2", null);
    await expectNothingTo(["retry", "cancel"], "missing");

    expect(retryCalls).toEqual([]);
    expect(cancelCalls).toEqual([]);
    expect(deleteCalls).toHaveLength(6);
  });

  test("retry() rejects with the restricted error when the delete is restricted again", async () => {
    const again = new ConvexError({ kind: "restricted", ...blocker, id: "inv-2" });
    deleteResults.push(new ConvexError({ kind: "restricted", ...blocker }), again);
    const hook = renderDelete();
    await hook.remove({ id: "ws-1" });

    let caught: unknown;
    await act(async () => {
      caught = await hook.result.current.retry().catch((error: unknown) => error);
    });
    expect(caught).toBe(again);
    expect(deleteCalls).toEqual([{ id: "ws-1" }, { id: "ws-1" }]);
    expect(hook.result.current).toMatchObject({
      state: "restricted",
      canRetry: true,
      blockedBy: { ...blocker, id: "inv-2" },
    });
  });

  test("retry() rejects with what the delete threw when the re-run throws", async () => {
    const down = new Error("still down");
    deleteResults.push(new Error("network down"), down, {
      status: "skipped",
      deleted: 0,
      nulled: 0,
      byTable: {},
    });
    const hook = renderDelete();
    await hook.remove({ id: "ws-1" });
    let caught: unknown;
    await act(async () => {
      caught = await hook.result.current.retry().catch((error: unknown) => error);
    });
    expect(caught).toBe(down);
    expect(hook.result.current).toMatchObject({ state: "error", error: "still down", canRetry: true });

    // A re-run that goes through resolves, whatever it found: here the row is already gone.
    await act(async () => {
      await hook.result.current.retry();
    });
    expect(hook.result.current).toMatchObject({ state: "skipped", canRetry: false });
    expect(deleteCalls).toHaveLength(3);
  });

  test("retry() rejects when the re-run returns no delete result", async () => {
    deleteResults.push(new Error("network down"));
    const hook = renderDelete();
    await hook.remove({ id: "ws-1" });
    convex.mutations.set("delete", async () => null);
    let caught: any;
    await act(async () => {
      caught = await hook.result.current.retry().catch((error: unknown) => error);
    });
    expect(caught.message).toMatch(/must return the result of cascade\.delete/);
    expect(hook.result.current).toMatchObject({ state: "error", canRetry: true });
  });

  test("retry() sends the arguments of the call the hook shows, not of an older one", async () => {
    deleteResults.push(
      new ConvexError({ kind: "restricted", ...blocker }),
      new Error("network down"),
      { status: "done", deleted: 1, nulled: 0, byTable: { workspaces: 1 } },
    );
    const hook = renderDelete();
    await hook.remove({ id: "ws-1" });
    await hook.remove({ id: "ws-2" });
    await act(async () => {
      await hook.result.current.retry();
    });
    expect(deleteCalls).toEqual([{ id: "ws-1" }, { id: "ws-2" }, { id: "ws-2" }]);
  });

  test("after reset() there is nothing to retry: the remembered arguments are gone", async () => {
    deleteResults.push(new ConvexError({ kind: "restricted", ...blocker }));
    const hook = renderDelete();
    await hook.remove({ id: "ws-1" });
    act(() => hook.result.current.reset());
    await expect(hook.result.current.retry()).rejects.toThrow(/nothing to retry.*idle/);
    expect(deleteCalls).toHaveLength(1);
  });

  test("a retried job that the retry mutation refuses rejects with its error", async () => {
    const refused = new Error("Cascade job job-1 can't go from running to running");
    convex.mutations.set("retry", async () => {
      throw refused;
    });
    deleteResults.push({ ...runningResult, status: "blocked" });
    const hook = renderDelete();
    await hook.remove();
    await expect(hook.result.current.retry()).rejects.toBe(refused);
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

  test("returning a bigint, which JSON can't write, still settles as the error that says what it returned", async () => {
    convex.mutations.set("delete", async () => 10n);
    const hook = renderDelete();
    const outcome = await hook.remove();
    expect(outcome.status).toBe("error");
    expect(outcome.error).toMatch(/must return the result of cascade\.delete.*but it returned 10n\. The delete may have run\./);
    expect(hook.result.current).toMatchObject({ state: "error", error: outcome.error });
  });

  test("returning a document with a bigint field does too", async () => {
    convex.mutations.set("delete", async () => ({ _id: "ws-1", size: 10n }));
    const hook = renderDelete();
    const outcome = await hook.remove();
    expect(outcome.error).toMatch(/must return the result of cascade\.delete.*but it returned \{"_id":"ws-1","size":"10n"\}\./);
  });

  test("a result whose counts were left out still shows the delete as done", async () => {
    deleteResults.push({ status: "done" });
    const hook = renderDelete();
    expect(await hook.remove()).toEqual({ status: "done", deleted: 0, nulled: 0, byTable: {} });
    expect(hook.result.current).toMatchObject({ state: "done", deleted: 0, byTable: {} });
  });
});

describe("arguments that are not Convex values", () => {
  /** What `onClick={del.remove}` passes: an event that leads back to itself through its target. */
  function makeClickEvent() {
    const target: any = { nodeName: "BUTTON", fiber: { type: "button" } };
    target.fiber.stateNode = target;
    const event: any = { type: "click", target, currentTarget: target };
    event.nativeEvent = { type: "click", target, reactEvent: event };
    return event;
  }

  test("remove() given an event that contains itself never rejects, click after click", async () => {
    const refused = () => new Error("[object Object] is not a supported Convex type");
    deleteResults.push(refused(), refused(), refused());
    const hook = renderDelete();
    for (let click = 1; click <= 3; click++) {
      const outcome = await hook.remove(makeClickEvent());
      expect(outcome).toEqual({ status: "error", error: "[object Object] is not a supported Convex type" });
      expect(hook.result.current).toMatchObject({ state: "error", canRetry: true });
    }
    expect(deleteCalls).toHaveLength(3);
  });

  test("remove() given a value whose fields can't be read never rejects either", async () => {
    const makeArgs = () => ({
      get id(): string {
        throw new Error("test: can't read id");
      },
    });
    deleteResults.push(new Error("refused"), new Error("refused"));
    const hook = renderDelete();
    expect(await hook.remove(makeArgs())).toEqual({ status: "error", error: "refused" });
    expect(await hook.remove(makeArgs())).toEqual({ status: "error", error: "refused" });
  });
});

// Sequences of everything that can happen to a hook (calls for four kinds of
// record, their results coming back in the order they were sent, status
// answers, reset), run against a small pretend backend. The model keeps only
// the facts (which calls were made, what the backend answered, what the status
// query says) and states what a UI may then be told. Both the pure state
// machine and the rendered hook are held to it, and to each other.
describe("every sequence of calls, results, status answers and resets", () => {
  type Op =
    | { type: "start"; id: "small" | "big" | "locked" | "down" }
    | { type: "settle" }
    | { type: "reset" }
    | { type: "answer"; status: Status | null };

  const jobId = "job-big";
  const answers = {
    running: makeStatus({ jobId, state: "running", deleted: 300 }),
    blocked: makeStatus({ jobId, state: "blocked", deleted: 300, blockedBy: blocker }),
    done: makeStatus({ jobId, state: "done", deleted: 900, finishedAt: 5000 }),
  };
  const ops: Op[] = [
    { type: "start", id: "small" },
    { type: "start", id: "big" },
    { type: "start", id: "locked" },
    { type: "start", id: "down" },
    { type: "settle" },
    { type: "reset" },
    { type: "answer", status: answers.running },
    { type: "answer", status: answers.blocked },
    { type: "answer", status: answers.done },
    { type: "answer", status: null },
  ];
  const zero = { deleted: 0, nulled: 0, byTable: {} };

  type Reply = { result: any } | { error: unknown };
  type Call = { id: string; reply: Reply; outcome: CascadeRemoveOutcome; isSettled: boolean };

  /** The pretend backend and the record of what happened. */
  function makeWorld() {
    let isSmallGone = false;
    let job: "none" | "running" | "blocked" | "done" = "none";
    let answer: Status | null | undefined;
    const calls: Call[] = [];
    let forgotten = 0;
    let hasEverBeenDone = false;
    // Whether a "done" answer was there to see since the job last came into view.
    let run = -1;
    let hasSeenDone = false;

    function answerDelete(id: string): Reply {
      if (id === "locked") return { error: new ConvexError({ kind: "restricted", ...blocker }) };
      if (id === "down") return { error: new Error("network down") };
      if (id === "small") {
        if (isSmallGone) return { result: { status: "skipped", ...zero } };
        isSmallGone = true;
        return { result: { status: "done", deleted: 3, nulled: 0, byTable: { small: 3 } } };
      }
      if (job === "none") {
        job = "running";
        return { result: { status: "running", jobId, deleted: 128, nulled: 0, byTable: { big: 128 } } };
      }
      // A stopped or running job is joined; once it is done the row is simply gone.
      if (job === "done") return { result: { status: "skipped", ...zero } };
      return { result: { status: job, jobId, ...zero } };
    }

    const world = {
      calls,
      answer: () => answer,
      isPossible(op: Op) {
        if (op.type === "settle") return calls.some((call) => !call.isSettled);
        if (op.type === "answer") return job !== "none" && op.status !== answer;
        return true;
      },
      /** Records the op. For a call it returns the call; for a result, the call that settles. */
      record(op: Op): Call | undefined {
        if (op.type === "start") {
          const reply = answerDelete(op.id);
          const outcome: CascadeRemoveOutcome =
            "result" in reply
              ? reply.result
              : reply.error instanceof ConvexError
                ? { status: "restricted", blockedBy: blocker }
                : { status: "error", error: "network down" };
          calls.push({ id: op.id, reply, outcome, isSettled: false });
          return calls.at(-1);
        }
        if (op.type === "settle") {
          const call = calls.find((each) => !each.isSettled)!;
          call.isSettled = true;
          return call;
        }
        if (op.type === "reset") forgotten = calls.length;
        if (op.type === "answer") {
          answer = op.status;
          if (op.status) job = op.status.state as typeof job;
          if (op.status?.state === "done") hasEverBeenDone = true;
        }
      },
      /** What is wrong with `shown`, given everything recorded so far. Nothing, if it is right. */
      findMismatch(shown: CascadeDeleteState): string | null {
        const expectAll = (expected: Partial<CascadeDeleteState>) => {
          for (const [key, value] of Object.entries(expected)) {
            const actual = (shown as any)[key];
            if (actual !== value) return `${key} is ${JSON.stringify(actual)}, not ${JSON.stringify(value)}`;
          }
          return null;
        };
        const live = calls.slice(forgotten);
        const latest = live.at(-1);
        if (!latest) return expectAll({ state: "idle", isSubmitting: false, jobId: null, deleted: 0 });
        let first = live.length - 1;
        while (first > 0 && live[first - 1].id === latest.id) first--;
        const sameRecord = live.slice(first);
        if (run !== forgotten + first) {
          run = forgotten + first;
          hasSeenDone = false;
        }
        if (!latest.isSettled) return expectAll({ state: "submitting", isSubmitting: true, jobId: null });

        // "Nothing to delete" never hides that an earlier click of this run deleted it.
        let outcome = latest.outcome;
        if (outcome.status === "skipped") {
          const success = sameRecord.findLast(
            (call) => call.isSettled && (call.outcome.status === "done" || "jobId" in call.outcome),
          );
          if (success) outcome = success.outcome;
        }
        if (!("jobId" in outcome)) {
          return expectAll({
            state: outcome.status,
            isSubmitting: false,
            jobId: null,
            deleted: "deleted" in outcome ? outcome.deleted : 0,
            canCancel: false,
            canRetry: outcome.status === "restricted" || outcome.status === "error",
          });
        }
        // A job. What the status query says now is what shows.
        if (answer === answers.done) hasSeenDone = true;
        if (answer) {
          return expectAll({
            state: answer.state,
            jobId,
            deleted: answer.deleted,
            status: answer,
            canRetry: answer.state === "blocked",
            canCancel: answer.state !== "done",
            blockedBy: answer.blockedBy,
          });
        }
        if (answer === undefined) {
          // Only the delete results to go on: the first one of this run that named the job.
          const named = sameRecord.find((call) => call.isSettled && "jobId" in call.outcome)!;
          const started = named.outcome as { status: string; deleted: number };
          if (started.deleted === 128 && shown.deleted !== 128) return `deleted is ${shown.deleted}, not 128`;
          return expectAll({ state: "running", jobId, canCancel: true }) ?? (
            [0, 128].includes(shown.deleted) ? null : `deleted is ${shown.deleted}`
          );
        }
        // The status query says there is no such job: never going on, never waiting for a retry.
        const quiet = expectAll({ jobId, status: null, isActive: false, canRetry: false, canCancel: false });
        if (quiet) return quiet;
        if (hasSeenDone) return expectAll({ state: "done", deleted: 900 });
        if (!hasEverBeenDone) return expectAll({ state: "missing", isDone: false });
        return shown.state === "done" || shown.state === "missing" ? null : `state is ${shown.state}`;
      },
    };
    return world;
  }

  /** The pure state machine, fed the events the hook would send. */
  function makeMachine(world: ReturnType<typeof makeWorld>) {
    let phase: LocalDeletePhase = { kind: "idle" };
    return {
      apply(op: Op, call: Call | undefined) {
        const number = call ? world.calls.indexOf(call) + 1 : 0;
        if (op.type === "start") {
          phase = moveLocalDelete(phase, { type: "removeStarted", call: number, args: { id: op.id } });
        } else if (op.type === "settle") {
          phase = moveLocalDelete(phase, { type: "removeSettled", call: number, outcome: call!.outcome });
        } else if (op.type === "reset") {
          phase = moveLocalDelete(phase, { type: "reset" });
        }
        // The hook asks the status query about the job it follows, and only that one.
        const answer = world.answer();
        if (phase.kind === "job" && phase.jobId !== null && answer !== undefined) {
          phase = moveLocalDelete(phase, { type: "statusChanged", jobId: phase.jobId, status: answer });
        }
      },
      shown: () => deriveCascadeDeleteState(phase),
    };
  }

  function describeOps(sequence: Op[]) {
    return sequence
      .map((op) =>
        op.type === "start" ? `start(${op.id})` : op.type === "answer" ? `answer(${op.status?.state ?? null})` : op.type,
      )
      .join(", ");
  }

  test("the state machine agrees with the model for every sequence of up to 6 steps", () => {
    const mismatches: string[] = [];
    let sequences = 0;
    function walk(sequence: Op[]) {
      // Replay from the start: every prefix was checked when it was the whole sequence.
      const world = makeWorld();
      const machine = makeMachine(world);
      for (const op of sequence) machine.apply(op, world.record(op));
      const mismatch = world.findMismatch(machine.shown());
      if (mismatch && mismatches.length < 5) mismatches.push(`${describeOps(sequence)}: ${mismatch}`);
      sequences++;
      if (sequence.length === 6) return;
      for (const op of ops) if (world.isPossible(op)) walk([...sequence, op]);
    }
    walk([]);
    expect(mismatches).toEqual([]);
    expect(sequences).toBeGreaterThan(50_000);
  });

  type Shown = UseCascadeDeleteResult<any>;
  type CallCheck = Promise<string | null>;

  /**
   * Calls `retry()` and `cancel()` in a layout effect of every commit, which
   * is before the hook's own effect has run: each must go through exactly when
   * the flag that render showed says it can. Every check ends as what is wrong
   * with the call, or as null.
   */
  function CallChecker({ shown, checks }: { shown: Shown; checks: CallCheck[] }) {
    useLayoutEffect(() => {
      const check = (name: "retry" | "cancel", can: boolean) =>
        shown[name]().then(
          () => (can ? null : `${name}() went through while the hook showed "${shown.state}"`),
          (error: Error) =>
            !can && error.message.includes(`nothing to ${name}: the delete is "${shown.state}"`)
              ? null
              : `${name}() rejected while the hook showed "${shown.state}": ${error.message}`,
        );
      // With no job, retry() sends the delete again: that would be a call of its own here.
      if (!shown.canRetry || shown.jobId !== null) checks.push(check("retry", shown.canRetry));
      checks.push(check("cancel", shown.canCancel));
    });
    return null;
  }

  /** Runs one sequence on a rendered hook, checking it against the model and the machine after every step. */
  async function runOnHook(sequence: Op[]): Promise<string | null> {
    const world = makeWorld();
    const machine = makeMachine(world);
    const pending = new Map<Call, { reply: ReturnType<typeof defer<any>>; outcome: Promise<any> }>();
    const replies: Array<Promise<any>> = [];
    convex.mutations.set("delete", () => replies.shift()!);
    convex.queries.set("status", () => world.answer());
    const checks: CallCheck[] = [];
    const hook = renderHook(() => useCascadeDelete(api), {
      child: (shown: Shown) => createElement(CallChecker, { shown, checks }),
    });

    for (const [index, op] of sequence.entries()) {
      const call = world.record(op);
      machine.apply(op, call);
      if (op.type === "start") {
        const reply = defer<any>();
        replies.push(reply.promise);
        await act(async () => {
          pending.set(call!, { reply, outcome: hook.result.current.remove({ id: op.id }) });
        });
      } else if (op.type === "settle") {
        const { reply, outcome } = pending.get(call!)!;
        let resolved: unknown;
        await act(async () => {
          if ("result" in call!.reply) reply.resolve(call!.reply.result);
          else reply.reject(call!.reply.error);
          resolved = await outcome;
        });
        // Every call resolves with its own outcome, whatever the hook shows.
        expect(resolved).toEqual(call!.outcome);
      } else if (op.type === "reset") {
        act(() => hook.result.current.reset());
      }
      hook.rerender();

      const { remove: _remove, retry: _retry, cancel: _cancel, reset: _reset, ...shown } = hook.result.current;
      const where = `${describeOps(sequence.slice(0, index + 1))}: `;
      const mismatch = world.findMismatch(shown);
      if (mismatch) return where + mismatch;
      try {
        expect(shown).toEqual(machine.shown());
      } catch (error) {
        return where + (error as Error).message;
      }
      let wrongCalls: Array<string | null> = [];
      await act(async () => {
        wrongCalls = await Promise.all(checks.splice(0));
      });
      const wrongCall = wrongCalls.find((wrong) => wrong !== null);
      if (wrongCall) return where + wrongCall;
    }
    hook.unmount();
    return null;
  }

  test("the rendered hook agrees with the model and the machine for every sequence of up to 4 steps", async () => {
    const mismatches: string[] = [];
    let sequences = 0;
    async function walk(sequence: Op[]) {
      const mismatch = await runOnHook(sequence);
      if (mismatch && mismatches.length < 5) mismatches.push(mismatch);
      sequences++;
      if (sequence.length === 4) return;
      const world = makeWorld();
      for (const op of sequence) world.record(op);
      for (const op of ops) if (world.isPossible(op)) await walk([...sequence, op]);
    }
    await walk([]);
    expect(mismatches).toEqual([]);
    expect(sequences).toBeGreaterThan(1500);
  });

  test("and for 300 longer sequences picked by a seeded generator", async () => {
    // A small fixed generator, so a failure names a sequence that can be replayed.
    let seed = 20261210;
    const pick = (count: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % count;
    };
    const mismatches: string[] = [];
    for (let round = 0; round < 300; round++) {
      const sequence: Op[] = [];
      const world = makeWorld();
      while (sequence.length < 14) {
        const possible = ops.filter((op) => world.isPossible(op));
        const op = possible[pick(possible.length)];
        world.record(op);
        sequence.push(op);
      }
      const mismatch = await runOnHook(sequence);
      if (mismatch && mismatches.length < 5) mismatches.push(mismatch);
    }
    expect(mismatches).toEqual([]);
  });
});
