import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import {
  internalMutation as rawInternalMutation,
  mutation as rawMutation,
} from "./_generated/server";
import { cascade } from "./cascade";
import { triggers } from "./triggers";

/**
 * App mutation builders with both real convex-helpers Triggers and the
 * `@convex-dev/cascade` direct-delete guard.
 *
 * Notice the order: `cascade.wrapDB` wraps outside `triggers.wrapDB`.
 * - Calling `ctx.db.delete(...)` on a protected parent table throws immediately
 *   before any triggers run, pointing you to `cascade.delete(...)`.
 * - Calling `ctx.db.delete(...)` on a leaf table runs normally and fires triggers.
 * - Even if a guarded `internalMutation` is passed to `rules.step(...)`,
 *   `cascade` unwraps its own guard while keeping `triggers.wrapDB` active.
 */
export const mutation = customMutation(
  rawMutation,
  customCtx((ctx) => cascade.wrapDB(triggers.wrapDB(ctx))),
);

export const internalMutation = customMutation(
  rawInternalMutation,
  customCtx((ctx) => cascade.wrapDB(triggers.wrapDB(ctx))),
);
