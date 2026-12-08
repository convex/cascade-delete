import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalQuery } from "./_generated/server";
import { cascade } from "./cascade";
import { internalMutation } from "./functions";

const BATCH = 1000;

export const seedStep = internalMutation({
  args: {
    shardIds: v.array(v.id("fsFolders")),
    shardIndex: v.number(),
    offsetInShard: v.number(),
    filesPerShard: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, { shardIds, shardIndex, offsetInShard, filesPerShard }) => {
    if (shardIndex >= shardIds.length) return null;
    const folderId = shardIds[shardIndex];
    const remainingInShard = filesPerShard - offsetInShard;
    const take = Math.min(BATCH, remainingInShard);
    for (let i = 0; i < take; i++) {
      await ctx.db.insert("fsFiles", {
        name: `scale-${shardIndex + 1}-${offsetInShard + i + 1}.bin`,
        folderId,
      });
    }
    const nextOffset = offsetInShard + take;
    if (nextOffset < filesPerShard) {
      await ctx.scheduler.runAfter(0, internal.scaleTest.seedStep, {
        shardIds,
        shardIndex,
        offsetInShard: nextOffset,
        filesPerShard,
      });
    } else if (shardIndex + 1 < shardIds.length) {
      await ctx.scheduler.runAfter(0, internal.scaleTest.seedStep, {
        shardIds,
        shardIndex: shardIndex + 1,
        offsetInShard: 0,
        filesPerShard,
      });
    }
    return null;
  },
});

/**
 * Internal scale benchmark helper: seeds `shards * filesPerShard` files under
 * one root folder sequentially (zero OCC contention on Triggers `rowCounts`).
 */
export const seedScale = internalMutation({
  args: {
    shards: v.optional(v.number()),
    filesPerShard: v.optional(v.number()),
  },
  returns: v.object({
    rootId: v.id("fsFolders"),
    targetFolders: v.number(),
    targetFiles: v.number(),
  }),
  handler: async (ctx, args) => {
    const shards = Math.max(1, Math.min(args.shards ?? 50, 200));
    const filesPerShard = Math.max(1, Math.min(args.filesPerShard ?? 2000, 10_000));
    const rootId = await ctx.db.insert("fsFolders", {
      name: `scale-${shards * filesPerShard}`,
      parentId: null,
    });
    const shardIds = [];
    for (let s = 0; s < shards; s++) {
      shardIds.push(
        await ctx.db.insert("fsFolders", {
          name: `shard-${s + 1}`,
          parentId: rootId,
        }),
      );
    }
    await ctx.scheduler.runAfter(0, internal.scaleTest.seedStep, {
      shardIds,
      shardIndex: 0,
      offsetInShard: 0,
      filesPerShard,
    });
    return {
      rootId,
      targetFolders: shards + 1,
      targetFiles: shards * filesPerShard,
    };
  },
});

export const startDelete = internalMutation({
  args: { rootId: v.id("fsFolders") },
  handler: async (ctx, { rootId }) => {
    const folder = await ctx.db.get("fsFolders", rootId);
    return await cascade.delete(ctx, "fsFolders", rootId, {
      metadata: { name: folder?.name ?? "scale" },
    });
  },
});

export const inspect = internalQuery({
  args: { jobId: v.optional(v.string()) },
  handler: async (ctx, { jobId }) => {
    const readCount = async (table: string) => {
      const row = await ctx.db
        .query("rowCounts")
        .withIndex("by_table", (q) => q.eq("table", table))
        .unique();
      return row?.count ?? 0;
    };
    const [folders, files, locks, job] = await Promise.all([
      readCount("fsFolders"),
      readCount("fsFiles"),
      readCount("fsLocks"),
      jobId ? cascade.status(ctx, jobId) : Promise.resolve(null),
    ]);
    return { rowCounts: { folders, files, locks }, job };
  },
});
