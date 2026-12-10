import type { GenericDataModel, GenericDatabaseWriter } from "convex/server";
import type { Plan, Relation } from "./rules.js";

/**
 * Maps each `guardedDb` proxy instance (by exact object identity, never via
 * forwarded Proxy properties) back to its underlying `db` and any inner
 * authorization callback (when `wrapDBWithGuard` wraps outside another wrapper
 * that itself wraps a guarded db).
 */
const guardedMeta = new WeakMap<
  object,
  { base: GenericDatabaseWriter<any>; plan: Plan; innerAuthorize?: AuthorizeDelete }
>();
/**
 * Enumerable symbol attached to `ctx` by `cascade.wrapDB`. Object spread
 * (`{ ...ctx }` in `triggers.wrapDB` and `customCtx`) preserves it so
 * `cascade.step` can authorize one exact `(table, id)` delete at a time even
 * when `triggers.wrapDB` wraps outside `cascade.wrapDB`.
 */
const CASCADE_AUTHORIZE = Symbol.for("@convex-dev/cascade-delete/authorizeDelete");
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
    (typeof e === "object" && e !== null && (e as any)[DIRECT_DELETE_ERROR] === true)
  );
}

function findProtectedTable(
  db: GenericDatabaseWriter<any>,
  plan: Plan,
  id: string,
): string | undefined {
  for (const parent of plan.into.keys()) {
    if (db.normalizeId(parent, id)) return parent;
  }
  return undefined;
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
  // eslint-disable-next-line @convex-dev/explicit-table-ids -- WeakMap.get, not ctx.db.get
  const existingMeta = guardedMeta.get(inner);
  const samePlan = existingMeta?.plan === plan;
  const base: GenericDatabaseWriter<any> = samePlan ? existingMeta.base : inner;
  const innerAuthorize: AuthorizeDelete | undefined = samePlan
    ? existingMeta.innerAuthorize
    : ((ctx as any)[CASCADE_AUTHORIZE] as AuthorizeDelete | undefined);

  // Per-mutation serialized single-use authorization slot for `cascade.step`.
  // Serializing prevents overlapping calls from exposing a second row's token
  // while the first row's trigger handlers run; clearing the slot before
  // `base.delete` returns keeps triggers guarded even for the same `(table, id)`.
  let activeKey: string | null = null;
  let queue: Promise<void> = Promise.resolve();

  const authorizeSelf: AuthorizeDelete = async (table, id, fn) => {
    const run = async () => {
      activeKey = `${table}\0${id}`;
      try {
        await fn();
      } finally {
        activeKey = null;
      }
    };
    const next = queue.then(run, run);
    queue = next.then(
      () => {},
      () => {},
    );
    await next;
  };

  const authorizeDelete: AuthorizeDelete = innerAuthorize
    ? (table, id, fn) => authorizeSelf(table, id, () => innerAuthorize(table, id, fn))
    : authorizeSelf;

  const guardedDelete: GenericDatabaseWriter<any>["delete"] = (async (
    ...args: any[]
  ) => {
    const [arg0, arg1] = args;
    const table =
      arg1 !== undefined
        ? typeof arg0 === "string"
          ? arg0
          : undefined
        : typeof arg0 === "string"
          ? findProtectedTable(base, plan, arg0)
          : undefined;
    const id = arg1 !== undefined ? arg1 : arg0;

    const rels = table !== undefined ? plan.into.get(table) : undefined;
    if (rels && rels.length > 0) {
      const key = `${table}\0${String(id)}`;
      if (activeKey === key) {
        activeKey = null;
      } else {
        throw new DirectDeleteError(table!, rels);
      }
    }
    await (base.delete as any)(...args);
  }) as GenericDatabaseWriter<any>["delete"];

  const guardedDb = new Proxy(base, {
    get(target, prop) {
      if (prop === "delete") return guardedDelete;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  guardedMeta.set(guardedDb, { base, plan, innerAuthorize });

  return {
    ...ctx,
    db: guardedDb,
    [CASCADE_AUTHORIZE]: authorizeDelete,
  };
}

/**
 * Returns the `db` writer for `cascade.step`:
 * - If `triggers.wrapDB` (or any custom Proxy/class wrapper) wraps outside
 *   `cascade.wrapDB` (recommended), authorizes each single `(table, id)`
 *   delete made by `cascade.step` while keeping outer wrappers active and
 *   keeping trigger handlers guarded.
 * - If `cascade.wrapDB` wraps outside `triggers.wrapDB` (or alone), unwraps
 *   the outer guard (while preserving any inner authorization if sandwiched)
 *   so triggers still run.
 */
export function stepDBFor<DM extends GenericDataModel>(ctx: {
  db: GenericDatabaseWriter<DM>;
}): GenericDatabaseWriter<DM> {
  const db = ctx.db;
  // eslint-disable-next-line @convex-dev/explicit-table-ids -- WeakMap.get, not ctx.db.get
  const meta = guardedMeta.get(db);
  const targetDb = (meta ? meta.base : db) as GenericDatabaseWriter<DM>;
  const authorize = meta
    ? meta.innerAuthorize
    : ((ctx as any)[CASCADE_AUTHORIZE] as AuthorizeDelete | undefined);
  if (authorize) {
    return new Proxy(targetDb, {
      get(target, prop) {
        if (prop === "delete") {
          return async (...args: any[]) => {
            await authorize(String(args[0]), String(args[1]), () =>
              (target.delete as any)(...args),
            );
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  return targetDb;
}
