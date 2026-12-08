import type { GenericDatabaseWriter } from "convex/server";
import type { BlockedBy, Counts, Frame, RangeOp } from "../component/shared.js";
import type { Plan } from "./rules.js";

export type StackEntry = { frame: Frame; frameId?: string };

export type Budget = { writes: number; reads: number; ranges: number };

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

export function applyOps(q: any, ops: RangeOp[]) {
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
 */
export async function walk(
  db: GenericDatabaseWriter<any>,
  plan: Plan,
  stack: StackEntry[],
  budget: Budget,
  _opts?: { hasMoreBelow: boolean },
): Promise<WalkResult> {
  const counts: Counts = { deleted: 0, nulled: 0, byTable: {} };
  const popped: string[] = [];
  let writes = 0;
  let reads = 0;
  let ranges = 0;
  let netPushed = 0;
  const pushCap = Math.min(FANOUT, budget.writes);
  const left = () => budget.writes - writes;
  const spent = () =>
    writes >= budget.writes || reads >= budget.reads || ranges >= budget.ranges;
  const isLeaf = (table: string) => !plan.into.has(table);
  const onPath = (id: string) =>
    stack.some((e) => e.frame.kind === "row" && e.frame.id === id);
  const pushFrame = (frame: Frame) => {
    stack.push({ frame });
    netPushed++;
  };
  const popTop = (top: StackEntry) => {
    stack.pop();
    if (top.frameId) popped.push(top.frameId);
    else netPushed--;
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

  const restricted = async (table: string, id: string) => {
    for (const rel of restrictRels(table)) {
      ranges++;
      const hit = await children(rel.child, rel.index, rel.field, id).first();
      if (hit) {
        reads++;
        return { table: rel.child, id: hit._id, field: rel.field, parentTable: table, parentId: id };
      }
    }
    return undefined;
  };

  outer: while (stack.length > 0 && !spent()) {
    const top = stack[stack.length - 1];
    const f = top.frame;

    if (f.kind === "range") {
      // Non-leaf roots are processed one at a time so hitting `restrict` on a
      // later matched row never leaves an earlier root's subtree orphaned.
      const limit = isLeaf(f.table) ? left() : 1;
      ranges++;
      const docs = await db
        .query(f.table)
        .withIndex(f.index, (q: any) => applyOps(q, f.ops))
        .take(limit);
      reads += docs.length;
      if (docs.length === 0) {
        popTop(top);
        continue;
      }
      for (const doc of docs) {
        if (
          (writes > 0 || popped.length > 0) &&
          (spent() || ranges + restrictRels(f.table).length > budget.ranges)
        ) {
          break;
        }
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

    for (const rel of plan.into.get(f.table) ?? []) {
      if (spent()) break outer;
      if (rel.action === "restrict") {
        ranges++;
        const hit = await children(rel.child, rel.index, rel.field, f.id).first();
        if (hit) {
          reads++;
          return done({
            table: rel.child,
            id: hit._id,
            field: rel.field,
            parentTable: f.table,
            parentId: f.id,
          });
        }
        continue;
      }
      if (rel.action === "setNull" || isLeaf(rel.child)) {
        const limit = left();
        ranges++;
        const docs = await children(rel.child, rel.index, rel.field, f.id).take(limit);
        reads += docs.length;
        for (const doc of docs) {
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
        if (docs.length === limit) continue outer; // there may be more
        continue;
      }
      // A cascade into a table that has children of its own: push one child at
      // a time so `stack` stays a strict ancestor path (never confusing a waiting
      // sibling for a cycle) and net frame pushes never exceed `min(FANOUT, budget.writes)`.
      const skip = stack.filter((e) => e.frame.kind === "row" && e.frame.table === rel.child).length;
      ranges++;
      const docs = await children(rel.child, rel.index, rel.field, f.id).take(1 + skip);
      reads += docs.length;
      const next = docs.find((d) => !onPath(d._id));
      if (next) {
        if (netPushed >= pushCap) break outer;
        pushFrame({ kind: "row", table: rel.child, id: next._id, root: false });
        continue outer;
      }
    }

    // Every relation pointing at this row reads empty.
    if (!f.root) {
      const doc = await db.get(f.table as any, f.id as any);
      reads++;
      if (doc) await deleted(f.table, f.id);
    }
    popTop(top);
  }
  return done();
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
    const hit = await db
      .query(rel.child)
      .withIndex(rel.index, (q: any) => q.eq(rel.field, id))
      .first();
    if (hit) {
      return { table: rel.child, id: hit._id, field: rel.field, parentTable: table, parentId: id };
    }
  }
  return undefined;
}
