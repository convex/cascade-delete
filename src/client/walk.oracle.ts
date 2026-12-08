/**
 * This oracle owns the cascading-delete walker's core promises—exact reachability
 * cleanup, budget invariance, post-order deletion below the root, restrict blocking
 * (including range deletes), and per-step write and frame-push bounds—checked on
 * the database state, operation log, and step results across resumed steps. It owns
 * `src/client/walk.ts`.
 *
 * ```ts
 * await cascade.delete(ctx, "workspaces", wsId)
 * // → deletes root + every cascade-reachable doc; clears setNull; preserves noAction
 * // → identical final DB state at budget.writes = 1 as at unlimited budget
 * // → below root, no surviving doc ever points at a deleted non-root parent (outside a cycle)
 * // → stops on restrict (unchanged on root; blocked + retryable below root)
 * // → per step: writes <= budget.writes and pushed frames <= min(16, budget.writes)
 *
 * await cascade.deleteRange(ctx, "folders", "by_tag", (q) => q.lt("tag", 5))
 * // → finishes each non-leaf root's subtree before moving on to the next matched root
 * ```
 *
 * Why does a sibling frame break post-order? When a parent table pushes two rows of
 * the same child table onto the stack together (`[ws, child, parent]` where
 * `child.parentId = parent`), checking whether `child` is anywhere on the stack
 * confuses a waiting sibling for an ancestor cycle and deletes `parent` before
 * `child`. Likewise, adding `skip` to `.take(min(16, left()) + skip)` without
 * slicing the fresh results back down lets a deep chain push dozens of frames even
 * when `budget.writes` has shrunk to `1`.
 *
 * Three moving parts govern every delete: the **cascade graph** (which rows are
 * reachable via `cascade` edges and which fields are cleared by `setNull` or left
 * untouched by `noAction`), the **budgeted stack** (bounded writes, reads, ranges,
 * and a 16-frame fanout per step), and **post-order isolation** (a non-root row is
 * deleted only once every non-cyclic relation pointing at it reads empty, and a
 * non-leaf range sweep clears one root before touching the next).
 *
 * For every graph without `restrict` blockers, running the walker to completion
 * deletes the exact cascade-reachable set, clears every `setNull` field pointing
 * into that set (`undefined` for optional, `null` for nullable union), preserves
 * `noAction` and unreachable rows, and never throws (README.md:3-5, 52-53;
 * DESIGN.md:143-148). For every positive budget down to `writes = 1`, splitting
 * across resumed steps reaches the same final database state and deleted count as
 * an unlimited single pass (README.md:5-8; DESIGN.md:128-148). For every non-root
 * document deleted along the way, no surviving document still points at it via a
 * `cascade`, `setNull`, or `restrict` relation at the moment of deletion unless
 * both lie on a cycle (DESIGN.md:194, 199-201; README.md:74). For every `restrict`
 * blocker, a root blocker prevents all writes; when `walk` pauses on a nested
 * blocker, removing that blocker and resuming the saved stack finishes the delete
 * (inline step-1 rollback vs background job creation is owned by `runStep` in
 * `src/client/index.ts`); and a non-leaf `deleteRange` does not leave an earlier
 * matched root's children orphaned when a later matched root blocks
 * (Decision by Mike Cann, GitHub mikecann, 2026-12-08: process one non-leaf
 * root at a time in `deleteRange`). For every step with write budget `W >= 1`
 * and range budget `R >= 1 + directRestrictRelations` (matching `budgetFor`),
 * `walk` performs at most `W` writes, pushes at most `min(16, W)` frames, and
 * stays within `R` range queries across every step (DESIGN.md:128-141, 253-261).
 *
 * The model computes reachability and cycle membership directly on the input graph
 * without importing production code. Histories generate multi-table graphs with
 * self-references, sibling parent/child links, diamonds, `setNull` unions/optionals,
 * `noAction` references, root/nested `restrict` locks, range bounds, and tight
 * budgets. The driver executes the real `walk`, `rootBlocker`, and `recordOps`
 * against an in-memory Convex-compatible database and records the operation order,
 * per-step write/push counts, blocked state, and final snapshot.
 *
 * Limits: pure cycles deeper than the 64-frame window (`MAX_FRAMES`) with no
 * shortcut from the root that span multiple steps are outside this oracle's domain
 * and fail cleanly via the component's no-progress guard (Decision by Mike Cann,
 * GitHub mikecann, 2026-12-08).
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { resolvePlan, type Plan } from "./rules.js";
import { recordOps, rootBlocker, walk, type Budget, type StackEntry } from "./walk.js";
import type { Frame, RangeOp } from "../component/shared.js";

// ---------------------------------------------------------------------------
// Schema used by the driver (exercises cascade, setNull optional + union-null,
// noAction, self-referencing cascade/setNull, direct & nested restrict, ranges).
// ---------------------------------------------------------------------------

const oracleSchema = defineSchema({
  workspaces: defineTable({ name: v.string() }),
  members: defineTable({
    workspaceId: v.id("workspaces"),
    managerId: v.union(v.id("members"), v.null()),
  })
    .index("by_workspaceId", ["workspaceId"])
    .index("by_managerId", ["managerId"]),
  folders: defineTable({
    workspaceId: v.id("workspaces"),
    parentId: v.union(v.id("folders"), v.null()),
    tag: v.number(),
  })
    .index("by_workspaceId", ["workspaceId"])
    .index("by_parentId", ["parentId"])
    .index("by_tag", ["tag"]),
  notes: defineTable({
    folderId: v.id("folders"),
    authorId: v.optional(v.id("members")),
    backupId: v.union(v.id("members"), v.null()),
    auditRef: v.optional(v.id("members")),
    tag: v.number(),
  })
    .index("by_folderId", ["folderId"])
    .index("by_authorId", ["authorId"])
    .index("by_backupId", ["backupId"])
    .index("by_tag", ["tag"]),
  locks: defineTable({
    workspaceId: v.optional(v.id("workspaces")),
    folderId: v.optional(v.id("folders")),
    backupFolderId: v.optional(v.id("folders")),
  })
    .index("by_workspaceId", ["workspaceId"])
    .index("by_folderId", ["folderId"])
    .index("by_backupFolderId", ["backupFolderId"]),
});

const oraclePlan: Plan = resolvePlan(oracleSchema, {
  members: { workspaceId: "cascade", managerId: "setNull" },
  folders: { workspaceId: "cascade", parentId: "cascade" },
  notes: {
    folderId: "cascade",
    authorId: "setNull",
    backupId: "setNull",
    auditRef: "noAction",
  },
  locks: {
    workspaceId: "restrict",
    folderId: { action: "restrict", allowPartialBlock: true },
    backupFolderId: { action: "restrict", allowPartialBlock: true },
  },
});

// ---------------------------------------------------------------------------
// History grammar (plain primitive records so every fixed/constructed history
// shrinks cleanly via `canShrinkWithoutContext`).
// ---------------------------------------------------------------------------

type FolderSpec = {
  ws: number; // 0 = target workspace, 1 = keep workspace
  parentIdx: number; // -1 = null, else index mod folderCount
  tag: number;
};

type MemberSpec = {
  ws: number; // 0 or 1
  managerIdx: number; // -1 = null, else index mod memberCount
};

type NoteSpec = {
  folderIdx: number; // index mod folderCount
  authorIdx: number; // -1 = absent, else index mod memberCount
  backupIdx: number; // -1 = null, else index mod memberCount
  auditIdx: number; // -1 = absent, else index mod memberCount
  tag: number;
};

type LockSpec = {
  kind: "workspace" | "folder";
  targetIdx: number; // 0..1 for workspace, else index mod folderCount
};

type WalkHistory = {
  folders: ReadonlyArray<FolderSpec>;
  members: ReadonlyArray<MemberSpec>;
  notes: ReadonlyArray<NoteSpec>;
  locks: ReadonlyArray<LockSpec>;
  mode: "deleteWorkspace" | "deleteFolder" | "deleteRangeFolders" | "deleteRangeNotes";
  targetIdx: number;
  rangeOp: "lt" | "lte" | "gt" | "gte" | "eq";
  rangeBound: number;
  budgetWrites: number;
  budgetReads: number;
  budgetRanges: number;
  dropMidWalk: boolean;
};

const folderArb: fc.Arbitrary<FolderSpec> = fc.record({
  ws: fc.integer({ min: 0, max: 1 }),
  parentIdx: fc.integer({ min: -1, max: 59 }),
  tag: fc.integer({ min: 0, max: 6 }),
});

const memberArb: fc.Arbitrary<MemberSpec> = fc.record({
  ws: fc.integer({ min: 0, max: 1 }),
  managerIdx: fc.integer({ min: -1, max: 5 }),
});

const noteArb: fc.Arbitrary<NoteSpec> = fc.record({
  folderIdx: fc.integer({ min: 0, max: 11 }),
  authorIdx: fc.integer({ min: -1, max: 5 }),
  backupIdx: fc.integer({ min: -1, max: 5 }),
  auditIdx: fc.integer({ min: -1, max: 5 }),
  tag: fc.integer({ min: 0, max: 6 }),
});

const lockArb: fc.Arbitrary<LockSpec> = fc.record({
  kind: fc.constantFrom<"workspace" | "folder">("workspace", "folder"),
  targetIdx: fc.integer({ min: 0, max: 11 }),
});

const walkHistoryArb: fc.Arbitrary<WalkHistory> = fc.record({
  folders: fc.array(folderArb, { minLength: 1, maxLength: 60 }),
  members: fc.array(memberArb, { minLength: 0, maxLength: 6 }),
  notes: fc.array(noteArb, { minLength: 0, maxLength: 12 }),
  locks: fc.array(lockArb, { minLength: 0, maxLength: 3 }),
  mode: fc.constantFrom<WalkHistory["mode"]>(
    "deleteWorkspace",
    "deleteFolder",
    "deleteRangeFolders",
    "deleteRangeNotes",
  ),
  targetIdx: fc.integer({ min: 0, max: 59 }),
  rangeOp: fc.constantFrom<WalkHistory["rangeOp"]>("lt", "lte", "gt", "gte", "eq"),
  rangeBound: fc.integer({ min: 0, max: 6 }),
  budgetWrites: fc.integer({ min: 1, max: 32 }),
  budgetReads: fc.integer({ min: 2, max: 512 }),
  budgetRanges: fc.integer({ min: 5, max: 64 }),
  dropMidWalk: fc.constant(false),
});

const cleanHistoryArb: fc.Arbitrary<WalkHistory> = fc.record({
  folders: fc.array(folderArb, { minLength: 1, maxLength: 12 }),
  members: fc.array(memberArb, { minLength: 0, maxLength: 6 }),
  notes: fc.array(noteArb, { minLength: 0, maxLength: 12 }),
  locks: fc.array(lockArb, { minLength: 0, maxLength: 0 }),
  mode: fc.constantFrom<WalkHistory["mode"]>(
    "deleteWorkspace",
    "deleteFolder",
    "deleteRangeFolders",
    "deleteRangeNotes",
  ),
  targetIdx: fc.integer({ min: 0, max: 11 }),
  rangeOp: fc.constantFrom<WalkHistory["rangeOp"]>("lt", "lte", "gt", "gte", "eq"),
  rangeBound: fc.integer({ min: 0, max: 6 }),
  budgetWrites: fc.integer({ min: 1, max: 32 }),
  budgetReads: fc.integer({ min: 2, max: 512 }),
  budgetRanges: fc.integer({ min: 5, max: 64 }),
  dropMidWalk: fc.boolean(),
});

// ---------------------------------------------------------------------------
// Resolved concrete database plan (pure data, deterministic IDs)
// ---------------------------------------------------------------------------

type WsRow = { _id: string; name: string };
type MemberRow = { _id: string; workspaceId: string; managerId: string | null };
type FolderRow = { _id: string; workspaceId: string; parentId: string | null; tag: number };
type NoteRow = {
  _id: string;
  folderId: string;
  authorId?: string;
  backupId: string | null;
  auditRef?: string;
  tag: number;
};
type LockRow = { _id: string; workspaceId?: string; folderId?: string };

type DbSnapshot = {
  workspaces: WsRow[];
  members: MemberRow[];
  folders: FolderRow[];
  notes: NoteRow[];
  locks: LockRow[];
};

type ResolvedPlan = {
  initial: DbSnapshot;
  mode: WalkHistory["mode"];
  targetId: string;
  rangeOp: WalkHistory["rangeOp"];
  rangeBound: number;
  budget: Budget;
  dropMidWalk: boolean;
};

function resolveHistory(h: WalkHistory): ResolvedPlan {
  const workspaces: WsRow[] = [
    { _id: "ws:0", name: "target" },
    { _id: "ws:1", name: "keep" },
  ];
  const mCount = h.members.length;
  const fCount = h.folders.length;

  const members: MemberRow[] = h.members.map((m, i) => ({
    _id: `mem:${i}`,
    workspaceId: `ws:${m.ws % 2}`,
    managerId: m.managerIdx >= 0 && mCount > 0 ? `mem:${m.managerIdx % mCount}` : null,
  }));

  const folders: FolderRow[] = h.folders.map((f, i) => ({
    _id: `dir:${i}`,
    workspaceId: `ws:${f.ws % 2}`,
    parentId: f.parentIdx >= 0 && fCount > 0 ? `dir:${f.parentIdx % fCount}` : null,
    tag: f.tag,
  }));

  const notes: NoteRow[] = h.notes.map((n, i) => {
    const row: NoteRow = {
      _id: `note:${i}`,
      folderId: `dir:${n.folderIdx % fCount}`,
      backupId: n.backupIdx >= 0 && mCount > 0 ? `mem:${n.backupIdx % mCount}` : null,
      tag: n.tag,
    };
    if (n.authorIdx >= 0 && mCount > 0) row.authorId = `mem:${n.authorIdx % mCount}`;
    if (n.auditIdx >= 0 && mCount > 0) row.auditRef = `mem:${n.auditIdx % mCount}`;
    return row;
  });

  const locks: LockRow[] = h.locks.map((l, i) =>
    l.kind === "workspace"
      ? { _id: `lock:${i}`, workspaceId: `ws:${l.targetIdx % 2}` }
      : { _id: `lock:${i}`, folderId: `dir:${l.targetIdx % fCount}` },
  );

  const targetId =
    h.mode === "deleteWorkspace"
      ? `ws:${h.targetIdx % 2}`
      : `dir:${h.targetIdx % fCount}`;

  const byId = <T extends { _id: string }>(arr: T[]) =>
    arr.sort((a, b) => a._id.localeCompare(b._id));

  return {
    initial: {
      workspaces: byId(workspaces),
      members: byId(members),
      folders: byId(folders),
      notes: byId(notes),
      locks: byId(locks),
    },
    mode: h.mode,
    targetId,
    rangeOp: h.rangeOp,
    rangeBound: h.rangeBound,
    budget: {
      writes: h.budgetWrites,
      reads: h.budgetReads,
      ranges: h.budgetRanges,
    },
    dropMidWalk: h.dropMidWalk,
  };
}

// ---------------------------------------------------------------------------
// Independent pure graph model (never imports production `walk` or `rules`).
// ---------------------------------------------------------------------------

function matchesRange(val: number, op: WalkHistory["rangeOp"], bound: number): boolean {
  if (op === "eq") return val === bound;
  if (op === "lt") return val < bound;
  if (op === "lte") return val <= bound;
  if (op === "gt") return val > bound;
  return val >= bound;
}

/** Computes the exact cascade-reachable deleted IDs and final snapshot for a lock-free plan. */
function modelCleanDelete(plan: ResolvedPlan): {
  deletedIds: string[];
  deletedByTable: Record<string, number>;
  finalSnapshot: DbSnapshot;
} {
  const { workspaces, members, folders, notes, locks } = plan.initial;
  const deleted = new Set<string>();
  const queue: string[] = [];

  const mark = (id: string) => {
    if (!deleted.has(id)) {
      deleted.add(id);
      queue.push(id);
    }
  };

  if (plan.mode === "deleteWorkspace") {
    if (workspaces.some((w) => w._id === plan.targetId)) mark(plan.targetId);
  } else if (plan.mode === "deleteFolder") {
    if (folders.some((f) => f._id === plan.targetId)) mark(plan.targetId);
  } else if (plan.mode === "deleteRangeFolders") {
    for (const f of folders) {
      if (matchesRange(f.tag, plan.rangeOp, plan.rangeBound)) mark(f._id);
    }
  } else {
    for (const n of notes) {
      if (matchesRange(n.tag, plan.rangeOp, plan.rangeBound)) mark(n._id);
    }
  }

  // BFS over cascade edges: ws->members, ws->folders, folder->folders, folder->notes.
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (id.startsWith("ws:")) {
      for (const m of members) if (m.workspaceId === id) mark(m._id);
      for (const f of folders) if (f.workspaceId === id) mark(f._id);
    } else if (id.startsWith("dir:")) {
      for (const f of folders) if (f.parentId === id) mark(f._id);
      for (const n of notes) if (n.folderId === id) mark(n._id);
    }
  }

  const byId = <T extends { _id: string }>(arr: T[]) =>
    arr.sort((a, b) => a._id.localeCompare(b._id));

  const finalSnapshot: DbSnapshot = {
    workspaces: byId(workspaces.filter((w) => !deleted.has(w._id)).map((w) => ({ ...w }))),
    members: byId(
      members
        .filter((m) => !deleted.has(m._id))
        .map((m) => ({
          ...m,
          managerId: m.managerId && deleted.has(m.managerId) ? null : m.managerId,
        })),
    ),
    folders: byId(folders.filter((f) => !deleted.has(f._id)).map((f) => ({ ...f }))),
    notes: byId(
      notes
        .filter((n) => !deleted.has(n._id))
        .map((n) => {
          const out: NoteRow = {
            _id: n._id,
            folderId: n.folderId,
            backupId: n.backupId && deleted.has(n.backupId) ? null : n.backupId,
            tag: n.tag,
          };
          if (n.authorId !== undefined && !deleted.has(n.authorId)) out.authorId = n.authorId;
          // `auditRef` is `noAction` — preserved untouched even if the member was deleted.
          if (n.auditRef !== undefined) out.auditRef = n.auditRef;
          return out;
        }),
    ),
    locks: byId(locks.map((l) => ({ ...l }))),
  };

  const deletedByTable: Record<string, number> = {};
  for (const id of deleted) {
    const t = id.startsWith("ws:")
      ? "workspaces"
      : id.startsWith("mem:")
        ? "members"
        : id.startsWith("dir:")
          ? "folders"
          : "notes";
    deletedByTable[t] = (deletedByTable[t] ?? 0) + 1;
  }

  return { deletedIds: [...deleted].sort(), deletedByTable, finalSnapshot };
}

