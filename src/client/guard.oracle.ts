/**
 * This oracle owns `wrapDBWithGuard`, `stepDBFor`, `DirectDeleteError`, and
 * `isDirectDeleteError`—blocking direct `ctx.db.delete` on protected parent
 * tables while allowing leaf/unprotected deletes, single-use authorization for
 * `cascade.step` through any outer wrapper (class-based `Triggers` or `Proxy`
 * wrappers, including double and sandwiched wraps), trigger-handler guarding,
 * and token cleanup on early throws. It owns `src/client/guard.ts`.
 *
 * ```ts
 * const ctx = triggers.wrapDB(wrapDBWithGuard(rawCtx, plan));
 * await ctx.db.delete("users", "users:1");      // throws DirectDeleteError
 * await ctx.db.delete("users:1");               // throws DirectDeleteError (1-arg)
 * await ctx.db.delete("posts", "posts:1");      // allowed (leaf table)
 * await stepDBFor(ctx).delete("users", "users:1");
 * // → runs outer triggers/proxy, consumes single-use token before triggers drain,
 * //   so any direct ctx.db.delete inside a trigger handler throws DirectDeleteError
 * ```
 *
 * Why do wrapper compositions go wrong? If the guard marks its wrapped `db`
 * using a property/symbol on the `Proxy`, any outer `Proxy`-based DB wrapper
 * (RLS, audit logging, custom wrappers) forwards that symbol and `stepDBFor`
 * silently skips the outer wrapper. And if `wrapDBWithGuard` is applied on both
 * sides of an outer wrapper (`guard(triggers(guard(ctx)))`), overwriting the
 * inner authorization callback causes `cascade.step` to fail with a false
 * `DirectDeleteError`.
 *
 * For every plan and wrapped context, calling `ctx.db.delete` directly (1-arg
 * or 2-arg) on a table with at least one active relation in `plan.into` throws
 * `DirectDeleteError` (`isDirectDeleteError(err) === true`, naming the table
 * and relations) without deleting from the underlying database, whereas leaf
 * tables and empty-relation tables pass through unchanged (README.md:114-142;
 * DESIGN.md:107-125). For every wrapper stack (single guard, double guard,
 * outer class-based wrapper, outer `Proxy` wrapper, or sandwiched guard),
 * `stepDBFor(ctx).delete(table, id)` executes through every outer wrapper and
 * deletes `(table, id)` once, consumes its authorization token before trigger
 * handlers run so direct deletes on protected tables inside triggers (even for
 * the same `(table, id)`) throw `DirectDeleteError`, and removes unused tokens
 * if an outer wrapper throws before reaching the guard (Decision by Mike Cann,
 * GitHub mikecann, 2026-12-09: track guarded DBs by identity so outer Proxy
 * wrappers are never bypassed, and chain sandwiched authorizations).
 *
 * The model computes expected delete outcomes, outer-wrapper invocations,
 * trigger-handler guard results, and `DirectDeleteError` metadata directly from
 * the declarative history spec without importing `src/client/guard.ts`. The
 * driver builds a minimal in-memory DB plus real class/Proxy wrappers, runs the
 * operations against `wrapDBWithGuard` and `stepDBFor`, and records every
 * observable outcome.
 *
 * Limits: when `cascade.wrapDB` is mistakenly placed outside `triggers.wrapDB`
 * without an inner guard (`guard(triggers(ctx))`), `stepDBFor` unwraps to
 * `triggers` so triggers run unguarded during `cascade.step`, as documented.
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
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

type DirectOp =
  | { kind: "delete2"; table: string; id: string }
  | { kind: "delete1"; id: string }
  | { kind: "deleteNonString"; argCount: 1 | 2 }
  | { kind: "get"; id: string }
  | { kind: "prop" };

type GuardDirectHistory = {
  topology: Exclude<WrapperTopology, "raw">;
  hasEmptyRelTable: boolean;
  ops: ReadonlyArray<DirectOp>;
};

type TriggerAttempt = "none" | "sameId" | "otherProtected" | "leaf";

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
  | { kind: "concurrentStep2"; idA: string; idB: string };

type GuardStepHistory = {
  topology: WrapperTopology;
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
    kind: fc.constant("deleteNonString" as const),
    argCount: fc.constantFrom<1 | 2>(1, 2),
  }),
  fc.record({
    kind: fc.constant("get" as const),
    id: fc.constantFrom<string>("users:1", "posts:1"),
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
  hasEmptyRelTable: fc.boolean(),
  ops: fc.array(directOpArb, { minLength: 1, maxLength: 8 }),
});

const stepOpArb: fc.Arbitrary<StepOp> = fc.oneof(
  fc.record({
    kind: fc.constant("step2" as const),
    table: fc.constantFrom<string>("users", "posts"),
    id: fc.constantFrom<string>("users:1", "users:2", "posts:1"),
    triggerAttempt: fc.constantFrom<TriggerAttempt>("none", "sameId", "otherProtected", "leaf"),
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

type OpOutcome =
  | { ok: true; deleted: Array<[string | null, string]>; val?: unknown; outerFired?: number; triggerResult?: string }
  | {
      ok: false;
      isDirect: boolean;
      name?: string;
      table?: string;
      relations?: ReadonlyArray<ProtectedRelationSummary>;
      hasCascadeHint?: boolean;
      errorMessage?: string;
      deleted: Array<[string | null, string]>;
      outerFired?: number;
    };

function buildHarness(
  topology: WrapperTopology,
  plan: Plan,
  hooks: {
    getNextTriggerAttempt: () => TriggerAttempt;
    getThrowBeforeInner: () => boolean;
    recordOuterFired: () => void;
    recordTriggerOutcome: (label: string) => void;
  },
) {
  const deleted: Array<[string | null, string]> = [];
  const rawDb: any = {
    tag: "base-db-tag",
    normalizeId(table: string, id: string) {
      return typeof id === "string" && id.startsWith(`${table}:`) ? id : null;
    },
    async get(id: string) {
      return `${this.tag}:${id}`;
    },
    async delete(a: any, b?: any) {
      deleted.push(b !== undefined ? [String(a), String(b)] : [null, String(a)]);
    },
  };

  async function runTriggerCallback(tctx: any, a: any, b?: any) {
    const attempt = hooks.getNextTriggerAttempt();
    if (attempt === "none") return;
    try {
      if (attempt === "sameId") {
        await Reflect.apply(tctx.db.delete, tctx.db, b !== undefined ? [a, b] : [a]);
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
      return this.inner.normalizeId(table, id);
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

  const wrapClassTriggers = (ctx: any) => ({
    ...ctx,
    db: new ClassTriggersDB(ctx.db, ctx),
  });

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
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    return { ...ctx, db: proxyDb };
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
  return { ctx, deleted };
}

// ---------------------------------------------------------------------------
// Law G1: Direct-delete blocking on protected parent tables
// ---------------------------------------------------------------------------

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
    if (op.kind === "deleteNonString") {
      results.push({
        ok: true,
        deleted: op.argCount === 2 ? [["123", "456"]] : [[null, "123"]],
        outerFired: hasOuter ? 1 : 0,
      });
      continue;
    }
    const protectedTable =
      op.kind === "delete2"
        ? isProtectedTable(op.table)
          ? op.table
          : null
        : tableOfId(op.id);

    if (protectedTable !== null) {
      const rels = protectedTable === "users" ? USERS_RELS : TEAMS_RELS;
      results.push({
        ok: false,
        isDirect: true,
        name: "DirectDeleteError",
        table: protectedTable,
        relations: summarize(rels),
        hasCascadeHint: true,
        deleted: [],
        outerFired: outerBeforeGuard ? 1 : 0,
      });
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
      "For every plan and wrapped context, direct 1-arg or 2-arg ctx.db.delete on a table with active ON DELETE rules throws DirectDeleteError (isDirectDeleteError === true, naming the table and relations) without deleting from the underlying DB, while leaf tables, empty-relation tables, and non-delete DB properties/methods pass through.",
    authority: "README.md:114-142; DESIGN.md:107-125",
    limits: "Requires ctx.db to be wrapped via wrapDBWithGuard.",
  },
  histories: {
    arbitrary: guardDirectHistoryArb,
    states: [
      "blocked-2arg",
      "blocked-1arg",
      "allowed-leaf",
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
          hasEmptyRelTable: false,
          ops: [
            { kind: "delete2", table: "users", id: "users:1" },
            { kind: "delete1", id: "teams:1" },
            { kind: "delete2", table: "posts", id: "posts:1" },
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
    try {
      const built = buildHarness(h.topology, plan, {
        getNextTriggerAttempt: () => "none",
        getThrowBeforeInner: () => false,
        recordOuterFired: () => {
          outerFired++;
        },
        recordTriggerOutcome: () => {},
      });
      ctx = built.ctx;
      deleted = built.deleted;
    } catch (err) {
      observe("direct", { crash: String(err) });
      return;
    }

    const outcomes: OpOutcome[] = [];
    for (const op of h.ops) {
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
      } catch (err: any) {
        if (op.kind === "delete2") observe("reach", "blocked-2arg");
        if (op.kind === "delete1") observe("reach", "blocked-1arg");
        const direct = isDirectDeleteError(err);
        outcomes.push({
          ok: false,
          isDirect: direct,
          name: err?.name,
          table: err?.table,
          relations: err?.relations,
          hasCascadeHint:
            typeof err?.message === "string" &&
            err.message.includes(`cascade.delete(ctx, "${err?.table}", id)`) &&
            err.message.includes(`Cannot call ctx.db.delete() directly on "${err?.table}"`),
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
    const errInst = new DirectDeleteError("users", USERS_RELS);
    const errChecks = {
      instance: safeCheck(errInst),
      markerTrue: (errInst as any)[Symbol.for("@convex-dev/cascade-delete/directDeleteError")] === true,
      crossRealm: safeCheck({ [Symbol.for("@convex-dev/cascade-delete/directDeleteError")]: true }),
      crossRealmFalse: safeCheck({ [Symbol.for("@convex-dev/cascade-delete/directDeleteError")]: false }),
      plainErr: safeCheck(new Error("nope")),
      nullVal: safeCheck(null),
      primVal: safeCheck("DirectDeleteError"),
      plainObj: safeCheck({}),
      ctxKeys: Object.keys(ctx),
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
        markerTrue: true,
        crossRealm: true,
        crossRealmFalse: false,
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
      if (protectedTable !== null && usesAuthorizeProxy) {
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
    if (op.kind === "concurrentStep2") {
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
    const deletedRows: Array<[string | null, string]> = [[op.table, op.id]];
    let triggerResult = "none";
    let extraOuter = 0;
    if (hasOuter && op.triggerAttempt !== "none") {
      if (op.triggerAttempt === "leaf") {
        triggerResult = "allowed";
        deletedRows.push(["posts", "posts:99"]);
        extraOuter = 1;
      } else {
        const attemptedTable = op.triggerAttempt === "sameId" ? op.table : "users";
        const attemptedId = op.triggerAttempt === "sameId" ? op.id : "users:2";
        if (triggerIsGuarded && isProtectedTable(attemptedTable)) {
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
      "For every wrapper topology (raw, single/double guard, outer class-based Triggers, outer Proxy wrapper, or sandwiched guard), stepDBFor(ctx).delete(table, id) runs through every outer wrapper and deletes (table, id) once, consumes its authorization token before trigger handlers run so direct protected deletes inside triggers throw DirectDeleteError, and cleans up unconsumed tokens if an outer wrapper throws before reaching the guard.",
    authority:
      "README.md:120-142; Decision by Mike Cann (GitHub mikecann), 2026-12-09: never bypass outer Proxy wrappers and support sandwiched guard(triggers(guard(ctx)))",
    limits: "stepDBFor only authorizes 2-arg delete(table, id) calls (as walk.ts always issues).",
  },
  histories: {
    arbitrary: guardStepHistoryArb,
    states: [
      "proxy-outer-runs",
      "sandwiched-succeeds",
      "trigger-blocked-same-id",
      "early-throw-cleans-token",
      "concurrent-authorized",
    ],
    runs: 80,
    fixedSeeds: [702],
    constructed: [
      {
        name: "proxy-outer-runs-and-trigger-blocked-same-id",
        enters: ["proxy-outer-runs", "trigger-blocked-same-id"],
        build: (): GuardStepHistory => ({
          topology: "proxyOuter",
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
          ops: [{ kind: "concurrentStep2", idA: "users:1", idB: "users:2" }],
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
    try {
      const built = buildHarness(h.topology, plan, {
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
        },
        recordTriggerOutcome: (label) => {
          lastTriggerOutcome = label;
        },
      });
      ctx = built.ctx;
      deleted = built.deleted;
      stepDb = stepDBFor(ctx);
    } catch (err) {
      observe("step", { crash: String(err) });
      return;
    }

    const outcomes: OpOutcome[] = [];
    let sawEarlyThrow = false;

    for (const op of h.ops) {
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
          await Promise.all([
            Reflect.apply(stepDb.delete, stepDb, ["users", op.idA]),
            Reflect.apply(stepDb.delete, stepDb, ["users", op.idB]),
          ]);
          observe("reach", "concurrent-authorized");
          outcomes.push({
            ok: true,
            deleted: deleted.slice(prevLen),
            outerFired: outerFired - prevOuter,
            triggerResult: lastTriggerOutcome,
          });
        } catch (err: any) {
          outcomes.push({
            ok: false,
            isDirect: isDirectDeleteError(err),
            errorMessage: String(err),
            deleted: deleted.slice(prevLen),
            outerFired: outerFired - prevOuter,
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
      } catch (err: any) {
        if (op.kind === "step2" && op.throwBeforeInner) sawEarlyThrow = true;
        outcomes.push({
          ok: false,
          isDirect: isDirectDeleteError(err),
          ...(isDirectDeleteError(err) ? {} : { errorMessage: err?.message }),
          deleted: deleted.slice(prevLen),
          outerFired: outerFired - prevOuter,
        });
      }
    }

    observe("step", outcomes);
  },
  check: (_h, observations, expected) => {
    const obs = observations.find((o) => o.checkpoint === "step")?.value as any;
    if (!obs) return violation("step", "missing step observation", "G2-step-authorization");
    if (obs.crash) return violation("step", `driver threw: ${obs.crash}`, "G2-step-authorization");
    return differs("step", "G2-step-authorization", obs, expected) ?? pass;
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
  ],
});
