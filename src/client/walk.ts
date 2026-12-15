import type { GenericDatabaseWriter } from "convex/server";
import { getDocumentSize } from "convex/values";
import type { BlockedBy, Counts, Frame, RangeOp } from "../component/shared.js";
import type { Plan, Relation } from "./rules.js";

export type StackEntry = { frame: Frame; frameId?: string };

/**
 * What one step may spend. `bytes` is the document data it may read: Convex
 * fails a transaction that reads more than 16 MiB, and no retry fixes that.
 * Convex counts a row every time it is read, and a patch or delete reads its
 * row too, so a row read to be written counts three times: the query, the
 * re-read before the write, and the write.
 */
export type Budget = { writes: number; reads: number; ranges: number; bytes: number };

export type WalkResult = {
  /** What's left of the stack, bottom first. */
  stack: StackEntry[];
  /** Frames loaded from the component that were finished. */
  popped: string[];
  counts: Counts;
  blockedBy?: BlockedBy;
};

/** How many non-leaf children to push at once. */
const FANOUT = 16;

function applyOps(q: any, ops: RangeOp[]) {
  let r = q;
  for (const o of ops) r = r[o.op](o.field, o.value);
  return r;
}

/** Records `q.eq(...).lt(...)` as data, so a range can be replayed in later steps. */
export function recordOps(build: (q: any) => unknown): RangeOp[] {
  const ops: RangeOp[] = [];
  const q: any = {};
  for (const op of ["eq", "gt", "gte", "lt", "lte"] as const) {
    q[op] = (field: string, value: unknown) => {
      ops.push({ op, field, value });
      return q;
    };
  }
  build(q);
  return ops;
}

/**
 * Does one transaction's worth of a delete, within `budget`.
 *
 * The stack holds rows whose children are being cleared. A root row was
 * deleted when it was reached; any other row is deleted once every relation
 * pointing at it reads empty, in the same transaction, so OCC guarantees
 * nothing under it was left behind. There are no cursors: every child handled
 * is deleted or nulled, which takes it out of the index range, so the first
 * rows of a range are always the work that's left.
 *
 * Nothing saved or read earlier is trusted when it's time to write. A row on
 * the stack from an earlier step is dropped, with its queued descendants, unless
 * it still points at the row that condemned it. A row read before another
 * write in this step is read again first, because that write's triggers may
 * have deleted or re-pointed it. A row matched by a range is only checked to
 * still exist: one that a trigger moved out of the range in this same step is
 * deleted anyway.
 */
