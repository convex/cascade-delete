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
    // eslint-disable-next-line @convex-dev/cascade/no-direct-delete -- intentionally testing runtime guard
    await ctx.db.delete("workspaces", id);
  },
});

export const rawDeleteWorkspaceOneArg = mutation({
  args: { id: v.id("workspaces") },
  handler: async (ctx, { id }) => {
    // eslint-disable-next-line @convex-dev/explicit-table-ids, @convex-dev/cascade/no-direct-delete -- intentionally testing 1-arg runtime guard
    await ctx.db.delete(id);
  },
});

export const deleteLeafReaction = mutation({
  args: { id: v.id("reactions") },
  handler: async (ctx, { id }) => {
    await ctx.db.delete("reactions", id);
  },
});

/** Proves `rules.step(guardedInternalMutation)` unwraps `cascade.wrapDB` while keeping `Triggers` active. */
export const guardedStep = rules.step(internalMutation);
const guardedClient = rules.client(internal.guardHelpers.guardedStep);

export const removeViaGuardedStep = mutation({
  args: { id: v.id("workspaces") },
  handler: async (ctx, { id }) => await guardedClient.delete(ctx, "workspaces", id),
});

/** Intentionally wrong wrapper order (`triggers` outside `cascade`) to verify the helpful error. */
const wrongOrderInternalMutation = customMutation(
  rawInternalMutation,
  customCtx((ctx) => triggers.wrapDB(cascade.wrapDB(ctx))),
);
export const wrongOrderStep = rules.step(wrongOrderInternalMutation);
const wrongOrderClient = rules.client(internal.guardHelpers.wrongOrderStep);

export const removeViaWrongOrderStep = mutation({
  args: { id: v.id("workspaces") },
  handler: async (ctx, { id }) => await wrongOrderClient.delete(ctx, "workspaces", id),
});
