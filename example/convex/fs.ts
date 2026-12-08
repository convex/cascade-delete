import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Status } from "@convex-dev/cascade-delete";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type MutationCtx } from "./_generated/server";
import { cascade } from "./cascade";
import { internalMutation, mutation } from "./functions";

const SEED_CHUNK = 500;
const FS_TABLES = new Set(["fsFolders", "fsFiles"]);

function isFsJob(job: Status | null | undefined): job is Status {
  return Boolean(job && FS_TABLES.has(job.target.table));
}

/**
 * Verifies a folder and every ancestor up to root still exist and aren't
 * currently being deleted by a background cascade job.
 */
async function isFolderLive(ctx: MutationCtx, folderId: Id<"fsFolders">): Promise<boolean> {
  let current: Id<"fsFolders"> | null = folderId;
  const seen = new Set<string>();
  while (current !== null) {
    if (seen.has(current)) return false;
    seen.add(current);
    const doc: Doc<"fsFolders"> | null = await ctx.db.get("fsFolders", current);
    if (!doc) return false;
    if (await cascade.isDeleting(ctx, current)) return false;
    current = doc.parentId;
  }
  return true;
}

/** Live Triggers-maintained document counts for the file-system tables. */
export const summary = query({
  args: {},
  returns: v.object({
    folders: v.number(),
    files: v.number(),
    locks: v.number(),
  }),
  handler: async (ctx) => {
    const readCount = async (table: string) => {
      const row = await ctx.db
        .query("rowCounts")
        .withIndex("by_table", (q) => q.eq("table", table))
        .unique();
      return Math.max(0, row?.count ?? 0);
    };
    const [folders, files, locks] = await Promise.all([
      readCount("fsFolders"),
      readCount("fsFiles"),
      readCount("fsLocks"),
    ]);
    return { folders, files, locks };
  },
});

/** Paginated top-level folders (parentId === null), newest first. */
export const listRoots = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) => {
    return await ctx.db
      .query("fsFolders")
      .withIndex("by_parentId", (q) => q.eq("parentId", null))
      .order("desc")
      .paginate(paginationOpts);
  },
});

/** Paginated direct subfolders inside a folder. */
export const listSubfolders = query({
  args: {
    folderId: v.id("fsFolders"),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, { folderId, paginationOpts }) => {
    return await ctx.db
      .query("fsFolders")
      .withIndex("by_parentId", (q) => q.eq("parentId", folderId))
      .paginate(paginationOpts);
  },
});

/** Paginated files directly inside a folder, with lock status hydrated. */
export const listFiles = query({
  args: {
    folderId: v.id("fsFolders"),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, { folderId, paginationOpts }) => {
    const page = await ctx.db
      .query("fsFiles")
      .withIndex("by_folderId", (q) => q.eq("folderId", folderId))
      .paginate(paginationOpts);
    const enriched = await Promise.all(
      page.page.map(async (file) => {
        const lock = await ctx.db
          .query("fsLocks")
          .withIndex("by_fileId", (q) => q.eq("fileId", file._id))
          .first();
        return { ...file, lockId: lock?._id ?? null };
      }),
    );
    return { ...page, page: enriched };
  },
});

/** Internal batch helper so seeding 1k-10k+ files never hits mutation limits. */
export const seedFilesBatch = internalMutation({
  args: {
    folderId: v.id("fsFolders"),
    remaining: v.number(),
    offset: v.number(),
    lockLast: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, { folderId, remaining, offset, lockLast }) => {
    if (remaining <= 0) return null;
    if (!(await isFolderLive(ctx, folderId))) return null;

    const take = Math.min(SEED_CHUNK, remaining);
    const isFinalChunk = remaining <= SEED_CHUNK;
    for (let i = 0; i < take; i++) {
      const idx = offset + i + 1;
      const isLocked = lockLast && isFinalChunk && i === take - 1;
      const fileId = await ctx.db.insert("fsFiles", {
        name: isLocked ? "legal-hold.pdf" : `asset-${idx}.parquet`,
        folderId,
      });
      if (isLocked) {
        await ctx.db.insert("fsLocks", { fileId, reason: "Legal hold" });
      }
    }
    if (!isFinalChunk) {
      await ctx.scheduler.runAfter(0, internal.fs.seedFilesBatch, {
        folderId,
        remaining: remaining - take,
        offset: offset + take,
        lockLast,
      });
    }
    return null;
  },
});