export async function walk(
  db: GenericDatabaseWriter<any>,
  plan: Plan,
  stack: StackEntry[],
  budget: Budget,
  /**
   * Given when the job has frames saved below the ones in `stack`: whether a
   * row is saved anywhere in the job's stack.
   */
  isQueuedBelow?: (table: string, id: string) => Promise<boolean>,
): Promise<WalkResult> {
  const counts: Counts = { deleted: 0, nulled: 0, byTable: {} };
  const popped: string[] = [];
  let writes = 0;
  let reads = 0;
  let ranges = 0;
  let bytes = 0;
  let netPushed = 0;
  const pushCap = Math.min(FANOUT, budget.writes);
  const left = () => budget.writes - writes;
  // The byte budget only ends a step that has got somewhere, so reading past
  // big rows on a cycle's path can't stall a job.
  const spent = () =>
    writes >= budget.writes ||
    reads >= budget.reads ||
    ranges >= budget.ranges ||
    (bytes >= budget.bytes && (writes > 0 || netPushed > 0 || popped.length > 0));
  const isLeaf = (table: string) => !plan.into.has(table);
  // Rows whose frames this step took off the stack. The job still has those
  // frames saved until the step commits, so it would answer for them.
  const offPath = new Set<string>();
  // A row on the path may sit below the frames this step loaded, so a cycle
  // longer than the loaded window still closes.
  const onPath = async (table: string, id: string) =>
    stack.some((e) => e.frame.kind === "row" && e.frame.id === id) ||
    (isQueuedBelow !== undefined && !offPath.has(id) && (await isQueuedBelow(table, id)));
  const pushFrame = (frame: Frame) => {
    stack.push({ frame });
    netPushed++;
  };
  const drop = (from: number, to: number) => {
    for (const e of stack.splice(from, to - from)) {
      if (e.frame.kind === "row") offPath.add(e.frame.id);
      if (e.frameId) popped.push(e.frameId);
      else netPushed--;
    }
  };
  const popTop = () => drop(stack.length - 1, stack.length);
  /**
   * Reads rows one at a time until `enough` says so, or there are no more.
   * Each row costs `timesRead` times its size.
   */
  const stream = async (
    q: any,
    timesRead: number,
    enough: (docs: any[]) => boolean | Promise<boolean>,
  ) => {
    ranges++;
    const docs: any[] = [];
    for await (const doc of q) {
      docs.push(doc);
      reads++;
      bytes += timesRead * getDocumentSize(doc);
      if (await enough(docs)) break;
    }
    return docs;
  };
  /**
   * Rows to write to, up to `want` of them and no more than the read and byte
   * budgets have room for, so big rows end a step early instead of failing
   * it. Every row returned is written by this step, so none is read by two
   * steps. Each is paid for three times up front: this read, the one in
   * `current`, and the one Convex does to patch or delete it.
   */
  const take = (q: any, want: number) => {
    const limit = Math.min(want, Math.max(1, budget.reads - reads));
    return stream(q, 3, (docs) => docs.length >= limit || bytes >= budget.bytes);
  };
  /**
   * `doc` as it is now, if it still exists and still points at `via`. Rows
   * read before another write in this step are read again: that write's
   * triggers may have deleted or moved them.
   */
  const current = async (table: string, doc: any, readAt: number, via?: Via) => {
    const now = writes === readAt ? doc : await db.get(table as any, doc._id);
    return now && pointsAt(now, via) ? now : null;
  };
  const deleted = async (table: string, id: string) => {
    await db.delete(table as any, id as any);
    writes++;
    counts.deleted++;
    counts.byTable[table] = (counts.byTable[table] ?? 0) + 1;
  };
  const children = (table: string, index: string, field: string, id: string) =>
    db.query(table).withIndex(index, (q: any) => q.eq(field, id));
  const done = (blockedBy?: BlockedBy): WalkResult => ({ stack, popped, counts, blockedBy });

  const restrictRels = (table: string) =>
    (plan.into.get(table) ?? []).filter((r) => r.action === "restrict");
  const hold = async (rel: Relation, table: string, id: string) => {
    ranges++;
    const blockedBy = await findHold(db, rel, table, id, (doc) => {
      bytes += getDocumentSize(doc);
    });
    if (blockedBy) reads++;
    return blockedBy;
  };
  const restricted = async (table: string, id: string) => {
    for (const rel of restrictRels(table)) {
      const blockedBy = await hold(rel, table, id);
      if (blockedBy) return blockedBy;
    }
    return undefined;
  };

  // A saved row is still ours to delete only while it points at the row that
  // condemned it. If the app moved it since the last step, forget it and
  // its queued descendants, stopping at the next independent root. Every
  // saved child is checked whatever the budget says. The bytes still count.
  let end = stack.length;
  for (let i = stack.length - 1; i >= 0; i--) {
    const f = stack[i].frame;
    if (f.kind !== "row" || f.root) {
      end = i;
      continue;
    }
    const doc = await db.get(f.table as any, f.id as any);
    if (doc) bytes += getDocumentSize(doc);
    // A row that is gone stays: an overlapping delete took it, and what was
    // under it is still ours to clear.
    if (!doc || pointsAt(doc, f.via)) continue;
    drop(i, end);
    end = i;
  }

  outer: while (stack.length > 0 && !spent()) {
    const top = stack[stack.length - 1];
    const f = top.frame;

    if (f.kind === "range") {
      // Non-leaf roots are processed one at a time so hitting `restrict` on a
      // later matched row never leaves an earlier root's subtree orphaned.
      const limit = isLeaf(f.table) ? left() : 1;
      const readAt = writes;
      const docs = await take(
        db.query(f.table).withIndex(f.index, (q: any) => applyOps(q, f.ops)),
        limit,
      );
      if (docs.length === 0) {
        popTop();
        continue;
      }
      for (const doc of docs) {
        // Only the restrict checks can run out here: `take` kept to the rest.
        if (
          (writes > 0 || popped.length > 0) &&
          ranges + restrictRels(f.table).length > budget.ranges
        ) {
          break;
        }
        if (!(await current(f.table, doc, readAt))) continue;
        // Each row a range matches is a root: check, delete, then clear below.
        const blockedBy = await restricted(f.table, doc._id);
        if (blockedBy) return done(blockedBy);
        await deleted(f.table, doc._id);
        if (!isLeaf(f.table)) {
          pushFrame({ kind: "row", table: f.table, id: doc._id, root: true });
        }
      }
      continue;
    }

    const writesBeforePass = writes;
    for (const rel of plan.into.get(f.table) ?? []) {
      if (spent()) break outer;
      const via = { field: rel.field, id: f.id };
      if (rel.action === "restrict") {
        const blockedBy = await hold(rel, f.table, f.id);
        if (blockedBy) return done(blockedBy);
        continue;
      }
      if (rel.action === "setNull" || isLeaf(rel.child)) {
        const limit = left();
        const readAt = writes;
        const docs = await take(children(rel.child, rel.index, rel.field, f.id), limit);
        for (const doc of docs) {
          if (!(await current(rel.child, doc, readAt, via))) continue;
          if (rel.action === "setNull") {
            await db.patch(rel.child as any, doc._id, {
              [rel.field]: rel.clear === "null" ? null : undefined,
            } as any);
            writes++;
            counts.nulled++;
          } else {
            await deleted(rel.child, doc._id);
          }
        }
        continue;
      }
      // A cascade into a table that has children of its own: push one child at
      // a time so `stack` stays a strict ancestor path (never confusing a waiting
      // sibling for a cycle) and net frame pushes never exceed `min(FANOUT, budget.writes)`.
      // Rows already on the path (a cycle) count as cleared: read past them,
      // whatever the byte budget, to the first row that isn't.
      let next: any;
      await stream(children(rel.child, rel.index, rel.field, f.id), 1, async (docs) => {
        const doc = docs[docs.length - 1];
        // A deleted root breaks the cycle. Its children are still ours even
        // if an earlier frame also found them through a different reference.
        if (!f.root && await onPath(rel.child, doc._id)) return false;
        next = doc;
        return true;
      });
      if (next) {
        if (netPushed >= pushCap) break outer;
        pushFrame({ kind: "row", table: rel.child, id: next._id, root: false, via });
        continue outer;
      }
    }

    // A trigger can refill this relation or an earlier one. Give later
    // relations a turn, then require a pass without writes before leaving.
    if (writes !== writesBeforePass) continue;

    if (!f.root) {
      const doc = await db.get(f.table as any, f.id as any);
      reads++;
      const mine = doc && pointsAt(doc, f.via);
      // The delete reads the row once more.
      if (doc) bytes += (mine ? 2 : 1) * getDocumentSize(doc);
      if (mine) {
        await deleted(f.table, f.id);
        // Its delete trigger can create children. This cleanup now belongs
        // to a deleted root, even if an ancestor moves or another job joins.
        popTop();
        pushFrame({ kind: "row", table: f.table, id: f.id, root: true });
        continue;
      }
    }
    popTop();
  }
  return done();
}

