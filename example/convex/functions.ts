import {
  internalMutation as rawInternalMutation,
  mutation as rawMutation,
  type MutationCtx,
} from "./_generated/server";

/**
 * A stand-in for convex-helpers Triggers: wraps ctx.db so every insert and
 * delete keeps rowCounts right. Deletes that skip this wrapper would leave
 * the counts wrong, which is why the cascade step is built with it.
 */
function counted(ctx: MutationCtx): MutationCtx {
  let heavyDeletes = 0;
  const bump = async (table: string, by: number) => {
    if (table === "rowCounts") return;
    const row = await ctx.db
      .query("rowCounts")
      .withIndex("by_table", (q) => q.eq("table", table))
      .unique();
    if (row) await ctx.db.patch("rowCounts", row._id, { count: row.count + by });
    else await ctx.db.insert("rowCounts", { table, count: by });
  };
  const db = Object.create(ctx.db) as MutationCtx["db"];
  db.insert = (async (table: any, value: any) => {
    const id = await ctx.db.insert(table, value);
    await bump(table, 1);
    return id;
  }) as any;
  db.delete = (async (table: any, id?: any) => {
    // Test hooks for failure and adaptive batch shrinking.
    if (table === "messages") {
      const body = (await ctx.db.get("messages", id))?.body;
      if (body === "explode") throw new Error("trigger failed");
      if (body === "heavy" && ++heavyDeletes > 2) {
        throw new Error("batch too large for heavy rows");
      }
    }
    await ctx.db.delete(table, id);
    await bump(table, -1);
  }) as any;
  return { ...ctx, db };
}

export const internalMutation: typeof rawInternalMutation = ((def: any) =>
  rawInternalMutation({
    ...def,
    handler: (ctx: MutationCtx, args: any) => def.handler(counted(ctx), args),
  })) as any;

export const mutation: typeof rawMutation = ((def: any) =>
  rawMutation({
    ...def,
    handler: (ctx: MutationCtx, args: any) => def.handler(counted(ctx), args),
  })) as any;
