import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  workspaces: defineTable({ name: v.string() }),
  users: defineTable({
    name: v.string(),
    workspaceId: v.id("workspaces"),
  }).index("by_workspaceId", ["workspaceId"]),
  channels: defineTable({
    name: v.string(),
    workspaceId: v.id("workspaces"),
  }).index("by_workspaceId", ["workspaceId"]),
  messages: defineTable({
    body: v.string(),
    channelId: v.id("channels"),
    authorId: v.optional(v.id("users")),
  })
    .index("by_channelId", ["channelId"])
    .index("by_authorId", ["authorId"]),
  reactions: defineTable({
    emoji: v.string(),
    messageId: v.id("messages"),
    userId: v.id("users"),
  })
    .index("by_messageId", ["messageId"])
    .index("by_userId", ["userId"]),
  folders: defineTable({
    name: v.string(),
    workspaceId: v.id("workspaces"),
    parentId: v.union(v.id("folders"), v.null()),
  })
    .index("by_workspaceId", ["workspaceId"])
    .index("by_parentId", ["parentId"]),
  invoices: defineTable({
    amount: v.number(),
    workspaceId: v.id("workspaces"),
  }).index("by_workspaceId", ["workspaceId"]),
  payouts: defineTable({
    amount: v.number(),
    userId: v.id("users"),
  }).index("by_userId", ["userId"]),
  events: defineTable({
    kind: v.string(),
    at: v.number(),
    userId: v.id("users"),
  })
    .index("by_at", ["at"])
    .index("by_userId", ["userId"]),
  // What the example's "trigger" keeps up to date: one row per table.
  rowCounts: defineTable({ table: v.string(), count: v.number() }).index(
    "by_table",
    ["table"],
  ),
});
