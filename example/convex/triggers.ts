import { Triggers } from "convex-helpers/server/triggers";
import type { DataModel, TableNames } from "./_generated/dataModel";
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
 * insert and delete, including deletes executed by `@convex-dev/cascade`.
 *
 * Kept in its own file so both `cascade.ts` (for `rules.step`) and
 * `functions.ts` (for app mutations) can import it without an import cycle.
 */
export const triggers = new Triggers<DataModel>();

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
      await bumpRowCount(ctx, table, -1);
    }
  });
}
