import type { GenericDataModel, GenericDatabaseWriter } from "convex/server";
import { ConvexError } from "convex/values";
import type { Plan, Relation } from "./rules.js";

/**
 * Maps each `guardedDb` proxy instance (by exact object identity, never via
 * forwarded Proxy properties) back to its underlying `db` and the guards its
 * `ctx` said were beneath it (when `wrapDBWithGuard` wraps outside another
 * wrapper that itself wraps a guarded db).
 */
const guardedMeta = new WeakMap<
  object,
  { base: GenericDatabaseWriter<any>; plan: Plan; beneath: AuthorizeDelete[] }
>();
/**
 * Enumerable symbol attached to `ctx` by `cascade.wrapDB`: the guards on this
 * `ctx.db`, as the functions that authorize one delete in each. Object spread
 * (`{ ...ctx }` in `triggers.wrapDB` and `customCtx`) preserves it so
 * `cascade.step` can authorize one exact `(table, id)` delete at a time even
 * when `triggers.wrapDB` wraps outside `cascade.wrapDB`.
 */
const CASCADE_GUARDS = Symbol.for("@convex-dev/cascade-delete/guards");
/**
 * Where `cascade.step` listens, for the length of one synchronous
 * `db.normalizeId` call, for the guards beneath a `db`: the ones a wrapper hid
 * from `ctx` by passing on only `{ db }`. On `globalThis` so two copies of this
 * module agree.
 */
const STEP_LISTENING = Symbol.for("@convex-dev/cascade-delete/stepListening");
/** The guard that refused and the row it refused, for each `DirectDeleteError` still in the mutation that threw it. */
const refusals = new WeakMap<object, { guard: AuthorizeDelete; row: string }>();
const CONVEX_ERROR = Symbol.for("ConvexError");
/** All of a `DirectDeleteError` that leaves the function: clients see `ConvexError` data. */
const DIRECT_DELETE = "@convex-dev/cascade-delete:directDelete";

type AuthorizeDelete = (
  table: string,
  id: string,
  fn: () => Promise<void>,
) => Promise<void>;

const realm = globalThis as { [STEP_LISTENING]?: AuthorizeDelete[] };

export type ProtectedRelationSummary = {
  child: string;
  field: string;
  action: Relation["action"];
};

type DirectDeleteData = { kind: typeof DIRECT_DELETE };

/**
 * Thrown when app code (or a trigger handler) deletes a row directly, with
 * `ctx.db.delete(...)` or `ctx.db.table(...).delete(...)`, in a table that has
 * active ON DELETE rules (`cascade`, `setNull`, or `restrict`).
 *
 * A `ConvexError`, so `isDirectDeleteError` still knows it after
 * `ctx.runMutation` and on the client. `ConvexError` data reaches browsers in
 * production, so the data is one opaque tag: the table, its rules and the fix
 * are in the message, which stays in the function logs, and in `table` and
 * `relations` here, in the function that made the error.
 */
export class DirectDeleteError extends ConvexError<DirectDeleteData> {
  readonly table: string;
  readonly relations: ReadonlyArray<ProtectedRelationSummary>;

  constructor(table: string, relations: ReadonlyArray<Relation>) {
    super({ kind: DIRECT_DELETE });
    this.name = "DirectDeleteError";
    this.table = table;
    this.relations = relations.map(({ child, field, action }) => ({ child, field, action }));
    this.message = `Cannot call ctx.db.delete() directly on "${table}" because it has ON DELETE rules (${this.relations
      .map((r) => `${r.child}.${r.field}: ${r.action}`)
      .join(", ")}). Use cascade.delete(ctx, "${table}", id) instead.`;
  }
}

/**
 * True if `e` was thrown by `cascade.wrapDB` blocking a direct delete: in the
 * mutation that made it, in a caller of `ctx.runMutation`, or on the client.
 * Past the first of those Convex hands over a plain `ConvexError` with the
 * tag and no `table` or `relations`: those are on a `DirectDeleteError`
 * (`e instanceof DirectDeleteError`) only. Never changes `e`, and never throws.
 */
