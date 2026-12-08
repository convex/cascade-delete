import { ConvexError, v } from "convex/values";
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

/** Progress of a specific delete job, for `useCascadeDelete`. */
export const jobStatus = query({
  args: { jobId: v.string() },
  handler: async (ctx, { jobId }) => await cascade.status(ctx, jobId),
});

/** Recent cascade delete jobs, newest first, for an admin view (`useCascadeJobs`). */
export const listJobs = query({
  args: {
    state: v.optional(
      v.union(
        v.literal("running"),
        v.literal("blocked"),
        v.literal("failed"),
        v.literal("canceled"),
        v.literal("done"),
      ),
    ),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => await cascade.list(ctx, args),
});

/** Carries on a workspace delete that stopped on a restrict rule, once it's cleared. */
export const retryDelete = mutation({
  args: { jobId: v.string() },
  returns: v.null(),
  handler: async (ctx, { jobId }) => {
    const job = await cascade.status(ctx, jobId);
    if (!job || job.target.table !== "workspaces") {
      throw new ConvexError("Workspace cascade job not found");
    }
    await cascade.retry(ctx, jobId);
    return null;
  },
});

/** Stops a workspace delete. What's already deleted stays deleted. */
export const cancelDelete = mutation({
  args: { jobId: v.string() },
  returns: v.null(),
  handler: async (ctx, { jobId }) => {
    const job = await cascade.status(ctx, jobId);
    if (!job || job.target.table !== "workspaces") {
      throw new ConvexError("Workspace cascade job not found");
    }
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
