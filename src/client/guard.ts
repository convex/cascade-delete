import type { GenericDataModel, GenericDatabaseWriter } from "convex/server";
import type { Plan, Relation } from "./rules.js";

/** Non-enumerable symbol holding the underlying db when `cascade.wrapDB` is the outer wrapper. */
export const CASCADE_BYPASS_DB = Symbol.for("@convex-dev/cascade-delete/bypassDb");
/**
 * Enumerable symbol attached to `ctx` by `cascade.wrapDB`. Object spread
 * (`{ ...ctx }` in `triggers.wrapDB` and `customCtx`) preserves it so
 * `cascade.step` can authorize one exact `(table, id)` delete at a time even
 * when `triggers.wrapDB` wraps outside `cascade.wrapDB`.
 */
export const CASCADE_AUTHORIZE = Symbol.for("@convex-dev/cascade-delete/authorizeDelete");
const DIRECT_DELETE_ERROR = Symbol.for("@convex-dev/cascade-delete/directDeleteError");

type AuthorizeDelete = (
  table: string,
  id: string,
  fn: () => Promise<void>,
) => Promise<void>;

export type ProtectedRelationSummary = {
  child: string;
  field: string;
  action: Relation["action"];
};

/**
 * Thrown when app code (or a trigger handler) calls `ctx.db.delete(...)`
 * directly on a table that has active ON DELETE rules (`cascade`, `setNull`,
 * or `restrict`).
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
 * `ctx.db.delete(...)`.
 *
 * When combining with `convex-helpers` `Triggers`, wrap `triggers.wrapDB`
 * **outside** `cascade.wrapDB`: `triggers.wrapDB(cascade.wrapDB(ctx))`. That
 * guards both normal mutation code AND deletes executed inside trigger
 * handlers, while `cascade.step` authorizes each of its own deletes one at a
 * time (consuming the token before triggers run).
 */
export function wrapDBWithGuard<
  C extends { db: GenericDatabaseWriter<any> },
>(ctx: C, plan: Plan): C {
  const inner = ctx.db;
  const base: GenericDatabaseWriter<any> = (inner as any)[CASCADE_BYPASS_DB] ?? inner;

  // Per-mutation single-use authorization tokens for `cascade.step`.
  // Consumed immediately on the inner delete, BEFORE any convex-helpers
  // triggers drain, so triggers fired during a cascade step remain guarded.
  const pending: Array<{ key: string; consumed: boolean }> = [];

  const authorizeDelete: AuthorizeDelete = async (table, id, fn) => {
    const entry = { key: `${table}\0${id}`, consumed: false };
    pending.push(entry);
    try {
      await fn();
    } finally {
      if (!entry.consumed) {
        const idx = pending.indexOf(entry);
        if (idx !== -1) pending.splice(idx, 1);
      }
    }
  };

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
    const id = arg1 !== undefined ? arg1 : arg0;

    if (table !== null) {
      const rels = plan.into.get(table);
      if (rels && rels.length > 0) {
        const key = `${table}\0${String(id)}`;
        const idx = pending.findIndex((p) => p.key === key && !p.consumed);
        if (idx !== -1) {
          pending[idx].consumed = true;
          pending.splice(idx, 1);
        } else {
          throw new DirectDeleteError(table, rels);
        }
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

  return {
    ...ctx,
    db: guardedDb,
    [CASCADE_AUTHORIZE]: authorizeDelete,
  };
}

/**
 * Returns the `db` writer for `cascade.step`:
 * - If `triggers.wrapDB` wraps outside `cascade.wrapDB` (recommended), authorizes
 *   each single `(table, id)` delete made by `cascade.step` while keeping
 *   triggers active and keeping trigger handlers guarded.
 * - If `cascade.wrapDB` wraps outside `triggers.wrapDB` (or alone), unwraps to
 *   the underlying db so triggers still run.
 */
export function stepDBFor<DM extends GenericDataModel>(ctx: {
  db: GenericDatabaseWriter<DM>;
}): GenericDatabaseWriter<DM> {
  const db = ctx.db;
  if ((db as any)?.[CASCADE_BYPASS_DB]) {
    return (db as any)[CASCADE_BYPASS_DB] as GenericDatabaseWriter<DM>;
  }
  const authorize = (ctx as any)?.[CASCADE_AUTHORIZE] as AuthorizeDelete | undefined;
  if (authorize) {
    return new Proxy(db, {
      get(target, prop) {
        if (prop === "delete") {
          return async (arg0: any, arg1?: any) => {
            if (arg1 !== undefined && typeof arg0 === "string" && typeof arg1 === "string") {
              return await authorize(arg0, arg1, () => (target.delete as any)(arg0, arg1));
            }
            return arg1 !== undefined
              ? await (target.delete as any)(arg0, arg1)
              : await (target.delete as any)(arg0);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  return db;
}
