/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as cascade from "../cascade.js";
import type * as crons from "../crons.js";
import type * as demo from "../demo.js";
import type * as events from "../events.js";
import type * as fs from "../fs.js";
import type * as functions from "../functions.js";
import type * as guardHelpers from "../guardHelpers.js";
import type * as scaleTest from "../scaleTest.js";
import type * as seed from "../seed.js";
import type * as triggers from "../triggers.js";
import type * as workspaces from "../workspaces.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  cascade: typeof cascade;
  crons: typeof crons;
  demo: typeof demo;
  events: typeof events;
  fs: typeof fs;
  functions: typeof functions;
  guardHelpers: typeof guardHelpers;
  scaleTest: typeof scaleTest;
  seed: typeof seed;
  triggers: typeof triggers;
  workspaces: typeof workspaces;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  cascadeDelete: import("@convex-dev/cascade-delete/_generated/component.js").ComponentApi<"cascadeDelete">;
};
