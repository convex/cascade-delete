import { defineCascade } from "@convex-dev/cascade";
import { components, internal } from "./_generated/api";
import { internalMutation } from "./functions";
import schema from "./schema";

const rules = defineCascade(components.cascade, schema, {
  users: { workspaceId: "cascade" },
  channels: { workspaceId: "cascade" },
  messages: { channelId: "cascade", authorId: "setNull" },
  reactions: { messageId: "cascade", userId: "cascade" },
  folders: { workspaceId: "cascade", parentId: "cascade" },
  invoices: { workspaceId: "restrict" },
  payouts: { userId: { action: "restrict", allowPartialBlock: true } },
  events: { userId: "cascade" },
});

export const step = rules.step(internalMutation);
export const cascade = rules.client(internal.cascade.step);
