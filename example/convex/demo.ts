import { v } from "convex/values";
import { internal } from "./_generated/api";
import { cascade } from "./cascade";
import { internalMutation } from "./functions";

// Public playground deployment safety: when DEMO_RESET=1 is set on the hosted
// demo deployment, reset to a fresh tree every hour and prune old finished jobs.
// Elsewhere (local dev, tests), this is a no-op.
export const seedInitial = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const existing = await ctx.db
      .query("fsFolders")
      .withIndex("by_parentId", (q) => q.eq("parentId", null))
      .first();
    if (existing) return null;

    const specs = [
      { name: "media-assets", count: 600, withDeepLock: false },
      { name: "customer-exports", count: 400, withDeepLock: true },
      { name: "design-docs", count: 45, withDeepLock: false },
    ];

    for (const spec of specs) {
      const rootId = await ctx.db.insert("fsFolders", {
        name: spec.name,
        parentId: null,
      });
      const buckets = spec.count >= 100 ? 3 : 1;
      const perBucket = Math.floor(spec.count / buckets);
      const remainder = spec.count - perBucket * buckets;
      for (let b = 0; b < buckets; b++) {
        const n = perBucket + (b === 0 ? remainder : 0);
        const subId = await ctx.db.insert("fsFolders", {
          name: `shard-${b + 1}`,
          parentId: rootId,
        });
        await ctx.scheduler.runAfter(0, internal.fs.seedFilesBatch, {
          folderId: subId,
          remaining: n,
          offset: 0,
          lockLast: Boolean(spec.withDeepLock && b === buckets - 1),
        });
      }
    }
    return null;
  },
});

/** Clears all fsLocks + cancels/clears fsFolders for a clean hourly demo reset. */
export const resetPlayground = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    if (process.env.DEMO_RESET !== "1") return null;

    // Clear all locks first so cascading roots won't block.
    const locks = await ctx.db.query("fsLocks").take(500);
    for (const lock of locks) {
      await ctx.db.delete("fsLocks", lock._id);
    }

    // Retry any blocked fsFolders jobs so they drain cleanly.
    const blocked = await cascade.list(ctx, { table: "fsFolders", state: "blocked", limit: 100 });
    for (const job of blocked) {
      await cascade.retry(ctx, job.jobId);
    }

    // Cascade-delete all current root folders.
    const roots = await ctx.db
      .query("fsFolders")
      .withIndex("by_parentId", (q) => q.eq("parentId", null))
      .take(100);
    for (const root of roots) {
      await cascade.delete(ctx, "fsFolders", root._id, { metadata: { name: root.name } });
    }

    // Prune finished jobs older than 1 hour.
    await cascade.cleanup(ctx, { olderThanMs: 60 * 60 * 1000 });

    // Re-seed fresh starter folders once deletes settle.
    await ctx.scheduler.runAfter(15_000, internal.demo.seedInitial, {});
    return null;
  },
});
