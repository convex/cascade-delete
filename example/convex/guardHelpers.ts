import { v } from "convex/values";
import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { internal } from "./_generated/api";
import { internalMutation as rawInternalMutation } from "./_generated/server";
import { cascade, rules } from "./cascade";
import { internalMutation, mutation } from "./functions";
import { triggers } from "./triggers";

export const rawDeleteWorkspaceTwoArg = mutation({
  args: { id: v.id("workspaces") },
  handler: async (ctx, { id }) => {
    // eslint-disable-next-line @convex-dev/cascade-delete/no-direct-delete -- intentionally testing runtime guard
    await ctx.db.delete("workspaces", id);
  },
});

export const rawDeleteWorkspaceOneArg = mutation({
  args: { id: v.id("workspaces") },
  handler: async (ctx, { id }) => {
    // eslint-disable-next-line @convex-dev/explicit-table-ids, @convex-dev/cascade-delete/no-direct-delete -- intentionally testing 1-arg runtime guard
    await ctx.db.delete(id);
  },
});

export const deleteLeafReaction = mutation({
  args: { id: v.id("reactions") },
  handler: async (ctx, { id }) => {
    await ctx.db.delete("reactions", id);
  },
});

/** Proves `rules.step(guardedInternalMutation)` works with `triggers.wrapDB(cascade.wrapDB(ctx))`. */
export const guardedStep = rules.step(internalMutation);
const guardedClient = rules.client(internal.guardHelpers.guardedStep);

export const removeViaGuardedStep = mutation({
  args: { id: v.id("workspaces") },
  handler: async (ctx, { id }) => await guardedClient.delete(ctx, "workspaces", id),
});

/** Proves `cascade.wrapDB(triggers.wrapDB(ctx))` (reverse order) also works cleanly for `cascade.step`. */
const outerGuardInternalMutation = customMutation(
  rawInternalMutation,
  customCtx((ctx) => cascade.wrapDB(triggers.wrapDB(ctx))),
);
export const outerGuardStep = rules.step(outerGuardInternalMutation);
const outerGuardClient = rules.client(internal.guardHelpers.outerGuardStep);

export const removeViaOuterGuardStep = mutation({
  args: { id: v.id("workspaces") },
  handler: async (ctx, { id }) => await outerGuardClient.delete(ctx, "workspaces", id),
});
