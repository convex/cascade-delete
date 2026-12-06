import { defineCascade } from "@convex-dev/cascade";
import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { components, internal } from "./_generated/api";
import { internalMutation as rawInternalMutation } from "./_generated/server";
import schema from "./schema";
import { triggers } from "./triggers";

const triggeredInternalMutation = customMutation(
  rawInternalMutation,
  customCtx(triggers.wrapDB),
);

export const rules = defineCascade(components.cascade, schema, {
  users: { workspaceId: "cascade" },
  channels: { workspaceId: "cascade" },
  messages: { channelId: "cascade", authorId: "setNull" },
  reactions: { messageId: "cascade", userId: "cascade" },
  folders: { workspaceId: "cascade", parentId: "cascade" },
  invoices: { workspaceId: "restrict" },
  payouts: { userId: { action: "restrict", allowPartialBlock: true } },
  events: { userId: "cascade" },
});

export const step = rules.step(triggeredInternalMutation);
export const cascade = rules.client(internal.cascade.step);