/**
 * Creates a new root folder (or populates an existing live folder) with nested
 * subfolders and `count` files (100, 1000, 5000, etc.).
 */
export const seedTree = mutation({
  args: {
    name: v.optional(v.string()),
    parentId: v.optional(v.id("fsFolders")),
    count: v.number(),
    withDeepLock: v.optional(v.boolean()),
  },
  returns: v.id("fsFolders"),
  handler: async (ctx, { name, parentId, count, withDeepLock }) => {
    const total = Math.min(Math.max(0, Math.floor(count)), 20_000);
    // Keep public playground bounded so visitors can't exhaust demo storage.
    if (process.env.DEMO_RESET === "1") {
      const fileCountRow = await ctx.db
        .query("rowCounts")
        .withIndex("by_table", (q) => q.eq("table", "fsFiles"))
        .unique();
      const currentFiles = Math.max(0, fileCountRow?.count ?? 0);
      if (currentFiles + total > 25_000) {
        throw new ConvexError(
          "Public playground cap (25,000 files) reached — delete a folder first.",
        );
      }
    }
    let targetFolderId = parentId;
    if (targetFolderId) {
      if (!(await isFolderLive(ctx, targetFolderId))) {
        throw new ConvexError("Folder no longer exists or is being deleted");
      }
    } else {
      targetFolderId = await ctx.db.insert("fsFolders", {
        name: name?.trim() || `folder-${Date.now().toString(36).slice(-4)}`,
        parentId: null,
      });
    }

    if (total === 0) return targetFolderId;

    const buckets = total >= 1000 ? 4 : total >= 100 ? 3 : 1;
    const perBucket = Math.floor(total / buckets);
    const remainder = total - perBucket * buckets;

    for (let b = 0; b < buckets; b++) {
      const n = perBucket + (b === 0 ? remainder : 0);
      if (n <= 0) continue;
      const subId = await ctx.db.insert("fsFolders", {
        name: `shard-${b + 1}-${Date.now().toString(36).slice(-3)}`,
        parentId: targetFolderId,
      });
      // Place a deep lock in the last shard so big deletes hand off to the
      // background before hitting the blocker. Insert the locked file and its
      // lock synchronously here so a delete immediately after `seedTree` can
      // never race ahead of the requested legal hold.
      const lockLast = Boolean(withDeepLock && b === buckets - 1);
      if (lockLast) {
        const lockedFileId = await ctx.db.insert("fsFiles", {
          name: "legal-hold.pdf",
          folderId: subId,
        });
        await ctx.db.insert("fsLocks", { fileId: lockedFileId, reason: "Legal hold" });
      }
      const unlockedCount = lockLast ? n - 1 : n;
      const inlineCount = b === 0 ? Math.min(200, unlockedCount) : 0;
      for (let i = 0; i < inlineCount; i++) {
        await ctx.db.insert("fsFiles", {
          name: `asset-${i + 1}.parquet`,
          folderId: subId,
        });
      }
      if (unlockedCount > inlineCount) {
        await ctx.scheduler.runAfter(0, internal.fs.seedFilesBatch, {
          folderId: subId,
          remaining: unlockedCount - inlineCount,
          offset: inlineCount,
          lockLast: false,
        });
      }
    }

    return targetFolderId;
  },
});

/**
 * Idempotently sets or clears a `restrict` lock on a live file.
 * Safe against stale clicks on deleted files and rapid repeated clicks.
 */
