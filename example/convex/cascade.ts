import { defineCascade } from "@convex-dev/cascade-delete";
import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { components, internal } from "./_generated/api";
import { internalMutation as rawInternalMutation } from "./_generated/server";
import schema from "./schema";
import { triggers } from "./triggers";

export const rules = defineCascade(components.cascadeDelete, schema, {
  users: { workspaceId: "cascade" },
  channels: { workspaceId: "cascade" },
  messages: { channelId: "cascade", authorId: "setNull" },
  reactions: { messageId: "cascade", userId: "cascade" },
  folders: { workspaceId: "cascade", parentId: "cascade" },
  invoices: { workspaceId: "restrict" },
  payouts: { userId: { action: "restrict", allowPartialBlock: true } },
  events: { userId: "cascade" },
  fsFolders: { parentId: "cascade" },
  fsFiles: { folderId: "cascade" },
  fsLocks: { fileId: { action: "restrict", allowPartialBlock: true } },
});

const stepInternalMutation = customMutation(
  rawInternalMutation,
  customCtx((ctx) => triggers.wrapDB(rules.wrapDB(ctx))),
);

export const step = rules.step(stepInternalMutation);
export const cascade = rules.client(internal.cascade.step);
