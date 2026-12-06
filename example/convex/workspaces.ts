import { v } from "convex/values";
import { query } from "./_generated/server";
import { cascade } from "./cascade";
import { mutation } from "./functions";

export const create = mutation({
  args: { name: v.string() },
  returns: v.id("workspaces"),
  handler: async (ctx, { name }) => await ctx.db.insert("workspaces", { name }),
});

/** Deletes a workspace and everything in it, however big. */
export const remove = mutation({
  args: { id: v.id("workspaces") },
  returns: v.object({
    status: v.string(),
    jobId: v.optional(v.string()),
    deleted: v.number(),
    nulled: v.number(),
  }),
  handler: async (ctx, { id }) => await cascade.delete(ctx, "workspaces", id),
});

/** Progress of a workspace delete, for a progress bar. */
export const deleteStatus = query({
  args: { id: v.id("workspaces") },
  handler: async (ctx, { id }) => await cascade.statusFor(ctx, id),
});

/** Carries on a delete that stopped on a restrict rule, once it's cleared. */
export const retryDelete = mutation({
  args: { jobId: v.string() },
  returns: v.null(),
  handler: async (ctx, { jobId }) => {
    await cascade.retry(ctx, jobId);
    return null;
  },
});

/** Stops a workspace delete. What's already deleted stays deleted. */
export const cancelDelete = mutation({
  args: { jobId: v.string() },
  returns: v.null(),
  handler: async (ctx, { jobId }) => {
    await cascade.cancel(ctx, jobId);
    return null;
  },
});

/** Prunes old finished jobs (normally run by the component's daily cron). */
export const cleanupJobs = mutation({
  args: { olderThanMs: v.optional(v.number()), maxDeletes: v.optional(v.number()) },
  returns: v.object({
    deletedJobs: v.number(),
    deletedRows: v.number(),
    hasMore: v.boolean(),
  }),
  handler: async (ctx, args) => await cascade.cleanup(ctx, args),
});
