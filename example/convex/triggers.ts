import { Triggers } from "convex-helpers/server/triggers";
import type { DataModel, Doc, Id, TableNames } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";

const TRACKED_TABLES: ReadonlyArray<Exclude<TableNames, "rowCounts">> = [
  "workspaces",
  "users",
  "channels",
  "messages",
  "reactions",
  "folders",
  "invoices",
  "payouts",
  "events",
  "fsFolders",
  "fsFiles",
  "fsLocks",
];

// Tracks "heavy" message deletes per mutation transaction for the adaptive
// batch-shrinking test. Keyed on `ctx.innerDb`, which is unique per mutation.
const heavyDeletesByTx = new WeakMap<object, number>();

async function bumpRowCount(ctx: MutationCtx, table: string, by: number) {
  const row = await ctx.db
    .query("rowCounts")
    .withIndex("by_table", (q) => q.eq("table", table))
    .unique();
  if (row) {
    await ctx.db.patch("rowCounts", row._id, { count: row.count + by });
  } else {
    await ctx.db.insert("rowCounts", { table, count: by });
  }
}

/**
 * Real convex-helpers Triggers: keeps `rowCounts` accurate across every
 * insert and delete, including deletes executed by `@convex-dev/cascade-delete`.
 *
 * Kept in its own file so both `cascade.ts` (for `rules.step`) and
 * `functions.ts` (for app mutations) can import it without an import cycle.
 */
export const triggers = new Triggers<DataModel>();

/**
 * Tests set this to stand in for an app trigger that does more work when an
 * event is deleted (deleting another row, starting another delete). Nothing
 * sets it outside tests.
 */
export const testHooks: {
  onEventDelete?: (ctx: MutationCtx, event: Doc<"events">) => Promise<void>;
} = {};

for (const table of TRACKED_TABLES) {
  triggers.register(table, async (ctx, change) => {
    if (change.operation === "insert") {
      await bumpRowCount(ctx, table, 1);
    } else if (change.operation === "delete") {
      if (table === "messages") {
        const body = (change.oldDoc as { body?: string }).body;
        if (body === "explode") throw new Error("trigger failed");
        if (body === "heavy") {
          const count = (heavyDeletesByTx.get(ctx.innerDb) ?? 0) + 1;
          heavyDeletesByTx.set(ctx.innerDb, count);
          if (count > 2) throw new Error("batch too large for heavy rows");
        }
      }
      // Test hook: a trigger that mistakenly tries to bypass cascade by
      // calling ctx.db.delete("workspaces", ...) when a user is deleted.
      if (table === "users") {
        const userDoc = change.oldDoc as { name?: string; workspaceId: Id<"workspaces"> };
        if (userDoc.name === "rogue-trigger") {
          // eslint-disable-next-line @convex-dev/cascade-delete/no-direct-delete -- intentionally testing runtime guard inside triggers
          await ctx.db.delete("workspaces", userDoc.workspaceId);
        }
      }
      // Test hook: a trigger on a leaf table (reactions) that tries to bypass
      // cascade by directly deleting the message it pointed at.
      if (table === "reactions") {
        const reactionDoc = change.oldDoc as { emoji?: string; messageId: Id<"messages"> };
        if (reactionDoc.emoji === "rogue") {
          // eslint-disable-next-line @convex-dev/cascade-delete/no-direct-delete -- intentionally testing runtime guard inside triggers
          await ctx.db.delete("messages", reactionDoc.messageId);
        }
      }
      if (table === "events") {
        await testHooks.onEventDelete?.(ctx, change.oldDoc as Doc<"events">);
      }
      await bumpRowCount(ctx, table, -1);
    }
  });
}