export function isDirectDeleteError(e: unknown): e is ConvexError<DirectDeleteData> {
  try {
    return (
      typeof e === "object" &&
      e !== null &&
      CONVEX_ERROR in e &&
      (e as { data?: { kind?: unknown } | null }).data?.kind === DIRECT_DELETE
    );
  } catch {
    // A Proxy or a getter that throws: not an error the guard made.
    return false;
  }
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
 * A view of `target` with `overrides` in place of its own properties, whether
 * they are read directly or copied from a property descriptor. Every other
 * accessor of the target's is handed out as it is.
 */
function override<T extends object>(target: T, overrides: Record<string, unknown>): T {
  const read = (prop: string | symbol) => {
    if (Object.hasOwn(overrides, prop)) return overrides[prop as string];
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  };
  return new Proxy(target, {
    get: (_target, prop) => read(prop),
    getOwnPropertyDescriptor(_target, prop) {
      const own = Reflect.getOwnPropertyDescriptor(target, prop);
      if (!own) return own;
      if ("value" in own) return { ...own, value: read(prop) };
      // A getter of the target's would hand a copy the property this view overrides.
      return Object.hasOwn(overrides, prop) ? { ...own, get: () => read(prop) } : own;
    },
  });
}

/**
 * `override` for a guard, whose view has to answer for the descriptor of each
 * property it guards: a copy made from the target's own would skip the guard.
 * A Proxy can't answer for a property that isn't configurable (a getter
 * defined without `configurable: true`, or a frozen method) with anything but
 * the target's own, so such a target is refused here, by name. Throwing from
 * the descriptor itself would be too late: every Proxy stacked on the view
 * reads it on each `db.delete`.
 */
function guardedView<T extends object>(target: T, overrides: Record<string, unknown>): T {
  const view = override(target, overrides);
  for (const prop of Object.keys(overrides)) {
    try {
      Reflect.getOwnPropertyDescriptor(view, prop);
    } catch {
      throw new Error(
        `cascade.wrapDB can't guard a db that holds "${prop}" behind a non-configurable getter or as a frozen property: a guarded view can't stand in for it, so a copy of the view (a spread, Object.assign or a property descriptor) would hand out the unguarded "${prop}". Define "${prop}" with configurable: true.`,
      );
    }
  }
  return view;
}

/**
 * Wraps `ctx.db` so deleting a row directly, with `ctx.db.delete(...)` or
 * `ctx.db.table(...).delete(...)`, in any table with active ON DELETE rules
 * throws a `DirectDeleteError` pointing to `cascade.delete(...)`.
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
  const beneath: AuthorizeDelete[] =
    (samePlan ? existingMeta.beneath : (ctx as any)[CASCADE_GUARDS]) ?? [];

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

  /**
   * Throws unless the row's table is unprotected or this is the step's own
   * delete, which empties the slot. Without a table name (the 1-arg form, or
   * `undefined` or `null` where the name goes) Convex deletes the row its id
   * says, so the table is found from the id.
   */
  const checkDelete = (named: unknown, id: unknown) => {
    const table =
      typeof named === "string"
        ? named
        : typeof id === "string"
          ? findProtectedTable(base, plan, id)
          : undefined;
    const rels = plan.into.get(table as string);
    if (!rels || rels.length === 0) return;
    const row = `${table}\0${String(id)}`;
    if (activeKey !== row) {
      const refused = new DirectDeleteError(table as string, rels);
      refusals.set(refused, { guard: authorizeSelf, row });
      throw refused;
    }
    activeKey = null;
  };

  const guardedDb = guardedView(base, {
    delete: async (...args: any[]) => {
      const [arg0, arg1] = args;
      if (arg1 !== undefined) checkDelete(arg0, arg1);
      else checkDelete(undefined, arg0);
      await (base.delete as any)(...args);
    },
    // A step may be listening for the guards its ctx didn't tell it about: answer it.
    normalizeId: (...args: any[]) => {
      realm[STEP_LISTENING]?.push(authorizeSelf);
      return (base.normalizeId as any)(...args);
    },
    // `db.table(name)` writes straight to the table, so its delete is guarded too.
    ...(typeof (base as any).table === "function" && {
      table: (name: unknown) => {
        const tableWriter = (base as any).table(name);
        return guardedView(tableWriter, {
          delete: async (id: unknown) => {
            checkDelete(name, id);
            await tableWriter.delete(id);
          },
        });
      },
    }),
  });
  guardedMeta.set(guardedDb, { base, plan, beneath });

  return {
    ...ctx,
    db: guardedDb,
    [CASCADE_GUARDS]: [authorizeSelf, ...beneath],
  };
}

