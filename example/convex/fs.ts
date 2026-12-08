import { v } from "convex/values";
import { internal } from "./_generated/api";
import { query } from "./_generated/server";
import { cascade } from "./cascade";
import { internalMutation, mutation } from "./functions";

const SEED_CHUNK = 500;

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

/** Lists top-level folders (parentId === null). */
export const listRoots = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("fsFolders")
      .withIndex("by_parentId", (q) => q.eq("parentId", null))
      .order("desc")
      .take(100);
  },
});

/** Lists bounded subfolders and files directly inside a folder. */
export const listChildren = query({
  args: {
    folderId: v.id("fsFolders"),
    fileLimit: v.optional(v.number()),
  },
  handler: async (ctx, { folderId, fileLimit }) => {
    const limit = Math.min(Math.max(1, fileLimit ?? 12), 200);
    const subfolders = await ctx.db
      .query("fsFolders")
      .withIndex("by_parentId", (q) => q.eq("parentId", folderId))
      .take(51);
    const rawFiles = await ctx.db
      .query("fsFiles")
      .withIndex("by_folderId", (q) => q.eq("folderId", folderId))
      .take(limit + 1);

    const shownFiles = rawFiles.slice(0, limit);
    const files = await Promise.all(
      shownFiles.map(async (f) => {
        const lock = await ctx.db
          .query("fsLocks")
          .withIndex("by_fileId", (q) => q.eq("fileId", f._id))
          .first();
        return { ...f, lockId: lock?._id ?? null };
      }),
    );

    return {
      subfolders: subfolders.slice(0, 50),
      hasMoreFolders: subfolders.length > 50,
      files,
      hasMoreFiles: rawFiles.length > limit,
    };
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
    const folder = await ctx.db.get("fsFolders", folderId);
    if (!folder) return null;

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
 * Creates a new root folder (or populates an existing folder) with nested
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
    let targetFolderId = parentId;
    if (!targetFolderId) {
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
      // Place a deep lock in the first shard (bottom of the LIFO cascade stack)
      // so big deletes hand off to the background before hitting the blocker.
      const lockLast = Boolean(withDeepLock && b === 0);
      // Insert up to SEED_CHUNK inline for the first shard so expanding works right away;
      // schedule larger shards to keep mutation time crisp.
      const inlineCount = b === 0 ? Math.min(200, n) : 0;
      for (let i = 0; i < inlineCount; i++) {
        const isLocked = lockLast && inlineCount === n && i === inlineCount - 1;
        const fileId = await ctx.db.insert("fsFiles", {
          name: isLocked ? "legal-hold.pdf" : `asset-${i + 1}.parquet`,
          folderId: subId,
        });
        if (isLocked) {
          await ctx.db.insert("fsLocks", { fileId, reason: "Legal hold" });
        }
      }
      if (n > inlineCount) {
        await ctx.scheduler.runAfter(0, internal.fs.seedFilesBatch, {
          folderId: subId,
          remaining: n - inlineCount,
          offset: inlineCount,
          lockLast,
        });
      }
    }

    return targetFolderId;
  },
});

/** Adds or removes a `restrict` lock on a file. */
export const toggleLock = mutation({
  args: { fileId: v.id("fsFiles") },
  returns: v.boolean(),
  handler: async (ctx, { fileId }) => {
    const existing = await ctx.db
      .query("fsLocks")
      .withIndex("by_fileId", (q) => q.eq("fileId", fileId))
      .first();
    if (existing) {
      await ctx.db.delete("fsLocks", existing._id);
      return false;
    }
    await ctx.db.insert("fsLocks", { fileId, reason: "Legal hold" });
    return true;
  },
});

/** Deletes a folder and everything nested underneath via `@convex-dev/cascade`. */
export const deleteFolder = mutation({
  args: { id: v.id("fsFolders") },
  handler: async (ctx, { id }) => {
    const folder = await ctx.db.get("fsFolders", id);
    return await cascade.delete(ctx, "fsFolders", id, {
      metadata: { name: folder?.name ?? "folder" },
    });
  },
});

/** Deletes a single file via `@convex-dev/cascade` (enforces `fsLocks` restrict). */
export const deleteFile = mutation({
  args: { id: v.id("fsFiles") },
  handler: async (ctx, { id }) => {
    const file = await ctx.db.get("fsFiles", id);
    return await cascade.delete(ctx, "fsFiles", id, {
      metadata: { name: file?.name ?? "file" },
    });
  },
});

/** Clears a blocking `fsLocks` document and resumes the paused cascade job. */
export const unlockAndRetry = mutation({
  args: {
    jobId: v.string(),
    lockId: v.id("fsLocks"),
  },
  returns: v.null(),
  handler: async (ctx, { jobId, lockId }) => {
    const lock = await ctx.db.get("fsLocks", lockId);
    if (lock) await ctx.db.delete("fsLocks", lockId);
    await cascade.retry(ctx, jobId);
    return null;
  },
});

/** Recent cascade delete jobs for the right-hand Deletion Queue. */
export const listJobs = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => await cascade.list(ctx, { limit: limit ?? 30 }),
});

export const cancelJob = mutation({
  args: { jobId: v.string() },
  returns: v.null(),
  handler: async (ctx, { jobId }) => {
    await cascade.cancel(ctx, jobId);
    return null;
  },
});

export const retryJob = mutation({
  args: { jobId: v.string() },
  returns: v.null(),
  handler: async (ctx, { jobId }) => {
    await cascade.retry(ctx, jobId);
    return null;
  },
});

export const cleanupJobs = mutation({
  args: {},
  handler: async (ctx) => await cascade.cleanup(ctx, { olderThanMs: 0 }),
});