export const setLock = mutation({
  args: { fileId: v.id("fsFiles"), locked: v.boolean() },
  returns: v.boolean(),
  handler: async (ctx, { fileId, locked }) => {
    const existing = await ctx.db
      .query("fsLocks")
      .withIndex("by_fileId", (q) => q.eq("fileId", fileId))
      .collect();

    if (!locked) {
      for (const lock of existing) {
        await ctx.db.delete("fsLocks", lock._id);
      }
      return false;
    }

    const file = await ctx.db.get("fsFiles", fileId);
    if (!file || !(await isFolderLive(ctx, file.folderId))) {
      return false;
    }
    if (existing.length === 0) {
      await ctx.db.insert("fsLocks", { fileId, reason: "Legal hold" });
    }
    return true;
  },
});

/** Deletes a folder and everything nested underneath via `@convex-dev/cascade-delete`. */
export const deleteFolder = mutation({
  args: { id: v.id("fsFolders") },
  handler: async (ctx, { id }) => {
    const folder = await ctx.db.get("fsFolders", id);
    return await cascade.delete(ctx, "fsFolders", id, {
      metadata: { name: folder?.name ?? "folder" },
    });
  },
});

/** Deletes a single file via `@convex-dev/cascade-delete` (enforces `fsLocks` restrict). */
export const deleteFile = mutation({
  args: { id: v.id("fsFiles") },
  handler: async (ctx, { id }) => {
    const file = await ctx.db.get("fsFiles", id);
    return await cascade.delete(ctx, "fsFiles", id, {
      metadata: { name: file?.name ?? "file" },
    });
  },
});

/**
 * Clears ONLY the specific `fsLocks` document the user saw blocking `jobId`
 * and resumes it. If the job has already moved on to a different blocker
 * (e.g. a stale second-tab click), this is a safe no-op.
 */
export const unlockAndRetry = mutation({
  args: {
    jobId: v.string(),
    expectedLockId: v.id("fsLocks"),
  },
  returns: v.null(),
  handler: async (ctx, { jobId, expectedLockId }) => {
    const job = await cascade.status(ctx, jobId);
    if (!isFsJob(job)) {
      throw new ConvexError("File-system cascade job not found");
    }
    if (
      job.state !== "blocked" ||
      job.blockedBy?.table !== "fsLocks" ||
      job.blockedBy.id !== expectedLockId
    ) {
      return null;
    }
    const lock = await ctx.db.get("fsLocks", expectedLockId);
    if (lock) await ctx.db.delete("fsLocks", expectedLockId);
    await cascade.retry(ctx, jobId);
    return null;
  },
});

/**
 * Cursor-paginated file-system cascade jobs for one state (`running`, `blocked`,
 * `failed`, `done`, or `canceled`). Uses `by_table_state` at the index level so
 * unrelated tables never consume slots and there is no hard row ceiling.
 */
export const listJobsByState = query({
  args: {
    state: v.union(
      v.literal("running"),
      v.literal("blocked"),
      v.literal("failed"),
      v.literal("canceled"),
      v.literal("done"),
    ),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, { state, paginationOpts }) => {
    return await cascade.listPage(ctx, {
      table: "fsFolders",
      state,
      numItems: paginationOpts.numItems,
      cursor: paginationOpts.cursor,
    });
  },
});

/**
 * Recent finished (`done` / `canceled`) file-system cascade jobs only.
 * Never returns active jobs, and cannot be crowded out by older running jobs.
 */
export const listFinishedJobs = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const cap = Math.min(Math.max(0, Math.floor(limit ?? 30)), 200);
    if (cap === 0) return [];
    const tables = ["fsFolders", "fsFiles"] as const;
    const states = ["done", "canceled"] as const;
    const buckets = await Promise.all(
      tables.flatMap((table) =>
        states.map((state) => cascade.list(ctx, { table, state, limit: cap })),
      ),
    );
    return buckets
      .flat()
      .sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt))
      .slice(0, cap);
  },
});

/** Resumes a blocked or failed file-system cascade job. */
export const retryJob = mutation({
  args: { jobId: v.string() },
  returns: v.null(),
  handler: async (ctx, { jobId }) => {
    const job = await cascade.status(ctx, jobId);
    if (!isFsJob(job)) {
      throw new ConvexError("File-system cascade job not found");
    }
    await cascade.retry(ctx, jobId);
    return null;
  },
});
