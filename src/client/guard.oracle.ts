/**
 * This oracle owns the delete guard: a `db` wrapped by `wrapDBWithGuard` refuses
 * every direct delete of a row in a table with active ON DELETE rules, while
 * `stepDBFor(ctx)` still deletes through every wrapper around it. Both are
 * checked on each call's result and on the underlying writer's deletes. It
 * owns `src/client/guard.ts`.
 *
 * ```ts
 * const guarded = wrapDBWithGuard(rawCtx, plan);
 * const ctx = triggers.wrapDB(guarded);
 * await ctx.db.delete("users", id);              // → throws DirectDeleteError, nothing deleted
 * await ctx.db.delete(id);                       // → throws DirectDeleteError (1-arg)
 * await guarded.db.table("users").delete(id);    // → throws DirectDeleteError
 * await ctx.db.delete("posts", postId);          // → deleted (no rule points at posts)
 * isDirectDeleteError(err)                       // → true, also after ctx.runMutation and on the client
 * err.data                                       // → { kind: "@convex-dev/cascade-delete:directDelete" }, nothing else
 * await stepDBFor(ctx).delete("users", id);      // → deleted once, through every outer wrapper
 * await stepDBFor({ ...rawCtx, db: ctx.db }).delete("users", id);
 * // → the same, when a wrapper passed on only `db`
 * ```
 *
 * Why does a guard that blocks `db.delete` still lose rows? Because `delete` is
 * not the only way to the writer's delete: `db.table("users").delete(id)` and a
 * copy of the writer made from its property descriptors both reach it, the
 * second also when the writer keeps `delete` behind a getter. And why
 * does a guard that authorizes the step through `ctx` break `cascade.delete`?
 * Because a custom function may return `{ db: wrap(cascade.wrapDB(ctx).db) }`,
 * and then nothing the guard put on `ctx` reaches the step.
 *
 * Three parts decide every outcome. The **route** is how a caller reaches a
 * delete: `db.delete` with one or two arguments, `db.table(name).delete(id)`,
 * or a delete function copied off the writer or its table writer (by spread
 * or by property descriptor, whether the writer holds its methods as plain
 * properties or behind getters), each with the table named or
 * with `undefined` or `null` where the name goes (Convex then deletes the
 * row its id says, so the guard judges by the id too). The **slot** is the guard's
 * single-use authorization for one `(table, id)`, which only the step can
 * fill and which the guard empties before the underlying delete returns. The
 * **channel** is how the step finds the slots of the guards beneath its `db`:
 * the guard's identity, the `ctx` the guard returned, and, for the guards a
 * wrapper hid from `ctx` by passing on only `db`, one `db.normalizeId(table,
 * id)` call per delete that every guard beneath answers.
 *
 * For every plan, wrapper stack and route, deleting a row of a table with at
 * least one active relation in `plan.into` through a guarded `db` throws
 * `DirectDeleteError` (naming the table and relations, pointing to
 * `cascade.delete`) without deleting from the underlying database, while leaf
 * tables, empty-relation tables and everything that is not a delete pass
 * through unchanged (README.md "Runtime guard"; Decision by Mike Cann, GitHub
 * mikecann, 2026-12-10: every way of deleting a row of a protected table
 * through a guarded db throws DirectDeleteError, including
 * db.table(name).delete(id)). `isDirectDeleteError` is true for that error in
 * the mutation, after it crosses `ctx.runMutation`, and on the client
 * (Decision by Mike Cann, GitHub mikecann, 2026-12-10: isDirectDeleteError
 * must be true for the guard's error wherever a user can catch it). It is a
 * `ConvexError`, and `ConvexError` data reaches browsers in production, so
 * its data is one opaque tag, `{ kind: "@convex-dev/cascade-delete:directDelete" }`:
 * the table, the rules and the fix are in the message, which stays in the
 * function logs, and in `err.table` and `err.relations` on the
 * `DirectDeleteError` instance in the function that made it. An app's own
 * `ConvexError` with other data is never taken for it, and the predicate
 * neither changes the error it is shown nor throws, whatever that is
 * (Decision made for Mike Cann, GitHub mikecann, by his agent, 2026-12-11; he
 * delegated these calls and they are listed in PR #5: schema details are not
 * sent to clients). A copy of the guarded `db` (a spread, `Object.assign`, or
 * its property descriptors) keeps every property the guard does not override
 * as the wrapped writer holds it, a non-configurable getter and a setter with
 * no getter included, and making it does not throw. Where a writer holds a
 * property the guard does override (`delete`, `normalizeId`, `table`) behind a
 * non-configurable getter, no `Proxy` may answer for it with another getter,
 * and the writer's own would hand a copy the unguarded delete: the guard
 * refuses to wrap such a `db`, and `db.table(name)` refuses such a table
 * writer, with an error of its own that names the property and the fix
 * (Decision made for Mike Cann, GitHub mikecann, by his agent, 2026-12-11; he
 * delegated these calls and they are listed in PR #5: the guarded view
 * rewrites only the descriptors of the properties it overrides, and fails
 * closed with a clear error where it cannot). For every wrapper stack (single guard, double
 * guard, outer class-based wrapper, outer `Proxy` wrapper, or sandwiched
 * guard), whether each of its wrappers passes on the whole `ctx` or only
 * `db`, `stepDBFor(ctx).delete(table, id)` runs through every outer wrapper
 * and deletes `(table, id)` once, empties its slot before trigger handlers run
 * so a direct delete inside a trigger (even of the same `(table, id)`) throws
 * `DirectDeleteError`, also when the handler lets that error out through the
 * step's delete, leaves no filled slot behind when an outer wrapper
 * throws first, and never opens a slot in another mutation's guard (Decision
 * by Mike Cann, GitHub mikecann, 2026-12-09: track guarded DBs by identity so
 * outer Proxy wrappers are never bypassed, and chain sandwiched
 * authorizations; Decision by Mike Cann, GitHub mikecann, 2026-12-10:
 * cascade.delete must work when a wrapper passes on only db). When a wrapper
 * passes on only `db` and also answers `normalizeId` itself, the step cannot
 * find the guard beneath it; that guard refuses the step's delete of a
 * protected row, and the step throws a configuration error that names the
 * cause and the fix instead of `DirectDeleteError`
 * (Decision by Mike Cann, GitHub mikecann, 2026-12-10: where no safe channel
 * exists, a clear configuration error from the step). Only a refusal of the
 * row the step was deleting is turned into that error: a trigger handler that
 * wraps its `ctx` in a guard of its own and deletes another row gets
 * `DirectDeleteError`, like any other direct delete (Decision made for Mike
 * Cann, GitHub mikecann, by his agent, 2026-12-11; he delegated these calls
 * and they are listed in PR #5). The step listens for
 * guards only for the length of its own synchronous `normalizeId` call:
 * nothing is listening while a delete is in flight or after it settles
 * (DESIGN.md "Direct-delete guard": "no shared state outlives the call").
 *
 * The model computes each outcome from the declarative history alone: which
 * tables are protected, which routes a stack exposes, which wrappers fire, and
 * whether the step can reach the guard. The driver builds an in-memory writer
 * (with `table(name)`), real class and `Proxy` wrappers, and a second,
 * separate guarded writer for the interleaved mutation; it carries each
 * blocked error across a function boundary with `convex/values`' own
 * serialization, the way `ctx.runMutation` and the client receive it.
 *
 * Limits: with `cascade.wrapDB` outside `triggers.wrapDB` and no inner guard
 * (`guard(triggers(ctx))`), trigger handlers run unguarded during the step, as
 * documented. A method taken from the wrapped writer's prototype
 * (`Object.getPrototypeOf(db).delete.call(db, ...)`) is not a route the guard
 * covers. A trigger handler that wraps its `ctx` in a guard of its own and
 * deletes the very row the step is deleting gets the step's configuration
 * error: the step can't tell that guard from one a wrapper hid. The step authorizes only two-argument `delete(table, id)`, the form
 * `walk` issues. The interleaved mutation is a second writer in the same
 * realm, and the function boundary is the serialization alone: neither is a
 * running Convex backend.
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import { ConvexError, convexToJson, jsonToConvex } from "convex/values";
import {
  DirectDeleteError,
  isDirectDeleteError,
  stepDBFor,
  wrapDBWithGuard,
  type ProtectedRelationSummary,
} from "./guard.js";
import type { Plan, Relation } from "./rules.js";

// ---------------------------------------------------------------------------
// Declarative grammar
// ---------------------------------------------------------------------------

type WrapperTopology =
  | "raw"
  | "guardOnly"
  | "doubleGuard"
  | "twoDifferentPlans"
  | "classTriggersOuter"
  | "proxyOuter"
  | "guardOverTriggers"
  | "sandwiched"
  | "proxyOverSandwiched";

/**
 * A route to the writer's delete other than calling `db.delete`: the table
 * writer, the `delete` property descriptor, a spread copy of the writer, or a
 * copy of the writer or of its table writer made from all their property
 * descriptors.
 */
type DeleteRoute = "table" | "descriptor" | "spread" | "descriptorCopy" | "tableDescriptorCopy";

/**
 * How the underlying writer and its table writers hold their methods: as
 * plain properties (the table writer's on its prototype, like Convex's),
 * each behind an own getter (`{ get delete() { ... } }`), or each behind an
 * own getter that is not configurable (`Object.defineProperty(db, "delete",
 * { get })`): the writer's and its table writers', or the table writers'
 * alone. Every underlying writer also has two properties no guard overrides:
 * `system`, behind a non-configurable getter, and `sink`, a setter with no
 * getter.
 */
type WriterShape = "methods" | "accessors" | "lockedAccessors" | "lockedTableAccessors";

/** A way of copying a whole `db`: a spread, `Object.assign`, or reading all its property descriptors. */
type CopyHow = "spread" | "assign" | "descriptors";

/** What a caller passed where the table name goes, when it isn't a name. Convex then finds the row by its id alone. */
type NoTable = "undefined" | "null" | "number";
const NO_TABLE: Record<NoTable, unknown> = { undefined: undefined, null: null, number: 123 };

type DirectOp =
  | { kind: "delete2"; table: string; id: string }
  | { kind: "deleteNoTable"; route: "db" | DeleteRoute; table: NoTable; id: string }
  | { kind: "delete1"; id: string }
  | { kind: "routeDelete"; route: DeleteRoute; table: string; id: string }
  | { kind: "deleteNonString"; argCount: 1 | 2 }
  | { kind: "get"; id: string }
  | { kind: "tableGet"; table: string; id: string }
  | { kind: "copy"; how: CopyHow }
  | { kind: "prop" };

type GuardDirectHistory = {
  topology: Exclude<WrapperTopology, "raw">;
  /** Every wrapper around a guard, and the custom function itself, passes on only `{ db }`. */
  dbOnly: boolean;
  writer: WriterShape;
  hasEmptyRelTable: boolean;
  ops: ReadonlyArray<DirectOp>;
};

/**
 * What a trigger handler tries after the step's delete: a direct delete it
 * catches (`sameId`, `otherProtected`, `leaf`), one whose error it lets out
 * (`sameIdUncaught`), one made by a mutation it ran with `ctx.runMutation`,
 * whose error it lets out as it arrives from there (`sameIdViaRunMutation`),
 * or one of another `users` row made through a guard the handler put on its
 * own `ctx`, with the same rules (`otherRowViaOwnGuard`, calling
 * `cascade.wrapDB` again) or another `defineCascade`'s
 * (`otherRowViaOtherCascade`), whose error it lets out.
 */
type TriggerAttempt =
  | "none"
  | "sameId"
  | "otherProtected"
  | "leaf"
  | "sameIdUncaught"
  | "sameIdViaRunMutation"
  | "otherRowViaOwnGuard"
  | "otherRowViaOtherCascade";
type NormalizeIdMode = "forwards" | "answers" | "throws";

type StepOp =
  | {
      kind: "step2";
      table: string;
      id: string;
      triggerAttempt: TriggerAttempt;
      throwBeforeInner: boolean;
    }
  | { kind: "step1"; id: string }
  | { kind: "stepNonString"; argCount: 1 | 2 }
  | { kind: "stepGet"; id: string }
  | { kind: "stepProp" }
  | { kind: "direct2"; table: string; id: string }
  | { kind: "concurrentStep2"; idA: string; idB: string }
  | { kind: "otherMutationDirect"; id: string };

type GuardStepHistory = {
  topology: WrapperTopology;
  /** Every wrapper around a guard, and the custom function itself, passes on only `{ db }`. */
  dbOnly: boolean;
  /**
   * The innermost non-guard wrapper passes on only `{ db }` even when the
   * rest pass on the whole ctx: what layering one custom function (row-level
   * security) under another (Triggers) gives.
   */
  innerDbOnly: boolean;
  /** What the non-guard wrappers do with `normalizeId`: forward it to the db they wrap, answer it themselves, or throw. */
  normalizeId: NormalizeIdMode;
  ops: ReadonlyArray<StepOp>;
};

const directOpArb: fc.Arbitrary<DirectOp> = fc.oneof(
  fc.record({
    kind: fc.constant("delete2" as const),
    table: fc.constantFrom<string>("users", "teams", "posts", "emptyRel"),
    id: fc.constantFrom<string>("users:1", "teams:1", "posts:1", "emptyRel:1"),
  }),
  fc.record({
    kind: fc.constant("delete1" as const),
    id: fc.constantFrom<string>("users:1", "teams:1", "posts:1", "emptyRel:1", "unknown:1"),
  }),
  fc.record({
    kind: fc.constant("routeDelete" as const),
    route: fc.constantFrom<DeleteRoute>(
      "table",
      "descriptor",
      "spread",
      "descriptorCopy",
      "tableDescriptorCopy",
    ),
    table: fc.constantFrom<string>("users", "teams", "posts", "emptyRel"),
    id: fc.constantFrom<string>("users:1", "teams:1", "posts:1", "emptyRel:1"),
  }),
  fc.record({
    kind: fc.constant("deleteNoTable" as const),
    route: fc.constantFrom<"db" | DeleteRoute>(
      "db",
      "table",
      "descriptor",
      "spread",
      "descriptorCopy",
      "tableDescriptorCopy",
    ),
    table: fc.constantFrom<NoTable>("undefined", "null", "number"),
    id: fc.constantFrom<string>("users:1", "teams:1", "posts:1", "emptyRel:1"),
  }),
  fc.record({
    kind: fc.constant("deleteNonString" as const),
    argCount: fc.constantFrom<1 | 2>(1, 2),
  }),
  fc.record({
    kind: fc.constant("get" as const),
    id: fc.constantFrom<string>("users:1", "posts:1"),
  }),
  fc.record({
    kind: fc.constant("tableGet" as const),
    table: fc.constantFrom<string>("users", "posts"),
    id: fc.constantFrom<string>("users:1", "posts:1"),
  }),
  fc.record({
    kind: fc.constant("copy" as const),
    how: fc.constantFrom<CopyHow>("spread", "assign", "descriptors"),
  }),
  fc.record({
    kind: fc.constant("prop" as const),
  }),
);