/**
 * Pure cycle detector on the `folders.parentId` graph: returns true iff `a`
 * and `b` lie on a mutual `parentId` cycle (so breaking the cycle must delete
 * one while the other still points at it).
 */
function inSameFolderCycle(folders: ReadonlyArray<FolderRow>, a: string, b: string): boolean {
  if (a === b) return true;
  const parentOf = new Map(folders.map((f) => [f._id, f.parentId]));
  const reaches = (from: string, to: string) => {
    const seen = new Set<string>();
    let cur = parentOf.get(from) ?? null;
    while (cur && !seen.has(cur)) {
      if (cur === to) return true;
      seen.add(cur);
      cur = parentOf.get(cur) ?? null;
    }
    return false;
  };
  return reaches(a, b) && reaches(b, a);
}

/** Computes whether a plan has a direct root restrict blocker or any reachable restrict blocker. */
function modelRestrictExpectation(plan: ResolvedPlan): {
  rootBlocked: boolean;
  anyBlocked: boolean;
  validBlockerIds: string[];
} {
  const { workspaces, folders, locks } = plan.initial;
  if (plan.mode === "deleteWorkspace") {
    const direct = locks.filter((l) => l.workspaceId === plan.targetId).map((l) => l._id);
    if (direct.length > 0) {
      return { rootBlocked: true, anyBlocked: true, validBlockerIds: direct };
    }
  } else if (plan.mode === "deleteFolder") {
    const direct = locks.filter((l) => l.folderId === plan.targetId).map((l) => l._id);
    if (direct.length > 0) {
      return { rootBlocked: true, anyBlocked: true, validBlockerIds: direct };
    }
  }
  const { deletedIds } = modelCleanDelete({
    ...plan,
    initial: { ...plan.initial, locks: [] },
  });
  const delSet = new Set(deletedIds);
  const reachableLocks = locks
    .filter(
      (l) =>
        (l.workspaceId && delSet.has(l.workspaceId)) ||
        (l.folderId && delSet.has(l.folderId)),
    )
    .map((l) => l._id);

  // Check if range delete hits a direct lock on the very first matched folder
  const rootBlocked =
    plan.mode === "deleteWorkspace"
      ? locks.some((l) => l.workspaceId === plan.targetId)
      : plan.mode === "deleteFolder"
        ? locks.some((l) => l.folderId === plan.targetId)
        : false;

  void workspaces;
  void folders;
  return {
    rootBlocked,
    anyBlocked: reachableLocks.length > 0,
    validBlockerIds: reachableLocks,
  };
}

