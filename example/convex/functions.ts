import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import {
  internalMutation as rawInternalMutation,
  mutation as rawMutation,
} from "./_generated/server";
import { cascade } from "./cascade";
import { triggers } from "./triggers";

/**
 * App mutation builders with both real convex-helpers Triggers and the
 * `@convex-dev/cascade-delete` direct-delete guard.
 *
 * Wrapping `triggers.wrapDB` outside `cascade.wrapDB` ensures:
 * - Direct `ctx.db.delete(...)` on a protected parent table throws
 *   `DirectDeleteError` in both app mutations AND trigger handlers.
 * - Leaf tables (like `reactions`) delete normally and fire triggers.
 * - `cascade.step` authorizes each of its own deletes one at a time (consuming
 *   the token before triggers drain), so triggers still run and stay guarded.
 */
export const mutation = customMutation(
  rawMutation,
  customCtx((ctx) => triggers.wrapDB(cascade.wrapDB(ctx))),
);

export const internalMutation = customMutation(
  rawInternalMutation,
  customCtx((ctx) => triggers.wrapDB(cascade.wrapDB(ctx))),
);