const guardDirectHistoryArb: fc.Arbitrary<GuardDirectHistory> = fc.record({
  topology: fc.constantFrom<Exclude<WrapperTopology, "raw">>(
    "guardOnly",
    "doubleGuard",
    "twoDifferentPlans",
    "classTriggersOuter",
    "proxyOuter",
    "guardOverTriggers",
    "sandwiched",
  ),
  dbOnly: fc.boolean(),
  writer: fc.constantFrom<WriterShape>(
    "methods",
    "accessors",
    "lockedAccessors",
    "lockedTableAccessors",
  ),
  hasEmptyRelTable: fc.boolean(),
  ops: fc.array(directOpArb, { minLength: 1, maxLength: 8 }),
});

const stepOpArb: fc.Arbitrary<StepOp> = fc.oneof(
  fc.record({
    kind: fc.constant("step2" as const),
    table: fc.constantFrom<string>("users", "posts"),
    id: fc.constantFrom<string>("users:1", "users:2", "posts:1"),
    triggerAttempt: fc.constantFrom<TriggerAttempt>(
      "none",
      "sameId",
      "otherProtected",
      "leaf",
      "sameIdUncaught",
      "sameIdViaRunMutation",
      "otherRowViaOwnGuard",
      "otherRowViaOtherCascade",
    ),
    throwBeforeInner: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("step1" as const),
    id: fc.constantFrom<string>("users:1", "posts:1"),
  }),
  fc.record({
    kind: fc.constant("stepNonString" as const),
    argCount: fc.constantFrom<1 | 2>(1, 2),
  }),
  fc.record({
    kind: fc.constant("stepGet" as const),
    id: fc.constantFrom<string>("users:1", "posts:1"),
  }),
  fc.record({
    kind: fc.constant("stepProp" as const),
  }),
  fc.record({
    kind: fc.constant("direct2" as const),
    table: fc.constantFrom<string>("users", "posts"),
    id: fc.constantFrom<string>("users:1", "posts:1"),
  }),
  fc.record({
    kind: fc.constant("concurrentStep2" as const),
    idA: fc.constant("users:1"),
    idB: fc.constant("users:2"),
  }),
  fc.record({
    kind: fc.constant("otherMutationDirect" as const),
    id: fc.constantFrom<string>("users:1", "users:2"),
  }),
);

const guardStepHistoryArb: fc.Arbitrary<GuardStepHistory> = fc.record({
  topology: fc.constantFrom<WrapperTopology>(
    "raw",
    "guardOnly",
    "doubleGuard",
    "twoDifferentPlans",
    "classTriggersOuter",
    "proxyOuter",
    "guardOverTriggers",
    "sandwiched",
    "proxyOverSandwiched",
  ),
  dbOnly: fc.boolean(),
  innerDbOnly: fc.boolean(),
  normalizeId: fc.constantFrom<NormalizeIdMode>("forwards", "answers", "throws"),
  ops: fc.array(stepOpArb, { minLength: 1, maxLength: 8 }),
});

// ---------------------------------------------------------------------------
// Shared plan + fake DB / wrapper harness
// ---------------------------------------------------------------------------

const USERS_RELS: Relation[] = [
  { child: "posts", field: "userId", parent: "users", action: "cascade", index: "by_userId", clear: null },
];
const TEAMS_RELS: Relation[] = [
  { child: "members", field: "teamId", parent: "teams", action: "restrict", index: "by_teamId", clear: null },
  { child: "logs", field: "teamId", parent: "teams", action: "setNull", index: "by_teamId", clear: "unset" },
];

function makePlan(hasEmptyRelTable: boolean): Plan {
  const into = new Map<string, Relation[]>([
    ["users", USERS_RELS],
    ["teams", TEAMS_RELS],
  ]);
  if (hasEmptyRelTable) into.set("emptyRel", []);
  return { into, maxRelations: 2 };
}

/** Another `defineCascade`'s rules: they protect `users` too. */
const OTHER_CASCADE_PLAN: Plan = { into: new Map([["users", USERS_RELS]]), maxRelations: 1 };

/**
 * All that a `DirectDeleteError` sends across a function boundary, and so
 * all a client gets (README.md "Runtime guard": browser code checks
 * `error.data?.kind` against this).
 */
const DIRECT_DELETE_DATA = { kind: "@convex-dev/cascade-delete:directDelete" };

function summarize(rels: Relation[]): ProtectedRelationSummary[] {
  return rels.map((r) => ({ child: r.child, field: r.field, action: r.action }));
}

function isProtectedTable(table: string): boolean {
  return table === "users" || table === "teams";
}

function tableOfId(id: string): string | null {
  const idx = id.indexOf(":");
  if (idx === -1) return null;
  const prefix = id.slice(0, idx);
  return prefix === "users" || prefix === "teams" ? prefix : null;
}

/**
 * What the caller of a blocked delete has on the far side of a function
 * boundary: whether the error is recognized, the data that crossed, and
 * whether recognizing it left the error as it arrived.
 */
type FarSide = {
  isDirect: boolean;
  data: unknown;
  untouched: boolean;
};

/** What a second mutation's direct delete did while a step delete was in flight. */
type OtherMutation = { blocked: boolean; deleted: number };

type OpOutcome =
  | {
      ok: true;
      deleted: Array<[string | null, string]>;
      val?: unknown;
      outerFired?: number;
      triggerResult?: string;
      viaTableWriter?: number;
      other?: OtherMutation;
    }
  | {
      ok: false;
      isDirect: boolean;
      name?: string;
      /** A `DirectDeleteError` instance, where `table` and `relations` are. */
      isInstance?: boolean;
      table?: string;
      relations?: ReadonlyArray<ProtectedRelationSummary>;
      hasCascadeHint?: boolean;
      errorMessage?: string;
      deleted: Array<[string | null, string]>;
      outerFired?: number;
      viaTableWriter?: number;
      farSide?: FarSide;
      other?: OtherMutation;
    };

/**
 * The stacks whose `db` is an object-literal writer under guards and
 * forwarding proxies only, so `table(name)`, the `delete` descriptor and a
 * spread copy all exist. A class-based wrapper keeps its methods on its
 * prototype and has no `table`, like convex-helpers' Triggers writer.
 */
function exposesWriterRoutes(topology: WrapperTopology): boolean {
  return (
    topology === "guardOnly" ||
    topology === "doubleGuard" ||
    topology === "twoDifferentPlans" ||
    topology === "proxyOuter"
  );
}

/** The stacks where a non-guard wrapper sits between the step and a guard. */
function wrapsGuard(topology: WrapperTopology): boolean {
  return (
    topology === "classTriggersOuter" ||
    topology === "proxyOuter" ||
    topology === "sandwiched" ||
    topology === "proxyOverSandwiched"
  );
}

/**
 * Carries a thrown error to the far side of `ctx.runMutation` or the client,
 * as Convex does: `invokeFunction` serializes a ConvexError's `data`, and the
 * caller gets a fresh `ConvexError` with that data. Anything else arrives as a
 * plain `Error` with the message.
 */
function crossFunctionBoundary(err: any): unknown {
  if (typeof err === "object" && err !== null && Symbol.for("ConvexError") in err) {
    const wire = JSON.stringify(convexToJson(err.data === undefined ? null : err.data));
    const far = new ConvexError(String(err.message));
    (far as any).data = jsonToConvex(JSON.parse(wire));
    return far;
  }
  return new Error(String(err?.message));
}

const listOwnKeys = (value: object) => Reflect.ownKeys(value).map(String).sort();

function observeFarSide(err: unknown): FarSide {
  const far: any = crossFunctionBoundary(err);
  const before = listOwnKeys(far);
  const isDirect = isDirectDeleteError(far);
  return {
    isDirect,
    data: far.data,
    untouched: JSON.stringify(listOwnKeys(far)) === JSON.stringify(before),
  };
}

/**
 * The same object with each method behind an own getter, the way a writer
 * written as `{ get delete() { ... } }` holds them.
 */
function holdMethodsBehindGetters(writer: object, configurable: boolean): any {
  const out = {};
  for (const [key, own] of Object.entries(Object.getOwnPropertyDescriptors(writer))) {
    Object.defineProperty(
      out,
      key,
      typeof own.value === "function" ? { get: () => own.value, enumerable: true, configurable } : own,
    );
  }
  return out;
}

/**
 * Adds the two properties no guard overrides, held the ways a careless view
 * of the writer breaks: `system` behind a non-configurable getter, and `sink`
 * as a setter with no getter.
 */
function addBystanders<T extends object>(writer: T): T {
  Object.defineProperty(writer, "system", { get: () => "system-tag", enumerable: true });
  Object.defineProperty(writer, "sink", { set: () => {}, enumerable: true, configurable: true });
  return writer;
}

/** What a copy of `db` made `how` shows of the properties no guard overrides. */
function describeCopy(db: object, how: CopyHow) {
  if (how === "descriptors") {
    const own: Record<string, PropertyDescriptor | undefined> = Object.getOwnPropertyDescriptors(db);
    return {
      system: own.system?.get?.call(undefined) ?? null,
      systemConfigurable: own.system?.configurable ?? null,
      sinkGetter: typeof own.sink?.get,
      sinkSetter: typeof own.sink?.set,
    };
  }
  const copy: any = how === "spread" ? { ...db } : Object.assign({}, db);
  return { system: copy.system ?? null, hasSink: Object.hasOwn(copy, "sink") };
}

/**
 * The guard's refusal to wrap a writer it can't stand in for, as
 * `refused-wrap:<property>`: it says it is `cascade.wrapDB`'s, names the
 * property, the cause and the fix. Null for any other error.
 */
function describeRefusal(err: unknown): string | null {
  const message = String((err as { message?: unknown } | null)?.message ?? err);
  const named = ["delete", "normalizeId", "table"].find((prop) => message.includes(`"${prop}"`));
  return named !== undefined &&
    message.startsWith("cascade.wrapDB can't guard") &&
    message.includes("non-configurable getter") &&
    message.includes("configurable: true")
    ? `refused-wrap:${named}`
    : null;
}