// ---------------------------------------------------------------------------
// In-memory Convex-compatible DB driver calling real `walk`, `rootBlocker`, `recordOps`.
// ---------------------------------------------------------------------------

type DeleteEvent = {
  table: string;
  id: string;
  isRoot: boolean;
  danglingChildren: Array<{ childTable: string; childId: string; field: string; cyclic: boolean }>;
};

function createDriverDb(initial: DbSnapshot) {
  const store = new Map<string, Map<string, Record<string, any>>>([
    ["workspaces", new Map(initial.workspaces.map((r, i) => [r._id, { ...r, _creationTime: i + 1 }]))],
    ["members", new Map(initial.members.map((r, i) => [r._id, { ...r, _creationTime: i + 1 }]))],
    ["folders", new Map(initial.folders.map((r, i) => [r._id, { ...r, _creationTime: i + 1 }]))],
    ["notes", new Map(initial.notes.map((r, i) => [r._id, { ...r, _creationTime: i + 1 }]))],
    ["locks", new Map(initial.locks.map((r, i) => [r._id, { ...r, _creationTime: i + 1 }]))],
  ]);

  const indexFields = new Map<string, Map<string, string[]>>();
  for (const [table, def] of Object.entries(oracleSchema.tables) as [string, any][]) {
    const m = new Map<string, string[]>();
    for (const idx of def[" indexes"]?.() ?? []) m.set(idx.indexDescriptor, idx.fields);
    indexFields.set(table, m);
  }

  let writeCount = 0;
  let readCount = 0;
  let rangeCount = 0;
  let rootGetCount = 0;
  const rootIds = new Set<string>();
  const deleteEvents: DeleteEvent[] = [];

  function findReferrers(targetTable: string, targetId: string) {
    const hits: Array<{ childTable: string; childId: string; field: string; cyclic: boolean }> = [];
    if (targetTable === "workspaces") {
      for (const m of store.get("members")!.values()) {
        if (m.workspaceId === targetId) hits.push({ childTable: "members", childId: m._id, field: "workspaceId", cyclic: false });
      }
      for (const f of store.get("folders")!.values()) {
        if (f.workspaceId === targetId) hits.push({ childTable: "folders", childId: f._id, field: "workspaceId", cyclic: false });
      }
      for (const l of store.get("locks")!.values()) {
        if (l.workspaceId === targetId) hits.push({ childTable: "locks", childId: l._id, field: "workspaceId", cyclic: false });
      }
    } else if (targetTable === "members") {
      for (const m of store.get("members")!.values()) {
        if (m.managerId === targetId && m._id !== targetId) {
          hits.push({ childTable: "members", childId: m._id, field: "managerId", cyclic: false });
        }
      }
      for (const n of store.get("notes")!.values()) {
        if (n.authorId === targetId) hits.push({ childTable: "notes", childId: n._id, field: "authorId", cyclic: false });
        if (n.backupId === targetId) hits.push({ childTable: "notes", childId: n._id, field: "backupId", cyclic: false });
      }
    } else if (targetTable === "folders") {
      for (const f of store.get("folders")!.values()) {
        if (f.parentId === targetId) {
          hits.push({
            childTable: "folders",
            childId: f._id,
            field: "parentId",
            cyclic: inSameFolderCycle(initial.folders, f._id, targetId),
          });
        }
      }
      for (const n of store.get("notes")!.values()) {
        if (n.folderId === targetId) hits.push({ childTable: "notes", childId: n._id, field: "folderId", cyclic: false });
      }
      for (const l of store.get("locks")!.values()) {
        if (l.folderId === targetId) hits.push({ childTable: "locks", childId: l._id, field: "folderId", cyclic: false });
      }
    }
    return hits;
  }

  let markingRoot = false;
  const db: any = {
    setMarkingRoot(v: boolean) {
      markingRoot = v;
    },
    markRootId(id: string) {
      rootIds.add(id);
    },
    getWriteCount() {
      return writeCount;
    },
    getReadCount() {
      return readCount;
    },
    getRangeCount() {
      return rangeCount;
    },
    getRootGetCount() {
      return rootGetCount;
    },
    resetStepCounters() {
      writeCount = 0;
      readCount = 0;
      rangeCount = 0;
    },
    /** Simulates a concurrent overlapping delete removing a row mid-walk. */
    concurrentRemove(table: string, id: string) {
      store.get(table)?.delete(id);
    },
    deleteEvents,
    async get(table: string, id: string) {
      if (rootIds.has(id)) rootGetCount++;
      readCount++;
      const row = store.get(table)?.get(id);
      return row ? { ...row } : null;
    },
    async patch(table: string, id: string, value: Record<string, any>) {
      const cur = store.get(table)?.get(id);
      if (!cur) throw new Error(`patch missing ${table}:${id}`);
      const next = { ...cur };
      for (const [k, val] of Object.entries(value)) {
        if (val === undefined) delete next[k];
        else next[k] = val;
      }
      store.get(table)!.set(id, next);
      writeCount++;
    },
    async delete(table: string, id: string) {
      const cur = store.get(table)?.get(id);
      if (!cur) throw new Error(`delete missing ${table}:${id}`);
      store.get(table)!.delete(id);
      writeCount++;
      const isRoot = markingRoot;
      if (isRoot) rootIds.add(id);
      const danglingChildren = isRoot ? [] : findReferrers(table, id);
      deleteEvents.push({ table, id, isRoot, danglingChildren });
    },
    query(table: string) {
      return {
        withIndex(indexName: string, rangeFn?: (q: any) => unknown) {
          let ops: RangeOp[] = [];
          if (rangeFn) {
            const recorded: RangeOp[] = [];
            const q: any = {};
            for (const op of ["eq", "gt", "gte", "lt", "lte"] as const) {
              q[op] = (field: string, value: unknown) => {
                recorded.push({ op, field, value });
                return q;
              };
            }
            const ret = rangeFn(q);
            if (ret !== q) {
              throw new Error("withIndex callback must return the IndexRange builder");
            }
            ops = recorded;
          }
          const fields = indexFields.get(table)?.get(indexName) ?? [];
          const makeCursor = (desc: boolean) => {
            const run = () => {
              const rows = [...(store.get(table)?.values() ?? [])].filter((row) =>
                ops.every((o) => {
                  const val = row[o.field];
                  if (o.op === "eq") return val === o.value;
                  if (o.op === "lt") return val < o.value;
                  if (o.op === "lte") return val <= o.value;
                  if (o.op === "gt") return val > o.value;
                  if (o.op === "gte") return val >= o.value;
                  return true;
                }),
              );
              rows.sort((a, b) => {
                for (const f of fields) {
                  if (a[f] < b[f]) return desc ? 1 : -1;
                  if (a[f] > b[f]) return desc ? -1 : 1;
                }
                return desc ? b._creationTime - a._creationTime : a._creationTime - b._creationTime;
              });
              return rows.map((r) => ({ ...r }));
            };
            return {
              order(dir: "asc" | "desc") {
                return makeCursor(dir === "desc");
              },
              async first() {
                rangeCount++;
                const hit = run()[0] ?? null;
                if (hit) readCount++;
                return hit;
              },
              async take(n: number) {
                if (!Number.isInteger(n) || n < 0) {
                  throw new Error(`take expects a non-negative integer, got ${String(n)}`);
                }
                rangeCount++;
                const rows = run().slice(0, n);
                readCount += rows.length;
                return rows;
              },
            };
          };
          return makeCursor(false);
        },
      };
    },
    snapshot(): DbSnapshot {
      const strip = <T extends Record<string, any>>(table: string): T[] =>
        [...(store.get(table)?.values() ?? [])]
          .sort((a, b) => a._id.localeCompare(b._id))
          .map(({ _creationTime: _, ...rest }) => rest as T);
      return {
        workspaces: strip<WsRow>("workspaces"),
        members: strip<MemberRow>("members"),
        folders: strip<FolderRow>("folders"),
        notes: strip<NoteRow>("notes"),
        locks: strip<LockRow>("locks"),
      };
    },
    removeLock(lockId: string) {
      store.get("locks")!.delete(lockId);
    },
  };
  return db;
}

