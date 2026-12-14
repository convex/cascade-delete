/**
 * This oracle owns the cascade component's background job lifecycle—state
 * machine transitions, deduplication, generation fencing, adaptive retry and
 * exponential backoff, 3-step no-progress cycle protection, progress counter
 * accumulation, filtered/paginated listing, and retention cleanup. It owns
 * `src/component/jobsCore.ts`.
 *
 * ```ts
 * start(dedupKey) → jobId (state: "running", gen: 0, batchSize: 256)
 * start(same dedupKey while running|blocked|failed) → same jobId (no duplicate)
 * start(same dedupKey, a range with other bounds) → that range queued under the stack
 * start(same dedupKey, frames [range, root row, child row]) → range and root row queued, child row left out
 * list({ state: "done" }) → latest started first
 * cleanup({ maxDeletes: 0 }) → still deletes one row
 * hasRow(jobId, "folders:abc") → true while that row is saved in the job's stack
 * onStepComplete(failed) × 4 → batchSize 256 → 64 → 16 → 4 → 1 (backoff 1s..8s)
 * onStepComplete(failed) #5 (at batchSize 1) → state: "failed"
 * onStepComplete(canceled) while running → state: "failed" (retryable)
 * commit(blockedBy) / cancel() → clears stale transient error
 * retry() → state: "running", gen++, batchSize: 256, clears error & blockedBy
 * ```
 *
 * Why do subtle lifecycle bugs hide in background job tables? A transient
 * step failure writes `job.error`; if the job later blocks on `restrict` or is
 * canceled before a successful `onStepComplete` clears it, the stale error
 * remains attached to the job. And if Workpool ever delivers
 * `result.kind === "canceled"` while the job is still `running` on the current
 * generation, silently returning leaves the job stranded in `running` forever—
 * neither retryable nor replaceable via dedup.
 *
 * For every sequence of job operations, every transition obeys `transitions`,
 * `cancel` and `retry` increment `gen` so stale `load`/`commit`/`onStepComplete`
 * calls are ignored or rejected, `start` joins any active (`running | blocked |
 * failed`) job for the same `dedupKey` without dropping the caller's work (its
 * frames are queued under the job's stack, to run after what the job already
 * has, so a root the job is half-way through is finished first; a range the
 * job already has queued is skipped, whatever type its bounds are; a row the
 * caller had saved under one of its roots is left out, because the root finds
 * it again and a stack must never hold one delete's half-cleared children
 * under another delete's frames, where a move of one would be taken for a move
 * of the frames above it; and what its inline step deleted is added to the
 * job's progress; Decision by Mike Cann, GitHub mikecann, 2026-12-10: fix
 * every real finding of the Agatha report; the left-out rows are a decision
 * made for him by his agent on 2026-12-11, listed in PR #5), `hasRow` says whether a row is saved in that job's own stack (the
 * walker asks it about rows below the frames it loaded, so a cycle longer than
 * one step's frames still closes; finding 13 of the same decision), `error` is
 * cleared on `done`,
 * `blocked`, `canceled`, and `retry`, and an external Workpool `canceled`
 * callback on a running job transitions it to `failed` so `retry` can recover
 * it (DESIGN.md, "One step" and "Hard cases"; Decision by Mike Cann, GitHub mikecann, 2026-12-09:
 * clear stale errors on blocked/canceled and transition Workpool-canceled steps
 * to retryable failed). For every sequence of step outcomes and commits, failed
 * steps shrink `batchSize` by `max(1, floor(batchSize / 4))` with capped
 * exponential backoff `1000 * 2 ** min(failures - 1, 4)` and only fail once
 * `failures >= MAX_FAILURES` and `batchSize <= 1`, successful steps grow
 * `batchSize` by `min(DEFAULT_BATCH_SIZE, ceil(batchSize * 1.5))` and clear
 * `failures`/`error`, steady-state steps avoid no-op patches on the `jobs` doc,
 * and 3 consecutive no-progress commits (no writes, pops, or fresh frame
 * pushes) mark the job `failed` (DESIGN.md, "Hard cases"). For every set of jobs,
 * `commit` accumulates `deleted`/`nulled`/`byTable`/`steps` monotonically,
 * `list`/`listPage` accurately filter by `table`/`state`, clamp limits and
 * return the latest started job first whatever the filter, and
 * `cleanup`/`cleanupScheduled` prune only finished jobs older than
 * `olderThanMs` along with their `frames` and `progress` without touching
 * active or newer jobs, deleting between 1 and 1000 rows a batch whatever
 * `maxDeletes` asks for (DESIGN.md, "Decided while building"; the same
 * 2026-12-10 decision).
 *
 * The model maintains an independent pure state machine for jobs, stacks,
 * progress counters, enqueued Workpool calls, reactive `jobs` patches, and
 * scheduled cleanups without importing `src/component/jobsCore.ts`. The driver
 * executes `jobsCore` handlers against a faithful in-memory Convex DB and
 * records every observable result.
 *
 * Limits: `Workpool` itself is mocked at the `ctx.runMutation` boundary;
 * end-to-end Workpool scheduling is covered by `example/convex/cascade.test.ts`.
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import * as jobs from "./jobsCore.js";
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_RETENTION_MS,
  MAX_FAILURES,
  MAX_NO_PROGRESS,
  type BlockedBy,
  type Frame,
  type State,
  type Target,
} from "./shared.js";

// ---------------------------------------------------------------------------
// Faithful in-memory Convex DB + syscall shim for component handlers
// ---------------------------------------------------------------------------

function ensureConvexSyscallShim() {
  const g = globalThis as any;
  if (!g.Convex) {
    g.Convex = {
      async asyncSyscall(op: string) {
        if (op === "1.0/createFunctionHandle") {
          return JSON.stringify("function://component:onStepComplete");
        }
        throw new Error(`Unexpected Convex syscall in oracle: ${op}`);
      },
    };
  }
}

type IndexCondition = { op: "eq" | "gt" | "gte" | "lt" | "lte"; field: string; value: any };

function getField(doc: any, path: string): any {
  const parts = path.split(".");
  let cur = doc;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

function cmpVal(a: any, b: any): number {
  if (a === b) return 0;
  if (a === undefined) return -1;
  if (b === undefined) return 1;
  if (a === null) return -1;
  if (b === null) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a) < String(b) ? -1 : 1;
}

const INDEX_FIELDS: Record<string, Record<string, string[]>> = {
  jobs: {
    by_dedupKey: ["dedupKey", "_creationTime"],
    by_state: ["state", "_creationTime"],
    by_state_finishedAt: ["state", "finishedAt", "_creationTime"],
    by_table: ["target.table", "_creationTime"],
    by_table_state: ["target.table", "state", "_creationTime"],
  },
  frames: {
    by_job_seq: ["jobId", "seq", "_creationTime"],
    by_job_rowKey: ["jobId", "rowKey", "_creationTime"],
  },
  progress: {
    by_job: ["jobId", "_creationTime"],
  },
};

function createInMemoryComponentEnv(initialNow = 1_700_000_000_000) {
  ensureConvexSyscallShim();
  let now = initialNow;
  let idSeq = 0;
  let createTick = 0;
  let jobPatches = 0;
  let rowKeyQueries = 0;
  const tables: Record<string, any[]> = {
    jobs: [],
    frames: [],
    progress: [],
  };
  const enqueued: Array<{
    jobId: string;
    gen: number;
    runAfter: number;
    fnName: string;
    ctxJobId: string;
    ctxGen: number;
    maxParallelism: number;
    hasOnComplete: boolean;
  }> = [];
  const scheduled: Array<{ delayMs: number; olderThanMs?: number }> = [];

  const origDateNow = Date.now;
  Date.now = () => now;

  function matchesConditions(doc: any, conds: IndexCondition[]): boolean {
    for (const c of conds) {
      const v = getField(doc, c.field);
      if (c.op === "eq" && v !== c.value) return false;
      if (c.op === "gt" && !(typeof v === "number" && v > c.value)) return false;
      if (c.op === "gte" && !(typeof v === "number" && v >= c.value)) return false;
      if (c.op === "lt" && !(typeof v === "number" && v < c.value)) return false;
      if (c.op === "lte" && !(typeof v === "number" && v <= c.value)) return false;
    }
    return true;
  }

  function sortByFields(rows: any[], fields: string[], desc: boolean): any[] {
    const out = [...rows];
    out.sort((a, b) => {
      for (const f of fields) {
        const d = cmpVal(getField(a, f), getField(b, f));
        if (d !== 0) return desc ? -d : d;
      }
      return 0;
    });
    return out;
  }

  const db: any = {
    normalizeId(table: string, id: string) {
      return typeof id === "string" && id.startsWith(`${table}:`) ? id : null;
    },
    async get(table: string, id: string) {
      const row = (tables[table] ?? []).find((r) => r._id === id);
      return row ? structuredClone(row) : null;
    },
    async insert(table: string, doc: any) {
      if (table === "frames" && typeof doc.seq !== "number") {
        throw new Error("frames.seq must be a number");
      }
      const _id = `${table}:${++idSeq}`;
      const clean: any = { _id, _creationTime: now + ++createTick * 0.001 };
      for (const [k, v] of Object.entries(doc)) {
        if (v !== undefined) clean[k] = structuredClone(v);
      }
      tables[table].push(clean);
      return _id;
    },
    async patch(table: string, id: string, patch: Record<string, any>) {
      const row = (tables[table] ?? []).find((r) => r._id === id);
      if (!row) throw new Error(`Missing row ${table}:${id}`);
      if (table === "jobs") jobPatches++;
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete row[k];
        else row[k] = structuredClone(v);
      }
    },
    async delete(table: string, id: string) {
      if (typeof id !== "string" || !id.startsWith(`${table}:`)) {
        throw new Error(`Invalid id ${String(id)} for table ${table}`);
      }
      const list = tables[table] ?? [];
      const idx = list.findIndex((r) => r._id === id);
      if (idx !== -1) list.splice(idx, 1);
    },
    query(table: string) {
      let indexName: string | null = null;
      const conds: IndexCondition[] = [];
      let desc = false;

      const exec = () => {
        const rows = (tables[table] ?? []).filter((d) => matchesConditions(d, conds));
        const fields =
          indexName && INDEX_FIELDS[table]?.[indexName]
            ? INDEX_FIELDS[table][indexName]
            : ["_creationTime"];
        return sortByFields(rows, fields, desc).map((r) => structuredClone(r));
      };

      const q: any = {
        withIndex(name: string, builder?: (ib: any) => any) {
          indexName = name;
          if (name === "by_job_rowKey") rowKeyQueries++;
          if (builder) {
            const ib: any = {};
            for (const op of ["eq", "gt", "gte", "lt", "lte"] as const) {
              ib[op] = (field: string, value: any) => {
                conds.push({ op, field, value });
                return ib;
              };
            }
            builder(ib);
          }
          return q;
        },
        order(dir: "asc" | "desc") {
          desc = dir === "desc";
          return q;
        },
        async take(n: number) {
          if (n <= 0) throw new Error("take() requires a positive integer");
          return exec().slice(0, n);
        },
        async first() {
          return exec()[0] ?? null;
        },
        async unique() {
          const all = exec();
          if (all.length > 1) throw new Error("Non-unique result");
          return all[0] ?? null;
        },
        async paginate(opts: { numItems: number; cursor: string | null }) {
          if (opts.numItems <= 0) throw new Error("paginate() requires numItems > 0");
          const all = exec();
          const start = opts.cursor ? Number(opts.cursor) : 0;
          const page = all.slice(start, start + opts.numItems);
          const next = start + page.length;
          const isDone = next >= all.length;
          return {
            page,
            isDone,
            continueCursor: isDone ? "" : String(next),
          };
        },
      };
      return q;
    },
  };

  const ctx: any = {
    db,
    async runMutation(_ref: any, args: any) {
      enqueued.push({
        jobId: args.fnArgs?.jobId,
        gen: args.fnArgs?.gen,
        runAfter: Math.max(0, (args.runAt ?? now) - now),
        fnName: args.fnName,
        ctxJobId: args.onComplete?.context?.jobId,
        ctxGen: args.onComplete?.context?.gen,
        maxParallelism: args.config?.maxParallelism,
        hasOnComplete:
          Boolean(args.onComplete?.fnHandle) &&
          !(args.onComplete?.excludeKinds ?? []).includes("canceled") &&
          !(args.onCompleteExcludeKinds ?? []).includes("canceled"),
      });
      return `work_${enqueued.length}`;
    },
    scheduler: {
      async runAfter(delayMs: number, _fn: any, args: any) {
        scheduled.push({ delayMs, olderThanMs: args?.olderThanMs });
      },
    },
  };

  return {
    ctx,
    tables,
    enqueued,
    scheduled,
    getJobPatches() {
      return jobPatches;
    },
    getRowKeyQueries() {
      return rowKeyQueries;
    },
    advanceTime(ms: number) {
      now += ms;
    },
    getNow() {
      return now;
    },
    restore() {
      Date.now = origDateNow;
    },
  };
}

// ---------------------------------------------------------------------------
// Law J1: State machine, dedup & generation fencing
// ---------------------------------------------------------------------------

type J1Op =
  | {
      kind: "start";
      key: "k0" | "k1";
      asRange: boolean;
      withMeta: boolean;
      /** A sweep with different bounds from the usual one. */
      altRange?: boolean;
      /** The caller's inline step deleted nothing before handing over. */
      noWork?: boolean;
      /** The sweep's bound is an int64, not a float. */
      int64Bound?: boolean;
      /** The caller hands over no frames, as a delete does when it joins a job for the same row. */
      noFrames?: boolean;
    }
  | { kind: "active"; key: "k0" | "k1" }
  /** Is this row saved in the job's stack: its root, the child its start queued, or a row it never had. */
  | { kind: "hasRow"; slot: 0 | 1; row: "root" | "child" | "other" | "absent" }
  | { kind: "load"; slot: 0 | 1; genDelta: 0 | -1; maxFrames: 1 | 2 | 4 }
  | {
      kind: "commit";
      slot: 0 | 1;
      genDelta: 0 | -1;
      popTop: boolean;
      badPopId: boolean;
      pushRow: boolean;
      block: boolean;
      deleted: 0 | 2;
    }
  | { kind: "onComplete"; slot: 0 | 1; genDelta: 0 | -1; result: "success" | "failed" | "canceled" }
  | { kind: "cancel"; slot: 0 | 1; unknown: boolean }
  | { kind: "retry"; slot: 0 | 1; unknown: boolean }
  | { kind: "status"; slot: 0 | 1; unknown: boolean }
  | { kind: "statusFor"; key: "k0" | "k1" };