type Via = { field: string; id: string };

/** Whether `doc` still references the row that condemned it. Frames saved without `via` predate the check. */
function pointsAt(doc: any, via?: Via) {
  return !via || doc[via.field] === via.id;
}

/**
 * The row that `rel`, a restrict relation into `table`, holds against
 * deleting `id`. A row's reference to itself is no blocker: it goes with it.
 */
async function findHold(
  db: GenericDatabaseWriter<any>,
  rel: Relation,
  table: string,
  id: string,
  onRead: (doc: any) => void,
): Promise<BlockedBy | undefined> {
  const hits = await db
    .query(rel.child)
    .withIndex(rel.index, (q: any) => q.eq(rel.field, id))
    .take(2);
  hits.forEach(onRead);
  const hit = hits.find((h) => h._id !== id);
  return hit && { table: rel.child, id: hit._id, field: rel.field, parentTable: table, parentId: id };
}

/** Checks restrict relations on a row about to be deleted as a root. */
export async function rootBlocker(
  db: GenericDatabaseWriter<any>,
  plan: Plan,
  table: string,
  id: string,
): Promise<BlockedBy | undefined> {
  for (const rel of plan.into.get(table) ?? []) {
    if (rel.action !== "restrict") continue;
    const blockedBy = await findHold(db, rel, table, id, () => {});
    if (blockedBy) return blockedBy;
  }
  return undefined;
}
