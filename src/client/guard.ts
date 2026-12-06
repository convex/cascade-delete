import type { GenericDataModel, GenericDatabaseWriter } from "convex/server";
import type { Plan, Relation } from "./rules.js";

/** Non-enumerable symbol holding the underlying db so `cascade.step` can delete without tripping the guard. */
export const CASCADE_BYPASS_DB = Symbol.for("@convex-dev/cascade/bypassDb");
const DIRECT_DELETE_ERROR = Symbol.for("@convex-dev/cascade/directDeleteError");

export type ProtectedRelationSummary = {
  child: string;
  field: string;
  action: Relation["action"];
};

/**
 * Thrown when app code calls `ctx.db.delete(...)` directly on a table that has
 * active ON DELETE rules (`cascade`, `setNull`, or `restrict`).
 */
export class DirectDeleteError extends Error {
  readonly [DIRECT_DELETE_ERROR] = true;
  readonly table: string;
  readonly relations: ReadonlyArray<ProtectedRelationSummary>;

  constructor(table: string, relations: ReadonlyArray<Relation>) {
    const summary = relations.map((r) => `${r.child}.${r.field}: ${r.action}`).join(", ");
    super(
      `Cannot call ctx.db.delete() directly on "${table}" because it has ON DELETE rules (${summary}). Use cascade.delete(ctx, "${table}", id) instead.`,
    );
    this.name = "DirectDeleteError";
    this.table = table;
    this.relations = relations.map((r) => ({
      child: r.child,
      field: r.field,
      action: r.action,
    }));
  }
}

/** True if `e` was thrown by `cascade.wrapDB` blocking a direct `ctx.db.delete()`. */
export function isDirectDeleteError(e: unknown): e is DirectDeleteError {
  return (
    e instanceof DirectDeleteError ||
    (typeof e === "object" && e !== null && DIRECT_DELETE_ERROR in e)
  );
}

function findProtectedTable(
  db: GenericDatabaseWriter<any>,
  plan: Plan,
  id: string,
): string | null {
  for (const parent of plan.into.keys()) {
    if (db.normalizeId(parent, id)) return parent;
  }
  return null;
}

/**
 * Wraps `ctx.db` so direct `ctx.db.delete(...)` calls on any table with active
 * ON DELETE rules throw a `DirectDeleteError` pointing to `cascade.delete(...)`.
 *
 * Leaf tables (and tables referenced only via `"noAction"`) still allow normal
 * `ctx.db.delete(...)`. Deletes performed inside `cascade.step` bypass the
 * guard while keeping any inner wrappers (such as `convex-helpers` `Triggers`)
 * active.
 */
export function wrapDBWithGuard<
  C extends { db: GenericDatabaseWriter<any> },
>(ctx: C, plan: Plan): C {
  const inner = ctx.db;
  const base: GenericDatabaseWriter<any> = (inner as any)[CASCADE_BYPASS_DB] ?? inner;

  const guardedDelete: GenericDatabaseWriter<any>["delete"] = (async (
    arg0: any,
    arg1?: any,
  ) => {
    const table =
      arg1 !== undefined
        ? typeof arg0 === "string"
          ? arg0
          : null
        : typeof arg0 === "string"
          ? findProtectedTable(base, plan, arg0)
          : null;
    if (table !== null) {
      const rels = plan.into.get(table);
      if (rels && rels.length > 0) {
        throw new DirectDeleteError(table, rels);
      }
    }
    return arg1 !== undefined
      ? await (base.delete as any)(arg0, arg1)
      : await (base.delete as any)(arg0);
  }) as GenericDatabaseWriter<any>["delete"];

  const guardedDb = new Proxy(base, {
    get(target, prop) {
      if (prop === CASCADE_BYPASS_DB) return base;
      if (prop === "delete") return guardedDelete;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return { ...ctx, db: guardedDb };
}

/** Unwraps `wrapDBWithGuard` for `cascade.step`, preserving any inner triggers wrapper. */
export function unwrapCascadeDB<DM extends GenericDataModel>(
  db: GenericDatabaseWriter<DM>,
): GenericDatabaseWriter<DM> {
  return ((db as any)?.[CASCADE_BYPASS_DB] as GenericDatabaseWriter<DM> | undefined) ?? db;
}