/**
 * The guards beneath `db`, outermost first. Each one answers the single
 * `normalizeId` call made here; nothing else can, because the call is
 * synchronous and the step stops listening before it returns.
 */
function listGuardsBeneath(
  db: GenericDatabaseWriter<any>,
  table: string,
  id: string,
): AuthorizeDelete[] {
  const guards: AuthorizeDelete[] = (realm[STEP_LISTENING] = []);
  try {
    db.normalizeId(table, id);
  } catch {
    // A wrapper that can't answer `normalizeId` hides whatever it wraps.
  } finally {
    realm[STEP_LISTENING] = undefined;
  }
  return guards;
}

/**
 * Returns the `db` writer for `cascade.step`:
 * - If `triggers.wrapDB` (or any custom Proxy/class wrapper) wraps outside
 *   `cascade.wrapDB` (recommended), authorizes each single `(table, id)`
 *   delete made by `cascade.step` while keeping outer wrappers active and
 *   keeping trigger handlers guarded. The guards are the ones `ctx` names plus
 *   the ones that answer `db.normalizeId`, so it works whether each wrapper
 *   passed on the whole `ctx` or only `{ db }`, as long as a wrapper that
 *   passes on only `{ db }` forwards `normalizeId`.
 * - If `cascade.wrapDB` wraps outside `triggers.wrapDB` (or alone), unwraps
 *   the outer guard (while still authorizing any guard beneath it) so
 *   triggers still run.
 */
export function stepDBFor<DM extends GenericDataModel>(ctx: {
  db: GenericDatabaseWriter<DM>;
}): GenericDatabaseWriter<DM> {
  // eslint-disable-next-line @convex-dev/explicit-table-ids -- WeakMap.get, not ctx.db.get
  const meta = guardedMeta.get(ctx.db);
  const db = (meta ? meta.base : ctx.db) as GenericDatabaseWriter<DM>;
  const onCtx: AuthorizeDelete[] = (meta ? meta.beneath : (ctx as any)[CASCADE_GUARDS]) ?? [];
  return override(db, {
    delete: async (...args: any[]) => {
      const [table, id] = args;
      const guards = new Set([...onCtx, ...listGuardsBeneath(db, table, id)]);
      const authorized = [...guards].reduceRight<() => Promise<void>>(
        (run, authorize) => () => authorize(String(table), String(id), run),
        () => (db.delete as any)(...args),
      );
      try {
        await authorized();
      } catch (e: any) {
        // This row, refused by a guard the step couldn't authorize: a wrapper
        // hides that guard. Any other refusal is of a trigger's own delete: by
        // a guard the step did authorize, or of another row by a guard the
        // trigger put on its own ctx.
        const refusal = refusals.get(e);
        if (refusal && refusal.row === `${table}\0${id}` && !guards.has(refusal.guard)) {
          throw new Error(
            `cascade.delete can't delete from "${table}": cascade.wrapDB guards this ctx.db, but a wrapper around it passed on only { db } and answers db.normalizeId itself, so the cascade step can't reach the guard and the guard refused the step's own delete. Fix the wrapper: pass on the whole ctx that cascade.wrapDB returned, as in customCtx((ctx) => yourWrapper(cascade.wrapDB(ctx))), or have its normalizeId call the normalizeId of the db it wraps.`,
          );
        }
        throw e;
      }
    },
  });
}
