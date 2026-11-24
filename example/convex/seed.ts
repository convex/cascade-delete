import { v } from "convex/values";
import { internalMutation } from "./functions";

/** Fills a workspace with users, channels, messages, reactions and folders. */
export const workspace = internalMutation({
  args: {
    name: v.string(),
    users: v.number(),
    channels: v.number(),
    messagesPerChannel: v.number(),
    reactionsPerMessage: v.optional(v.number()),
    folderDepth: v.optional(v.number()),
    eventsPerUser: v.optional(v.number()),
    eventsAt: v.optional(v.number()),
  },
  returns: v.object({
    workspaceId: v.id("workspaces"),
    userIds: v.array(v.id("users")),
  }),
  handler: async (ctx, args) => {
    const workspaceId = await ctx.db.insert("workspaces", { name: args.name });
    const userIds = [];
    for (let i = 0; i < args.users; i++) {
      userIds.push(await ctx.db.insert("users", { name: `user ${i}`, workspaceId }));
      for (let e = 0; e < (args.eventsPerUser ?? 0); e++) {
        await ctx.db.insert("events", {
          kind: "login",
          at: args.eventsAt ?? 0,
          userId: userIds[i],
        });
      }
    }
    for (let c = 0; c < args.channels; c++) {
      const channelId = await ctx.db.insert("channels", { name: `#${c}`, workspaceId });
      for (let m = 0; m < args.messagesPerChannel; m++) {
        const messageId = await ctx.db.insert("messages", {
          body: `message ${m}`,
          channelId,
          authorId: userIds.length ? userIds[m % userIds.length] : undefined,
        });
        for (let r = 0; r < (args.reactionsPerMessage ?? 0); r++) {
          await ctx.db.insert("reactions", {
            emoji: "👍",
            messageId,
            userId: userIds[r % userIds.length],
          });
        }
      }
    }
    let parentId = null;
    for (let d = 0; d < (args.folderDepth ?? 0); d++) {
      parentId = await ctx.db.insert("folders", { name: `depth ${d}`, workspaceId, parentId });
    }
    return { workspaceId, userIds };
  },
});