type RunSummary = {
  state: "done" | "blocked" | "restricted-root" | "failed-no-progress" | "loop-limit";
  steps: number;
  blockedBy: {
    table: string;
    id: string;
    field: string;
    parentTable: string;
    parentId: string;
  } | null;
  totalDeleted: number;
  byTable: Record<string, number>;
  firstStepWrites: number;
  firstStepReads: number;
  maxWritesInStep: number;
  maxRangesInStep: number;
  maxPushedInStep: number;
  invalidPoppedCount: number;
  invalidFrameRootCount: number;
  rootGetCount: number;
  concurrentlyDropped: number;
  postOrderViolations: Array<{
    deletedTable: string;
    deletedId: string;
    childTable: string;
    childId: string;
    field: string;
  }>;
  orphanedRootsWhileBlocked: string[];
  finalSnapshot: DbSnapshot;
};

async function executeCascade(
  plan: ResolvedPlan,
  budget: Budget,
  opts: {
    clearLocksAndRetry?: boolean;
    maxFrames?: number;
    chainedRange?: boolean;
    maxSteps?: number;
  } = {},
): Promise<RunSummary> {
  const db = createDriverDb(plan.initial);
  let fullStack: StackEntry[] = [];
  let frameSeq = 1;
  let totalDeleted = 0;
  const byTable: Record<string, number> = {};
  const maxFrames = opts.maxFrames ?? 64;
  const maxSteps = opts.maxSteps ?? 400;

  if (plan.mode === "deleteWorkspace" || plan.mode === "deleteFolder") {
    const rootTable = plan.mode === "deleteWorkspace" ? "workspaces" : "folders";
    const blocker = await rootBlocker(db, oraclePlan, rootTable, plan.targetId);
    if (blocker) {
      return {
        state: "restricted-root",
        steps: 0,
        blockedBy: { ...blocker },
        totalDeleted: 0,
        byTable: {},
        firstStepWrites: 0,
        firstStepReads: 0,
        maxWritesInStep: 0,
        maxRangesInStep: 0,
        maxPushedInStep: 0,
        invalidPoppedCount: 0,
        invalidFrameRootCount: 0,
        rootGetCount: 0,
        concurrentlyDropped: 0,
        postOrderViolations: [],
        orphanedRootsWhileBlocked: [],
        finalSnapshot: db.snapshot(),
      };
    }
    db.setMarkingRoot(true);
    await db.delete(rootTable, plan.targetId);
    db.setMarkingRoot(false);
    totalDeleted = 1;
    byTable[rootTable] = 1;
    if (oraclePlan.into.has(rootTable)) {
      fullStack.push({
        frame: { kind: "row", table: rootTable, id: plan.targetId, root: true },
        frameId: `f${frameSeq++}`,
      });
    }
  } else {
    const rangeTable = plan.mode === "deleteRangeFolders" ? "folders" : "notes";
    const ops = opts.chainedRange
      ? recordOps((q) => q.gte("tag", 0)[plan.rangeOp]("tag", plan.rangeBound))
      : recordOps((q) => q[plan.rangeOp]("tag", plan.rangeBound));
    fullStack.push({
      frame: { kind: "range", table: rangeTable, index: "by_tag", ops },
      frameId: `f${frameSeq++}`,
    });
  }

  let steps = 0;
  let noProgress = 0;
  let firstStepWrites = 0;
  let firstStepReads = 0;
  let maxWritesInStep = 0;
  let maxRangesInStep = 0;
  let maxPushedInStep = 0;
  let invalidPoppedCount = 0;
  let invalidFrameRootCount = 0;
  let concurrentlyDropped = 0;
  let didMidDrop = false;
  let lastBlockedBy: RunSummary["blockedBy"] = null;
  let orphanedRootsWhileBlocked: string[] = [];

  while (fullStack.length > 0 && steps < maxSteps) {
    steps++;
    // If dropMidWalk is set and there is a non-root frame on stack, simulate an
    // overlapping delete removing that document before this step pops it.
    if (plan.dropMidWalk && !didMidDrop) {
      const top = fullStack[fullStack.length - 1];
      if (top.frame.kind === "row" && !top.frame.root) {
        const stillThere = await db.get(top.frame.table, top.frame.id);
        if (stillThere) {
          db.concurrentRemove(top.frame.table, top.frame.id);
          didMidDrop = true;
          concurrentlyDropped++;
        }
      }
    }

    const hasMoreBelow = fullStack.length > maxFrames;
    const loaded = fullStack.slice(-maxFrames).map((e) => ({ ...e }));
    db.resetStepCounters();
    const r = await walk(db, oraclePlan, loaded, budget, { hasMoreBelow });
    const writes = db.getWriteCount();
    const reads = db.getReadCount();
    const ranges = db.getRangeCount();
    if (steps === 1) {
      firstStepWrites = writes;
      firstStepReads = reads;
    }
    if (writes > maxWritesInStep) maxWritesInStep = writes;
    if (ranges > maxRangesInStep) maxRangesInStep = ranges;

    for (const pid of r.popped) {
      if (typeof pid !== "string") invalidPoppedCount++;
    }

    const pushed: Frame[] = r.stack.filter((e) => !e.frameId).map((e) => e.frame);
    for (const pf of pushed) {
      if (pf.kind === "row" && typeof pf.root !== "boolean") invalidFrameRootCount++;
    }
    if (pushed.length > maxPushedInStep) maxPushedInStep = pushed.length;
    totalDeleted += r.counts.deleted;
    for (const [t, n] of Object.entries(r.counts.byTable)) {
      byTable[t] = (byTable[t] ?? 0) + n;
    }

    const poppedSet = new Set(r.popped);
    const existingKeys = new Set(
      fullStack
        .filter((e) => !poppedSet.has(e.frameId!))
        .map((e) => (e.frame.kind === "row" ? `${e.frame.table}:${e.frame.id}` : null))
        .filter((k): k is string => k !== null),
    );
    const strictProgress = r.counts.deleted > 0 || r.counts.nulled > 0 || r.popped.length > 0;
    let madeProgress = strictProgress;
    if (!madeProgress && !r.blockedBy && pushed.length > 0) {
      madeProgress = pushed.some((f) => f.kind !== "row" || !existingKeys.has(`${f.table}:${f.id}`));
    }

    fullStack = fullStack.filter((e) => !poppedSet.has(e.frameId!));
    for (const f of pushed) {
      fullStack.push({ frame: f, frameId: `f${frameSeq++}` });
    }

    if (r.blockedBy) {
      lastBlockedBy = { ...r.blockedBy };
      // For a range delete on non-leaf folders, check if any ALREADY-deleted root
      // folder from the range still has surviving children while blocked on another root.
      if (plan.mode === "deleteRangeFolders") {
        // An earlier matched root is orphaned iff it is NOT an ancestor of the
        // currently blocked subtree and still has surviving children pointing at it.
        const snap: DbSnapshot = db.snapshot();
        const aliveFolders = new Set(snap.folders.map((f) => f._id));
        const activeRootId = fullStack.find(
          (e) => e.frame.kind === "row" && e.frame.root,
        )?.frame;
        const activeId = activeRootId?.kind === "row" ? activeRootId.id : null;
        const orphaned = new Set<string>();
        for (const n of snap.notes) {
          if (!aliveFolders.has(n.folderId) && n.folderId !== activeId) {
            orphaned.add(n.folderId);
          }
        }
        for (const f of snap.folders) {
          if (f.parentId && !aliveFolders.has(f.parentId) && f.parentId !== activeId) {
            orphaned.add(f.parentId);
          }
        }
        orphanedRootsWhileBlocked = [...orphaned].sort();
      }
      if (opts.clearLocksAndRetry) {
        db.removeLock(r.blockedBy.id);
        noProgress = 0;
        continue;
      }
      break;
    }

    if (fullStack.length === 0) break;
    if (madeProgress) noProgress = 0;
    else if (++noProgress >= 3) {
      return buildResult("failed-no-progress");
    }
  }

  function buildResult(state: RunSummary["state"]): RunSummary {
    const matchedRangeFolderIds =
      plan.mode === "deleteRangeFolders"
        ? new Set(
            plan.initial.folders
              .filter((f) => matchesRange(f.tag, plan.rangeOp, plan.rangeBound))
              .map((f) => f._id),
          )
        : null;
    const postOrderViolations: RunSummary["postOrderViolations"] = [];
    for (const ev of db.deleteEvents as DeleteEvent[]) {
      if (ev.isRoot) continue;
      // Only skip actual range-matched roots; non-root descendant folders
      // outside the range must still obey strict post-order before their children.
      if (matchedRangeFolderIds && ev.table === "folders" && matchedRangeFolderIds.has(ev.id)) {
        continue;
      }
      if (plan.mode === "deleteRangeNotes" && ev.table === "notes") continue;
      for (const d of ev.danglingChildren) {
        if (!d.cyclic) {
          postOrderViolations.push({
            deletedTable: ev.table,
            deletedId: ev.id,
            childTable: d.childTable,
            childId: d.childId,
            field: d.field,
          });
        }
      }
    }
    return {
      state,
      steps,
      blockedBy: lastBlockedBy,
      totalDeleted,
      byTable,
      firstStepWrites,
      firstStepReads,
      maxWritesInStep,
      maxRangesInStep,
      maxPushedInStep,
      invalidPoppedCount,
      invalidFrameRootCount,
      rootGetCount: db.getRootGetCount(),
      concurrentlyDropped,
      postOrderViolations,
      orphanedRootsWhileBlocked,
      finalSnapshot: db.snapshot(),
    };
  }

  if (lastBlockedBy && !opts.clearLocksAndRetry) return buildResult("blocked");
  if (fullStack.length === 0) return buildResult("done");
  return buildResult("loop-limit");
}