type J1History = { ops: ReadonlyArray<J1Op> };

const j1OpArb: fc.Arbitrary<J1Op> = fc.oneof(
  fc.record(
    {
      kind: fc.constant("start" as const),
      key: fc.constantFrom<"k0" | "k1">("k0", "k1"),
      asRange: fc.boolean(),
      withMeta: fc.boolean(),
      altRange: fc.boolean(),
      noWork: fc.boolean(),
      int64Bound: fc.boolean(),
      noFrames: fc.boolean(),
    },
    { requiredKeys: ["kind", "key", "asRange", "withMeta"] },
  ),
  fc.record({
    kind: fc.constant("active" as const),
    key: fc.constantFrom<"k0" | "k1">("k0", "k1"),
  }),
  fc.record({
    kind: fc.constant("load" as const),
    slot: fc.constantFrom<0 | 1>(0, 1),
    genDelta: fc.constantFrom<0 | -1>(0, -1),
    maxFrames: fc.constantFrom<1 | 2 | 4>(1, 2, 4),
  }),
  fc.record({
    kind: fc.constant("commit" as const),
    slot: fc.constantFrom<0 | 1>(0, 1),
    genDelta: fc.constantFrom<0 | -1>(0, -1),
    popTop: fc.boolean(),
    badPopId: fc.boolean(),
    pushRow: fc.boolean(),
    block: fc.boolean(),
    deleted: fc.constantFrom<0 | 2>(0, 2),
  }),
  fc.record({
    kind: fc.constant("onComplete" as const),
    slot: fc.constantFrom<0 | 1>(0, 1),
    genDelta: fc.constantFrom<0 | -1>(0, -1),
    result: fc.constantFrom<"success" | "failed" | "canceled">("success", "failed", "canceled"),
  }),
  fc.record({
    kind: fc.constant("cancel" as const),
    slot: fc.constantFrom<0 | 1>(0, 1),
    unknown: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("retry" as const),
    slot: fc.constantFrom<0 | 1>(0, 1),
    unknown: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("status" as const),
    slot: fc.constantFrom<0 | 1>(0, 1),
    unknown: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("statusFor" as const),
    key: fc.constantFrom<"k0" | "k1">("k0", "k1"),
  }),
  fc.record({
    kind: fc.constant("hasRow" as const),
    slot: fc.constantFrom<0 | 1>(0, 1),
    row: fc.constantFrom<"root" | "child" | "other" | "absent">("root", "child", "other", "absent"),
  }),
);

/** The row key a `hasRow` op asks about: rows of the slot's own delete, the other slot's root, or no row at all. */
function askedRowKey(op: Extract<J1Op, { kind: "hasRow" }>): string {
  const own = op.slot === 0 ? "k0" : "k1";
  const other = op.slot === 0 ? "k1" : "k0";
  if (op.row === "root") return `workspaces:${own}`;
  if (op.row === "child") return `channels:${own}_c`;
  if (op.row === "other") return `workspaces:${other}`;
  return "messages:never";
}

const j1HistoryArb: fc.Arbitrary<J1History> = fc.record({
  ops: fc.array(j1OpArb, { minLength: 1, maxLength: 14 }),
});

type ModelJob = {
  id: string;
  dedupKey: string;
  target: Target;
  state: State;
  gen: number;
  batchSize: number;
  failures: number;
  noProgress: number;
  frames: Array<{ frameId: string; seq: number; frame: Frame; rowKey?: string }>;
  deleted: number;
  nulled: number;
  byTable: Record<string, number>;
  steps: number;
  blockedBy?: BlockedBy;
  error?: string;
  metadata?: any;
  startedAt: number;
  finishedAt?: number;
};

const ACTIVE_STATES = new Set<State>(["running", "blocked", "failed"]);
const VALID_TRANSITIONS: Record<State, State[]> = {
  running: ["done", "blocked", "failed", "canceled"],
  blocked: ["running", "canceled"],
  failed: ["running", "canceled"],
  canceled: [],
  done: [],
};

function frameRowKey(f: Frame): string | undefined {
  return f.kind === "row" ? `${f.table}:${f.id}` : undefined;
}

/** A range's bounds as text, telling a float from an int64 of the same value. */
function boundsOf(ops: ReadonlyArray<{ op: string; field: string; value?: unknown }>): string {
  return ops
    .map((o) => `${o.op} ${o.field} ${typeof o.value === "bigint" ? `int64:${o.value}` : JSON.stringify(o.value)}`)
    .join(" & ");
}

type StartOp = Extract<J1Op, { kind: "start" }>;

/** What a `start` op asks for: its target, the frames it hands over, and the work its inline step did. */
function startRequest(op: StartOp) {
  const bound = op.altRange ? 20 : 10;
  const ops = [{ op: "lt" as const, field: "ts", value: op.int64Bound ? BigInt(bound) : bound }];
  const target: Target = op.asRange
    ? { kind: "range", table: "events", index: "by_ts", ops }
    : { kind: "row", table: "workspaces", id: op.key };
  const frames: Frame[] = op.noFrames
    ? []
    : op.asRange
    ? [{ kind: "range", table: "events", index: "by_ts", ops }]
    : [
        { kind: "row", table: "workspaces", id: op.key, root: true },
        { kind: "row", table: "channels", id: `${op.key}_c`, root: false },
      ];
  const deleted = op.noWork ? 0 : 1;
  const counts = { deleted, nulled: 0, byTable: deleted ? { [target.table]: 1 } : {} };
  return { target, frames, counts };
}

function modelEnqueue(gen: number, runAfter: number) {
  return {
    gen,
    runAfter,
    fnName: "cascade:step",
    ctxGen: gen,
    sameJobId: true,
    maxParallelism: 4,
    hasOnComplete: true,
  };
}

