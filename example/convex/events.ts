import { v } from "convex/values";
import { internalMutation } from "./functions";
import { cascade } from "./cascade";

const DAY = 24 * 60 * 60 * 1000;

/** TTL: drop events older than 30 days. crons.ts runs this hourly. */
export const purgeOld = internalMutation({
  args: {},
  handler: async (ctx) =>
    await cascade.deleteRange(ctx, "events", "by_at", (q) => q.lt("at", Date.now() - 30 * DAY)),
});

/** Drops the messages nobody is the author of any more. */
export const purgeUnauthored = internalMutation({
  args: {},
  handler: async (ctx) =>
    await cascade.deleteRange(ctx, "messages", "by_authorId", (q) => q.eq("authorId", undefined)),
});

/** Drops one user's events and leaves the user. */
export const purgeUserEvents = internalMutation({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) =>
    await cascade.deleteRange(ctx, "events", "by_userId", (q) => q.eq("userId", userId)),
});