function buildHarness(
  topology: WrapperTopology,
  plan: Plan,
  hooks: {
    getNextTriggerAttempt: () => TriggerAttempt;
    getThrowBeforeInner: () => boolean;
    recordOuterFired: () => void;
    recordTriggerOutcome: (label: string) => void;
  },
  wrappers: {
    dbOnly: boolean;
    innerDbOnly?: boolean;
    normalizeId: NormalizeIdMode;
    writer?: WriterShape;
  } = {
    dbOnly: false,
    normalizeId: "forwards",
  },
) {
  const deleted: Array<[string | null, string]> = [];
  const tableWriterDeletes = { count: 0 };
  const ownNormalizeId = (table: string, id: string) =>
    typeof id === "string" && id.startsWith(`${table}:`) ? id : null;
  // A non-guard wrapper's `normalizeId`, given the db it wraps.
  const wrapperNormalizeId = (inner: any, table: string, id: string) => {
    if (wrappers.normalizeId === "throws") throw new Error("normalizeId-unsupported");
    return wrappers.normalizeId === "forwards"
      ? inner.normalizeId(table, id)
      : ownNormalizeId(table, id);
  };
  // Like Convex's TableWriter: a class instance that needs its own `this`.
  class RawTableWriter {
    constructor(private tableName: unknown) {}
    async get(id: string) {
      return `table-tag:${this.tableName}:${id}`;
    }
    async delete(id: string) {
      tableWriterDeletes.count++;
      deleted.push([String(this.tableName), String(id)]);
    }
  }
  const behindGetters = wrappers.writer !== undefined && wrappers.writer !== "methods";
  const shape = <T extends object>(writer: T, configurable: boolean): T =>
    behindGetters ? holdMethodsBehindGetters(writer, configurable) : writer;
  const rawDb: any = addBystanders(shape({
    tag: "base-db-tag",
    normalizeId: ownNormalizeId,
    async get(id: string) {
      return `${this.tag}:${id}`;
    },
    async delete(a: any, b?: any) {
      deleted.push(b !== undefined ? [String(a), String(b)] : [null, String(a)]);
    },
    table(name: unknown) {
      const tableWriter = new RawTableWriter(name);
      return behindGetters
        ? shape(
            {
              get: (id: string) => tableWriter.get(id),
              delete: (id: string) => tableWriter.delete(id),
            },
            wrappers.writer === "accessors",
          )
        : tableWriter;
    },
  }, wrappers.writer !== "lockedAccessors"));

  async function runTriggerCallback(tctx: any, a: any, b?: any) {
    const attempt = hooks.getNextTriggerAttempt();
    if (attempt === "none") return;
    const deleteSameRow = () => Reflect.apply(tctx.db.delete, tctx.db, b !== undefined ? [a, b] : [a]);
    if (attempt === "otherRowViaOwnGuard" || attempt === "otherRowViaOtherCascade") {
      // A handler that puts a guard of its own on its ctx, deletes another
      // row of a protected table through it, and doesn't catch.
      const own = wrapDBWithGuard(tctx, attempt === "otherRowViaOwnGuard" ? plan : OTHER_CASCADE_PLAN);
      await own.db.delete("users", b === "users:2" ? "users:1" : "users:2");
      hooks.recordTriggerOutcome("allowed");
      return;
    }
    if (attempt === "sameIdUncaught") {
      // A handler that doesn't catch: the guard's error goes out through the step's delete.
      await deleteSameRow();
      hooks.recordTriggerOutcome("allowed");
      return;
    }
    if (attempt === "sameIdViaRunMutation") {
      // The handler ran a mutation that made the direct delete, and lets out
      // the error as `ctx.runMutation` hands it over.
      await deleteSameRow().catch((e: unknown) => {
        throw crossFunctionBoundary(e);
      });
      hooks.recordTriggerOutcome("allowed");
      return;
    }
    try {
      if (attempt === "sameId") {
        await deleteSameRow();
      } else if (attempt === "otherProtected") {
        await tctx.db.delete("users", "users:2");
      } else {
        await tctx.db.delete("posts", "posts:99");
      }
      hooks.recordTriggerOutcome("allowed");
    } catch (e) {
      hooks.recordTriggerOutcome(isDirectDeleteError(e) ? "blocked" : "other-err");
    }
  }

  class ClassTriggersDB {
    tag = "triggers-db-tag";
    constructor(
      private inner: any,
      private baseCtx: any,
    ) {}
    normalizeId(table: string, id: string) {
      return wrapperNormalizeId(this.inner, table, id);
    }
    async get(id: string) {
      return `${this.tag}:${await this.inner.get(id)}`;
    }
    async delete(a: any, b?: any) {
      hooks.recordOuterFired();
      if (hooks.getThrowBeforeInner()) throw new Error("outer-boom");
      // Yield before inner delete (like real Triggers queuing behind an active trigger)
      // so non-serialized concurrent authorizations would expose B's token to A's trigger.
      await Promise.resolve();
      if (b !== undefined) await this.inner.delete(a, b);
      else await this.inner.delete(a);
      await runTriggerCallback({ ...this.baseCtx, db: this }, a, b);
    }
  }

  // A wrapper that passes on only `db` is what a custom function gets from
  // `customCtx((ctx) => ({ db: wrap(cascade.wrapDB(ctx).db) }))`.
  // Wrappers are applied innermost first, so the first call is the innermost.
  let wrappersApplied = 0;
  const passOn = (ctx: any, db: any) =>
    wrappers.dbOnly || (wrappers.innerDbOnly && wrappersApplied++ === 0) ? { db } : { ...ctx, db };

  const wrapClassTriggers = (ctx: any) => passOn(ctx, new ClassTriggersDB(ctx.db, ctx));

  const wrapProxyOuter = (ctx: any) => {
    const inner = ctx.db;
    const proxyDb: any = new Proxy(inner, {
      get(target, prop) {
        if (prop === "delete") {
          return async (a: any, b?: any) => {
            hooks.recordOuterFired();
            if (hooks.getThrowBeforeInner()) throw new Error("outer-boom");
            if (b !== undefined) await target.delete(a, b);
            else await target.delete(a);
            await runTriggerCallback({ ...ctx, db: proxyDb }, a, b);
          };
        }
        if (prop === "normalizeId") {
          return (table: string, id: string) => wrapperNormalizeId(target, table, id);
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    return passOn(ctx, proxyDb);
  };

  let ctx: any = { db: rawDb };
  switch (topology) {
    case "raw":
      break;
    case "guardOnly":
      ctx = wrapDBWithGuard(ctx, plan);
      break;
    case "doubleGuard":
      ctx = wrapDBWithGuard(wrapDBWithGuard(ctx, plan), plan);
      break;
    case "twoDifferentPlans": {
      const usersOnly: Plan = { into: new Map([["users", USERS_RELS]]), maxRelations: 1 };
      const teamsOnly: Plan = { into: new Map([["teams", TEAMS_RELS]]), maxRelations: 2 };
      ctx = wrapDBWithGuard(wrapDBWithGuard(ctx, usersOnly), teamsOnly);
      break;
    }
    case "classTriggersOuter":
      ctx = wrapClassTriggers(wrapDBWithGuard(ctx, plan));
      break;
    case "proxyOuter":
      ctx = wrapProxyOuter(wrapDBWithGuard(ctx, plan));
      break;
    case "guardOverTriggers":
      ctx = wrapDBWithGuard(wrapClassTriggers(ctx), plan);
      break;
    case "sandwiched":
      ctx = wrapDBWithGuard(wrapClassTriggers(wrapDBWithGuard(ctx, plan)), plan);
      break;
    case "proxyOverSandwiched":
      ctx = wrapProxyOuter(wrapDBWithGuard(wrapClassTriggers(wrapDBWithGuard(ctx, plan)), plan));
      break;
  }
  // The custom function merges what the outermost wrapper returned into the
  // raw ctx, so with db-only wrappers nothing but `db` survives.
  if (wrappers.dbOnly) ctx = { db: ctx.db };
  return { ctx, deleted, tableWriterDeletes };
}

/** Reaches the writer's delete by `route`, or null when this writer has no such route. */
/**
 * Whether a step is listening for guards: the realm-wide slot a guard's
 * `normalizeId` answers into. The step may hold it only for the length of its
 * own synchronous `normalizeId` call.
 */
const isStepListening = () =>
  (globalThis as any)[Symbol.for("@convex-dev/cascade-delete/stepListening")] !== undefined;

function findRoute(
  db: any,
  route: DeleteRoute,
): ((table: string, id: string) => Promise<void>) | null {
  if (route === "table") {
    return typeof db.table === "function" ? (table, id) => db.table(table).delete(id) : null;
  }
  if (route === "descriptor") {
    const own = Object.getOwnPropertyDescriptor(db, "delete");
    const copied = own?.value ?? own?.get?.call(undefined);
    return typeof copied === "function" ? (table, id) => copied(table, id) : null;
  }
  const copyByDescriptors = (writer: object): any =>
    Object.defineProperties({}, Object.getOwnPropertyDescriptors(writer));
  if (route === "tableDescriptorCopy") {
    // A table writer that keeps its methods on its prototype has nothing to copy.
    return typeof db.table === "function" &&
      typeof copyByDescriptors(db.table("posts")).delete === "function"
      ? (table, id) => copyByDescriptors(db.table(table)).delete(id)
      : null;
  }
  const copy = route === "descriptorCopy" ? copyByDescriptors(db) : { ...db };
  return typeof copy.delete === "function" ? (table, id) => copy.delete(table, id) : null;
}

/** The routes that take `delete` from a property descriptor: a getter, when the writer holds it behind one. */
const copiesDescriptors = (route: "db" | DeleteRoute) =>
  route === "descriptor" || route === "descriptorCopy" || route === "tableDescriptorCopy";

/** The routes whose delete goes through a table writer. */
const isTableWriterRoute = (route: "db" | DeleteRoute) =>
  route === "table" || route === "tableDescriptorCopy";

/**
 * A guard can't stand in for a getter that isn't configurable, so it refuses
 * to wrap a writer that holds a guarded property behind one, naming the first
 * such property: `delete`. Every stack puts a guard straight on the writer
 * but the one whose only guard is over a class-based wrapper, which holds its
 * methods on its prototype.
 */
const refusesToWrapDb = (h: GuardDirectHistory) =>
  h.writer === "lockedAccessors" && h.topology !== "guardOverTriggers";

/** The same for a table writer, which the guard wraps when `db.table(name)` is called. */
const refusesToWrapTableWriters = (h: GuardDirectHistory) => h.writer === "lockedTableAccessors";

const refusedWrap = (prop: string): OpOutcome => ({
  ok: false,
  isDirect: false,
  errorMessage: `refused-wrap:${prop}`,
  deleted: [],
});

/**
 * Whether a stack has `route`: a table writer has a `delete` of its own to
 * copy only when it holds its methods behind getters.
 */
function hasRoute(h: GuardDirectHistory, route: DeleteRoute): boolean {
  return (
    exposesWriterRoutes(h.topology) && (route !== "tableDescriptorCopy" || h.writer !== "methods")
  );
}

// ---------------------------------------------------------------------------
// Law G1: Direct-delete blocking on protected parent tables
// ---------------------------------------------------------------------------

/**
 * A refused delete of a `table` row, as its caller has it. In the function
 * that made it, a `DirectDeleteError` instance that names the table and its
 * rules. Past a function boundary (Decision 2026-12-10: recognizable wherever
 * it is caught; decision 2026-12-11: no schema details in what is sent), an
 * error `isDirectDeleteError` still knows, carrying the tag and nothing else,
 * and left as it arrived.
 */
function blockedOn(table: string) {
  return {
    ok: false as const,
    isDirect: true,
    name: "DirectDeleteError",
    isInstance: true,
    table,
    relations: summarize(table === "users" ? USERS_RELS : TEAMS_RELS),
    hasCascadeHint: true,
    deleted: [],
    farSide: { isDirect: true, data: DIRECT_DELETE_DATA, untouched: true },
  };
}

function modelDirect(h: GuardDirectHistory): OpOutcome[] {
  const hasOuter =
    h.topology === "classTriggersOuter" ||
    h.topology === "proxyOuter" ||
    h.topology === "guardOverTriggers" ||
    h.topology === "sandwiched";
  const outerBeforeGuard =
    h.topology === "classTriggersOuter" || h.topology === "proxyOuter";
  const hasClassTriggers =
    h.topology === "classTriggersOuter" ||
    h.topology === "guardOverTriggers" ||
    h.topology === "sandwiched";

  // Decision 2026-12-11: no guarded db comes of a writer the guard can't
  // stand in for, so nothing can be done through one.
  if (refusesToWrapDb(h)) return h.ops.map(() => refusedWrap("delete"));

  const results: OpOutcome[] = [];
  for (const op of h.ops) {
    if (op.kind === "prop") {
      results.push({
        ok: true,
        deleted: [],
        val: hasClassTriggers ? "triggers-db-tag" : "base-db-tag",
      });
      continue;
    }
    if (op.kind === "get") {
      results.push({
        ok: true,
        deleted: [],
        val: hasClassTriggers ? `triggers-db-tag:base-db-tag:${op.id}` : `base-db-tag:${op.id}`,
      });
      continue;
    }
    if (op.kind === "copy") {
      // Decision 2026-12-11: a copy keeps what the guard doesn't override as
      // the writer holds it. A class-based wrapper's db has neither bystander
      // of its own.
      const isWriter = exposesWriterRoutes(h.topology);
      if (op.how === "descriptors") {
        results.push({
          ok: true,
          deleted: [],
          val: {
            system: isWriter ? "system-tag" : null,
            systemConfigurable: isWriter ? false : null,
            sinkGetter: "undefined",
            sinkSetter: isWriter ? "function" : "undefined",
          },
        });
      } else {
        results.push({
          ok: true,
          deleted: [],
          val: { system: isWriter ? "system-tag" : null, hasSink: isWriter },
        });
      }
      continue;
    }
    if (op.kind === "deleteNonString") {
      results.push({
        ok: true,
        deleted: op.argCount === 2 ? [["123", "456"]] : [[null, "123"]],
        outerFired: hasOuter ? 1 : 0,
      });
      continue;
    }
    if (op.kind === "deleteNoTable") {
      // No table named: Convex deletes the row its id says, so the guard
      // has to judge by the id too, whichever route the call takes.
      const viaWriter = op.route !== "db";
      if (op.route !== "db" && !hasRoute(h, op.route)) {
        results.push({ ok: false, isDirect: false, errorMessage: "no-such-route", deleted: [] });
        continue;
      }
      if (isTableWriterRoute(op.route) && refusesToWrapTableWriters(h)) {
        results.push(refusedWrap("delete"));
        continue;
      }
      const owner = tableOfId(op.id);
      if (owner !== null) {
        results.push({
          ...blockedOn(owner),
          ...(viaWriter ? { viaTableWriter: 0 } : { outerFired: outerBeforeGuard ? 1 : 0 }),
        });
      } else {
        results.push({
          ok: true,
          deleted: [[String(NO_TABLE[op.table]), op.id]],
          ...(viaWriter
            ? { viaTableWriter: isTableWriterRoute(op.route) ? 1 : 0 }
            : { outerFired: hasOuter ? 1 : 0 }),
        });
      }
      continue;
    }
    if (op.kind === "tableGet" || op.kind === "routeDelete") {
      // Decision 2026-12-10: every route to a delete is guarded; a route the
      // writer doesn't have is the caller's TypeError, not the guard's.
      if (op.kind === "tableGet" ? !exposesWriterRoutes(h.topology) : !hasRoute(h, op.route)) {
        results.push({ ok: false, isDirect: false, errorMessage: "no-such-route", deleted: [] });
      } else if (
        refusesToWrapTableWriters(h) &&
        (op.kind === "tableGet" || isTableWriterRoute(op.route))
      ) {
        results.push(refusedWrap("delete"));
      } else if (op.kind === "tableGet") {
        results.push({ ok: true, deleted: [], val: `table-tag:${op.table}:${op.id}` });
      } else if (isProtectedTable(op.table)) {
        results.push({ ...blockedOn(op.table), viaTableWriter: 0 });
      } else {
        results.push({
          ok: true,
          deleted: [[op.table, op.id]],
          viaTableWriter: isTableWriterRoute(op.route) ? 1 : 0,
        });
      }
      continue;
    }
    const protectedTable =
      op.kind === "delete2"
        ? isProtectedTable(op.table)
          ? op.table
          : null
        : tableOfId(op.id);

    if (protectedTable !== null) {
      results.push({ ...blockedOn(protectedTable), outerFired: outerBeforeGuard ? 1 : 0 });
    } else {
      results.push({
        ok: true,
        deleted: op.kind === "delete2" ? [[op.table, op.id]] : [[null, op.id]],
        outerFired: hasOuter ? 1 : 0,
      });
    }
  }
  return results;
}

oracleProperty({
  id: "guard-direct-delete-blocking",
  owns: ["src/client/guard.ts"],
  law: {
    statement:
      "For every plan, wrapper stack and route to a delete (1-arg or 2-arg ctx.db.delete, ctx.db.table(name).delete(id), or a delete function copied off the writer or its table writer by property descriptor or spread, whether the writer holds its methods as plain properties or behind getters), and whether the call names the row's table or passes something that is not a name (undefined, null) so that the row is found by its id alone, deleting a row of a table with active ON DELETE rules through a guarded db throws DirectDeleteError (its message names the table, lists the rules that protect it and points to cascade.delete, and the instance has them as table and relations) without deleting from the underlying DB; isDirectDeleteError is true for that error in the mutation, after it crosses ctx.runMutation and on the client, where its data is the tag { kind: \"@convex-dev/cascade-delete:directDelete\" } and nothing else, is false for every other value (an app's own ConvexError with other data included), never changes the error it is shown and never throws; leaf tables, empty-relation tables, and non-delete properties/methods of the writer and its table writers pass through unchanged; a copy of the guarded db (a spread, Object.assign, or its property descriptors) keeps every property the guard does not override as the wrapped writer holds it (a non-configurable getter and a setter with no getter included) and making it does not throw; and where a writer holds a property the guard overrides (delete, normalizeId, table) behind a non-configurable getter, the guard refuses to wrap it (wrapDBWithGuard for the db, db.table(name) for a table writer) with its own error naming the property, the cause and the fix, so no guarded view exists whose copy could hand out the writer's unguarded getter.",
    authority:
      "README.md 'Runtime guard (`cascade.wrapDB`)'; DESIGN.md 'Decided while building (2026-11-24)', bullet 'Direct-delete guard, real `Triggers`, ESLint rule & agent instructions'; Decision by Mike Cann (GitHub mikecann), 2026-12-10: every way of deleting a row of a protected table through a guarded db throws DirectDeleteError, including db.table(name).delete(id); Decision by Mike Cann (GitHub mikecann), 2026-12-10: isDirectDeleteError must be true for the guard's error wherever a user can catch it (inside the mutation, after it crosses ctx.runMutation, and on the client); Decision made for Mike Cann (GitHub mikecann) by his agent, 2026-12-11; he delegated these calls and they are listed in PR #5: schema details are not sent to clients, so the ConvexError data is only an opaque namespaced tag, the table, its rules and the fix stay in the message and on the DirectDeleteError instance in the function that made it, and isDirectDeleteError checks the exact tag, never changes the error and never throws; Decision made for Mike Cann (GitHub mikecann) by his agent, 2026-12-11; he delegated these calls and they are listed in PR #5: the guarded view rewrites only the descriptors of the properties it overrides and hands every other accessor back untouched, and for an overridden property behind a non-configurable getter, where a Proxy may not answer with another getter and the writer's own would let a delete through unguarded, it fails closed with a clear error of its own, at the wrap (an error thrown from the descriptor itself would also break every read of db.delete through a Proxy stacked on the guard, which reads that descriptor each time)",
    limits:
      "Requires ctx.db to be wrapped via wrapDBWithGuard. A writer that holds delete, normalizeId or table as a non-configurable, non-writable data property (a frozen db) is refused the same way, which src/client/guard.test.ts pins, not this oracle. The step's own view of ctx.db is not a guard and refuses nothing. A method taken from the wrapped writer's prototype (Object.getPrototypeOf(db).delete.call(db, ...)) is not covered. The function boundary is convex/values' serialization of ConvexError data, not a running backend or client: that a production deployment sends a client the data and a redacted message is the platform's doing, not checked here. Past a function boundary the error has no table or relations: they are on the DirectDeleteError instance only. A string table name that does not match the id's table is left to Convex, which rejects it. The guard is a safety net against mistakes, not a security boundary: code that reaches for the guards list on ctx or the listening slot can authorize its own delete.",
  },
  histories: {
    arbitrary: guardDirectHistoryArb,
    states: [
      "blocked-2arg",
      "blocked-1arg",
      "blocked-table-writer",
      "blocked-copied-delete",
      "blocked-copy-of-a-getter",
      "copy-keeps-bystanders",
      "wrap-refused-for-locked-getter",
      "table-writer-refused-for-locked-getter",
      "blocked-no-table-named",
      "allowed-leaf",
      "allowed-leaf-table-writer",
      "allowed-empty-rel",
      "non-delete-passthrough",
    ],
    runs: 80,
    fixedSeeds: [701],
    constructed: [
      {
        name: "blocks-1arg-and-2arg-allows-leaf-and-empty-rel",
        enters: ["blocked-2arg", "blocked-1arg", "allowed-leaf", "allowed-empty-rel", "non-delete-passthrough"],
        build: (): GuardDirectHistory => ({
          topology: "guardOnly",
          dbOnly: false,
          writer: "methods",
          hasEmptyRelTable: true,
          ops: [
            { kind: "delete2", table: "users", id: "users:1" },
            { kind: "delete1", id: "teams:1" },
            { kind: "delete2", table: "posts", id: "posts:1" },
            { kind: "delete2", table: "emptyRel", id: "emptyRel:1" },
            { kind: "deleteNonString", argCount: 1 },
            { kind: "deleteNonString", argCount: 2 },
            { kind: "get", id: "users:1" },
            { kind: "prop" },
          ],
        }),
      },
      {
        name: "two-different-plans-preserve-both-guards",
        enters: ["blocked-2arg", "blocked-1arg", "allowed-leaf"],
        build: (): GuardDirectHistory => ({
          topology: "twoDifferentPlans",
          dbOnly: false,
          writer: "methods",
          hasEmptyRelTable: false,
          ops: [
            { kind: "delete2", table: "users", id: "users:1" },
            { kind: "delete1", id: "teams:1" },
            { kind: "delete2", table: "posts", id: "posts:1" },
          ],
        }),
      },
      {
        // The reported bypass: the table writer of a guarded db.
        name: "table-writer-delete-is-guarded-like-db-delete",
        enters: ["blocked-table-writer", "allowed-leaf-table-writer", "non-delete-passthrough"],
        build: (): GuardDirectHistory => ({
          topology: "guardOnly",
          dbOnly: false,
          writer: "methods",
          hasEmptyRelTable: true,
          ops: [
            { kind: "routeDelete", route: "table", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "table", table: "teams", id: "teams:1" },
            { kind: "routeDelete", route: "table", table: "posts", id: "posts:1" },
            { kind: "routeDelete", route: "table", table: "emptyRel", id: "emptyRel:1" },
            { kind: "tableGet", table: "users", id: "users:1" },
          ],
        }),
      },
      {
        // The same condition on other routes and stacks: a delete function
        // copied off the writer, and the inner of two guards owning the table.
        name: "copied-delete-and-inner-guard-table-writer-are-guarded",
        enters: ["blocked-table-writer", "blocked-copied-delete", "allowed-leaf"],
        build: (): GuardDirectHistory => ({
          topology: "twoDifferentPlans",
          dbOnly: true,
          writer: "methods",
          hasEmptyRelTable: false,
          ops: [
            { kind: "routeDelete", route: "descriptor", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "descriptor", table: "teams", id: "teams:1" },
            { kind: "routeDelete", route: "spread", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "table", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "descriptor", table: "posts", id: "posts:1" },
            { kind: "routeDelete", route: "spread", table: "posts", id: "posts:1" },
          ],
        }),
      },
      {
        // A forwarding Proxy outside the guard exposes the same routes.
        name: "routes-through-an-outer-proxy-are-guarded",
        enters: ["blocked-table-writer", "blocked-copied-delete", "allowed-leaf-table-writer"],
        build: (): GuardDirectHistory => ({
          topology: "proxyOuter",
          dbOnly: false,
          writer: "methods",
          hasEmptyRelTable: false,
          ops: [
            { kind: "routeDelete", route: "table", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "descriptor", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "spread", table: "teams", id: "teams:1" },
            { kind: "routeDelete", route: "table", table: "posts", id: "posts:1" },
            { kind: "tableGet", table: "posts", id: "posts:1" },
          ],
        }),
      },
      {
        // The reported bypass: `db.delete(undefined, id)` is Convex's 1-arg
        // delete, and `db.table(undefined).delete(id)` is the same thing.
        name: "a-delete-that-names-no-table-is-guarded-by-its-id",
        enters: ["blocked-no-table-named"],
        build: (): GuardDirectHistory => ({
          topology: "guardOnly",
          dbOnly: false,
          writer: "methods",
          hasEmptyRelTable: true,
          ops: [
            { kind: "deleteNoTable", route: "db", table: "undefined", id: "users:1" },
            { kind: "deleteNoTable", route: "db", table: "null", id: "teams:1" },
            { kind: "deleteNoTable", route: "db", table: "number", id: "users:1" },
            { kind: "deleteNoTable", route: "table", table: "undefined", id: "users:1" },
            { kind: "deleteNoTable", route: "table", table: "null", id: "teams:1" },
            { kind: "deleteNoTable", route: "descriptor", table: "undefined", id: "users:1" },
            { kind: "deleteNoTable", route: "spread", table: "null", id: "users:1" },
          ],
        }),
      },
      {
        // Nearby case that must keep passing: with no table named, rows of
        // tables nothing protects are still deleted.
        name: "a-delete-that-names-no-table-still-deletes-unprotected-rows",
        enters: ["blocked-no-table-named"],
        build: (): GuardDirectHistory => ({
          topology: "guardOnly",
          dbOnly: false,
          writer: "methods",
          hasEmptyRelTable: true,
          ops: [
            { kind: "deleteNoTable", route: "db", table: "undefined", id: "posts:1" },
            { kind: "deleteNoTable", route: "table", table: "undefined", id: "posts:1" },
            { kind: "deleteNoTable", route: "db", table: "null", id: "emptyRel:1" },
            { kind: "deleteNoTable", route: "spread", table: "number", id: "posts:1" },
            { kind: "deleteNoTable", route: "db", table: "undefined", id: "users:1" },
          ],
        }),
      },
      {
        name: "a-delete-that-names-no-table-is-guarded-under-outer-wrappers",
        enters: ["blocked-no-table-named"],
        build: (): GuardDirectHistory => ({
          topology: "classTriggersOuter",
          dbOnly: true,
          writer: "methods",
          hasEmptyRelTable: false,
          ops: [
            { kind: "deleteNoTable", route: "db", table: "undefined", id: "users:1" },
            { kind: "deleteNoTable", route: "db", table: "null", id: "teams:1" },
            { kind: "deleteNoTable", route: "db", table: "undefined", id: "posts:1" },
            { kind: "deleteNoTable", route: "table", table: "undefined", id: "users:1" },
          ],
        }),
      },
      {
        // The reported bypass: a writer that keeps `delete` behind a getter,
        // copied by its property descriptors, hands over the unguarded delete.
        name: "a-copy-of-a-writer-that-holds-delete-behind-a-getter-is-guarded",
        enters: ["blocked-copy-of-a-getter", "blocked-copied-delete", "blocked-table-writer", "allowed-leaf"],
        build: (): GuardDirectHistory => ({
          topology: "guardOnly",
          dbOnly: false,
          writer: "accessors",
          hasEmptyRelTable: true,
          ops: [
            { kind: "routeDelete", route: "descriptorCopy", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "descriptor", table: "teams", id: "teams:1" },
            { kind: "routeDelete", route: "tableDescriptorCopy", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "spread", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "table", table: "teams", id: "teams:1" },
            { kind: "routeDelete", route: "descriptorCopy", table: "posts", id: "posts:1" },
            { kind: "deleteNoTable", route: "descriptorCopy", table: "undefined", id: "users:1" },
            { kind: "deleteNoTable", route: "tableDescriptorCopy", table: "null", id: "teams:1" },
          ],
        }),
      },
      {
        // The same condition in other stacks: the inner of two guards owns
        // the table, and a forwarding Proxy sits outside the guard.
        name: "copies-of-getters-are-guarded-under-two-guards-and-an-outer-proxy",
        enters: ["blocked-copy-of-a-getter", "allowed-leaf-table-writer", "non-delete-passthrough"],
        build: (): GuardDirectHistory => ({
          topology: "twoDifferentPlans",
          dbOnly: true,
          writer: "accessors",
          hasEmptyRelTable: false,
          ops: [
            { kind: "routeDelete", route: "descriptorCopy", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "tableDescriptorCopy", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "descriptor", table: "teams", id: "teams:1" },
            { kind: "routeDelete", route: "tableDescriptorCopy", table: "posts", id: "posts:1" },
            { kind: "delete2", table: "users", id: "users:1" },
            { kind: "tableGet", table: "posts", id: "posts:1" },
            { kind: "get", id: "users:1" },
            { kind: "prop" },
          ],
        }),
      },
      {
        name: "copies-of-getters-are-guarded-through-an-outer-proxy",
        enters: ["blocked-copy-of-a-getter", "allowed-leaf"],
        build: (): GuardDirectHistory => ({
          topology: "proxyOuter",
          dbOnly: false,
          writer: "accessors",
          hasEmptyRelTable: false,
          ops: [
            { kind: "routeDelete", route: "descriptorCopy", table: "teams", id: "teams:1" },
            { kind: "routeDelete", route: "tableDescriptorCopy", table: "teams", id: "teams:1" },
            { kind: "routeDelete", route: "descriptor", table: "posts", id: "posts:1" },
          ],
        }),
      },
      {
        // Nearby case that must keep passing: a table writer with its
        // methods on its prototype has no `delete` of its own to copy, and a
        // copy of the writer itself is guarded as before.
        name: "a-copy-of-a-writer-that-holds-plain-methods-is-guarded-as-before",
        enters: ["blocked-copied-delete", "allowed-leaf"],
        build: (): GuardDirectHistory => ({
          topology: "guardOnly",
          dbOnly: false,
          writer: "methods",
          hasEmptyRelTable: false,
          ops: [
            { kind: "routeDelete", route: "descriptorCopy", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "tableDescriptorCopy", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "descriptorCopy", table: "posts", id: "posts:1" },
            { kind: "deleteNoTable", route: "tableDescriptorCopy", table: "undefined", id: "users:1" },
          ],
        }),
      },
      {
        // Nearby case that must keep passing: a class-based wrapper has none
        // of these routes, and the guard must not invent them.
        name: "class-based-wrappers-expose-no-extra-routes",
        enters: ["blocked-2arg", "non-delete-passthrough"],
        build: (): GuardDirectHistory => ({
          topology: "sandwiched",
          dbOnly: false,
          writer: "methods",
          hasEmptyRelTable: false,
          ops: [
            { kind: "routeDelete", route: "table", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "descriptor", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "spread", table: "posts", id: "posts:1" },
            { kind: "tableGet", table: "users", id: "users:1" },
            { kind: "delete2", table: "users", id: "users:1" },
            { kind: "prop" },
          ],
        }),
      },
      {
        // The reported regression: a spread, Object.assign or descriptor copy of
        // a guarded db threw a Proxy TypeError for a non-configurable getter the
        // guard has nothing to do with, and a setter-only property gained a getter.
        name: "a-copy-of-a-guarded-db-keeps-what-the-guard-does-not-override",
        enters: ["copy-keeps-bystanders", "blocked-copied-delete", "allowed-leaf"],
        build: (): GuardDirectHistory => ({
          topology: "guardOnly",
          dbOnly: false,
          writer: "methods",
          hasEmptyRelTable: false,
          ops: [
            { kind: "copy", how: "spread" },
            { kind: "copy", how: "assign" },
            { kind: "copy", how: "descriptors" },
            { kind: "routeDelete", route: "spread", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "descriptorCopy", table: "teams", id: "teams:1" },
            { kind: "routeDelete", route: "descriptorCopy", table: "posts", id: "posts:1" },
            { kind: "prop" },
          ],
        }),
      },
      {
        // The same under two guards, with the methods behind configurable getters:
        // those are still replaced, the bystanders still left alone.
        name: "copies-keep-what-the-guard-does-not-override-when-methods-are-behind-getters",
        enters: ["copy-keeps-bystanders", "blocked-copy-of-a-getter"],
        build: (): GuardDirectHistory => ({
          topology: "twoDifferentPlans",
          dbOnly: true,
          writer: "accessors",
          hasEmptyRelTable: false,
          ops: [
            { kind: "copy", how: "descriptors" },
            { kind: "copy", how: "spread" },
            { kind: "copy", how: "assign" },
            { kind: "routeDelete", route: "descriptorCopy", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "tableDescriptorCopy", table: "teams", id: "teams:1" },
          ],
        }),
      },
      {
        name: "copies-through-an-outer-proxy-keep-what-the-guard-does-not-override",
        enters: ["copy-keeps-bystanders", "allowed-leaf"],
        build: (): GuardDirectHistory => ({
          topology: "proxyOuter",
          dbOnly: false,
          writer: "accessors",
          hasEmptyRelTable: false,
          ops: [
            { kind: "copy", how: "assign" },
            { kind: "copy", how: "descriptors" },
            { kind: "routeDelete", route: "spread", table: "posts", id: "posts:1" },
          ],
        }),
      },
      {
        // A writer that holds its methods behind non-configurable getters: the
        // guard can't answer for them with getters of its own, and the writer's
        // would hand a copy the unguarded delete. So no guarded db comes of it:
        // the wrap is refused, with the guard's own error.
        name: "a-writer-whose-guarded-getters-cannot-be-replaced-is-refused-by-name",
        enters: ["wrap-refused-for-locked-getter"],
        build: (): GuardDirectHistory => ({
          topology: "guardOnly",
          dbOnly: false,
          writer: "lockedAccessors",
          hasEmptyRelTable: false,
          ops: [
            { kind: "copy", how: "spread" },
            { kind: "copy", how: "descriptors" },
            { kind: "routeDelete", route: "descriptor", table: "users", id: "users:1" },
            { kind: "delete2", table: "users", id: "users:1" },
            { kind: "delete2", table: "posts", id: "posts:1" },
            { kind: "routeDelete", route: "table", table: "teams", id: "teams:1" },
            { kind: "get", id: "users:1" },
            { kind: "prop" },
          ],
        }),
      },
      {
        name: "writers-that-cannot-be-guarded-are-refused-under-two-guards-and-in-a-sandwich",
        enters: ["wrap-refused-for-locked-getter"],
        build: (): GuardDirectHistory => ({
          topology: "sandwiched",
          dbOnly: true,
          writer: "lockedAccessors",
          hasEmptyRelTable: false,
          ops: [
            { kind: "copy", how: "assign" },
            { kind: "delete1", id: "users:1" },
            { kind: "tableGet", table: "users", id: "users:1" },
          ],
        }),
      },
      {
        name: "writers-that-cannot-be-guarded-are-refused-behind-an-outer-proxy",
        enters: ["wrap-refused-for-locked-getter"],
        build: (): GuardDirectHistory => ({
          topology: "proxyOuter",
          dbOnly: false,
          writer: "lockedAccessors",
          hasEmptyRelTable: false,
          ops: [
            { kind: "routeDelete", route: "descriptorCopy", table: "posts", id: "posts:1" },
            { kind: "delete2", table: "teams", id: "teams:1" },
          ],
        }),
      },
      {
        // The same for table writers alone: db.table(name) is where the guard
        // wraps one, so that is what is refused, and the db itself is guarded as ever.
        name: "a-table-writer-whose-delete-cannot-be-replaced-is-refused-by-name",
        enters: ["table-writer-refused-for-locked-getter", "blocked-2arg", "blocked-copied-delete", "copy-keeps-bystanders", "allowed-leaf"],
        build: (): GuardDirectHistory => ({
          topology: "guardOnly",
          dbOnly: false,
          writer: "lockedTableAccessors",
          hasEmptyRelTable: false,
          ops: [
            { kind: "routeDelete", route: "table", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "tableDescriptorCopy", table: "posts", id: "posts:1" },
            { kind: "tableGet", table: "users", id: "users:1" },
            { kind: "deleteNoTable", route: "table", table: "undefined", id: "users:1" },
            { kind: "delete2", table: "users", id: "users:1" },
            { kind: "routeDelete", route: "descriptorCopy", table: "teams", id: "teams:1" },
            { kind: "copy", how: "spread" },
            { kind: "routeDelete", route: "spread", table: "posts", id: "posts:1" },
          ],
        }),
      },
      {
        name: "table-writers-that-cannot-be-guarded-are-refused-under-two-guards",
        enters: ["table-writer-refused-for-locked-getter", "blocked-1arg", "copy-keeps-bystanders"],
        build: (): GuardDirectHistory => ({
          topology: "twoDifferentPlans",
          dbOnly: true,
          writer: "lockedTableAccessors",
          hasEmptyRelTable: false,
          ops: [
            { kind: "routeDelete", route: "table", table: "teams", id: "teams:1" },
            { kind: "routeDelete", route: "table", table: "posts", id: "posts:1" },
            { kind: "tableGet", table: "posts", id: "posts:1" },
            { kind: "delete1", id: "users:1" },
            { kind: "copy", how: "descriptors" },
          ],
        }),
      },
      {
        name: "table-writers-that-cannot-be-guarded-are-refused-behind-an-outer-proxy",
        enters: ["table-writer-refused-for-locked-getter", "allowed-leaf"],
        build: (): GuardDirectHistory => ({
          topology: "proxyOuter",
          dbOnly: false,
          writer: "lockedTableAccessors",
          hasEmptyRelTable: false,
          ops: [
            { kind: "routeDelete", route: "tableDescriptorCopy", table: "users", id: "users:1" },
            { kind: "deleteNoTable", route: "tableDescriptorCopy", table: "null", id: "teams:1" },
            { kind: "delete2", table: "posts", id: "posts:1" },
          ],
        }),
      },
      {
        // Nearby case that must keep passing: a guard over a class-based wrapper
        // overrides nothing the wrapper holds behind a getter, whatever the writer
        // beneath it does.
        name: "a-class-based-wrapper-over-such-a-writer-is-guarded-as-ever",
        enters: ["blocked-2arg", "allowed-leaf", "non-delete-passthrough"],
        build: (): GuardDirectHistory => ({
          topology: "guardOverTriggers",
          dbOnly: false,
          writer: "lockedAccessors",
          hasEmptyRelTable: false,
          ops: [
            { kind: "delete2", table: "users", id: "users:1" },
            { kind: "delete1", id: "teams:1" },
            { kind: "delete2", table: "posts", id: "posts:1" },
            { kind: "get", id: "users:1" },
            { kind: "copy", how: "spread" },
            { kind: "routeDelete", route: "table", table: "users", id: "users:1" },
            { kind: "prop" },
          ],
        }),
      },
      {
        // Nearby case that must keep passing: a class-based wrapper's db has no
        // such properties of its own, guarded or not.
        name: "copies-of-a-class-based-wrapper-are-left-as-they-are",
        enters: ["non-delete-passthrough"],
        build: (): GuardDirectHistory => ({
          topology: "sandwiched",
          dbOnly: false,
          writer: "methods",
          hasEmptyRelTable: false,
          ops: [
            { kind: "copy", how: "spread" },
            { kind: "copy", how: "assign" },
            { kind: "copy", how: "descriptors" },
            { kind: "prop" },
          ],
        }),
      },
    ],
  },
  model: modelDirect,
  driver: async (h, observe) => {
    const plan = makePlan(h.hasEmptyRelTable);
    let outerFired = 0;
    let ctx: any;
    let deleted: Array<[string | null, string]> = [];
    let tableWriterDeletes = { count: 0 };
    let refusedOps: OpOutcome[] | null = null;
    try {
      const built = buildHarness(
        h.topology,
        plan,
        {
          getNextTriggerAttempt: () => "none",
          getThrowBeforeInner: () => false,
          recordOuterFired: () => {
            outerFired++;
          },
          recordTriggerOutcome: () => {},
        },
        { dbOnly: h.dbOnly, normalizeId: "forwards", writer: h.writer },
      );
      ctx = built.ctx;
      deleted = built.deleted;
      tableWriterDeletes = built.tableWriterDeletes;
    } catch (err) {
      const refusal = describeRefusal(err);
      if (refusal === null) {
        observe("direct", { crash: String(err) });
        return;
      }
      // No guarded db came of the wrap, so there is nothing to do an op on.
      observe("reach", "wrap-refused-for-locked-getter");
      refusedOps = h.ops.map(
        (): OpOutcome => ({ ok: false, isDirect: false, errorMessage: refusal, deleted: [] }),
      );
    }
    const describeBlocked = (err: any) => ({
      ok: false as const,
      isDirect: isDirectDeleteError(err),
      name: err?.name,
      isInstance: err instanceof DirectDeleteError,
      table: err?.table,
      relations: err?.relations,
      // The message names the table, lists the rules that protect it, and
      // points to cascade.delete.
      hasCascadeHint:
        typeof err?.message === "string" &&
        err.message.includes(`cascade.delete(ctx, "${err?.table}", id)`) &&
        err.message.includes(`Cannot call ctx.db.delete() directly on "${err?.table}"`) &&
        Array.isArray(err?.relations) &&
        err.relations.length > 0 &&
        err.relations.every((r: any) => err.message.includes(`${r.child}.${r.field}: ${r.action}`)),
      farSide: observeFarSide(err),
    });

    const outcomes: OpOutcome[] = refusedOps ?? [];
    for (const op of refusedOps === null ? h.ops : []) {
      const prevLen = deleted.length;
      const prevOuter = outerFired;
      if (op.kind === "prop") {
        try {
          outcomes.push({ ok: true, deleted: [], val: ctx.db.tag });
        } catch (err) {
          outcomes.push({ ok: false, isDirect: false, errorMessage: String(err), deleted: [] });
        }
        observe("reach", "non-delete-passthrough");
        continue;
      }
      if (op.kind === "get") {
        try {
          const val = await Reflect.apply(ctx.db.get, ctx.db, [op.id]);
          outcomes.push({ ok: true, deleted: [], val });
        } catch (err) {
          outcomes.push({ ok: false, isDirect: false, errorMessage: String(err), deleted: [] });
        }
        observe("reach", "non-delete-passthrough");
        continue;
      }
      if (op.kind === "copy") {
        try {
          const val = describeCopy(ctx.db, op.how);
          if (val.system === "system-tag") observe("reach", "copy-keeps-bystanders");
          outcomes.push({ ok: true, deleted: [], val });
        } catch (err) {
          outcomes.push({ ok: false, isDirect: false, errorMessage: String(err), deleted: [] });
        }
        continue;
      }
      if (op.kind === "tableGet") {
        try {
          if (typeof ctx.db.table !== "function") throw new Error("no-such-route");
          const val = await ctx.db.table(op.table).get(op.id);
          outcomes.push({ ok: true, deleted: [], val });
          observe("reach", "non-delete-passthrough");
        } catch (err: any) {
          const refusal = describeRefusal(err);
          if (refusal !== null) observe("reach", "table-writer-refused-for-locked-getter");
          outcomes.push({
            ok: false,
            isDirect: false,
            errorMessage: refusal ?? err?.message,
            deleted: [],
          });
        }
        continue;
      }
      if (op.kind === "deleteNoTable" && op.route === "db") {
        try {
          await Reflect.apply(ctx.db.delete, ctx.db, [NO_TABLE[op.table], op.id]);
          outcomes.push({ ok: true, deleted: deleted.slice(prevLen), outerFired: outerFired - prevOuter });
        } catch (err) {
          const blocked = describeBlocked(err);
          if (blocked.isDirect) observe("reach", "blocked-no-table-named");
          outcomes.push({
            ...blocked,
            deleted: deleted.slice(prevLen),
            outerFired: outerFired - prevOuter,
          });
        }
        continue;
      }
      if (op.kind === "routeDelete" || op.kind === "deleteNoTable") {
        const prevViaTable = tableWriterDeletes.count;
        const tableArg: any = op.kind === "routeDelete" ? op.table : NO_TABLE[op.table];
        let viaRoute: ReturnType<typeof findRoute> = null;
        try {
          viaRoute = findRoute(ctx.db, op.route as DeleteRoute);
        } catch (err) {
          const refusal = describeRefusal(err);
          if (refusal !== null) observe("reach", "table-writer-refused-for-locked-getter");
          outcomes.push({
            ok: false,
            isDirect: false,
            errorMessage: refusal ?? String(err),
            deleted: [],
          });
          continue;
        }
        if (viaRoute === null) {
          outcomes.push({ ok: false, isDirect: false, errorMessage: "no-such-route", deleted: [] });
          continue;
        }
        try {
          await viaRoute(tableArg, op.id);
          if (isTableWriterRoute(op.route) && op.table === "posts") {
            observe("reach", "allowed-leaf-table-writer");
          } else if (op.table === "posts") {
            observe("reach", "allowed-leaf");
          }
          outcomes.push({
            ok: true,
            deleted: deleted.slice(prevLen),
            viaTableWriter: tableWriterDeletes.count - prevViaTable,
          });
        } catch (err) {
          const refusal = describeRefusal(err);
          if (refusal !== null) {
            observe("reach", "table-writer-refused-for-locked-getter");
            outcomes.push({ ok: false, isDirect: false, errorMessage: refusal, deleted: [] });
            continue;
          }
          const blocked = describeBlocked(err);
          if (blocked.isDirect && op.kind === "deleteNoTable") {
            observe("reach", "blocked-no-table-named");
          } else if (blocked.isDirect) {
            observe("reach", op.route === "table" ? "blocked-table-writer" : "blocked-copied-delete");
          }
          if (blocked.isDirect && h.writer === "accessors" && copiesDescriptors(op.route)) {
            observe("reach", "blocked-copy-of-a-getter");
          }
          outcomes.push({
            ...blocked,
            deleted: deleted.slice(prevLen),
            viaTableWriter: tableWriterDeletes.count - prevViaTable,
          });
        }
        continue;
      }
      try {
        if (op.kind === "delete2") {
          await Reflect.apply(ctx.db.delete, ctx.db, [op.table, op.id]);
        } else if (op.kind === "delete1") {
          await Reflect.apply(ctx.db.delete, ctx.db, [op.id]);
        } else if (op.argCount === 2) {
          await Reflect.apply(ctx.db.delete, ctx.db, [123, 456]);
        } else {
          await Reflect.apply(ctx.db.delete, ctx.db, [123]);
        }
        const delta = deleted.slice(prevLen);
        if (op.kind === "delete2" && op.table === "emptyRel" && h.hasEmptyRelTable) {
          observe("reach", "allowed-empty-rel");
        } else if (op.kind === "delete2" && op.table === "posts") {
          observe("reach", "allowed-leaf");
        }
        outcomes.push({ ok: true, deleted: delta, outerFired: outerFired - prevOuter });
      } catch (err) {
        if (op.kind === "delete2") observe("reach", "blocked-2arg");
        if (op.kind === "delete1") observe("reach", "blocked-1arg");
        outcomes.push({
          ...describeBlocked(err),
          deleted: deleted.slice(prevLen),
          outerFired: outerFired - prevOuter,
        });
      }
    }

    const safeCheck = (v: unknown) => {
      try {
        return isDirectDeleteError(v);
      } catch {
        return "threw";
      }
    };
    // What tells the guard's error from its neighbours: only ConvexError
    // data crosses a function boundary, so that is all a far side has.
    const errInst: any = new DirectDeleteError("users", USERS_RELS);
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const errChecks = {
      instance: safeCheck(errInst),
      // What the instance would send a client.
      instanceData: errInst.data,
      farSide: safeCheck(crossFunctionBoundary(errInst)),
      // The same error built by another copy of this module or of convex/values.
      otherModuleCopy: safeCheck({
        [Symbol.for("ConvexError")]: true,
        message: errInst.message,
        data: errInst.data,
      }),
      sameDataNotAnError: safeCheck({ data: errInst.data }),
      otherConvexError: safeCheck(new ConvexError({ kind: "restricted", table: "users" })),
      // An app's own error that happens to call its kind "directDelete".
      appErrorOfTheSameKind: safeCheck(
        new ConvexError({ kind: "directDelete", table: "users", relations: summarize(USERS_RELS) }),
      ),
      appErrorWithTheTagElsewhere: safeCheck(
        new ConvexError({ kind: "restricted", tag: DIRECT_DELETE_DATA.kind }),
      ),
      stringConvexError: safeCheck(new ConvexError("users")),
      tagAsAString: safeCheck(new ConvexError(DIRECT_DELETE_DATA.kind)),
      nullConvexError: safeCheck(new ConvexError(null)),
      // A predicate never throws, whatever was done to the error it is shown.
      frozenInstance: safeCheck(Object.freeze(new DirectDeleteError("users", USERS_RELS))),
      frozenFarSide: safeCheck(Object.freeze(crossFunctionBoundary(errInst) as object)),
      revokedProxy: safeCheck(revoked.proxy),
      dataThatThrows: safeCheck({
        [Symbol.for("ConvexError")]: true,
        get data(): unknown {
          throw new Error("no data for you");
        },
      }),
      plainErr: safeCheck(new Error(errInst.message)),
      nullVal: safeCheck(null),
      primVal: safeCheck("DirectDeleteError"),
      plainObj: safeCheck({}),
      // What the custom function's ctx has. A refused wrap leaves the ctx it was given.
      ctxKeys: refusedOps === null ? Object.keys(ctx) : ["db"],
    };
    observe("direct", { outcomes, errChecks });
  },
  check: (_h, observations, expected) => {
    const obs = observations.find((o) => o.checkpoint === "direct")?.value as any;
    if (!obs) return violation("direct", "missing direct observation", "G1-direct-delete-blocking");
    if (obs.crash) return violation("direct", `driver threw: ${obs.crash}`, "G1-direct-delete-blocking");
    return (
      differs("direct", "G1-direct-delete-blocking", obs.outcomes, expected) ??
      differs("direct", "G1-direct-delete-blocking", obs.errChecks, {
        instance: true,
        instanceData: DIRECT_DELETE_DATA,
        farSide: true,
        otherModuleCopy: true,
        sameDataNotAnError: false,
        otherConvexError: false,
        appErrorOfTheSameKind: false,
        appErrorWithTheTagElsewhere: false,
        stringConvexError: false,
        tagAsAString: false,
        nullConvexError: false,
        frozenInstance: true,
        frozenFarSide: true,
        revokedProxy: false,
        dataThatThrows: false,
        plainErr: false,
        nullVal: false,
        primVal: false,
        plainObj: false,
        ctxKeys: ["db"],
      }) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-unblocked-protected-delete",
      law: "G1-direct-delete-blocking",
      history: { constructed: "blocks-1arg-and-2arg-allows-leaf-and-empty-rel" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "direct"
            ? {
                ...o,
                value: {
                  ...(o.value as any),
                  outcomes: (o.value as any).outcomes.map((r: any, i: number) =>
                    i === 0 ? { ok: true, deleted: [["users", "users:1"]], outerFired: 0 } : r,
                  ),
                },
              }
            : o,
        ),
    },
    {
      // The reported defect: the table writer deletes the protected row.
      name: "rejects-table-writer-bypass",
      law: "G1-direct-delete-blocking",
      history: { constructed: "table-writer-delete-is-guarded-like-db-delete" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "direct"
            ? {
                ...o,
                value: {
                  ...(o.value as any),
                  outcomes: (o.value as any).outcomes.map((r: any, i: number) =>
                    i === 0 ? { ok: true, deleted: [["users", "users:1"]], viaTableWriter: 1 } : r,
                  ),
                },
              }
            : o,
        ),
    },
    {
      // The reported bypass: an undefined table argument deletes the protected row.
      name: "rejects-delete-with-no-table-named-let-through",
      law: "G1-direct-delete-blocking",
      history: { constructed: "a-delete-that-names-no-table-is-guarded-by-its-id" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "direct"
            ? {
                ...o,
                value: {
                  ...(o.value as any),
                  outcomes: (o.value as any).outcomes.map((r: any, i: number) =>
                    i === 0 ? { ok: true, deleted: [["undefined", "users:1"]], outerFired: 0 } : r,
                  ),
                },
              }
            : o,
        ),
    },
    {
      // The reported defect: the error is a plain Error after ctx.runMutation.
      name: "rejects-error-unrecognized-after-function-boundary",
      law: "G1-direct-delete-blocking",
      history: { constructed: "blocks-1arg-and-2arg-allows-leaf-and-empty-rel" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "direct"
            ? {
                ...o,
                value: {
                  ...(o.value as any),
                  outcomes: (o.value as any).outcomes.map((r: any, i: number) =>
                    i === 0 ? { ...r, farSide: { ...r.farSide, isDirect: false } } : r,
                  ),
                },
              }
            : o,
        ),
    },
    {
      // The data clients used to get: the table and its rules.
      name: "rejects-schema-details-sent-across-the-function-boundary",
      law: "G1-direct-delete-blocking",
      history: { constructed: "blocks-1arg-and-2arg-allows-leaf-and-empty-rel" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "direct"
            ? {
                ...o,
                value: {
                  ...(o.value as any),
                  outcomes: (o.value as any).outcomes.map((r: any, i: number) =>
                    i === 0
                      ? {
                          ...r,
                          farSide: {
                            ...r.farSide,
                            data: { kind: "directDelete", table: "users", relations: summarize(USERS_RELS) },
                          },
                        }
                      : r,
                  ),
                },
              }
            : o,
        ),
    },
    {
      // A predicate that writes `table` and `relations` onto the error it is shown.
      name: "rejects-a-predicate-that-changes-the-error",
      law: "G1-direct-delete-blocking",
      history: { constructed: "blocks-1arg-and-2arg-allows-leaf-and-empty-rel" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "direct"
            ? {
                ...o,
                value: {
                  ...(o.value as any),
                  outcomes: (o.value as any).outcomes.map((r: any, i: number) =>
                    i === 0 ? { ...r, farSide: { ...r.farSide, untouched: false } } : r,
                  ),
                },
              }
            : o,
        ),
    },
    {
      // An app's own ConvexError taken for the guard's.
      name: "rejects-an-app-error-taken-for-the-guards",
      law: "G1-direct-delete-blocking",
      history: { constructed: "blocks-1arg-and-2arg-allows-leaf-and-empty-rel" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "direct"
            ? {
                ...o,
                value: {
                  ...(o.value as any),
                  errChecks: { ...(o.value as any).errChecks, appErrorOfTheSameKind: true },
                },
              }
            : o,
        ),
    },
    {
      // The reported bypass: the getter's own delete, copied out from under the guard.
      name: "rejects-copy-of-a-getter-bypass",
      law: "G1-direct-delete-blocking",
      history: { constructed: "a-copy-of-a-writer-that-holds-delete-behind-a-getter-is-guarded" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "direct"
            ? {
                ...o,
                value: {
                  ...(o.value as any),
                  outcomes: (o.value as any).outcomes.map((r: any, i: number) =>
                    i === 0 ? { ok: true, deleted: [["users", "users:1"]], viaTableWriter: 0 } : r,
                  ),
                },
              }
            : o,
        ),
    },
    {
      // The reported regression: a spread of the guarded db throws a Proxy TypeError.
      name: "rejects-a-copy-that-throws-for-a-getter-the-guard-does-not-override",
      law: "G1-direct-delete-blocking",
      history: { constructed: "a-copy-of-a-guarded-db-keeps-what-the-guard-does-not-override" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "direct"
            ? {
                ...o,
                value: {
                  ...(o.value as any),
                  outcomes: (o.value as any).outcomes.map((r: any, i: number) =>
                    i === 0 ? {
                          ok: false,
                          isDirect: false,
                          errorMessage:
                            "TypeError: 'getOwnPropertyDescriptor' on proxy: trap returned descriptor for property 'system' that is incompatible with the existing property in the proxy target",
                          deleted: [],
                        } : r,
                  ),
                },
              }
            : o,
        ),
    },
    {
      // The other half of it: a setter-only property comes back with a getter.
      name: "rejects-a-getter-made-up-for-a-setter-only-property",
      law: "G1-direct-delete-blocking",
      history: { constructed: "copies-keep-what-the-guard-does-not-override-when-methods-are-behind-getters" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "direct"
            ? {
                ...o,
                value: {
                  ...(o.value as any),
                  outcomes: (o.value as any).outcomes.map((r: any, i: number) =>
                    i === 0 ? { ...r, val: { ...r.val, sinkGetter: "function" } } : r,
                  ),
                },
              }
            : o,
        ),
    },
    {
      // The way not to fix it: wrap the writer anyway, and hand the copy its own getters, unguarded ones included.
      name: "rejects-a-writer-that-cannot-be-guarded-wrapped-anyway",
      law: "G1-direct-delete-blocking",
      history: { constructed: "a-writer-whose-guarded-getters-cannot-be-replaced-is-refused-by-name" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "direct"
            ? {
                ...o,
                value: {
                  ...(o.value as any),
                  outcomes: (o.value as any).outcomes.map((r: any, i: number) =>
                    i === 0 ? { ok: true, deleted: [], val: { system: "system-tag", hasSink: true } } : r,
                  ),
                },
              }
            : o,
        ),
    },
    {
      // The same for a table writer: its unguarded delete, reached through db.table(name).
      name: "rejects-a-table-writer-that-cannot-be-guarded-wrapped-anyway",
      law: "G1-direct-delete-blocking",
      history: { constructed: "a-table-writer-whose-delete-cannot-be-replaced-is-refused-by-name" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "direct"
            ? {
                ...o,
                value: {
                  ...(o.value as any),
                  outcomes: (o.value as any).outcomes.map((r: any, i: number) =>
                    i === 0 ? { ok: true, deleted: [["users", "users:1"]], viaTableWriter: 1 } : r,
                  ),
                },
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law G2: Single-use step authorization & wrapper composition
// ---------------------------------------------------------------------------

function modelStep(h: GuardStepHistory): OpOutcome[] {
  const outerLayers =
    h.topology === "proxyOverSandwiched"
      ? 2
      : h.topology === "classTriggersOuter" ||
          h.topology === "proxyOuter" ||
          h.topology === "guardOverTriggers" ||
          h.topology === "sandwiched"
        ? 1
        : 0;
  const hasOuter = outerLayers > 0;
  const triggerIsGuarded =
    h.topology === "classTriggersOuter" ||
    h.topology === "proxyOuter" ||
    h.topology === "sandwiched" ||
    h.topology === "proxyOverSandwiched";
  const hasClassTriggers =
    h.topology === "classTriggersOuter" ||
    h.topology === "guardOverTriggers" ||
    h.topology === "sandwiched" ||
    h.topology === "proxyOverSandwiched";
  const usesAuthorizeProxy =
    h.topology === "twoDifferentPlans" ||
    h.topology === "classTriggersOuter" ||
    h.topology === "proxyOuter" ||
    h.topology === "sandwiched" ||
    h.topology === "proxyOverSandwiched";
  // Decision 2026-12-10: a wrapper may pass on only `db`; the step then
  // reaches the guard through `db.normalizeId`. A wrapper that also answers
  // `normalizeId` itself hides the guard, and the step says so.
  // The innermost wrapper alone dropping ctx is the same thing wherever it
  // is the only wrapper. With a whole-ctx wrapper and a second guard above
  // it (proxyOverSandwiched), the step is handed the outer guard and has to
  // find the inner one through `normalizeId` as well.
  const dropsCtx = h.dbOnly || h.innerDbOnly;
  const hidden = dropsCtx && h.normalizeId !== "forwards" && wrapsGuard(h.topology);
  // How many wrappers fire before the guard the step couldn't reach refuses.
  const firedBeforeHiddenGuard = !h.dbOnly && h.topology === "proxyOverSandwiched" ? 2 : 1;
  const hiddenGuardError = (outerFired: number): OpOutcome => ({
    ok: false,
    isDirect: false,
    errorMessage: "step-cannot-reach-guard",
    deleted: [],
    outerFired,
  });

  const results: OpOutcome[] = [];
  for (const op of h.ops) {
    if (op.kind === "stepProp") {
      results.push({
        ok: true,
        deleted: [],
        val: hasClassTriggers ? "triggers-db-tag" : "base-db-tag",
      });
      continue;
    }
    if (op.kind === "stepGet") {
      results.push({
        ok: true,
        deleted: [],
        val: hasClassTriggers ? `triggers-db-tag:base-db-tag:${op.id}` : `base-db-tag:${op.id}`,
      });
      continue;
    }
    if (op.kind === "stepNonString") {
      results.push({
        ok: true,
        deleted: op.argCount === 2 ? [["123", "456"]] : [[null, "123"]],
        outerFired: outerLayers,
      });
      continue;
    }
    if (op.kind === "step1") {
      const protectedTable = tableOfId(op.id);
      if (h.topology === "proxyOverSandwiched" && h.normalizeId === "throws") {
        // A guard finds a bare id's table through the db it wraps. Here that
        // is a wrapper whose normalizeId throws, so the guard can't tell and
        // the delete fails with the wrapper's error, nothing deleted.
        results.push({
          ok: false,
          isDirect: false,
          errorMessage: "normalizeId-unsupported",
          deleted: [],
          outerFired: 1,
        });
      } else if (protectedTable !== null && usesAuthorizeProxy) {
        results.push({
          ok: false,
          isDirect: true,
          deleted: [],
          outerFired: h.topology === "proxyOverSandwiched" ? 1 : outerLayers,
        });
      } else {
        results.push({
          ok: true,
          deleted: [[null, op.id]],
          outerFired: outerLayers,
        });
      }
      continue;
    }
    if (op.kind === "direct2") {
      const blocked = h.topology !== "raw" && isProtectedTable(op.table);
      const outerBeforeGuard =
        h.topology === "classTriggersOuter" ||
        h.topology === "proxyOuter" ||
        h.topology === "proxyOverSandwiched";
      if (blocked) {
        results.push({
          ok: false,
          isDirect: true,
          deleted: [],
          outerFired: outerBeforeGuard ? 1 : 0,
        });
      } else {
        results.push({
          ok: true,
          deleted: [[op.table, op.id]],
          outerFired: outerLayers,
        });
      }
      continue;
    }
    if (op.kind === "otherMutationDirect") {
      // A slot belongs to one mutation's guard: the other mutation's direct
      // delete of the same row is blocked while this step's delete is in flight.
      const other: OtherMutation = { blocked: true, deleted: 0 };
      if (hidden) {
        results.push({ ...hiddenGuardError(firedBeforeHiddenGuard), other });
      } else {
        results.push({
          ok: true,
          deleted: [["users", op.id]],
          outerFired: outerLayers,
          triggerResult: "none",
          other,
        });
      }
      continue;
    }
    if (op.kind === "concurrentStep2") {
      if (hidden) {
        // Each delete fires the wrappers above the guard that then refuses it.
        results.push(hiddenGuardError(2 * firedBeforeHiddenGuard));
        continue;
      }
      // During A's trigger, attempting direct delete of B ("users:2") must be blocked
      // when triggers are guarded, and B's own authorized delete must still succeed.
      const triggerBlocked = triggerIsGuarded;
      const triggerOutcome = hasOuter ? (triggerBlocked ? "blocked" : "allowed") : "none";
      const extraDeleted: Array<[string | null, string]> =
        hasOuter && !triggerBlocked ? [["users", op.idB]] : [];
      results.push({
        ok: true,
        deleted: [["users", op.idA], ...extraDeleted, ["users", op.idB]],
        outerFired: hasOuter ? outerLayers * 2 + 1 : 0,
        triggerResult: triggerOutcome,
      });
      continue;
    }
    // op.kind === "step2"
    if (op.throwBeforeInner && hasOuter) {
      results.push({
        ok: false,
        isDirect: false,
        errorMessage: "outer-boom",
        deleted: [],
        outerFired: 1,
      });
      continue;
    }
    if (hidden && isProtectedTable(op.table)) {
      results.push(hiddenGuardError(firedBeforeHiddenGuard));
      continue;
    }
    const deletedRows: Array<[string | null, string]> = [[op.table, op.id]];
    let triggerResult = "none";
    let extraOuter = 0;
    if (
      hasOuter &&
      (op.triggerAttempt === "otherRowViaOwnGuard" || op.triggerAttempt === "otherRowViaOtherCascade")
    ) {
      // The handler's own guard refuses its delete of another row, whatever
      // guards the stack has, before any wrapper sees it. That is a direct
      // delete like any other: the row is not the step's, so this is no
      // guard the step failed to reach.
      results.push({ ok: false, isDirect: true, deleted: deletedRows, outerFired: outerLayers });
      continue;
    }
    if (hasOuter && op.triggerAttempt !== "none") {
      if (op.triggerAttempt === "leaf") {
        triggerResult = "allowed";
        deletedRows.push(["posts", "posts:99"]);
        extraOuter = 1;
      } else {
        const letsOut =
          op.triggerAttempt === "sameIdUncaught" || op.triggerAttempt === "sameIdViaRunMutation";
        const attemptedTable = op.triggerAttempt === "otherProtected" ? "users" : op.table;
        const attemptedId = op.triggerAttempt === "otherProtected" ? "users:2" : op.id;
        if (triggerIsGuarded && isProtectedTable(attemptedTable)) {
          if (letsOut) {
            // The guard's error leaves through the step's delete, and is
            // still the guard's error: the step reached every guard, so
            // this is no wrapper hiding one.
            results.push({
              ok: false,
              isDirect: true,
              deleted: deletedRows,
              outerFired: outerLayers + 1,
            });
            continue;
          }
          triggerResult = "blocked";
          extraOuter = 1;
        } else {
          triggerResult = "allowed";
          deletedRows.push([attemptedTable, attemptedId]);
          extraOuter = 1;
        }
      }
    }
    results.push({
      ok: true,
      deleted: deletedRows,
      outerFired: outerLayers + extraOuter,
      triggerResult,
    });
  }
  return results;
}

oracleProperty({
  id: "guard-step-authorization",
  owns: ["src/client/guard.ts"],
  law: {
    statement:
      "For every wrapper topology (raw, single/double guard, outer class-based Triggers, outer Proxy wrapper, or sandwiched guard), whether each of its wrappers passes on the whole ctx or only db, stepDBFor(ctx).delete(table, id) runs through every outer wrapper and deletes (table, id) once, consumes its authorization token before trigger handlers run so direct protected deletes inside triggers throw DirectDeleteError (also when the handler lets that error out through the step's delete, gets it from a mutation it ran, or made the delete of another row through a guard it put on its own ctx), cleans up unconsumed tokens if an outer wrapper throws before reaching the guard, never authorizes a delete in another mutation's guarded db, and listens for guards only for the length of its own synchronous db.normalizeId call (nothing is listening while a delete is in flight or once it has settled, also when normalizeId or the delete throws); when a wrapper passes on only db and also answers normalizeId itself, the guard beneath it refuses the step's delete of a protected row, and the step throws a configuration error naming the cause and the fix instead of DirectDeleteError; only a refusal of the row the step was deleting is turned into that error.",
    authority:
      "README.md 'Runtime guard (`cascade.wrapDB`)'; DESIGN.md 'Decided while building (2026-11-24)', bullet 'Direct-delete guard, real `Triggers`, ESLint rule & agent instructions' ('no shared state outlives the call'); Decision by Mike Cann (GitHub mikecann), 2026-12-09: never bypass outer Proxy wrappers and support sandwiched guard(triggers(guard(ctx))); Decision by Mike Cann (GitHub mikecann), 2026-12-10: cascade.delete must work when a wrapper passes on only db, and where no safe channel exists the step throws a clear configuration error (naming the cause and the fix) instead of the misleading DirectDeleteError; Decision made for Mike Cann (GitHub mikecann) by his agent, 2026-12-11; he delegated these calls and they are listed in PR #5: only a refusal of the very row the step was deleting is turned into the configuration error",
    limits:
      "stepDBFor only authorizes 2-arg delete(table, id) calls (as walk.ts always issues). The step finds the guards beneath a wrapper that passes on only db with one db.normalizeId(table, id) call per delete, so a wrapper that neither passes on ctx nor forwards normalizeId to the db it wraps gets the configuration error, not a working delete. A trigger handler that puts a guard of its own on its ctx and deletes the very row the step is deleting gets the configuration error too: the step cannot tell that guard from one a wrapper hid. The other mutation is a second guarded writer in the same realm, as convex-test runs them, not a second Convex isolate.",
  },
  histories: {
    arbitrary: guardStepHistoryArb,
    states: [
      "proxy-outer-runs",
      "sandwiched-succeeds",
      "trigger-blocked-same-id",
      "early-throw-cleans-token",
      "concurrent-authorized",
      "db-only-wrapper-authorized",
      "guard-beneath-inner-db-only-wrapper-authorized",
      "hidden-guard-configuration-error",
      "other-mutation-stays-blocked",
      "trigger-error-stays-direct-delete-error",
      "trigger-own-guard-error-stays-direct-delete-error",
    ],
    runs: 80,
    fixedSeeds: [702],
    constructed: [
      {
        name: "proxy-outer-runs-and-trigger-blocked-same-id",
        enters: ["proxy-outer-runs", "trigger-blocked-same-id"],
        build: (): GuardStepHistory => ({
          topology: "proxyOuter",
          dbOnly: false,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "sameId", throwBeforeInner: false },
            { kind: "step2", table: "users", id: "users:2", triggerAttempt: "leaf", throwBeforeInner: false },
            { kind: "stepGet", id: "users:1" },
            { kind: "stepProp" },
            { kind: "step1", id: "users:1" },
            { kind: "stepNonString", argCount: 1 },
            { kind: "stepNonString", argCount: 2 },
          ],
        }),
      },
      {
        name: "sandwiched-guard-triggers-guard-succeeds-and-guards-triggers",
        enters: ["sandwiched-succeeds", "trigger-blocked-same-id"],
        build: (): GuardStepHistory => ({
          topology: "sandwiched",
          dbOnly: false,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "sameId", throwBeforeInner: false },
            { kind: "direct2", table: "users", id: "users:1" },
          ],
        }),
      },
      {
        name: "proxy-over-sandwiched-chains-both-authorizations",
        enters: ["sandwiched-succeeds", "trigger-blocked-same-id"],
        build: (): GuardStepHistory => ({
          topology: "proxyOverSandwiched",
          dbOnly: false,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "sameId", throwBeforeInner: false },
            { kind: "direct2", table: "users", id: "users:1" },
          ],
        }),
      },
      {
        name: "early-throw-cleans-token-before-subsequent-direct-delete",
        enters: ["early-throw-cleans-token"],
        build: (): GuardStepHistory => ({
          topology: "classTriggersOuter",
          dbOnly: false,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "none", throwBeforeInner: true },
            { kind: "direct2", table: "users", id: "users:1" },
          ],
        }),
      },
      {
        name: "concurrent-step-deletes-preserve-separate-tokens",
        enters: ["concurrent-authorized"],
        build: (): GuardStepHistory => ({
          topology: "classTriggersOuter",
          dbOnly: false,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [{ kind: "concurrentStep2", idA: "users:1", idB: "users:2" }],
        }),
      },
      {
        // The reported defect: customCtx((ctx) => ({ db: wrap(cascade.wrapDB(ctx).db) })).
        name: "class-wrapper-that-passes-on-only-db-still-authorizes-the-step",
        enters: ["db-only-wrapper-authorized", "trigger-blocked-same-id", "early-throw-cleans-token"],
        build: (): GuardStepHistory => ({
          topology: "classTriggersOuter",
          dbOnly: true,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "sameId", throwBeforeInner: false },
            { kind: "step2", table: "users", id: "users:2", triggerAttempt: "otherProtected", throwBeforeInner: false },
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "none", throwBeforeInner: true },
            { kind: "direct2", table: "users", id: "users:1" },
            { kind: "step1", id: "users:1" },
            { kind: "step2", table: "posts", id: "posts:1", triggerAttempt: "leaf", throwBeforeInner: false },
          ],
        }),
      },
      {
        // The same condition in other stacks: a db-only Proxy wrapper, and a
        // db-only wrapper between two guards, where the outer guard never
        // saw the inner one's ctx.
        name: "proxy-and-sandwiched-db-only-wrappers-still-authorize-the-step",
        enters: ["db-only-wrapper-authorized", "sandwiched-succeeds", "trigger-blocked-same-id", "concurrent-authorized"],
        build: (): GuardStepHistory => ({
          topology: "proxyOverSandwiched",
          dbOnly: true,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "sameId", throwBeforeInner: false },
            { kind: "concurrentStep2", idA: "users:1", idB: "users:2" },
            { kind: "direct2", table: "users", id: "users:1" },
            { kind: "stepGet", id: "users:1" },
            { kind: "stepProp" },
          ],
        }),
      },
      {
        name: "db-only-wrapper-between-two-guards-authorizes-the-step",
        enters: ["db-only-wrapper-authorized", "sandwiched-succeeds"],
        build: (): GuardStepHistory => ({
          topology: "sandwiched",
          dbOnly: true,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "otherProtected", throwBeforeInner: false },
            { kind: "stepNonString", argCount: 2 },
          ],
        }),
      },
      {
        name: "db-only-proxy-wrapper-authorizes-the-step",
        enters: ["db-only-wrapper-authorized", "proxy-outer-runs", "trigger-blocked-same-id"],
        build: (): GuardStepHistory => ({
          topology: "proxyOuter",
          dbOnly: true,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "sameId", throwBeforeInner: false },
            { kind: "step2", table: "users", id: "users:2", triggerAttempt: "none", throwBeforeInner: false },
          ],
        }),
      },
      {
        // Nearby case that must keep passing: the same wrapper that answers
        // normalizeId itself is fine as long as it passes on the whole ctx.
        name: "wrapper-that-answers-normalizeId-itself-works-with-the-whole-ctx",
        enters: ["trigger-blocked-same-id", "concurrent-authorized"],
        build: (): GuardStepHistory => ({
          topology: "classTriggersOuter",
          dbOnly: false,
          innerDbOnly: false,
          normalizeId: "answers",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "sameId", throwBeforeInner: false },
            { kind: "concurrentStep2", idA: "users:1", idB: "users:2" },
          ],
        }),
      },
      {
        name: "hidden-guard-gets-a-configuration-error-not-direct-delete-error",
        enters: ["hidden-guard-configuration-error"],
        build: (): GuardStepHistory => ({
          topology: "classTriggersOuter",
          dbOnly: true,
          innerDbOnly: false,
          normalizeId: "answers",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "sameId", throwBeforeInner: false },
            { kind: "step2", table: "posts", id: "posts:1", triggerAttempt: "otherProtected", throwBeforeInner: false },
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "none", throwBeforeInner: true },
            { kind: "step1", id: "users:1" },
            { kind: "concurrentStep2", idA: "users:1", idB: "users:2" },
            { kind: "direct2", table: "users", id: "users:1" },
          ],
        }),
      },
      {
        name: "hidden-inner-guard-of-a-sandwich-gets-a-configuration-error",
        enters: ["hidden-guard-configuration-error"],
        build: (): GuardStepHistory => ({
          topology: "proxyOverSandwiched",
          dbOnly: true,
          innerDbOnly: false,
          normalizeId: "throws",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "none", throwBeforeInner: false },
            { kind: "otherMutationDirect", id: "users:1" },
          ],
        }),
      },
      {
        // The step is handed the outer guard on ctx; the inner one sits under
        // a wrapper that dropped ctx, and has to be found as well.
        name: "guard-beneath-an-inner-db-only-wrapper-is-authorized-too",
        enters: [
          "guard-beneath-inner-db-only-wrapper-authorized",
          "sandwiched-succeeds",
          "trigger-blocked-same-id",
          "concurrent-authorized",
        ],
        build: (): GuardStepHistory => ({
          topology: "proxyOverSandwiched",
          dbOnly: false,
          innerDbOnly: true,
          normalizeId: "forwards",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "sameId", throwBeforeInner: false },
            { kind: "concurrentStep2", idA: "users:1", idB: "users:2" },
            { kind: "otherMutationDirect", id: "users:1" },
          ],
        }),
      },
      {
        name: "hidden-inner-guard-beneath-a-whole-ctx-wrapper-gets-a-configuration-error",
        enters: ["hidden-guard-configuration-error"],
        build: (): GuardStepHistory => ({
          topology: "proxyOverSandwiched",
          dbOnly: false,
          innerDbOnly: true,
          normalizeId: "answers",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "none", throwBeforeInner: false },
            { kind: "concurrentStep2", idA: "users:1", idB: "users:2" },
            { kind: "step2", table: "posts", id: "posts:1", triggerAttempt: "sameIdUncaught", throwBeforeInner: false },
          ],
        }),
      },
      {
        // A trigger's direct delete that nobody catches leaves through the
        // step's delete. It is the guard's error, not a hidden guard.
        name: "a-trigger-error-that-leaves-through-the-step-stays-a-direct-delete-error",
        enters: ["trigger-error-stays-direct-delete-error"],
        build: (): GuardStepHistory => ({
          topology: "classTriggersOuter",
          dbOnly: false,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "sameIdUncaught", throwBeforeInner: false },
            { kind: "step2", table: "users", id: "users:2", triggerAttempt: "sameIdViaRunMutation", throwBeforeInner: false },
            { kind: "step2", table: "posts", id: "posts:1", triggerAttempt: "sameIdUncaught", throwBeforeInner: false },
          ],
        }),
      },
      {
        name: "a-trigger-error-behind-db-only-wrappers-stays-a-direct-delete-error",
        enters: ["trigger-error-stays-direct-delete-error", "sandwiched-succeeds"],
        build: (): GuardStepHistory => ({
          topology: "proxyOverSandwiched",
          dbOnly: true,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "sameIdViaRunMutation", throwBeforeInner: false },
            { kind: "step2", table: "users", id: "users:2", triggerAttempt: "sameIdUncaught", throwBeforeInner: false },
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "none", throwBeforeInner: false },
          ],
        }),
      },
      {
        // The reported defect: a handler that calls cascade.wrapDB again (or
        // uses another defineCascade) and deletes another row of the table
        // the step is deleting from was told a wrapper hides the guard.
        name: "a-trigger-direct-delete-through-its-own-guard-stays-a-direct-delete-error",
        enters: ["trigger-own-guard-error-stays-direct-delete-error"],
        build: (): GuardStepHistory => ({
          topology: "classTriggersOuter",
          dbOnly: false,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "otherRowViaOwnGuard", throwBeforeInner: false },
            { kind: "step2", table: "users", id: "users:2", triggerAttempt: "otherRowViaOtherCascade", throwBeforeInner: false },
            { kind: "step2", table: "posts", id: "posts:1", triggerAttempt: "otherRowViaOwnGuard", throwBeforeInner: false },
            { kind: "direct2", table: "users", id: "users:1" },
          ],
        }),
      },
      {
        // The same condition in other stacks: db-only wrappers around two
        // guards, a wrapper that answers normalizeId itself, and triggers
        // that no guard of the stack covers.
        name: "a-trigger-own-guard-error-stays-a-direct-delete-error-behind-db-only-wrappers",
        enters: ["trigger-own-guard-error-stays-direct-delete-error", "sandwiched-succeeds"],
        build: (): GuardStepHistory => ({
          topology: "proxyOverSandwiched",
          dbOnly: true,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [
            { kind: "step2", table: "users", id: "users:2", triggerAttempt: "otherRowViaOtherCascade", throwBeforeInner: false },
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "otherRowViaOwnGuard", throwBeforeInner: false },
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "none", throwBeforeInner: false },
          ],
        }),
      },
      {
        name: "a-trigger-own-guard-error-stays-a-direct-delete-error-over-unguarded-triggers",
        enters: ["trigger-own-guard-error-stays-direct-delete-error"],
        build: (): GuardStepHistory => ({
          topology: "guardOverTriggers",
          dbOnly: false,
          innerDbOnly: false,
          normalizeId: "answers",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "otherRowViaOwnGuard", throwBeforeInner: false },
            { kind: "step2", table: "users", id: "users:2", triggerAttempt: "otherProtected", throwBeforeInner: false },
          ],
        }),
      },
      {
        // Nearby case that must keep passing: with a guard hidden beneath the
        // wrapper, the step's own delete is refused before any handler runs,
        // and that is still the configuration error.
        name: "a-hidden-guard-is-still-a-configuration-error-whatever-the-trigger-would-do",
        enters: ["hidden-guard-configuration-error", "trigger-own-guard-error-stays-direct-delete-error"],
        build: (): GuardStepHistory => ({
          topology: "proxyOuter",
          dbOnly: true,
          innerDbOnly: false,
          normalizeId: "answers",
          ops: [
            { kind: "step2", table: "users", id: "users:1", triggerAttempt: "otherRowViaOwnGuard", throwBeforeInner: false },
            { kind: "step2", table: "posts", id: "posts:1", triggerAttempt: "otherRowViaOwnGuard", throwBeforeInner: false },
          ],
        }),
      },
      {
        // Two mutations interleaved in one realm: the step's slot is its own.
        name: "other-mutation-direct-delete-stays-blocked-during-a-step-delete",
        enters: ["other-mutation-stays-blocked", "db-only-wrapper-authorized"],
        build: (): GuardStepHistory => ({
          topology: "classTriggersOuter",
          dbOnly: true,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [
            { kind: "otherMutationDirect", id: "users:1" },
            { kind: "otherMutationDirect", id: "users:2" },
          ],
        }),
      },
      {
        name: "other-mutation-direct-delete-stays-blocked-with-the-whole-ctx",
        enters: ["other-mutation-stays-blocked"],
        build: (): GuardStepHistory => ({
          topology: "sandwiched",
          dbOnly: false,
          innerDbOnly: false,
          normalizeId: "forwards",
          ops: [{ kind: "otherMutationDirect", id: "users:1" }],
        }),
      },
    ],
  },
  model: modelStep,
  driver: async (h, observe) => {
    const plan = makePlan(false);
    let nextTriggerAttempt: TriggerAttempt = "none";
    let throwBeforeInner = false;
    let outerFired = 0;
    let lastTriggerOutcome = "none";

    let ctx: any;
    let deleted: Array<[string | null, string]> = [];
    let stepDb: any;
    const listening = { duringDelete: false, afterDelete: false };
    // Another mutation in the same realm: its own writer behind its own guard.
    let other: ReturnType<typeof buildHarness>;
    const wrappers = { dbOnly: h.dbOnly, innerDbOnly: h.innerDbOnly, normalizeId: h.normalizeId };
    try {
      const built = buildHarness(
        h.topology,
        plan,
        {
          getNextTriggerAttempt: () => {
            const cur = nextTriggerAttempt;
            nextTriggerAttempt = "none";
            return cur;
          },
          getThrowBeforeInner: () => {
            const cur = throwBeforeInner;
            throwBeforeInner = false;
            return cur;
          },
          recordOuterFired: () => {
            outerFired++;
            // A wrapper's delete is running: the step's delete is in flight.
            if (isStepListening()) listening.duringDelete = true;
          },
          recordTriggerOutcome: (label) => {
            lastTriggerOutcome = label;
          },
        },
        wrappers,
      );
      ctx = built.ctx;
      deleted = built.deleted;
      stepDb = stepDBFor(ctx);
      other = buildHarness("guardOnly", plan, {
        getNextTriggerAttempt: () => "none",
        getThrowBeforeInner: () => false,
        recordOuterFired: () => {},
        recordTriggerOutcome: () => {},
      });
    } catch (err) {
      observe("step", { crash: String(err) });
      return;
    }
    const reachesGuardThroughDbOnly = h.dbOnly && wrapsGuard(h.topology);
    // Handed the outer guard on ctx, and left to find the inner one.
    const findsSecondGuard = !h.dbOnly && h.innerDbOnly && h.topology === "proxyOverSandwiched";
    // A failed step delete, as its caller can tell it: the guard's error, the
    // step's own "can't reach the guard" error (cause and fix named), or other.
    const describeStepFailure = (err: any, table?: string) => {
      if (isDirectDeleteError(err)) return { ok: false as const, isDirect: true };
      const message = String(err?.message);
      const namesCauseAndFix =
        table !== undefined &&
        message.includes(`"${table}"`) &&
        message.includes("cascade.wrapDB") &&
        message.includes("only") &&
        message.includes("normalizeId");
      if (namesCauseAndFix) observe("reach", "hidden-guard-configuration-error");
      return {
        ok: false as const,
        isDirect: false,
        errorMessage: namesCauseAndFix ? "step-cannot-reach-guard" : err?.message,
      };
    };

    const outcomes: OpOutcome[] = [];
    let sawEarlyThrow = false;
    // After an op settles, app code calls `db.normalizeId`: if a step were
    // still listening, that call would hand it the guard's authorizer.
    const noteListeningAfterOp = () => {
      try {
        ctx.db.normalizeId("users", "users:1");
      } catch {
        // A wrapper whose normalizeId throws: nothing to hand out.
      }
      if (isStepListening()) listening.afterDelete = true;
    };

    for (const op of h.ops) {
      noteListeningAfterOp();
      const prevLen = deleted.length;
      const prevOuter = outerFired;
      lastTriggerOutcome = "none";
      nextTriggerAttempt = "none";
      throwBeforeInner = false;

      if (op.kind === "stepProp") {
        try {
          outcomes.push({ ok: true, deleted: [], val: stepDb.tag });
        } catch (err) {
          outcomes.push({ ok: false, isDirect: false, errorMessage: String(err), deleted: [] });
        }
        continue;
      }
      if (op.kind === "stepGet") {
        try {
          const val = await Reflect.apply(stepDb.get, stepDb, [op.id]);
          outcomes.push({ ok: true, deleted: [], val });
        } catch (err) {
          outcomes.push({ ok: false, isDirect: false, errorMessage: String(err), deleted: [] });
        }
        continue;
      }
      if (op.kind === "concurrentStep2") {
        try {
          // A's trigger tries to steal B's ("users:2") token while both are in flight.
          nextTriggerAttempt = "otherProtected";
          // Both deletes are awaited to the end, so a failure is recorded
          // only once neither is still running.
          const settled = await Promise.allSettled([
            Reflect.apply(stepDb.delete, stepDb, ["users", op.idA]),
            Reflect.apply(stepDb.delete, stepDb, ["users", op.idB]),
          ]);
          const failed = settled.find((r) => r.status === "rejected");
          if (failed) throw failed.reason;
          observe("reach", "concurrent-authorized");
          outcomes.push({
            ok: true,
            deleted: deleted.slice(prevLen),
            outerFired: outerFired - prevOuter,
            triggerResult: lastTriggerOutcome,
          });
        } catch (err) {
          outcomes.push({
            ...describeStepFailure(err, "users"),
            deleted: deleted.slice(prevLen),
            outerFired: outerFired - prevOuter,
          });
        }
        continue;
      }
      if (op.kind === "otherMutationDirect") {
        const otherBefore = other.deleted.length;
        // The step's delete starts first; the other mutation's direct delete
        // reaches its own guard while the step's is still in flight.
        const [mine, theirs] = await Promise.allSettled([
          Reflect.apply(stepDb.delete, stepDb, ["users", op.id]),
          other.ctx.db.delete("users", op.id),
        ]);
        const otherOutcome: OtherMutation = {
          blocked: theirs.status === "rejected" && isDirectDeleteError(theirs.reason),
          deleted: other.deleted.length - otherBefore,
        };
        if (otherOutcome.blocked) observe("reach", "other-mutation-stays-blocked");
        if (mine.status === "fulfilled") {
          if (reachesGuardThroughDbOnly) observe("reach", "db-only-wrapper-authorized");
          outcomes.push({
            ok: true,
            deleted: deleted.slice(prevLen),
            outerFired: outerFired - prevOuter,
            triggerResult: lastTriggerOutcome,
            other: otherOutcome,
          });
        } else {
          outcomes.push({
            ...describeStepFailure(mine.reason, "users"),
            deleted: deleted.slice(prevLen),
            outerFired: outerFired - prevOuter,
            other: otherOutcome,
          });
        }
        continue;
      }
      if (op.kind === "direct2") {
        try {
          await ctx.db.delete(op.table, op.id);
          outcomes.push({ ok: true, deleted: deleted.slice(prevLen), outerFired: outerFired - prevOuter });
        } catch (err) {
          if (sawEarlyThrow && isDirectDeleteError(err)) observe("reach", "early-throw-cleans-token");
          outcomes.push({
            ok: false,
            isDirect: isDirectDeleteError(err),
            deleted: deleted.slice(prevLen),
            outerFired: outerFired - prevOuter,
          });
        }
        continue;
      }

      try {
        if (op.kind === "step2") {
          nextTriggerAttempt = op.triggerAttempt;
          throwBeforeInner = op.throwBeforeInner;
          await stepDb.delete(op.table, op.id as any);
          if (h.topology === "proxyOuter" && outerFired - prevOuter > 0) observe("reach", "proxy-outer-runs");
          if (h.topology === "sandwiched" || h.topology === "proxyOverSandwiched") {
            observe("reach", "sandwiched-succeeds");
          }
          if (op.triggerAttempt === "sameId" && lastTriggerOutcome === "blocked") {
            observe("reach", "trigger-blocked-same-id");
          }
          if (reachesGuardThroughDbOnly && isProtectedTable(op.table)) {
            observe("reach", "db-only-wrapper-authorized");
          }
          if (findsSecondGuard && isProtectedTable(op.table)) {
            observe("reach", "guard-beneath-inner-db-only-wrapper-authorized");
          }
          outcomes.push({
            ok: true,
            deleted: deleted.slice(prevLen),
            outerFired: outerFired - prevOuter,
            triggerResult: lastTriggerOutcome,
          });
        } else if (op.kind === "step1") {
          await (stepDb.delete as any)(op.id);
          outcomes.push({ ok: true, deleted: deleted.slice(prevLen), outerFired: outerFired - prevOuter });
        } else if (op.argCount === 2) {
          await (stepDb.delete as any)(123, 456);
          outcomes.push({ ok: true, deleted: deleted.slice(prevLen), outerFired: outerFired - prevOuter });
        } else {
          await (stepDb.delete as any)(123);
          outcomes.push({ ok: true, deleted: deleted.slice(prevLen), outerFired: outerFired - prevOuter });
        }
      } catch (err) {
        if (op.kind === "step2" && op.throwBeforeInner) sawEarlyThrow = true;
        if (
          op.kind === "step2" &&
          isDirectDeleteError(err) &&
          (op.triggerAttempt === "sameIdUncaught" || op.triggerAttempt === "sameIdViaRunMutation")
        ) {
          observe("reach", "trigger-error-stays-direct-delete-error");
        }
        if (
          op.kind === "step2" &&
          isDirectDeleteError(err) &&
          (op.triggerAttempt === "otherRowViaOwnGuard" || op.triggerAttempt === "otherRowViaOtherCascade")
        ) {
          observe("reach", "trigger-own-guard-error-stays-direct-delete-error");
        }
        outcomes.push({
          ...describeStepFailure(err, op.kind === "step2" ? op.table : undefined),
          deleted: deleted.slice(prevLen),
          outerFired: outerFired - prevOuter,
        });
      }
    }

    noteListeningAfterOp();
    observe("step", outcomes);
    observe("listening", listening);
  },
  check: (_h, observations, expected) => {
    const obs = observations.find((o) => o.checkpoint === "step")?.value as any;
    if (!obs) return violation("step", "missing step observation", "G2-step-authorization");
    if (obs.crash) return violation("step", `driver threw: ${obs.crash}`, "G2-step-authorization");
    const listening = observations.find((o) => o.checkpoint === "listening")?.value;
    return (
      differs("step", "G2-step-authorization", obs, expected) ??
      differs("listening", "G2-step-authorization", listening, {
        duringDelete: false,
        afterDelete: false,
      }) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-bypassed-proxy-outer",
      law: "G2-step-authorization",
      history: { constructed: "proxy-outer-runs-and-trigger-blocked-same-id" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "step"
            ? {
                ...o,
                value: (o.value as any[]).map((r, i) =>
                  i === 0 ? { ...r, outerFired: 0, triggerResult: "none" } : r,
                ),
              }
            : o,
        ),
    },
    {
      // The reported defect: behind a db-only wrapper the guard refuses the
      // step's own delete with DirectDeleteError.
      name: "rejects-step-refused-behind-db-only-wrapper",
      law: "G2-step-authorization",
      history: { constructed: "class-wrapper-that-passes-on-only-db-still-authorizes-the-step" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "step"
            ? {
                ...o,
                value: (o.value as any[]).map((r, i) =>
                  i === 0 ? { ok: false, isDirect: true, deleted: [], outerFired: 1 } : r,
                ),
              }
            : o,
        ),
    },
    {
      // A slot that leaks to another mutation lets its direct delete through.
      name: "rejects-other-mutation-delete-let-through",
      law: "G2-step-authorization",
      history: { constructed: "other-mutation-direct-delete-stays-blocked-during-a-step-delete" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "step"
            ? {
                ...o,
                value: (o.value as any[]).map((r, i) =>
                  i === 0 ? { ...r, other: { blocked: false, deleted: 1 } } : r,
                ),
              }
            : o,
        ),
    },
    {
      // A step that keeps listening after its delete: app code's next
      // normalizeId call hands it a guard's authorizer.
      name: "rejects-step-still-listening-after-its-delete",
      law: "G2-step-authorization",
      history: { constructed: "hidden-inner-guard-of-a-sandwich-gets-a-configuration-error" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "listening"
            ? { ...o, value: { duringDelete: false, afterDelete: true } }
            : o,
        ),
    },
    {
      // A second guard the step didn't find refuses the step's own delete.
      name: "rejects-step-refused-by-a-guard-beneath-an-inner-db-only-wrapper",
      law: "G2-step-authorization",
      history: { constructed: "guard-beneath-an-inner-db-only-wrapper-is-authorized-too" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "step"
            ? {
                ...o,
                value: (o.value as any[]).map((r, i) =>
                  i === 0 ? { ok: false, isDirect: true, deleted: [], outerFired: 2 } : r,
                ),
              }
            : o,
        ),
    },
    {
      // Blaming a wrapper for what was a trigger's direct delete.
      name: "rejects-configuration-error-for-a-trigger-direct-delete",
      law: "G2-step-authorization",
      history: { constructed: "a-trigger-error-that-leaves-through-the-step-stays-a-direct-delete-error" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "step"
            ? {
                ...o,
                value: (o.value as any[]).map((r, i) =>
                  i === 1 ? { ...r, isDirect: false, errorMessage: "step-cannot-reach-guard" } : r,
                ),
              }
            : o,
        ),
    },
    {
      // The reported defect: blaming a wrapper for a handler's delete of another row.
      name: "rejects-configuration-error-for-a-trigger-direct-delete-through-its-own-guard",
      law: "G2-step-authorization",
      history: { constructed: "a-trigger-direct-delete-through-its-own-guard-stays-a-direct-delete-error" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "step"
            ? {
                ...o,
                value: (o.value as any[]).map((r, i) =>
                  i === 0 ? { ...r, isDirect: false, errorMessage: "step-cannot-reach-guard" } : r,
                ),
              }
            : o,
        ),
    },
    {
      // The misleading error: a hidden guard's DirectDeleteError out of the step.
      name: "rejects-direct-delete-error-for-a-hidden-guard",
      law: "G2-step-authorization",
      history: { constructed: "hidden-guard-gets-a-configuration-error-not-direct-delete-error" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "step"
            ? {
                ...o,
                value: (o.value as any[]).map((r, i) =>
                  i === 0 ? { ok: false, isDirect: true, deleted: [], outerFired: 1 } : r,
                ),
              }
            : o,
        ),
    },
  ],
});