// ---------------------------------------------------------------------------
// Law 1: Complete, exact cleanup (no throw on valid input)
// ---------------------------------------------------------------------------

oracleProperty({
  id: "cascade-complete-cleanup",
  owns: ["src/client/walk.ts"],
  law: {
    statement:
      "For every valid lock-free graph of cascade, setNull, and noAction rules, running the cascade to completion never throws, deletes the exact cascade-reachable set, clears setNull fields pointing at deleted docs, and leaves noAction and unreachable docs untouched.",
    authority: "README.md:3-5, 52-53; DESIGN.md:143-148",
    limits: "Excludes pure cycles deeper than 64 frames spanning multiple steps (Decision by Mike Cann, GitHub mikecann, 2026-12-08).",
  },
  histories: {
    arbitrary: cleanHistoryArb,
    states: [
      "row-delete",
      "range-delete",
      "self-cycle",
      "setNull-and-noAction",
      "concurrent-drop",
    ],
    runs: 60,
    fixedSeeds: [101],
    constructed: [
      {
        name: "workspace-cascade-with-setNull-and-noAction",
        enters: ["row-delete", "setNull-and-noAction"],
        build: (): WalkHistory => ({
          folders: [
            { ws: 0, parentIdx: -1, tag: 1 },
            { ws: 1, parentIdx: -1, tag: 2 },
          ],
          members: [{ ws: 0, managerIdx: -1 }],
          notes: [{ folderIdx: 1, authorIdx: 0, backupIdx: 0, auditIdx: 0, tag: 1 }],
          locks: [],
          mode: "deleteWorkspace",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 3,
          budgetWrites: 8,
          budgetReads: 128,
          budgetRanges: 16,
          dropMidWalk: false,
        }),
      },
      {
        name: "two-node-folder-cycle",
        enters: ["row-delete", "self-cycle"],
        build: (): WalkHistory => ({
          folders: [
            { ws: 0, parentIdx: 1, tag: 1 },
            { ws: 0, parentIdx: 0, tag: 2 },
          ],
          members: [],
          notes: [{ folderIdx: 0, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 1 }],
          locks: [],
          mode: "deleteWorkspace",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 3,
          budgetWrites: 4,
          budgetReads: 128,
          budgetRanges: 16,
          dropMidWalk: false,
        }),
      },
      {
        name: "range-delete-folders",
        enters: ["range-delete"],
        build: (): WalkHistory => ({
          folders: [
            { ws: 1, parentIdx: -1, tag: 1 },
            { ws: 1, parentIdx: 0, tag: 5 },
            { ws: 1, parentIdx: -1, tag: 6 },
          ],
          members: [],
          notes: [{ folderIdx: 1, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 1 }],
          locks: [],
          mode: "deleteRangeFolders",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 3,
          budgetWrites: 4,
          budgetReads: 128,
          budgetRanges: 16,
          dropMidWalk: false,
        }),
      },
      {
        name: "overlapping-delete-removes-non-root-mid-walk",
        enters: ["row-delete", "concurrent-drop"],
        build: (): WalkHistory => ({
          folders: [
            { ws: 0, parentIdx: -1, tag: 1 },
            { ws: 0, parentIdx: 0, tag: 2 },
          ],
          members: [],
          notes: [
            { folderIdx: 1, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 1 },
            { folderIdx: 1, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 2 },
          ],
          locks: [],
          mode: "deleteWorkspace",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 3,
          budgetWrites: 1,
          budgetReads: 128,
          budgetRanges: 16,
          dropMidWalk: true,
        }),
      },
    ],
  },
  work: { ratio: 1.01 },
  resolve: resolveHistory,
  model: (plan) => modelCleanDelete(plan),
  driver: async (plan, observe) => {
    try {
      const res = await executeCascade(plan, plan.budget, {
        chainedRange: plan.mode === "deleteRangeFolders" || plan.mode === "deleteRangeNotes",
      });
      if (plan.mode === "deleteWorkspace" || plan.mode === "deleteFolder") {
        observe("reach", "row-delete");
      } else {
        observe("reach", "range-delete");
      }
      if (plan.initial.folders.some((f) => f.parentId && inSameFolderCycle(plan.initial.folders, f._id, f.parentId))) {
        observe("reach", "self-cycle");
      }
      if (plan.initial.notes.some((n) => n.authorId !== undefined && n.auditRef !== undefined)) {
        observe("reach", "setNull-and-noAction");
      }
      if (res.concurrentlyDropped > 0) {
        observe("reach", "concurrent-drop");
      }
      observe("result", {
        threw: null,
        state: res.state,
        concurrentlyDropped: res.concurrentlyDropped,
        byTable: res.byTable,
        rootGetCount: res.rootGetCount,
        finalSnapshot: res.finalSnapshot,
      });
    } catch (err) {
      observe("result", {
        threw: err instanceof Error ? err.message : String(err),
        state: "threw",
        concurrentlyDropped: 0,
        byTable: {},
        rootGetCount: 0,
        finalSnapshot: null,
      });
    }
  },
  check: (_plan, observations, expected) => {
    const out = observations.find((o) => o.checkpoint === "result")?.value as any;
    if (!out) return violation("result", "missing result observation", "L1-complete-cleanup");
    if (out.threw !== null) {
      return violation("result", `unexpected throw: ${out.threw}`, "L1-complete-cleanup");
    }
    return (
      differs("result", "L1-complete-cleanup", out.state, "done", "cascade did not finish") ??
      differs(
        "result",
        "L1-complete-cleanup",
        out.rootGetCount,
        0,
        "already-deleted root frame should not re-read root via db.get",
      ) ??
      (out.concurrentlyDropped === 0
        ? differs(
            "result",
            "L1-complete-cleanup",
            out.byTable,
            expected.deletedByTable,
            "deleted byTable counts disagree with model",
          )
        : undefined) ??
      differs(
        "result",
        "L1-complete-cleanup",
        out.finalSnapshot,
        expected.finalSnapshot,
        "final database state disagrees with graph reachability model",
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-orphaned-note",
      law: "L1-complete-cleanup",
      history: { constructed: "workspace-cascade-with-setNull-and-noAction" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as any),
                  finalSnapshot: {
                    ...(o.value as any).finalSnapshot,
                    notes: [],
                  },
                },
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 2: Budget invariance (writes = 1 matches unlimited budget)
// ---------------------------------------------------------------------------

oracleProperty({
  id: "cascade-budget-invariance",
  owns: ["src/client/walk.ts"],
  law: {
    statement:
      "For every lock-free graph and every write budget down to 1, multi-step execution reaches the exact same final database state and deleted count as an unlimited single pass.",
    authority: "README.md:5-8; DESIGN.md:128-148",
    limits: "Excludes pure cycles deeper than 64 frames spanning multiple steps.",
  },
  histories: {
    arbitrary: cleanHistoryArb,
    states: ["multi-step-budget-1"],
    runs: 50,
    fixedSeeds: [202],
    constructed: [
      {
        name: "budget-1-multi-table-tree",
        enters: ["multi-step-budget-1"],
        build: (): WalkHistory => ({
          folders: [
            { ws: 0, parentIdx: -1, tag: 1 },
            { ws: 0, parentIdx: 0, tag: 2 },
            { ws: 0, parentIdx: 1, tag: 3 },
          ],
          members: [
            { ws: 0, managerIdx: -1 },
            { ws: 0, managerIdx: 0 },
          ],
          notes: [
            { folderIdx: 2, authorIdx: 0, backupIdx: 1, auditIdx: 0, tag: 1 },
            { folderIdx: 1, authorIdx: 1, backupIdx: 0, auditIdx: 1, tag: 2 },
          ],
          locks: [],
          mode: "deleteWorkspace",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 3,
          budgetWrites: 1,
          budgetReads: 128,
          budgetRanges: 16,
          dropMidWalk: false,
        }),
      },
    ],
  },
  resolve: resolveHistory,
  model: (plan) => modelCleanDelete(plan),
  driver: async (plan, observe) => {
    const cleanPlan = { ...plan, dropMidWalk: false };
    const tight = await executeCascade(cleanPlan, { writes: 1, reads: 64, ranges: 16 }, { maxFrames: 4 });
    const wide = await executeCascade(cleanPlan, { writes: 500, reads: 8000, ranges: 1000 });
    if (tight.totalDeleted >= 2) observe("reach", "multi-step-budget-1");
    observe("compare", {
      tightState: tight.state,
      wideState: wide.state,
      tightDeleted: tight.totalDeleted,
      wideDeleted: wide.totalDeleted,
      tightSnapshot: tight.finalSnapshot,
      wideSnapshot: wide.finalSnapshot,
    });
  },
  check: (_plan, observations, expected) => {
    const out = observations.find((o) => o.checkpoint === "compare")?.value as any;
    if (!out) return violation("compare", "missing compare observation", "L2-budget-invariance");
    return (
      differs("compare", "L2-budget-invariance", out.tightState, "done") ??
      differs("compare", "L2-budget-invariance", out.wideState, "done") ??
      differs("compare", "L2-budget-invariance", out.tightSnapshot, out.wideSnapshot) ??
      differs("compare", "L2-budget-invariance", out.tightSnapshot, expected.finalSnapshot) ??
      differs("compare", "L2-budget-invariance", out.tightDeleted, out.wideDeleted) ??
      differs("compare", "L2-budget-invariance", out.tightDeleted, expected.deletedIds.length) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-count-drift-under-budget-1",
      law: "L2-budget-invariance",
      history: { constructed: "budget-1-multi-table-tree" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "compare"
            ? { ...o, value: { ...(o.value as any), tightDeleted: (o.value as any).tightDeleted + 1 } }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 3: Post-order below the root (never delete a non-root parent before a
// surviving non-cyclic child pointing at it)
// ---------------------------------------------------------------------------

oracleProperty({
  id: "cascade-post-order",
  owns: ["src/client/walk.ts"],
  law: {
    statement:
      "For every non-root document deleted during a cascade, no surviving document still points at it via a cascade, setNull, or restrict relation at the moment of deletion unless both lie on a cycle.",
    authority: "DESIGN.md:194, 199-201; README.md:74",
    limits: "Root documents (the target of delete or deleteRange) are intentionally deleted root-first.",
  },
  histories: {
    arbitrary: walkHistoryArb,
    states: ["sibling-parent-after-child", "range-non-root-child-folder"],
    runs: 60,
    fixedSeeds: [303],
    constructed: [
      {
        name: "sibling-child-before-parent-with-lock",
        enters: ["sibling-parent-after-child"],
        build: (): WalkHistory => ({
          folders: [
            // child (index 0) points to parent (index 1); workspace pushes [dir:0, dir:1]
            { ws: 0, parentIdx: 1, tag: 1 },
            { ws: 0, parentIdx: -1, tag: 2 },
          ],
          members: [],
          notes: [],
          locks: [{ kind: "folder", targetIdx: 0 }],
          mode: "deleteWorkspace",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 3,
          budgetWrites: 8,
          budgetReads: 128,
          budgetRanges: 16,
          dropMidWalk: false,
        }),
      },
      {
        name: "range-delete-checks-post-order-on-out-of-range-child-folder",
        enters: ["range-non-root-child-folder"],
        build: (): WalkHistory => ({
          folders: [
            { ws: 1, parentIdx: -1, tag: 1 }, // matched by tag < 3
            { ws: 1, parentIdx: 0, tag: 5 }, // outside range, non-root descendant!
          ],
          members: [],
          notes: [{ folderIdx: 1, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 5 }],
          locks: [],
          mode: "deleteRangeFolders",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 3,
          budgetWrites: 8,
          budgetReads: 128,
          budgetRanges: 16,
          dropMidWalk: false,
        }),
      },
    ],
  },
  resolve: resolveHistory,
  model: () => ({ expectedViolations: [] as RunSummary["postOrderViolations"] }),
  driver: async (plan, observe) => {
    const res = await executeCascade(plan, plan.budget);
    // Mark reach whenever a workspace owns both a child folder and its parent folder
    // with the child inserted first (so workspace fanout pushes child below parent).
    const hasSiblingEdge = plan.initial.folders.some((child, i) => {
      if (!child.parentId) return false;
      const pIdx = plan.initial.folders.findIndex((p) => p._id === child.parentId);
      return (
        pIdx > i &&
        child.workspaceId === plan.initial.folders[pIdx].workspaceId &&
        !inSameFolderCycle(plan.initial.folders, child._id, child.parentId)
      );
    });
    if (hasSiblingEdge && plan.mode === "deleteWorkspace") {
      observe("reach", "sibling-parent-after-child");
    }
    if (plan.mode === "deleteRangeFolders") {
      const matchedIds = new Set(
        plan.initial.folders
          .filter((f) => matchesRange(f.tag, plan.rangeOp, plan.rangeBound))
          .map((f) => f._id),
      );
      const hasOutOfRangeChild = plan.initial.folders.some(
        (f) => !matchedIds.has(f._id) && f.parentId !== null && matchedIds.has(f.parentId),
      );
      if (hasOutOfRangeChild) observe("reach", "range-non-root-child-folder");
    }
    observe("postOrder", {
      state: res.state,
      violations: res.postOrderViolations,
    });
  },
  check: (_plan, observations, expected) => {
    const out = observations.find((o) => o.checkpoint === "postOrder")?.value as any;
    if (!out) return violation("postOrder", "missing postOrder observation", "L3-post-order");
    return (
      differs(
        "postOrder",
        "L3-post-order",
        out.violations,
        expected.expectedViolations,
        "non-root parent deleted while a non-cyclic child still pointed at it",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-dangling-child-on-parent-delete",
      law: "L3-post-order",
      history: { constructed: "sibling-child-before-parent-with-lock" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "postOrder"
            ? {
                ...o,
                value: {
                  ...(o.value as any),
                  violations: [
                    {
                      deletedTable: "folders",
                      deletedId: "dir:1",
                      childTable: "folders",
                      childId: "dir:0",
                      field: "parentId",
                    },
                  ],
                },
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 4: Restrict blocks cleanly (including non-leaf deleteRange) & retry finishes
// ---------------------------------------------------------------------------

oracleProperty({
  id: "cascade-restrict-and-range",
  owns: ["src/client/walk.ts"],
  law: {
    statement:
      "For every graph with a restrict blocker, a root blocker changes nothing, pausing walk on a nested blocker and resuming the saved stack after clearing that blocker finishes the delete, and a non-leaf deleteRange never leaves an earlier matched root's children orphaned when a later matched root blocks.",
    authority:
      "README.md:73-77; DESIGN.md:158-163; Decision by Mike Cann (GitHub mikecann), 2026-12-08: process one non-leaf root at a time in deleteRange",
    limits:
      "Direct children of a single deleted root may point at that root while its own job runs. Whether step 1 rolls back inline vs persists a background job is owned by `runStep` in `src/client/index.ts` and tested in `example/convex/cascade.test.ts`.",
  },
  histories: {
    arbitrary: walkHistoryArb,
    states: ["root-restrict", "nested-restrict-retry", "range-nonleaf-restrict"],
    runs: 50,
    fixedSeeds: [404],
    constructed: [
      {
        name: "root-workspace-restricted-by-lock",
        enters: ["root-restrict"],
        build: (): WalkHistory => ({
          folders: [{ ws: 0, parentIdx: -1, tag: 1 }],
          members: [],
          notes: [],
          locks: [{ kind: "workspace", targetIdx: 0 }],
          mode: "deleteWorkspace",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 3,
          budgetWrites: 8,
          budgetReads: 128,
          budgetRanges: 16,
          dropMidWalk: false,
        }),
      },
      {
        name: "nested-folder-restricted-then-retried",
        enters: ["nested-restrict-retry"],
        build: (): WalkHistory => ({
          folders: [
            { ws: 0, parentIdx: -1, tag: 1 },
            { ws: 0, parentIdx: 0, tag: 2 },
          ],
          // 3 members under ws:0 (visited before folders) with budgetWrites: 2
          // forces step 1 to commit a partial job before step 2 reaches locked dir:1.
          members: [
            { ws: 0, managerIdx: -1 },
            { ws: 0, managerIdx: -1 },
            { ws: 0, managerIdx: -1 },
          ],
          notes: [{ folderIdx: 1, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 1 }],
          locks: [{ kind: "folder", targetIdx: 1 }],
          mode: "deleteWorkspace",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 3,
          budgetWrites: 2,
          budgetReads: 128,
          budgetRanges: 16,
          dropMidWalk: false,
        }),
      },
      {
        name: "range-delete-hits-restrict-on-second-folder",
        enters: ["range-nonleaf-restrict"],
        build: (): WalkHistory => ({
          folders: [
            { ws: 1, parentIdx: -1, tag: 1 },
            { ws: 1, parentIdx: -1, tag: 2 },
          ],
          members: [],
          notes: [{ folderIdx: 0, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 1 }],
          locks: [{ kind: "folder", targetIdx: 1 }],
          mode: "deleteRangeFolders",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 5,
          budgetWrites: 8,
          budgetReads: 128,
          budgetRanges: 16,
          dropMidWalk: false,
        }),
      },
    ],
  },
  resolve: resolveHistory,
  model: (plan) => {
    const restrict = modelRestrictExpectation(plan);
    const blockerSet = new Set(restrict.validBlockerIds);
    return {
      restrict,
      afterUnlock: modelCleanDelete({
        ...plan,
        initial: {
          ...plan.initial,
          locks: plan.initial.locks.filter((l) => !blockerSet.has(l._id)),
        },
      }),
    };
  },
  driver: async (plan, observe) => {
    try {
      // Run once to pause on the first blocker, then actually resume from that
      // exact blocked DB state and saved stack (clearing each blocker as hit).
      const first = await executeCascade(plan, plan.budget, { clearLocksAndRetry: false });
      if (first.state === "restricted-root") observe("reach", "root-restrict");
      if (first.state === "blocked" && plan.mode === "deleteRangeFolders") {
        observe("reach", "range-nonleaf-restrict");
      }
      let afterRetry: RunSummary | null = null;
      if (first.state === "blocked") {
        afterRetry = await executeCascade(plan, plan.budget, { clearLocksAndRetry: true });
        if (plan.mode !== "deleteRangeFolders" && first.steps >= 2) {
          observe("reach", "nested-restrict-retry");
        }
      }
      observe("restrict", {
        threw: null,
        firstState: first.state,
        firstBlocker: first.blockedBy,
        firstSnapshot: first.finalSnapshot,
        orphanedRootsWhileBlocked: first.orphanedRootsWhileBlocked,
        retryState: afterRetry?.state ?? null,
        retrySnapshot: afterRetry?.finalSnapshot ?? null,
      });
    } catch (err) {
      observe("restrict", {
        threw: err instanceof Error ? err.message : String(err),
        firstState: "threw",
        firstBlocker: null,
        firstSnapshot: null,
        orphanedRootsWhileBlocked: [],
        retryState: null,
        retrySnapshot: null,
      });
    }
  },
  check: (plan, observations, expected) => {
    const out = observations.find((o) => o.checkpoint === "restrict")?.value as any;
    if (!out) return violation("restrict", "missing restrict observation", "L4-restrict-and-range");
    if (out.threw !== null) {
      return violation("restrict", `unexpected throw: ${out.threw}`, "L4-restrict-and-range");
    }

    const expectedBlockerFor = (lockId: string) => {
      const lock = plan.initial.locks.find((l) => l._id === lockId);
      if (!lock) return null;
      return lock.workspaceId
        ? {
            table: "locks",
            id: lock._id,
            field: "workspaceId",
            parentTable: "workspaces",
            parentId: lock.workspaceId,
          }
        : {
            table: "locks",
            id: lock._id,
            field: "folderId",
            parentTable: "folders",
            parentId: lock.folderId!,
          };
    };

    if (expected.restrict.rootBlocked) {
      const expectedBlocker = out.firstBlocker?.id
        ? expectedBlockerFor(out.firstBlocker.id)
        : null;
      if (!expectedBlocker || !expected.restrict.validBlockerIds.includes(out.firstBlocker.id)) {
        return violation(
          "restrict",
          `unexpected root blocker: ${JSON.stringify(out.firstBlocker)}`,
          "L4-restrict-and-range",
        );
      }
      return (
        differs("restrict", "L4-restrict-and-range", out.firstState, "restricted-root") ??
        differs("restrict", "L4-restrict-and-range", out.firstBlocker, expectedBlocker) ??
        differs(
          "restrict",
          "L4-restrict-and-range",
          out.firstSnapshot,
          plan.initial,
          "root restrict must leave database unchanged",
        ) ??
        pass
      );
    }

    if (expected.restrict.anyBlocked) {
      const validBlockers = new Set(expected.restrict.validBlockerIds);
      if (out.firstState !== "blocked") {
        return violation(
          "restrict",
          `expected blocked on reachable lock, got ${out.firstState}`,
          "L4-restrict-and-range",
        );
      }
      if (!out.firstBlocker?.id || !validBlockers.has(out.firstBlocker.id)) {
        return violation(
          "restrict",
          `reported unexpected blocker ${JSON.stringify(out.firstBlocker)}`,
          "L4-restrict-and-range",
        );
      }
      const expectedBlocker = expectedBlockerFor(out.firstBlocker.id);
      if (out.orphanedRootsWhileBlocked.length > 0) {
        return violation(
          "restrict",
          `deleteRange left earlier deleted root(s) orphaned while blocked: ${out.orphanedRootsWhileBlocked.join(", ")}`,
          "L4-restrict-and-range",
          { actual: out.orphanedRootsWhileBlocked, expected: [] },
        );
      }
      // The protected parent named by `blockedBy` must still exist in the DB!
      const protectedTableRows: Array<{ _id: string }> =
        out.firstSnapshot?.[out.firstBlocker.parentTable] ?? [];
      if (!protectedTableRows.some((r) => r._id === out.firstBlocker.parentId)) {
        return violation(
          "restrict",
          `protected parent ${out.firstBlocker.parentTable}:${out.firstBlocker.parentId} was deleted despite restrict blocker ${out.firstBlocker.id}`,
          "L4-restrict-and-range",
        );
      }
      return (
        differs("restrict", "L4-restrict-and-range", out.firstBlocker, expectedBlocker) ??
        differs("restrict", "L4-restrict-and-range", out.retryState, "done") ??
        differs(
          "restrict",
          "L4-restrict-and-range",
          out.retrySnapshot,
          expected.afterUnlock.finalSnapshot,
        ) ??
        pass
      );
    }

    return differs("restrict", "L4-restrict-and-range", out.firstState, "done") ?? pass;
  },
  calibrations: [
    {
      name: "rejects-orphaned-range-root-while-blocked",
      law: "L4-restrict-and-range",
      history: { constructed: "range-delete-hits-restrict-on-second-folder" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "restrict"
            ? { ...o, value: { ...(o.value as any), orphanedRootsWhileBlocked: ["dir:0"] } }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 5: Per-step write and frame-push bounds
// ---------------------------------------------------------------------------

oracleProperty({
  id: "cascade-step-bounds",
  owns: ["src/client/walk.ts"],
  law: {
    statement:
      "For every step with write budget W >= 1, read budget >= 2, and range budget R >= 1 + directRestrictRelations (at least 2 on this schema), walk performs at most W writes, pushes at most min(16, W) new frames (0 for leaf range deletes), stops before starting another relation once ranges reach R, stops mid-range-loop once reads reach budget.reads after at least one write, and emits only valid string popped IDs and boolean frame.root flags.",
    authority: "DESIGN.md:128-141, 253-261; src/client/index.ts:budgetFor",
    limits:
      "Assumes budget.ranges >= 1 + directRestrictRelations (a non-leaf range root always checks its restrict relations before deleting). Job-level error clearing on done is verified in example/convex/cascade.test.ts.",
  },
  histories: {
    arbitrary: walkHistoryArb,
    states: [
      "deep-chain-wide-fanout",
      "leaf-range-hits-read-budget",
      "range-budget-cutoff",
      "leaf-range-single-batch",
    ],
    runs: 50,
    fixedSeeds: [505],
    constructed: [
      {
        name: "deep-chain-fanning-out-wide-at-budget-1",
        enters: ["deep-chain-wide-fanout"],
        build: (): WalkHistory => {
          const folders: FolderSpec[] = [];
          for (let i = 0; i < 20; i++) {
            folders.push({ ws: 1, parentIdx: i === 0 ? -1 : i - 1, tag: 1 });
          }
          for (let j = 0; j < 30; j++) {
            folders.push({ ws: 1, parentIdx: 19, tag: 2 });
          }
          return {
            folders,
            members: [],
            notes: [],
            locks: [],
            mode: "deleteFolder",
            targetIdx: 0,
            rangeOp: "lt",
            rangeBound: 3,
            budgetWrites: 1,
            budgetReads: 128,
            budgetRanges: 16,
            dropMidWalk: false,
          };
        },
      },
      {
        name: "leaf-range-stops-after-first-write-when-reads-hit-budget",
        enters: ["leaf-range-hits-read-budget"],
        build: (): WalkHistory => ({
          folders: [{ ws: 1, parentIdx: -1, tag: 1 }],
          members: [],
          notes: [
            { folderIdx: 0, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 1 },
            { folderIdx: 0, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 2 },
            { folderIdx: 0, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 3 },
            { folderIdx: 0, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 4 },
            { folderIdx: 0, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 5 },
          ],
          locks: [],
          mode: "deleteRangeNotes",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 6,
          budgetWrites: 10,
          budgetReads: 5,
          budgetRanges: 16,
          dropMidWalk: false,
        }),
      },
      {
        name: "leaf-range-deletes-full-batch-with-zero-frames",
        enters: ["leaf-range-single-batch"],
        build: (): WalkHistory => ({
          folders: [{ ws: 1, parentIdx: -1, tag: 1 }],
          members: [],
          notes: [
            { folderIdx: 0, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 1 },
            { folderIdx: 0, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 2 },
            { folderIdx: 0, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 3 },
            { folderIdx: 0, authorIdx: -1, backupIdx: -1, auditIdx: -1, tag: 4 },
          ],
          locks: [],
          mode: "deleteRangeNotes",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 6,
          budgetWrites: 10,
          budgetReads: 128,
          budgetRanges: 16,
          dropMidWalk: false,
        }),
      },
      {
        name: "workspace-stops-mid-relations-at-tight-range-budget",
        enters: ["range-budget-cutoff"],
        build: (): WalkHistory => ({
          folders: [
            { ws: 0, parentIdx: -1, tag: 1 },
            { ws: 0, parentIdx: -1, tag: 2 },
          ],
          members: [],
          notes: [],
          locks: [],
          mode: "deleteWorkspace",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 3,
          budgetWrites: 10,
          budgetReads: 128,
          budgetRanges: 6,
          dropMidWalk: false,
        }),
      },
      {
        name: "non-leaf-range-respects-range-budget-across-step-2",
        enters: ["range-budget-cutoff"],
        build: (): WalkHistory => ({
          folders: [
            { ws: 1, parentIdx: -1, tag: 1 },
            { ws: 1, parentIdx: -1, tag: 2 },
          ],
          members: [],
          notes: [],
          locks: [],
          mode: "deleteRangeFolders",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 5,
          budgetWrites: 1,
          budgetReads: 128,
          budgetRanges: 5,
          dropMidWalk: false,
        }),
      },
      {
        name: "non-leaf-range-with-two-restrict-relations-stays-within-budget",
        enters: ["range-budget-cutoff"],
        build: (): WalkHistory => ({
          folders: [
            { ws: 1, parentIdx: -1, tag: 1 },
            { ws: 1, parentIdx: -1, tag: 2 },
            { ws: 1, parentIdx: -1, tag: 3 },
            { ws: 1, parentIdx: -1, tag: 4 },
            { ws: 1, parentIdx: -1, tag: 5 },
          ],
          members: [],
          notes: [],
          locks: [],
          mode: "deleteRangeFolders",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 6,
          budgetWrites: 11,
          budgetReads: 128,
          budgetRanges: 23,
          dropMidWalk: false,
        }),
      },
      {
        name: "non-leaf-range-uses-exact-range-budget-for-second-folder",
        enters: ["range-budget-cutoff"],
        build: (): WalkHistory => ({
          folders: [
            { ws: 1, parentIdx: -1, tag: 1 },
            { ws: 1, parentIdx: -1, tag: 2 },
          ],
          members: [],
          notes: [],
          locks: [],
          mode: "deleteRangeFolders",
          targetIdx: 0,
          rangeOp: "lt",
          rangeBound: 5,
          budgetWrites: 2,
          budgetReads: 128,
          budgetRanges: 10,
          dropMidWalk: false,
        }),
      },
    ],
  },
  resolve: resolveHistory,
  model: (plan) => {
    const matchedLeafNotes =
      plan.mode === "deleteRangeNotes"
        ? plan.initial.notes.filter((n) => matchesRange(n.tag, plan.rangeOp, plan.rangeBound)).length
        : 0;
    const expectReadCutoff =
      plan.mode === "deleteRangeNotes" &&
      matchedLeafNotes >= 2 &&
      plan.budget.writes >= matchedLeafNotes &&
      plan.budget.reads <= matchedLeafNotes;
    const expectSingleBatchLeaf =
      plan.mode === "deleteRangeNotes" &&
      matchedLeafNotes >= 2 &&
      plan.budget.writes > matchedLeafNotes &&
      plan.budget.reads > matchedLeafNotes &&
      plan.budget.ranges >= 3;
    const wsHasNoMembersOrLocks =
      plan.mode === "deleteWorkspace" &&
      !plan.initial.locks.some((l) => l.workspaceId === plan.targetId) &&
      !plan.initial.members.some((m) => m.workspaceId === plan.targetId) &&
      plan.initial.folders.filter((f) => f.workspaceId === plan.targetId).length >= 2;
    const matchedFolders =
      plan.mode === "deleteRangeFolders"
        ? plan.initial.folders.filter((f) => matchesRange(f.tag, plan.rangeOp, plan.rangeBound))
        : [];
    const expectExactTwoFolderRangeFit =
      plan.mode === "deleteRangeFolders" &&
      matchedFolders.length === 2 &&
      plan.initial.notes.length === 0 &&
      plan.initial.locks.length === 0 &&
      plan.initial.folders.every((f) => f.parentId === null) &&
      plan.budget.writes >= 2 &&
      plan.budget.reads >= 20 &&
      plan.budget.ranges === 10;
    return {
      maxAllowedWrites: plan.budget.writes,
      maxAllowedPushed: plan.mode === "deleteRangeNotes" ? 0 : Math.min(16, plan.budget.writes),
      expectReadCutoff,
      expectSingleBatchLeaf,
      expectExactTwoFolderRangeFit,
      matchedLeafNotes,
      tightRangeCap: plan.mode === "deleteRangeFolders" ? 3 : 2,
      expectMinimalNonLeafRead: wsHasNoMembersOrLocks,
    };
  },
  driver: async (plan, observe) => {
    const res = await executeCascade(plan, plan.budget);
    // Also run a single step with tight range budget = 1 + directRestrictRelations.
    const tightCap = plan.mode === "deleteRangeFolders" ? 3 : 2;
    const tightRangeStep = await executeCascade(
      plan,
      { writes: plan.budget.writes, reads: 256, ranges: tightCap },
      { maxSteps: 1 },
    );
    // Single step with reads = 1 on workspace->folders verifies `skip` counts only same-table frames.
    const tightReadStep = await executeCascade(
      plan,
      { writes: plan.budget.writes, reads: 1, ranges: 16 },
      { maxSteps: 1 },
    );

    if (plan.initial.folders.length >= 25 && plan.budget.writes === 1) {
      observe("reach", "deep-chain-wide-fanout");
    }
    const matchedNotes =
      plan.mode === "deleteRangeNotes"
        ? plan.initial.notes.filter((n) => matchesRange(n.tag, plan.rangeOp, plan.rangeBound)).length
        : 0;
    if (
      plan.mode === "deleteRangeNotes" &&
      matchedNotes >= 2 &&
      plan.budget.writes >= matchedNotes &&
      plan.budget.reads <= matchedNotes
    ) {
      observe("reach", "leaf-range-hits-read-budget");
    }
    if (
      plan.mode === "deleteRangeNotes" &&
      matchedNotes >= 2 &&
      plan.budget.writes > matchedNotes &&
      plan.budget.reads > matchedNotes &&
      plan.budget.ranges >= 3
    ) {
      observe("reach", "leaf-range-single-batch");
    }
    if (
      (plan.mode === "deleteWorkspace" && tightRangeStep.maxRangesInStep === 2) ||
      (plan.mode === "deleteRangeFolders" && res.maxRangesInStep <= plan.budget.ranges && res.steps >= 2)
    ) {
      observe("reach", "range-budget-cutoff");
    }

    observe("bounds", {
      steps: res.steps,
      firstStepWrites: res.firstStepWrites,
      maxWritesInStep: res.maxWritesInStep,
      maxRangesInStep: res.maxRangesInStep,
      maxPushedInStep: res.maxPushedInStep,
      invalidPoppedCount: res.invalidPoppedCount,
      invalidFrameRootCount: res.invalidFrameRootCount,
      tightRangeStepRanges: tightRangeStep.maxRangesInStep,
      tightReadStepReads: tightReadStep.firstStepReads,
    });
  },
  check: (plan, observations, expected) => {
    const out = observations.find((o) => o.checkpoint === "bounds")?.value as any;
    if (!out) return violation("bounds", "missing bounds observation", "L5-step-bounds");
    if (out.invalidPoppedCount > 0) {
      return violation("bounds", "walk emitted a non-string popped frameId", "L5-step-bounds");
    }
    if (out.invalidFrameRootCount > 0) {
      return violation("bounds", "walk pushed a row frame without boolean root", "L5-step-bounds");
    }
    if (out.maxWritesInStep > expected.maxAllowedWrites) {
      return violation(
        "bounds",
        `step executed ${out.maxWritesInStep} writes, exceeding budget ${expected.maxAllowedWrites}`,
        "L5-step-bounds",
        { actual: out.maxWritesInStep, expected: expected.maxAllowedWrites },
      );
    }
    if (out.maxPushedInStep > expected.maxAllowedPushed) {
      return violation(
        "bounds",
        `step pushed ${out.maxPushedInStep} frames, exceeding ${expected.maxAllowedPushed}`,
        "L5-step-bounds",
        { actual: out.maxPushedInStep, expected: expected.maxAllowedPushed },
      );
    }
    if (out.maxRangesInStep > plan.budget.ranges) {
      return violation(
        "bounds",
        `step ran ${out.maxRangesInStep} range queries, exceeding budget ${plan.budget.ranges}`,
        "L5-step-bounds",
        { actual: out.maxRangesInStep, expected: plan.budget.ranges },
      );
    }
    if (out.tightRangeStepRanges > expected.tightRangeCap) {
      return violation(
        "bounds",
        `tight range step ran ${out.tightRangeStepRanges} range queries, exceeding cap ${expected.tightRangeCap}`,
        "L5-step-bounds",
        { actual: out.tightRangeStepRanges, expected: expected.tightRangeCap },
      );
    }
    if (expected.expectMinimalNonLeafRead && out.tightReadStepReads !== 1) {
      return violation(
        "bounds",
        `descending from workspace into folders with 0 folder frames on stack should read 1 folder, read ${out.tightReadStepReads}`,
        "L5-step-bounds",
        { actual: out.tightReadStepReads, expected: 1 },
      );
    }
    if (expected.expectReadCutoff && out.firstStepWrites !== 1) {
      return violation(
        "bounds",
        `leaf range hitting read budget should delete 1 doc in step 1, deleted ${out.firstStepWrites}`,
        "L5-step-bounds",
        { actual: out.firstStepWrites, expected: 1 },
      );
    }
    if (expected.expectSingleBatchLeaf && out.firstStepWrites !== expected.matchedLeafNotes) {
      return violation(
        "bounds",
        `leaf range with ample budget should delete all ${expected.matchedLeafNotes} docs in step 1, deleted ${out.firstStepWrites}`,
        "L5-step-bounds",
        { actual: out.firstStepWrites, expected: expected.matchedLeafNotes },
      );
    }
    if (expected.expectExactTwoFolderRangeFit && out.firstStepWrites !== 2) {
      return violation(
        "bounds",
        `2 empty folders fitting exact range budget (10) should delete both in step 1, deleted ${out.firstStepWrites}`,
        "L5-step-bounds",
        { actual: out.firstStepWrites, expected: 2 },
      );
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects-over-budget-frame-push",
      law: "L5-step-bounds",
      history: { constructed: "deep-chain-fanning-out-wide-at-budget-1" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "bounds"
            ? { ...o, value: { ...(o.value as any), maxPushedInStep: 25 } }
            : o,
        ),
    },
  ],
});