function modelJ1(h: J1History) {
  const now = 1_700_000_000_000;
  let seqId = 0;
  let pushNonce = 0;
  const allJobs: ModelJob[] = [];
  const slots: Array<ModelJob | undefined> = [undefined, undefined];
  const outputs: any[] = [];

  const findActive = (key: string) => {
    const rev = [...allJobs].reverse();
    return rev.find((j) => j.dedupKey === key && ACTIVE_STATES.has(j.state)) ?? null;
  };
  const findLatest = (key: string) => {
    const rev = [...allJobs].reverse();
    return rev.find((j) => j.dedupKey === key) ?? null;
  };
  const snapStatus = (j: ModelJob) => ({
    hasJobId: true,
    target: j.target,
    state: j.state,
    deleted: j.deleted,
    nulled: j.nulled,
    steps: j.steps,
    hasBlockedBy: j.blockedBy !== undefined,
    hasError: j.error !== undefined,
    error: j.error ?? null,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt ?? null,
    metadata: j.metadata ?? null,
  });

  for (const op of h.ops) {
    if (op.kind === "start") {
      const { target, frames: initFrames, counts } = startRequest(op);
      const existing = findActive(op.key);
      if (existing) {
        // Joining never drops the caller's work: its frames are queued under
        // the job's stack, to run once what the job already has is finished,
        // except a range the job already has queued; and what its inline step
        // deleted is added to the job's progress.
        slots[op.key === "k0" ? 0 : 1] = existing;
        const sameRange = (f: Frame) =>
          f.kind === "range" &&
          existing.frames.some(
            (ef) => ef.frame.kind === "range" && boundsOf(ef.frame.ops) === boundsOf(f.ops),
          );
        // A row saved under a root is not carried over: the root finds it
        // again, and nothing above the queued frames descends from it.
        const queued = initFrames.filter(
          (f) => !sameRange(f) && (f.kind === "range" || f.root),
        );
        const bottom = existing.frames.length
          ? Math.min(...existing.frames.map((f) => f.seq))
          : 0;
        let nextSeq = bottom - queued.length;
        for (const f of queued) {
          existing.frames.push({
            frameId: `mf:${++seqId}`,
            seq: nextSeq++,
            frame: f,
            rowKey: frameRowKey(f),
          });
        }
        if (counts.deleted > 0) {
          existing.deleted += counts.deleted;
          existing.byTable = {
            ...existing.byTable,
            [target.table]: (existing.byTable[target.table] ?? 0) + counts.deleted,
          };
          existing.steps += 1;
        }
        outputs.push({
          kind: "start",
          joined: true,
          enq: null,
          stack: [...existing.frames].sort((a, b) => a.seq - b.seq).map((f) => f.frame),
          deleted: existing.deleted,
          byTable: { ...existing.byTable },
          steps: existing.steps,
        });
        continue;
      }
      const job: ModelJob = {
        id: `mjob:${++seqId}`,
        dedupKey: op.key,
        target,
        state: "running",
        gen: 0,
        batchSize: DEFAULT_BATCH_SIZE,
        failures: 0,
        noProgress: 0,
        frames: initFrames.map((f, i) => ({
          frameId: `mf:${++seqId}`,
          seq: i,
          frame: f,
          rowKey: frameRowKey(f),
        })),
        deleted: counts.deleted,
        nulled: 0,
        byTable: counts.byTable,
        steps: 1,
        metadata: op.withMeta ? { tag: op.key } : undefined,
        startedAt: now,
      };
      allJobs.push(job);
      slots[op.key === "k0" ? 0 : 1] = job;
      outputs.push({ kind: "start", joined: false, initNoProgress: 0, enq: modelEnqueue(0, 0) });
      continue;
    }

    if (op.kind === "active") {
      const a = findActive(op.key);
      outputs.push({ kind: "active", found: a !== null });
      continue;
    }

    if (op.kind === "hasRow") {
      const key = askedRowKey(op);
      const asked = slots[op.slot];
      outputs.push({
        kind: "hasRow",
        found: !!asked && asked.frames.some((f) => f.rowKey === key),
        // Something that is no job id is answered without reading any frame.
        lookedUp: !!asked,
      });
      continue;
    }

    if (op.kind === "statusFor") {
      const latest = findLatest(op.key);
      outputs.push({ kind: "statusFor", status: latest ? snapStatus(latest) : null });
      continue;
    }

    const job = slots[op.slot];
    if (op.kind === "status") {
      if (op.unknown || !job) {
        outputs.push({ kind: "status", status: null });
      } else {
        outputs.push({ kind: "status", status: snapStatus(job) });
      }
      continue;
    }

    if (op.kind === "load") {
      if (!job) {
        outputs.push({ kind: "load", loaded: null });
        continue;
      }
      const gen = job.gen + op.genDelta;
      if (job.state !== "running" || job.gen !== gen) {
        outputs.push({ kind: "load", loaded: null });
      } else {
        const sorted = [...job.frames].sort((a, b) => b.seq - a.seq);
        const hasMoreBelow = sorted.length > op.maxFrames;
        const top = sorted.slice(0, op.maxFrames).reverse();
        outputs.push({
          kind: "load",
          loaded: {
            batchSize: job.batchSize,
            frames: top.map((f) => f.frame),
            allHaveIds: true,
            hasMoreBelow,
          },
        });
      }
      continue;
    }

    if (op.kind === "cancel") {
      if (op.unknown || !job || !VALID_TRANSITIONS[job.state].includes("canceled")) {
        outputs.push({ kind: "cancel", retIsNull: true, changed: false, gen: job?.gen ?? null, state: job?.state ?? null });
      } else {
        job.state = "canceled";
        job.gen += 1;
        job.error = undefined;
        job.finishedAt = now;
        outputs.push({ kind: "cancel", retIsNull: true, changed: true, gen: job.gen, state: "canceled" });
      }
      continue;
    }

    if (op.kind === "retry") {
      if (op.unknown || !job) {
        outputs.push({ kind: "retry", ok: false, errKind: "missing", enq: null });
        continue;
      }
      if (!VALID_TRANSITIONS[job.state].includes("running")) {
        outputs.push({ kind: "retry", ok: false, errKind: "transition", enq: null });
        continue;
      }
      job.state = "running";
      job.gen += 1;
      job.failures = 0;
      job.noProgress = 0;
      job.batchSize = DEFAULT_BATCH_SIZE;
      job.blockedBy = undefined;
      job.error = undefined;
      job.finishedAt = undefined;
      outputs.push({
        kind: "retry",
        ok: true,
        retIsNull: true,
        gen: job.gen,
        enq: modelEnqueue(job.gen, 0),
      });
      continue;
    }

    if (op.kind === "commit") {
      if (!job) {
        outputs.push({ kind: "commit", ok: false, errKind: "missing" });
        continue;
      }
      const gen = job.gen + op.genDelta;
      if (job.state !== "running" || job.gen !== gen) {
        outputs.push({ kind: "commit", ok: false, errKind: "stale" });
        continue;
      }
      let poppedCount = 0;
      if (op.popTop && job.frames.length > 0) {
        job.frames.sort((a, b) => a.seq - b.seq);
        job.frames.pop();
        poppedCount += 1;
      }
      if (op.badPopId) {
        poppedCount += 1;
      }
      const pushedFrames: Frame[] = op.pushRow
        ? [{ kind: "row", table: "messages", id: `m_${++pushNonce}`, root: false }]
        : [];
      const strictProgress = op.deleted > 0 || poppedCount > 0;
      let madeProgress = strictProgress;
      if (!madeProgress) {
        for (const f of pushedFrames) {
          const rk = frameRowKey(f);
          if (!rk || !job.frames.some((ef) => ef.rowKey === rk)) {
            madeProgress = true;
            break;
          }
        }
      }
      let nextSeq = job.frames.length > 0 ? Math.max(...job.frames.map((f) => f.seq)) + 1 : 0;
      for (const f of pushedFrames) {
        job.frames.push({ frameId: `mf:${++seqId}`, seq: nextSeq++, frame: f, rowKey: frameRowKey(f) });
      }
      job.deleted += op.deleted;
      if (op.deleted > 0) job.byTable.messages = (job.byTable.messages ?? 0) + op.deleted;
      job.steps += 1;
      let jobPatched = false;
      const checkedRowKey = !strictProgress && pushedFrames.length > 0;
      if (op.block) {
        job.state = "blocked";
        job.error = undefined;
        job.blockedBy = {
          table: "invoices",
          id: "inv1",
          field: "workspaceId",
          parentTable: "workspaces",
          parentId: job.dedupKey,
        };
        jobPatched = true;
        outputs.push({ kind: "commit", ok: true, state: "blocked", jobPatched, checkedRowKey });
      } else if (job.frames.length === 0) {
        job.state = "done";
        job.error = undefined;
        job.finishedAt = now;
        jobPatched = true;
        outputs.push({ kind: "commit", ok: true, state: "done", jobPatched, checkedRowKey });
      } else if (madeProgress) {
        if (job.noProgress !== 0) {
          job.noProgress = 0;
          jobPatched = true;
        }
        outputs.push({ kind: "commit", ok: true, state: "running", jobPatched, checkedRowKey });
      } else {
        job.noProgress += 1;
        jobPatched = true;
        if (job.noProgress >= MAX_NO_PROGRESS) {
          job.state = "failed";
          job.error = `Cascade job made no progress for ${MAX_NO_PROGRESS} consecutive steps (check for cycles or concurrent inserts)`;
          job.finishedAt = now;
          outputs.push({ kind: "commit", ok: true, state: "failed", jobPatched, checkedRowKey });
        } else {
          outputs.push({ kind: "commit", ok: true, state: "running", jobPatched, checkedRowKey });
        }
      }
      continue;
    }

    // onComplete
    if (!job) {
      outputs.push({ kind: "onComplete", retIsNull: true, enq: null, state: null, jobPatched: false });
      continue;
    }
    const gen = job.gen + op.genDelta;
    if (job.gen !== gen || job.state !== "running") {
      outputs.push({ kind: "onComplete", retIsNull: true, enq: null, state: job.state, jobPatched: false });
      continue;
    }
    if (op.result === "success") {
      const nextBatch = Math.min(DEFAULT_BATCH_SIZE, Math.ceil(job.batchSize * 1.5));
      const jobPatched = nextBatch !== job.batchSize || job.failures !== 0 || job.error !== undefined;
      job.batchSize = nextBatch;
      job.failures = 0;
      job.error = undefined;
      outputs.push({
        kind: "onComplete",
        retIsNull: true,
        enq: modelEnqueue(job.gen, 0),
        state: job.state,
        jobPatched,
      });
    } else if (op.result === "canceled") {
      job.state = "failed";
      job.error = "Cascade step was canceled before finishing";
      job.finishedAt = now;
      outputs.push({ kind: "onComplete", retIsNull: true, enq: null, state: "failed", jobPatched: true });
    } else {
      const failures = job.failures + 1;
      if (failures >= MAX_FAILURES && job.batchSize <= 1) {
        job.state = "failed";
        job.failures = failures;
        job.error = "step-err";
        job.finishedAt = now;
        outputs.push({ kind: "onComplete", retIsNull: true, enq: null, state: "failed", jobPatched: true });
      } else {
        job.failures = failures;
        job.batchSize = Math.max(1, Math.floor(job.batchSize / 4));
        job.error = "step-err";
        outputs.push({
          kind: "onComplete",
          retIsNull: true,
          enq: modelEnqueue(job.gen, 1000 * 2 ** Math.min(failures - 1, 4)),
          state: "running",
          jobPatched: true,
        });
      }
    }
  }

  return outputs;
}

oracleProperty({
  id: "jobs-state-and-gen-fencing",
  owns: ["src/component/jobsCore.ts"],
  law: {
    statement:
      "For every sequence of job lifecycle operations, state transitions obey transitions, cancel and retry increment gen so stale load/commit/onStepComplete calls are ignored or rejected, hasRow says whether a row is saved in that job's own stack, start joins any active (running|blocked|failed) job for the same dedupKey without dropping the caller's work (its ranges and root rows are queued under the job's stack, to run after what the job already has, except a range already queued, whatever type its bounds are; a row it had saved under a root is left out, since that root finds it again; and its counts are added to the job's progress), error is cleared on done/blocked/canceled/retry, and a Workpool canceled callback on a running job transitions it to retryable failed.",
    authority:
      "DESIGN.md, sections \"One step\" and \"Hard cases\"; Decision by Mike Cann (GitHub mikecann), 2026-12-09: clear stale errors on blocked/canceled and transition Workpool-canceled steps to retryable failed; Decision by Mike Cann (GitHub mikecann), 2026-12-10: fix every real finding of the Agatha report, here findings 2 and 5 (a joining caller's queued work and a sweep with other bounds must not be dropped); Decision made for Mike Cann (GitHub mikecann) by his agent, 2026-12-11, listed in PR #5: a join carries over ranges and root rows only, so no delete's saved children sit under another delete's frames",
    limits: "Workpool enqueue is observed at the ctx.runMutation boundary.",
  },
  histories: {
    arbitrary: j1HistoryArb,
    states: [
      "dedup-joined",
      "join-queues-a-different-range",
      "join-skips-a-range-already-queued",
      "join-keeps-the-callers-counts",
      "join-with-an-int64-bound",
      "join-onto-an-empty-stack",
      "join-under-a-queue-deeper-than-an-earlier-jobs",
      "join-leaves-out-a-row-saved-under-a-root",
      "load-beside-a-later-jobs-frames",
      "saved-row-found",
      "another-jobs-saved-row-not-found",
      "stale-gen-rejected",
      "transient-error-cleared-on-blocked",
      "transient-error-cleared-on-canceled",
      "workpool-canceled-marks-failed-then-retried",
    ],
    runs: 80,
    fixedSeeds: [801],
    constructed: [
      {
        name: "transient-failure-then-blocked-clears-error-and-dedup-joins",
        enters: [
          "transient-error-cleared-on-blocked",
          "dedup-joined",
          "stale-gen-rejected",
          "join-leaves-out-a-row-saved-under-a-root",
        ],
        build: (): J1History => ({
          ops: [
            { kind: "start", key: "k0", asRange: false, withMeta: true },
            { kind: "onComplete", slot: 0, genDelta: 0, result: "failed" },
            { kind: "commit", slot: 0, genDelta: 0, popTop: false, badPopId: true, pushRow: true, block: false, deleted: 0 },
            { kind: "load", slot: 0, genDelta: 0, maxFrames: 2 },
            { kind: "commit", slot: 0, genDelta: 0, popTop: false, badPopId: false, pushRow: false, block: true, deleted: 0 },
            { kind: "status", slot: 0, unknown: false },
            { kind: "start", key: "k0", asRange: false, withMeta: false },
            { kind: "retry", slot: 0, unknown: false },
            { kind: "load", slot: 0, genDelta: -1, maxFrames: 4 },
            { kind: "commit", slot: 0, genDelta: -1, popTop: true, badPopId: false, pushRow: false, block: false, deleted: 0 },
            { kind: "onComplete", slot: 0, genDelta: -1, result: "failed" },
            { kind: "status", slot: 0, unknown: false },
          ],
        }),
      },
      {
        name: "each-job-answers-for-its-own-saved-rows-only",
        enters: ["saved-row-found", "another-jobs-saved-row-not-found"],
        build: (): J1History => ({
          ops: [
            { kind: "hasRow", slot: 0, row: "root" },
            { kind: "start", key: "k0", asRange: false, withMeta: false },
            { kind: "start", key: "k1", asRange: false, withMeta: false },
            { kind: "hasRow", slot: 0, row: "root" },
            { kind: "hasRow", slot: 0, row: "child" },
            { kind: "hasRow", slot: 0, row: "other" },
            { kind: "hasRow", slot: 1, row: "other" },
            { kind: "hasRow", slot: 1, row: "absent" },
            { kind: "commit", slot: 0, genDelta: 0, popTop: true, badPopId: false, pushRow: false, block: false, deleted: 0 },
            { kind: "hasRow", slot: 0, row: "child" },
          ],
        }),
      },
      {
        name: "two-jobs-each-load-only-their-own-frames",
        enters: ["load-beside-a-later-jobs-frames"],
        build: (): J1History => ({
          ops: [
            { kind: "start", key: "k0", asRange: false, withMeta: false },
            { kind: "start", key: "k1", asRange: true, withMeta: false },
            { kind: "load", slot: 0, genDelta: 0, maxFrames: 4 },
            { kind: "load", slot: 1, genDelta: 0, maxFrames: 4 },
            // Exactly as many frames as asked for: nothing more below.
            { kind: "load", slot: 0, genDelta: 0, maxFrames: 2 },
          ],
        }),
      },
      {
        name: "sweeps-with-int64-bounds-join-and-are-told-apart-from-floats",
        enters: [
          "dedup-joined",
          "join-with-an-int64-bound",
          "join-queues-a-different-range",
          "join-skips-a-range-already-queued",
        ],
        build: (): J1History => ({
          ops: [
            { kind: "start", key: "k0", asRange: true, withMeta: false, int64Bound: true },
            { kind: "start", key: "k0", asRange: true, withMeta: false, int64Bound: true },
            { kind: "start", key: "k0", asRange: true, withMeta: false },
            { kind: "start", key: "k0", asRange: true, withMeta: false, int64Bound: true, altRange: true },
            { kind: "load", slot: 0, genDelta: 0, maxFrames: 4 },
          ],
        }),
      },
      {
        name: "a-sweep-joins-a-job-that-was-handed-no-frames",
        enters: ["dedup-joined", "join-onto-an-empty-stack"],
        build: (): J1History => ({
          ops: [
            { kind: "start", key: "k0", asRange: true, withMeta: false, noFrames: true },
            { kind: "start", key: "k0", asRange: true, withMeta: false },
            { kind: "load", slot: 0, genDelta: 0, maxFrames: 4 },
          ],
        }),
      },
      {
        name: "a-third-range-is-queued-under-its-own-job-not-an-earlier-one",
        enters: ["dedup-joined", "join-under-a-queue-deeper-than-an-earlier-jobs"],
        build: (): J1History => ({
          ops: [
            { kind: "start", key: "k0", asRange: false, withMeta: false },
            { kind: "start", key: "k1", asRange: true, withMeta: false },
            { kind: "start", key: "k1", asRange: true, withMeta: false, altRange: true },
            { kind: "start", key: "k1", asRange: true, withMeta: false, int64Bound: true },
            { kind: "load", slot: 1, genDelta: 0, maxFrames: 4 },
          ],
        }),
      },
      {
        name: "second-sweep-with-other-bounds-is-queued-on-the-running-job",
        enters: [
          "dedup-joined",
          "join-queues-a-different-range",
          "join-skips-a-range-already-queued",
          "join-keeps-the-callers-counts",
        ],
        build: (): J1History => ({
          ops: [
            { kind: "start", key: "k0", asRange: true, withMeta: false },
            { kind: "start", key: "k0", asRange: true, withMeta: false, altRange: true },
            { kind: "status", slot: 0, unknown: false },
            { kind: "start", key: "k0", asRange: true, withMeta: false, altRange: true, noWork: true },
            { kind: "start", key: "k0", asRange: true, withMeta: false, noWork: true },
            { kind: "load", slot: 0, genDelta: 0, maxFrames: 4 },
            { kind: "status", slot: 0, unknown: false },
          ],
        }),
      },
      {
        name: "transient-failure-then-cancel-clears-error",
        enters: ["transient-error-cleared-on-canceled"],
        build: (): J1History => ({
          ops: [
            { kind: "start", key: "k0", asRange: true, withMeta: false },
            { kind: "onComplete", slot: 0, genDelta: 0, result: "failed" },
            { kind: "cancel", slot: 0, unknown: false },
            { kind: "status", slot: 0, unknown: false },
            { kind: "active", key: "k0" },
            { kind: "retry", slot: 0, unknown: false },
            { kind: "cancel", slot: 0, unknown: true },
            { kind: "retry", slot: 0, unknown: true },
          ],
        }),
      },
      {
        name: "workpool-canceled-marks-failed-and-retry-recovers-and-done-clears-error",
        enters: ["workpool-canceled-marks-failed-then-retried"],
        build: (): J1History => ({
          ops: [
            { kind: "start", key: "k0", asRange: false, withMeta: false },
            { kind: "onComplete", slot: 0, genDelta: 0, result: "canceled" },
            { kind: "status", slot: 0, unknown: false },
            { kind: "retry", slot: 0, unknown: false },
            { kind: "onComplete", slot: 0, genDelta: 0, result: "failed" },
            { kind: "load", slot: 0, genDelta: 0, maxFrames: 1 },
            { kind: "commit", slot: 0, genDelta: 0, popTop: true, badPopId: false, pushRow: false, block: false, deleted: 2 },
            { kind: "commit", slot: 0, genDelta: 0, popTop: true, badPopId: false, pushRow: false, block: false, deleted: 0 },
            { kind: "statusFor", key: "k0" },
          ],
        }),
      },
    ],
  },
  model: modelJ1,
  driver: async (h, observe) => {
    const env = createInMemoryComponentEnv();
    try {
      const slotIds: Array<string | undefined> = [undefined, undefined];
      const slotGens: Array<number> = [0, 0];
      let pushNonce = 0;
      const outputs: any[] = [];
      const hadTransientError = [false, false];
      const hitWorkpoolCanceled = [false, false];

      const snapStatus = (s: any, expectedJobId: string) => ({
        hasJobId: typeof s.jobId === "string" && s.jobId === expectedJobId,
        target: s.target,
        state: s.state,
        deleted: s.deleted,
        nulled: s.nulled,
        steps: s.steps,
        hasBlockedBy: s.blockedBy !== undefined,
        hasError: s.error !== undefined,
        error: s.error ?? null,
        startedAt: s.startedAt,
        finishedAt: s.finishedAt ?? null,
        metadata: s.metadata ?? null,
      });

      const snapEnq = (prevLen: number, expectedJobId: string) => {
        if (env.enqueued.length <= prevLen) return null;
        const e = env.enqueued[env.enqueued.length - 1];
        return {
          gen: e.gen,
          runAfter: e.runAfter,
          fnName: e.fnName,
          ctxGen: e.ctxGen,
          sameJobId: e.jobId === expectedJobId && e.ctxJobId === expectedJobId,
          maxParallelism: e.maxParallelism,
          hasOnComplete: e.hasOnComplete,
        };
      };

      for (const op of h.ops) {
        const prevEnq = env.enqueued.length;
        const prevPatches = env.getJobPatches();
        if (op.kind === "start") {
          const { target, frames: initFrames, counts } = startRequest(op);
          const prevJobCount = env.tables.jobs.length;
          const prevFrameCount = env.tables.frames.length;
          const prevFrames = [...env.tables.frames];
          const jobId = await jobs.startHandler(env.ctx, {
            target,
            dedupKey: op.key,
            stepHandle: "fn:step",
            frames: initFrames,
            counts,
            ...(op.withMeta ? { metadata: { tag: op.key } } : {}),
          });
          const joined = env.tables.jobs.length === prevJobCount;
          const sIdx = op.key === "k0" ? 0 : 1;
          slotIds[sIdx] = jobId;
          const row = env.tables.jobs.find((j) => j._id === jobId);
          slotGens[sIdx] = row?.gen ?? 0;
          if (joined) {
            observe("reach", "dedup-joined");
            const grew = env.tables.frames.length > prevFrameCount;
            if (grew && op.asRange) observe("reach", "join-queues-a-different-range");
            if (!grew && op.asRange) observe("reach", "join-skips-a-range-already-queued");
            if (!op.noWork) observe("reach", "join-keeps-the-callers-counts");
            if (op.asRange && op.int64Bound) observe("reach", "join-with-an-int64-bound");
            const bottomOf = (rows: typeof prevFrames) => Math.min(...rows.map((f) => f.seq));
            const mine = prevFrames.filter((f) => f.jobId === jobId);
            const others = prevFrames.filter((f) => f.jobId !== jobId);
            if (grew && mine.length === 0) observe("reach", "join-onto-an-empty-stack");
            if (!op.asRange && !op.noFrames) {
              observe("reach", "join-leaves-out-a-row-saved-under-a-root");
            }
            if (grew && mine.length > 0 && others.length > 0 && bottomOf(mine) < bottomOf(others)) {
              observe("reach", "join-under-a-queue-deeper-than-an-earlier-jobs");
            }
            const progress = env.tables.progress.find((p) => p.jobId === jobId);
            outputs.push({
              kind: "start",
              joined: true,
              enq: snapEnq(prevEnq, jobId),
              stack: env.tables.frames
                .filter((f) => f.jobId === jobId)
                .sort((a, b) => a.seq - b.seq)
                .map((f) => f.frame),
              deleted: progress?.deleted,
              byTable: progress?.byTable,
              steps: progress?.steps,
            });
          } else {
            outputs.push({
              kind: "start",
              joined: false,
              initNoProgress: row?.noProgress,
              enq: snapEnq(prevEnq, jobId),
            });
          }
          continue;
        }

        if (op.kind === "active") {
          const id = await jobs.activeHandler(env.ctx, { dedupKey: op.key });
          outputs.push({ kind: "active", found: id !== null });
          continue;
        }

        if (op.kind === "hasRow") {
          const rowKey = askedRowKey(op);
          const asked = slotIds[op.slot];
          // A slot that never started a job asks with something that is no job id.
          const prevRowKeyQueries = env.getRowKeyQueries();
          const found = await jobs.hasRowHandler(env.ctx, {
            jobId: asked ?? "not-a-job-id",
            rowKey,
          });
          if (found) observe("reach", "saved-row-found");
          if (!found && env.tables.frames.some((f) => f.rowKey === rowKey)) {
            observe("reach", "another-jobs-saved-row-not-found");
          }
          outputs.push({
            kind: "hasRow",
            found,
            lookedUp: env.getRowKeyQueries() > prevRowKeyQueries,
          });
          continue;
        }

        if (op.kind === "statusFor") {
          const st = await jobs.statusForHandler(env.ctx, { dedupKey: op.key });
          const expectedId = [...env.tables.jobs].reverse().find((j) => j.dedupKey === op.key)?._id ?? "";
          outputs.push({ kind: "statusFor", status: st ? snapStatus(st, expectedId) : null });
          continue;
        }

        const jobId = slotIds[op.slot];
        if (op.kind === "status") {
          const st = await jobs.statusHandler(env.ctx, {
            jobId: op.unknown || !jobId ? "jobs:missing" : jobId,
          });
          outputs.push({ kind: "status", status: st && jobId ? snapStatus(st, jobId) : null });
          continue;
        }

        if (op.kind === "load") {
          if (!jobId) {
            const loaded = await jobs.loadHandler(env.ctx, {
              jobId: "jobs:missing",
              gen: 0,
              maxFrames: op.maxFrames,
            });
            outputs.push({ kind: "load", loaded });
            continue;
          }
          const gen = slotGens[op.slot] + op.genDelta;
          const loaded = await jobs.loadHandler(env.ctx, {
            jobId,
            gen,
            maxFrames: op.maxFrames,
          });
          if (op.genDelta === -1 && loaded === null) observe("reach", "stale-gen-rejected");
          if (loaded && env.tables.frames.some((f) => f.jobId > jobId)) {
            observe("reach", "load-beside-a-later-jobs-frames");
          }
          outputs.push({
            kind: "load",
            loaded: loaded
              ? {
                  batchSize: loaded.batchSize,
                  frames: loaded.frames.map((f) => f.frame),
                  allHaveIds: loaded.frames.every((f) => typeof f.frameId === "string" && f.frameId.startsWith("frames:")),
                  hasMoreBelow: loaded.hasMoreBelow,
                }
              : null,
          });
          continue;
        }

        if (op.kind === "cancel") {
          const prevRow = jobId ? env.tables.jobs.find((j) => j._id === jobId) : undefined;
          const prevState = prevRow?.state ?? null;
          const ret = await jobs.cancelHandler(env.ctx, {
            jobId: op.unknown || !jobId ? "jobs:missing" : jobId,
          });
          const nextRow = jobId ? env.tables.jobs.find((j) => j._id === jobId) : undefined;
          const changed = !op.unknown && prevState !== null && nextRow?.state === "canceled" && prevState !== "canceled";
          if (changed) {
            slotGens[op.slot] = nextRow.gen;
            if (hadTransientError[op.slot] && nextRow.error === undefined) {
              observe("reach", "transient-error-cleared-on-canceled");
            }
          }
          outputs.push({
            kind: "cancel",
            retIsNull: ret === null,
            changed,
            gen: nextRow?.gen ?? null,
            state: nextRow?.state ?? null,
          });
          continue;
        }

        if (op.kind === "retry") {
          try {
            const ret = await jobs.retryHandler(env.ctx, {
              jobId: op.unknown || !jobId ? "jobs:missing" : jobId,
            });
            const row = env.tables.jobs.find((j) => j._id === jobId);
            slotGens[op.slot] = row.gen;
            if (hitWorkpoolCanceled[op.slot]) observe("reach", "workpool-canceled-marks-failed-then-retried");
            outputs.push({
              kind: "retry",
              ok: true,
              retIsNull: ret === null,
              gen: row.gen,
              enq: jobId ? snapEnq(prevEnq, jobId) : null,
            });
          } catch (err: any) {
            const msg = String(err?.message ?? "");
            const errKind = msg.includes("No cascade job")
              ? "missing"
              : msg.includes("can't go from")
                ? "transition"
                : "other";
            outputs.push({ kind: "retry", ok: false, errKind, enq: null });
          }
          continue;
        }

        if (op.kind === "commit") {
          const prevRk = env.getRowKeyQueries();
          if (!jobId) {
            try {
              await jobs.commitHandler(env.ctx, {
                jobId: "jobs:missing",
                gen: 0,
                popped: [],
                pushed: [],
                counts: { deleted: 0, nulled: 0, byTable: {} },
              });
              outputs.push({ kind: "commit", ok: true });
            } catch (err: any) {
              const msg = String(err?.message ?? "");
              outputs.push({
                kind: "commit",
                ok: false,
                errKind: msg.includes("No cascade job") ? "missing" : "other",
              });
            }
            continue;
          }
          const gen = slotGens[op.slot] + op.genDelta;
          const topFrames = env.tables.frames
            .filter((f) => f.jobId === jobId)
            .sort((a, b) => b.seq - a.seq);
          const popped: string[] = [];
          if (op.popTop && topFrames.length > 0) popped.push(topFrames[0]._id);
          if (op.badPopId) popped.push("not-a-frame-id");
          const pushed: Frame[] = op.pushRow
            ? [{ kind: "row", table: "messages", id: `m_${++pushNonce}`, root: false }]
            : [];
          const row = env.tables.jobs.find((j) => j._id === jobId);
          try {
            const state = await jobs.commitHandler(env.ctx, {
              jobId,
              gen,
              popped,
              pushed,
              counts: {
                deleted: op.deleted,
                nulled: 0,
                byTable: op.deleted > 0 ? { messages: op.deleted } : {},
              },
              ...(op.block
                ? {
                    blockedBy: {
                      table: "invoices",
                      id: "inv1",
                      field: "workspaceId",
                      parentTable: "workspaces",
                      parentId: row.dedupKey,
                    },
                  }
                : {}),
            });
            if (state === "blocked" && hadTransientError[op.slot]) {
              const after = env.tables.jobs.find((j) => j._id === jobId);
              if (after?.error === undefined) observe("reach", "transient-error-cleared-on-blocked");
            }
            outputs.push({
              kind: "commit",
              ok: true,
              state,
              jobPatched: env.getJobPatches() > prevPatches,
              checkedRowKey: env.getRowKeyQueries() > prevRk,
            });
          } catch (err: any) {
            if (op.genDelta === -1) observe("reach", "stale-gen-rejected");
            const msg = String(err?.message ?? "");
            outputs.push({
              kind: "commit",
              ok: false,
              errKind: msg.includes("moved on") ? "stale" : "other",
            });
          }
          continue;
        }

        // onComplete
        if (!jobId) {
          const ret = await jobs.onStepCompleteHandler(env.ctx, {
            context: { jobId: "jobs:missing" as any, gen: 0 },
            result: { kind: "success", returnValue: null },
          });
          outputs.push({
            kind: "onComplete",
            retIsNull: ret === null,
            enq: null,
            state: null,
            jobPatched: env.getJobPatches() > prevPatches,
          });
          continue;
        }
        const gen = slotGens[op.slot] + op.genDelta;
        const resultPayload =
          op.result === "success"
            ? { kind: "success" as const, returnValue: null }
            : op.result === "canceled"
              ? { kind: "canceled" as const }
              : { kind: "failed" as const, error: "step-err" };
        const ret = await jobs.onStepCompleteHandler(env.ctx, {
          context: { jobId: jobId as any, gen },
          result: resultPayload,
        });
        const after = env.tables.jobs.find((j) => j._id === jobId);
        if (op.result === "failed" && op.genDelta === 0 && after?.error) {
          hadTransientError[op.slot] = true;
        }
        if (op.result === "canceled" && op.genDelta === 0 && after?.state === "failed") {
          hitWorkpoolCanceled[op.slot] = true;
        }
        outputs.push({
          kind: "onComplete",
          retIsNull: ret === null,
          enq: snapEnq(prevEnq, jobId),
          state: after?.state ?? null,
          jobPatched: env.getJobPatches() > prevPatches,
        });
      }

      observe("j1", outputs);
    } catch (err) {
      observe("j1", { crash: String(err) });
    } finally {
      env.restore();
    }
  },
  check: (_h, observations, expected) => {
    const obs = observations.find((o) => o.checkpoint === "j1")?.value as any;
    if (!obs) return violation("j1", "missing j1 observation", "J1-state-and-gen-fencing");
    if (obs.crash) return violation("j1", `driver threw: ${obs.crash}`, "J1-state-and-gen-fencing");
    return differs("j1", "J1-state-and-gen-fencing", obs, expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-stale-error-on-blocked-job",
      law: "J1-state-and-gen-fencing",
      history: { constructed: "transient-failure-then-blocked-clears-error-and-dedup-joins" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "j1"
            ? {
                ...o,
                value: (o.value as any[]).map((r, i) =>
                  i === 5 ? { ...r, status: { ...r.status, hasError: true, error: "step-err" } } : r,
                ),
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law J2: Adaptive retry, backoff & 3-step no-progress guard
// ---------------------------------------------------------------------------

type J2Step = {
  kind:
    | "fail"
    | "succeed"
    | "retry"
    | "commitNoop"
    | "commitDupRow"
    | "commitFreshRow"
    | "commitDupPushed"
    | "commitRangeFrame"
    | "commitNull";
};

type J2History = { steps: ReadonlyArray<J2Step> };

const j2StepArb: fc.Arbitrary<J2Step> = fc.record({
  kind: fc.constantFrom<J2Step["kind"]>(
    "fail",
    "succeed",
    "retry",
    "commitNoop",
    "commitDupRow",
    "commitFreshRow",
    "commitDupPushed",
    "commitRangeFrame",
    "commitNull",
  ),
});

const j2HistoryArb: fc.Arbitrary<J2History> = fc.record({
  steps: fc.array(j2StepArb, { minLength: 1, maxLength: 14 }),
});

function modelJ2(h: J2History) {
  const now = 1_700_000_000_000;
  let state: State = "running";
  let batchSize = DEFAULT_BATCH_SIZE;
  let failures = 0;
  let noProgress = 0;
  let error: string | null = null;
  let finishedAt: number | null = null;
  let freshSeq = 0;
  let failSeq = 0;
  let lastFreshKey: string | null = null;
  const rowKeys = new Set<string>(["workspaces:root"]);
  const trace: any[] = [];

  for (const s of h.steps) {
    if (s.kind === "retry") {
      if (state === "failed") {
        state = "running";
        batchSize = DEFAULT_BATCH_SIZE;
        failures = 0;
        noProgress = 0;
        error = null;
        finishedAt = null;
        trace.push({ state, batchSize, failures, noProgress, error, finishedAt, enqueued: 1, jobPatched: true });
      } else {
        trace.push({ state, batchSize, failures, noProgress, error, finishedAt, enqueued: 0, jobPatched: false });
      }
      continue;
    }
    if (state !== "running") {
      trace.push({ state, batchSize, failures, noProgress, error, finishedAt, enqueued: 0, jobPatched: false });
      continue;
    }
    if (s.kind === "fail") {
      const errMsg = `boom_${++failSeq}`;
      failures += 1;
      if (failures >= MAX_FAILURES && batchSize <= 1) {
        state = "failed";
        error = errMsg;
        finishedAt = now;
        trace.push({ state, retIsNull: true, batchSize, failures, noProgress, error, finishedAt, enqueued: 0, jobPatched: true });
      } else {
        batchSize = Math.max(1, Math.floor(batchSize / 4));
        error = errMsg;
        trace.push({
          state,
          retIsNull: true,
          batchSize,
          failures,
          noProgress,
          error,
          finishedAt,
          enqueued: 1,
          runAfter: 1000 * 2 ** Math.min(failures - 1, 4),
          jobPatched: true,
        });
      }
      continue;
    }
    if (s.kind === "succeed") {
      const nextBatch = Math.min(DEFAULT_BATCH_SIZE, Math.ceil(batchSize * 1.5));
      const jobPatched = nextBatch !== batchSize || failures !== 0 || error !== null;
      batchSize = nextBatch;
      failures = 0;
      error = null;
      trace.push({
        state,
        retIsNull: true,
        batchSize,
        failures,
        noProgress,
        error,
        finishedAt,
        enqueued: 1,
        runAfter: 0,
        jobPatched,
      });
      continue;
    }
    let madeProgress = false;
    if (s.kind === "commitNull") {
      madeProgress = true;
    } else if (s.kind === "commitRangeFrame") {
      madeProgress = true;
    } else if (s.kind === "commitFreshRow") {
      const key = `messages:fresh_${++freshSeq}`;
      lastFreshKey = key;
      if (!rowKeys.has(key)) madeProgress = true;
      rowKeys.add(key);
    } else if (s.kind === "commitDupPushed") {
      const key = lastFreshKey ?? "workspaces:root";
      if (!rowKeys.has(key)) madeProgress = true;
      rowKeys.add(key);
    } else if (s.kind === "commitDupRow") {
      madeProgress = false;
    } else {
      madeProgress = false;
    }
    // Only a pushed row is looked up among the queued rows; a range never is.
    const rowKeyLookups =
      s.kind === "commitFreshRow" || s.kind === "commitDupPushed" || s.kind === "commitDupRow"
        ? 1
        : 0;
    let jobPatched = false;
    let commitRet: State = "running";
    if (madeProgress) {
      if (noProgress !== 0) {
        noProgress = 0;
        jobPatched = true;
      }
    } else {
      noProgress += 1;
      jobPatched = true;
      if (noProgress >= MAX_NO_PROGRESS) {
        state = "failed";
        commitRet = "failed";
        error = `Cascade job made no progress for ${MAX_NO_PROGRESS} consecutive steps (check for cycles or concurrent inserts)`;
        finishedAt = now;
      }
    }
    trace.push({
      state,
      commitRet,
      batchSize,
      failures,
      noProgress,
      error,
      finishedAt,
      enqueued: 0,
      jobPatched,
      rowKeyLookups,
    });
  }
  return trace;
}

oracleProperty({
  id: "jobs-adaptive-retry-and-no-progress",
  owns: ["src/component/jobsCore.ts"],
  law: {
    statement:
      "For every sequence of step failures, successes, retries, and commits, failures shrink batchSize via max(1, floor(batchSize / 4)) with backoff 1000 * 2 ** min(failures - 1, 4) and only mark failed once failures >= MAX_FAILURES and batchSize <= 1, successes grow batchSize via min(DEFAULT_BATCH_SIZE, ceil(batchSize * 1.5)) and clear failures/error without patching steady-state jobs, retry resets batchSize/failures/noProgress/error/finishedAt, and 3 consecutive no-progress commits (ignoring duplicate rowKey pushes) mark the job failed.",
    authority: "DESIGN.md, sections \"One step\" and \"Hard cases\"",
    limits: "Single job starting at DEFAULT_BATCH_SIZE (256).",
  },
  histories: {
    arbitrary: j2HistoryArb,
    states: [
      "shrink-to-failed",
      "batch1-under-max-failures-keeps-retrying",
      "grow-after-shrink",
      "no-progress-failed-on-dup-cycle",
      "fresh-or-range-resets-no-progress",
    ],
    runs: 80,
    fixedSeeds: [802],
    constructed: [
      {
        name: "five-failures-shrink-256-to-1-then-fail-then-retry-resets",
        enters: ["shrink-to-failed"],
        build: (): J2History => ({
          steps: [
            { kind: "fail" },
            { kind: "fail" },
            { kind: "fail" },
            { kind: "fail" },
            { kind: "fail" },
            { kind: "retry" },
            { kind: "succeed" },
            { kind: "succeed" },
          ],
        }),
      },
      {
        name: "batch1-with-fewer-than-max-failures-keeps-retrying",
        enters: ["batch1-under-max-failures-keeps-retrying", "grow-after-shrink"],
        build: (): J2History => ({
          steps: [
            { kind: "fail" },
            { kind: "fail" },
            { kind: "fail" },
            { kind: "fail" },
            { kind: "succeed" },
            { kind: "fail" },
            { kind: "fail" },
            { kind: "succeed" },
            { kind: "succeed" },
          ],
        }),
      },
      {
        name: "dup-row-cycle-fails-after-3-steps-then-retry-resets-no-progress",
        enters: ["no-progress-failed-on-dup-cycle", "fresh-or-range-resets-no-progress"],
        build: (): J2History => ({
          steps: [
            { kind: "commitNoop" },
            { kind: "commitFreshRow" },
            { kind: "commitDupPushed" },
            { kind: "commitRangeFrame" },
            { kind: "commitDupRow" },
            { kind: "commitNull" },
            { kind: "commitNoop" },
            { kind: "commitDupPushed" },
            { kind: "commitDupRow" },
            { kind: "retry" },
            { kind: "commitNoop" },
          ],
        }),
      },
    ],
  },
  model: modelJ2,
  driver: async (h, observe) => {
    const env = createInMemoryComponentEnv();
    try {
      const jobId = await jobs.startHandler(env.ctx, {
        target: { kind: "row", table: "workspaces", id: "root" },
        dedupKey: "row:root",
        stepHandle: "fn:step",
        frames: [{ kind: "row", table: "workspaces", id: "root", root: true }],
        counts: { deleted: 1, nulled: 0, byTable: { workspaces: 1 } },
      });

      let freshSeq = 0;
      let failSeq = 0;
      let lastFreshId: string | null = null;
      let hadShrink = false;
      const trace: any[] = [];

      for (const s of h.steps) {
        const prevEnq = env.enqueued.length;
        const prevPatches = env.getJobPatches();
        const before = { ...env.tables.jobs.find((j) => j._id === jobId) };

        if (s.kind === "retry") {
          try {
            await jobs.retryHandler(env.ctx, { jobId });
          } catch {
            // invalid state retry stays no-op
          }
          const after = env.tables.jobs.find((j) => j._id === jobId);
          trace.push({
            state: after.state,
            batchSize: after.batchSize,
            failures: after.failures,
            noProgress: after.noProgress ?? 0,
            error: after.error ?? null,
            finishedAt: after.finishedAt ?? null,
            enqueued: env.enqueued.length - prevEnq,
            jobPatched: env.getJobPatches() > prevPatches,
          });
          continue;
        }

        if (before.state !== "running") {
          trace.push({
            state: before.state,
            batchSize: before.batchSize,
            failures: before.failures,
            noProgress: before.noProgress ?? 0,
            error: before.error ?? null,
            finishedAt: before.finishedAt ?? null,
            enqueued: 0,
            jobPatched: false,
          });
          continue;
        }
        if (s.kind === "fail" || s.kind === "succeed") {
          const ret = await jobs.onStepCompleteHandler(env.ctx, {
            context: { jobId: jobId as any, gen: before.gen },
            result:
              s.kind === "fail"
                ? { kind: "failed", error: `boom_${++failSeq}` }
                : { kind: "success", returnValue: null },
          });
          const after = env.tables.jobs.find((j) => j._id === jobId);
          const enqCount = env.enqueued.length - prevEnq;
          if (s.kind === "fail" && after.batchSize < before.batchSize) hadShrink = true;
          if (s.kind === "fail" && after.state === "failed") observe("reach", "shrink-to-failed");
          if (
            s.kind === "fail" &&
            before.batchSize <= 1 &&
            after.failures < MAX_FAILURES &&
            after.state === "running"
          ) {
            observe("reach", "batch1-under-max-failures-keeps-retrying");
          }
          if (s.kind === "succeed" && hadShrink && after.batchSize > before.batchSize) {
            observe("reach", "grow-after-shrink");
          }
          const entry: any = {
            state: after.state,
            retIsNull: ret === null,
            batchSize: after.batchSize,
            failures: after.failures,
            noProgress: after.noProgress ?? 0,
            error: after.error ?? null,
            finishedAt: after.finishedAt ?? null,
            enqueued: enqCount,
            jobPatched: env.getJobPatches() > prevPatches,
          };
          if (enqCount === 1) entry.runAfter = env.enqueued[env.enqueued.length - 1].runAfter;
          trace.push(entry);
          continue;
        }

        const pushed: Frame[] =
          s.kind === "commitFreshRow"
            ? (() => {
                const id = `fresh_${++freshSeq}`;
                lastFreshId = id;
                return [{ kind: "row" as const, table: "messages", id, root: false }];
              })()
            : s.kind === "commitDupPushed"
              ? lastFreshId
                ? [{ kind: "row" as const, table: "messages", id: lastFreshId, root: false }]
                : [{ kind: "row" as const, table: "workspaces", id: "root", root: false }]
              : s.kind === "commitDupRow"
                ? [{ kind: "row" as const, table: "workspaces", id: "root", root: false }]
                : s.kind === "commitRangeFrame"
                  ? [{ kind: "range" as const, table: "events", index: "by_ts", ops: [] }]
                  : [];
        const nulled = s.kind === "commitNull" ? 1 : 0;
        const prevRowKeyQueries = env.getRowKeyQueries();
        const commitRet = await jobs.commitHandler(env.ctx, {
          jobId,
          gen: before.gen,
          popped: [],
          pushed,
          counts: { deleted: 0, nulled, byTable: {} },
        });
        const after = env.tables.jobs.find((j) => j._id === jobId);
        if ((before.noProgress ?? 0) > 0 && (after.noProgress ?? 0) === 0) {
          observe("reach", "fresh-or-range-resets-no-progress");
        }
        if (after.state === "failed" && (s.kind === "commitDupRow" || s.kind === "commitDupPushed")) {
          observe("reach", "no-progress-failed-on-dup-cycle");
        }
        trace.push({
          state: after.state,
          commitRet,
          batchSize: after.batchSize,
          failures: after.failures,
          noProgress: after.noProgress ?? 0,
          error: after.error ?? null,
          finishedAt: after.finishedAt ?? null,
          enqueued: 0,
          jobPatched: env.getJobPatches() > prevPatches,
          rowKeyLookups: env.getRowKeyQueries() - prevRowKeyQueries,
        });
      }

      observe("j2", trace);
    } catch (err) {
      observe("j2", { crash: String(err) });
    } finally {
      env.restore();
    }
  },
  check: (_h, observations, expected) => {
    const obs = observations.find((o) => o.checkpoint === "j2")?.value as any;
    if (!obs) return violation("j2", "missing j2 observation", "J2-adaptive-retry-and-no-progress");
    if (obs.crash) return violation("j2", `driver threw: ${obs.crash}`, "J2-adaptive-retry-and-no-progress");
    return differs("j2", "J2-adaptive-retry-and-no-progress", obs, expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-giving-up-before-batchSize-1",
      law: "J2-adaptive-retry-and-no-progress",
      history: { constructed: "five-failures-shrink-256-to-1-then-fail-then-retry-resets" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "j2"
            ? {
                ...o,
                value: (o.value as any[]).map((r, i) =>
                  i === 3 ? { ...r, state: "failed", enqueued: 0 } : r,
                ),
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law J3: Progress accumulation, list/listPage filtering & retention cleanup
// ---------------------------------------------------------------------------

type J3JobSpec = {
  table: "workspaces" | "folders";
  finalState: "running" | "done" | "canceled" | "blocked";
  extraFrames: 0 | 1 | 2;
  extraDeleted: 0 | 3;
  extraNulled: 0 | 2;
  ageMs: number;
};

type J3History = {
  jobs: ReadonlyArray<J3JobSpec>;
  extraOldDoneBatch: 0 | 51;
  filterTable: "none" | "workspaces" | "folders";
  filterState: "none" | "running" | "done" | "canceled" | "blocked";
  listLimit: -1 | 0 | 2 | 500;
  pageSize: 0 | 1 | 2;
  cleanupOlderThanMs: number;
  cleanupMaxDeletes: number;
  useScheduledCleanup: boolean;
  passScheduledOlderThan: boolean;
};

const j3JobSpecArb: fc.Arbitrary<J3JobSpec> = fc.record({
  table: fc.constantFrom<"workspaces" | "folders">("workspaces", "folders"),
  finalState: fc.constantFrom<"running" | "done" | "canceled" | "blocked">(
    "running",
    "done",
    "canceled",
    "blocked",
  ),
  extraFrames: fc.constantFrom<0 | 1 | 2>(0, 1, 2),
  extraDeleted: fc.constantFrom<0 | 3>(0, 3),
  extraNulled: fc.constantFrom<0 | 2>(0, 2),
  ageMs: fc.constantFrom(100, 10_000, DEFAULT_RETENTION_MS + 5_000),
});

const j3HistoryArb: fc.Arbitrary<J3History> = fc.record({
  jobs: fc.array(j3JobSpecArb, { minLength: 1, maxLength: 5 }),
  extraOldDoneBatch: fc.constantFrom<0 | 51>(0, 51),
  filterTable: fc.constantFrom<"none" | "workspaces" | "folders">("none", "workspaces", "folders"),
  filterState: fc.constantFrom<"none" | "running" | "done" | "canceled" | "blocked">(
    "none",
    "running",
    "done",
    "canceled",
    "blocked",
  ),
  listLimit: fc.constantFrom<-1 | 0 | 2 | 500>(-1, 0, 2, 500),
  pageSize: fc.constantFrom<0 | 1 | 2>(0, 1, 2),
  cleanupOlderThanMs: fc.constantFrom(5_000, DEFAULT_RETENTION_MS),
  cleanupMaxDeletes: fc.constantFrom(-3, 0, 1, 2, 2.5, 4, 256, 5000),
  useScheduledCleanup: fc.boolean(),
  passScheduledOlderThan: fc.boolean(),
});

function expandJ3Specs(h: J3History): J3JobSpec[] {
  const out = [...h.jobs];
  for (let i = 0; i < h.extraOldDoneBatch; i++) {
    out.push({
      table: "workspaces",
      finalState: "done",
      extraFrames: 0,
      extraDeleted: 0,
      extraNulled: 0,
      ageMs: DEFAULT_RETENTION_MS + 5_000,
    });
  }
  return out;
}

function modelJ3(h: J3History) {
  const specs = expandJ3Specs(h);
  const baseNow = 1_700_000_000_000;
  const maxAge = Math.max(...specs.map((j) => j.ageMs), 0);
  const cleanupNow = baseNow + maxAge + 1_000;

  type MJob = {
    idx: number;
    table: string;
    state: State;
    deleted: number;
    nulled: number;
    byTable: Record<string, number>;
    steps: number;
    frameCount: number;
    finishedAt?: number;
    createdOrder: number;
  };

  const list: MJob[] = specs.map((spec, idx) => {
    const finishedAt =
      spec.finalState === "done" || spec.finalState === "canceled"
        ? cleanupNow - spec.ageMs
        : undefined;
    const byTable: Record<string, number> = { [spec.table]: 1 };
    let steps = 1;
    let deleted = 1;
    let nulled = 0;
    let frameCount = 1 + spec.extraFrames;

    if (spec.finalState === "done") {
      deleted += spec.extraDeleted;
      nulled += spec.extraNulled;
      if (spec.extraDeleted > 0) byTable.items = (byTable.items ?? 0) + spec.extraDeleted;
      steps += 1;
      frameCount = 0;
    } else if (spec.finalState === "blocked") {
      deleted += spec.extraDeleted;
      nulled += spec.extraNulled;
      if (spec.extraDeleted > 0) byTable.items = (byTable.items ?? 0) + spec.extraDeleted;
      steps += 1;
    }
    return {
      idx,
      table: spec.table,
      state: spec.finalState,
      deleted,
      nulled,
      byTable,
      steps,
      frameCount,
      finishedAt,
      createdOrder: idx,
    };
  });

  const matching = list.filter(
    (j) =>
      (h.filterTable === "none" || j.table === h.filterTable) &&
      (h.filterState === "none" || j.state === h.filterState),
  );
  // Newest first means latest started first, whatever the filter.
  const sorted = [...matching].sort((a, b) => b.createdOrder - a.createdOrder);

  const clampedLimit = Math.min(Math.max(0, Math.floor(h.listLimit)), 200);
  const expectedList = sorted.slice(0, clampedLimit).map((j) => ({
    table: j.table,
    state: j.state,
    deleted: j.deleted,
    nulled: j.nulled,
    byTable: j.byTable,
    steps: j.steps,
  }));
  const expectedAllPaged = sorted.map((j) => ({
    table: j.table,
    state: j.state,
    deleted: j.deleted,
    nulled: j.nulled,
    byTable: j.byTable,
    steps: j.steps,
  }));

  const olderThan = h.useScheduledCleanup
    ? h.passScheduledOlderThan
      ? h.cleanupOlderThanMs
      : DEFAULT_RETENTION_MS
    : h.cleanupOlderThanMs;
  // A batch deletes at least one row and at most 1000, whatever was asked for.
  const maxDel = h.useScheduledCleanup
    ? 256
    : Math.min(Math.max(1, Math.floor(h.cleanupMaxDeletes)), 1000);
  const cutoff = cleanupNow - olderThan;

  let deletedJobs = 0;
  let deletedRows = 0;
  let hasMore = false;
  const remaining = new Set(list.map((j) => j.idx));

  for (const st of ["done", "canceled"] as const) {
    if (deletedRows >= maxDel) {
      hasMore = true;
      break;
    }
    const eligible = list
      .filter((j) => j.state === st && j.finishedAt !== undefined && j.finishedAt < cutoff)
      .sort((a, b) => cmpVal(a.finishedAt, b.finishedAt) || a.createdOrder - b.createdOrder)
      .slice(0, 50);
    if (eligible.length === 50) hasMore = true;
    for (const j of eligible) {
      if (deletedRows >= maxDel) {
        hasMore = true;
        break;
      }
      const frameLimit = Math.max(1, maxDel - deletedRows);
      const framesDel = Math.min(j.frameCount, frameLimit);
      deletedRows += framesDel;
      if (j.frameCount > frameLimit) {
        hasMore = true;
        break;
      }
      deletedRows += 2; // progress + job
      deletedJobs += 1;
      remaining.delete(j.idx);
    }
  }

  return {
    expectedList,
    expectedAllPaged,
    cleanup: { deletedJobs, deletedRows, hasMore },
    remainingCount: remaining.size,
    activeAndNewerPreserved: list
      .filter((j) => !((j.state === "done" || j.state === "canceled") && j.finishedAt !== undefined && j.finishedAt < cutoff))
      .every((j) => remaining.has(j.idx)),
    scheduled:
      h.useScheduledCleanup && hasMore
        ? [{ delayMs: 0, olderThanMs: h.passScheduledOlderThan ? h.cleanupOlderThanMs : undefined }]
        : [],
    scheduledRetNull: h.useScheduledCleanup ? true : null,
  };
}

oracleProperty({
  id: "jobs-progress-list-cleanup",
  owns: ["src/component/jobsCore.ts"],
  law: {
    statement:
      "For every set of jobs across tables and states, commit accumulates deleted/nulled/byTable/steps monotonically, list and listPage filter accurately by table and state with clamped limits and return the latest started job first whatever the filter, and cleanup/cleanupScheduled remove only finished (done/canceled) jobs older than olderThanMs (plus their frames and progress) while preserving active and newer jobs, deleting between 1 and 1000 rows a batch whatever maxDeletes asks for.",
    authority:
      "DESIGN.md, section \"Decided while building\" (no-progress guard and cleanup cron); Decision by Mike Cann (GitHub mikecann), 2026-12-10: fix every real finding of the Agatha report, here findings 34 (list by state alone is newest first, as documented) and 35 (cleanup with maxDeletes below 1 must still make progress)",
    limits: "Scheduled cleanup uses default batch size 256.",
  },
  histories: {
    arbitrary: j3HistoryArb,
    states: [
      "list-table-and-state",
      "list-table-only",
      "list-state-only",
      "list-state-only-latest-started-first",
      "list-all-and-zero-limit",
      "cleanup-prunes-old-keeps-active-and-new",
      "cleanup-partial-reschedules",
      "cleanup-asked-for-no-rows-still-prunes",
      "cleanup-batch-equal-to-a-jobs-frames",
    ],
    runs: 40,
    fixedSeeds: [803],
    constructed: [
      {
        name: "mixed-states-filtered-and-cleaned",
        enters: ["list-table-and-state", "cleanup-prunes-old-keeps-active-and-new"],
        build: (): J3History => ({
          jobs: [
            { table: "workspaces", finalState: "done", extraFrames: 1, extraDeleted: 3, extraNulled: 2, ageMs: DEFAULT_RETENTION_MS + 5_000 },
            { table: "folders", finalState: "canceled", extraFrames: 2, extraDeleted: 0, extraNulled: 0, ageMs: DEFAULT_RETENTION_MS + 5_000 },
            { table: "workspaces", finalState: "running", extraFrames: 1, extraDeleted: 0, extraNulled: 0, ageMs: DEFAULT_RETENTION_MS + 5_000 },
            { table: "workspaces", finalState: "done", extraFrames: 0, extraDeleted: 0, extraNulled: 0, ageMs: 100 },
            { table: "folders", finalState: "blocked", extraFrames: 0, extraDeleted: 3, extraNulled: 0, ageMs: DEFAULT_RETENTION_MS + 5_000 },
          ],
          extraOldDoneBatch: 0,
          filterTable: "workspaces",
          filterState: "done",
          listLimit: 2,
          pageSize: 1,
          cleanupOlderThanMs: DEFAULT_RETENTION_MS,
          cleanupMaxDeletes: 256,
          useScheduledCleanup: false,
          passScheduledOlderThan: false,
        }),
      },
      {
        name: "table-only-filter-and-exact-budget-cleanup",
        enters: ["list-table-only", "cleanup-partial-reschedules"],
        build: (): J3History => ({
          jobs: [
            { table: "folders", finalState: "canceled", extraFrames: 0, extraDeleted: 0, extraNulled: 0, ageMs: 10_000 },
            { table: "folders", finalState: "canceled", extraFrames: 0, extraDeleted: 0, extraNulled: 0, ageMs: 10_000 },
          ],
          extraOldDoneBatch: 0,
          filterTable: "folders",
          filterState: "none",
          listLimit: 500,
          pageSize: 2,
          cleanupOlderThanMs: 5_000,
          cleanupMaxDeletes: 2,
          useScheduledCleanup: false,
          passScheduledOlderThan: false,
        }),
      },
      {
        name: "state-only-filter-and-51-done-scheduled-reschedule",
        enters: ["list-state-only", "cleanup-partial-reschedules"],
        build: (): J3History => ({
          jobs: [
            { table: "folders", finalState: "done", extraFrames: 0, extraDeleted: 3, extraNulled: 0, ageMs: DEFAULT_RETENTION_MS + 5_000 },
          ],
          extraOldDoneBatch: 51,
          filterTable: "none",
          filterState: "done",
          listLimit: 2,
          pageSize: 2,
          cleanupOlderThanMs: 5_000,
          cleanupMaxDeletes: 256,
          useScheduledCleanup: true,
          passScheduledOlderThan: true,
        }),
      },
      {
        name: "state-only-list-where-the-first-started-finished-last",
        enters: ["list-state-only", "list-state-only-latest-started-first"],
        build: (): J3History => ({
          jobs: [
            { table: "workspaces", finalState: "done", extraFrames: 0, extraDeleted: 0, extraNulled: 0, ageMs: 100 },
            { table: "folders", finalState: "done", extraFrames: 0, extraDeleted: 3, extraNulled: 0, ageMs: 10_000 },
          ],
          extraOldDoneBatch: 0,
          filterTable: "none",
          filterState: "done",
          listLimit: 500,
          pageSize: 1,
          cleanupOlderThanMs: DEFAULT_RETENTION_MS,
          cleanupMaxDeletes: 256,
          useScheduledCleanup: false,
          passScheduledOlderThan: false,
        }),
      },
      {
        name: "cleanup-batch-of-two-meets-a-job-with-two-frames",
        enters: ["cleanup-batch-equal-to-a-jobs-frames"],
        build: (): J3History => ({
          jobs: [
            { table: "folders", finalState: "canceled", extraFrames: 1, extraDeleted: 0, extraNulled: 0, ageMs: 10_000 },
          ],
          extraOldDoneBatch: 0,
          filterTable: "none",
          filterState: "none",
          listLimit: 500,
          pageSize: 2,
          cleanupOlderThanMs: 5_000,
          cleanupMaxDeletes: 2,
          useScheduledCleanup: false,
          passScheduledOlderThan: false,
        }),
      },
      {
        name: "cleanup-asked-to-delete-zero-rows",
        enters: ["cleanup-asked-for-no-rows-still-prunes", "cleanup-partial-reschedules"],
        build: (): J3History => ({
          jobs: [
            { table: "folders", finalState: "canceled", extraFrames: 0, extraDeleted: 0, extraNulled: 0, ageMs: 10_000 },
            { table: "folders", finalState: "done", extraFrames: 0, extraDeleted: 0, extraNulled: 0, ageMs: 10_000 },
          ],
          extraOldDoneBatch: 0,
          filterTable: "none",
          filterState: "none",
          listLimit: 500,
          pageSize: 2,
          cleanupOlderThanMs: 5_000,
          cleanupMaxDeletes: 0,
          useScheduledCleanup: false,
          passScheduledOlderThan: false,
        }),
      },
      {
        name: "unfiltered-zero-limit-list",
        enters: ["list-all-and-zero-limit"],
        build: (): J3History => ({
          jobs: [
            { table: "workspaces", finalState: "running", extraFrames: 0, extraDeleted: 0, extraNulled: 0, ageMs: 100 },
          ],
          extraOldDoneBatch: 0,
          filterTable: "none",
          filterState: "none",
          listLimit: 0,
          pageSize: 0,
          cleanupOlderThanMs: 5_000,
          cleanupMaxDeletes: 256,
          useScheduledCleanup: false,
          passScheduledOlderThan: false,
        }),
      },
    ],
  },
  model: modelJ3,
  driver: async (h, observe) => {
    const specs = expandJ3Specs(h);
    const baseNow = 1_700_000_000_000;
    const maxAge = Math.max(...specs.map((j) => j.ageMs), 0);
    const cleanupNow = baseNow + maxAge + 1_000;
    const env = createInMemoryComponentEnv(baseNow);
    try {
      const createdIds: string[] = [];
      for (let idx = 0; idx < specs.length; idx++) {
        const spec = specs[idx];
        const frames: Frame[] = [{ kind: "row", table: spec.table, id: `r_${idx}`, root: true }];
        for (let e = 0; e < spec.extraFrames; e++) {
          frames.push({ kind: "row", table: "items", id: `i_${idx}_${e}`, root: false });
        }
        const jobId = await jobs.startHandler(env.ctx, {
          target: { kind: "row", table: spec.table, id: `r_${idx}` },
          dedupKey: `row:r_${idx}`,
          stepHandle: "fn:step",
          frames,
          counts: { deleted: 1, nulled: 0, byTable: { [spec.table]: 1 } },
        });
        createdIds.push(jobId);

        if (spec.finalState === "done") {
          const allFrameIds = env.tables.frames.filter((f) => f.jobId === jobId).map((f) => f._id);
          await jobs.commitHandler(env.ctx, {
            jobId,
            gen: 0,
            popped: allFrameIds,
            pushed: [],
            counts: {
              deleted: spec.extraDeleted,
              nulled: spec.extraNulled,
              byTable: spec.extraDeleted > 0 ? { items: spec.extraDeleted } : {},
            },
          });
          const row = env.tables.jobs.find((j) => j._id === jobId);
          row.finishedAt = cleanupNow - spec.ageMs;
        } else if (spec.finalState === "canceled") {
          await jobs.cancelHandler(env.ctx, { jobId });
          const row = env.tables.jobs.find((j) => j._id === jobId);
          row.finishedAt = cleanupNow - spec.ageMs;
        } else if (spec.finalState === "blocked") {
          await jobs.commitHandler(env.ctx, {
            jobId,
            gen: 0,
            popped: [],
            pushed: [],
            counts: {
              deleted: spec.extraDeleted,
              nulled: spec.extraNulled,
              byTable: spec.extraDeleted > 0 ? { items: spec.extraDeleted } : {},
            },
            blockedBy: {
              table: "locks",
              id: "l1",
              field: "parentId",
              parentTable: spec.table,
              parentId: `r_${idx}`,
            },
          });
        }
      }

      const listArgs: any = { limit: h.listLimit };
      const pageBase: any = { numItems: h.pageSize };
      if (h.filterTable !== "none") {
        listArgs.table = h.filterTable;
        pageBase.table = h.filterTable;
      }
      if (h.filterState !== "none") {
        listArgs.state = h.filterState;
        pageBase.state = h.filterState;
      }

      if (h.filterTable !== "none" && h.filterState !== "none") observe("reach", "list-table-and-state");
      else if (h.filterTable !== "none") observe("reach", "list-table-only");
      else if (h.filterState !== "none") {
        observe("reach", "list-state-only");
        const matching = specs.filter((spec) => spec.finalState === h.filterState);
        const finishedOutOfStartOrder = matching.some((spec, i) =>
          matching.slice(i + 1).some((later) => later.ageMs > spec.ageMs && later.table !== spec.table),
        );
        if (finishedOutOfStartOrder && h.listLimit > 1) {
          observe("reach", "list-state-only-latest-started-first");
        }
      } else if (h.listLimit === 0) observe("reach", "list-all-and-zero-limit");

      const listed = await jobs.listHandler(env.ctx, listArgs);
      const paged: any[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 80; guard++) {
        const res: any = await jobs.listPageHandler(env.ctx, { ...pageBase, cursor });
        paged.push(...res.page);
        if (res.isDone) break;
        cursor = res.continueCursor;
      }

      const norm = (s: any) => ({
        table: s.target.table,
        state: s.state,
        deleted: s.deleted,
        nulled: s.nulled,
        byTable: s.byTable,
        steps: s.steps,
      });

      env.advanceTime(cleanupNow - env.getNow());
      let cleanupRes: { deletedJobs: number; deletedRows: number; hasMore: boolean };
      let scheduledRetNull: boolean | null = null;
      if (h.useScheduledCleanup) {
        const beforeJobs = env.tables.jobs.length;
        const beforeTotal = env.tables.jobs.length + env.tables.frames.length + env.tables.progress.length;
        const ret = await jobs.cleanupScheduledHandler(
          env.ctx,
          h.passScheduledOlderThan ? { olderThanMs: h.cleanupOlderThanMs } : {},
        );
        scheduledRetNull = ret === null;
        const afterTotal = env.tables.jobs.length + env.tables.frames.length + env.tables.progress.length;
        cleanupRes = {
          deletedJobs: beforeJobs - env.tables.jobs.length,
          deletedRows: beforeTotal - afterTotal,
          hasMore: env.scheduled.length > 0,
        };
      } else {
        cleanupRes = await jobs.cleanupHandler(env.ctx, {
          olderThanMs: h.cleanupOlderThanMs,
          maxDeletes: h.cleanupMaxDeletes,
        });
      }

      const olderThan = h.useScheduledCleanup
        ? h.passScheduledOlderThan
          ? h.cleanupOlderThanMs
          : DEFAULT_RETENTION_MS
        : h.cleanupOlderThanMs;
      const cutoff = cleanupNow - olderThan;
      const remainingIds = new Set(env.tables.jobs.map((j) => j._id));
      const activeAndNewerPreserved = specs.every((spec, idx) => {
        const isEligible =
          (spec.finalState === "done" || spec.finalState === "canceled") &&
          cleanupNow - spec.ageMs < cutoff;
        return isEligible ? true : remainingIds.has(createdIds[idx]);
      });

      if (cleanupRes.deletedJobs > 0 && env.tables.jobs.length > 0 && activeAndNewerPreserved) {
        observe("reach", "cleanup-prunes-old-keeps-active-and-new");
      }
      if (cleanupRes.hasMore) observe("reach", "cleanup-partial-reschedules");
      if (!h.useScheduledCleanup && h.cleanupMaxDeletes < 1 && cleanupRes.deletedRows > 0) {
        observe("reach", "cleanup-asked-for-no-rows-still-prunes");
      }
      // The first job cleaned up has exactly as many frames as the batch may delete.
      const firstPruned = specs.find(
        (spec) =>
          (spec.finalState === "done" || spec.finalState === "canceled") &&
          cleanupNow - spec.ageMs < cutoff,
      );
      if (
        !h.useScheduledCleanup &&
        specs.length === 1 &&
        firstPruned?.finalState === "canceled" &&
        1 + firstPruned.extraFrames === Math.floor(h.cleanupMaxDeletes)
      ) {
        observe("reach", "cleanup-batch-equal-to-a-jobs-frames");
      }

      observe("j3", {
        expectedList: listed.map(norm),
        expectedAllPaged: paged.map(norm),
        cleanup: cleanupRes,
        remainingCount: env.tables.jobs.length,
        activeAndNewerPreserved,
        scheduled: env.scheduled,
        scheduledRetNull,
      });
    } catch (err) {
      observe("j3", { crash: String(err) });
    } finally {
      env.restore();
    }
  },
  check: (_h, observations, expected) => {
    const obs = observations.find((o) => o.checkpoint === "j3")?.value as any;
    if (!obs) return violation("j3", "missing j3 observation", "J3-progress-list-cleanup");
    if (obs.crash) return violation("j3", `driver threw: ${obs.crash}`, "J3-progress-list-cleanup");
    return differs("j3", "J3-progress-list-cleanup", obs, expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-pruning-active-job",
      law: "J3-progress-list-cleanup",
      history: { constructed: "mixed-states-filtered-and-cleaned" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "j3"
            ? { ...o, value: { ...(o.value as any), activeAndNewerPreserved: false } }
            : o,
        ),
    },
  ],
});
