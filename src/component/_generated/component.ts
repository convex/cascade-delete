/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    jobs: {
      active: FunctionReference<
        "query",
        "internal",
        { dedupKey: string },
        string | null,
        Name
      >;
      cancel: FunctionReference<
        "mutation",
        "internal",
        { jobId: string },
        null,
        Name
      >;
      cleanup: FunctionReference<
        "mutation",
        "internal",
        { maxDeletes?: number; olderThanMs?: number },
        { deletedJobs: number; deletedRows: number; hasMore: boolean },
        Name
      >;
      commit: FunctionReference<
        "mutation",
        "internal",
        {
          blockedBy?: {
            field: string;
            id: string;
            parentId: string;
            parentTable: string;
            table: string;
          };
          counts: {
            byTable: Record<string, number>;
            deleted: number;
            nulled: number;
          };
          gen: number;
          jobId: string;
          popped: Array<string>;
          pushed: Array<
            | {
                id: string;
                kind: "row";
                root: boolean;
                table: string;
                via?: { field: string; id: string };
              }
            | {
                index: string;
                kind: "range";
                ops: Array<{
                  field: string;
                  op: "eq" | "gt" | "gte" | "lt" | "lte";
                  value?: any;
                }>;
                table: string;
              }
          >;
        },
        "running" | "blocked" | "failed" | "canceled" | "done",
        Name
      >;
      hasRow: FunctionReference<
        "query",
        "internal",
        { jobId: string; rowKey: string },
        boolean,
        Name
      >;
      list: FunctionReference<
        "query",
        "internal",
        {
          limit?: number;
          state?: "running" | "blocked" | "failed" | "canceled" | "done";
          table?: string;
        },
        Array<{
          blockedBy?: {
            field: string;
            id: string;
            parentId: string;
            parentTable: string;
            table: string;
          };
          byTable: Record<string, number>;
          deleted: number;
          error?: string;
          finishedAt?: number;
          jobId: string;
          metadata?: any;
          nulled: number;
          startedAt: number;
          state: "running" | "blocked" | "failed" | "canceled" | "done";
          steps: number;
          target:
            | { id: string; kind: "row"; table: string }
            | {
                index: string;
                kind: "range";
                ops: Array<{
                  field: string;
                  op: "eq" | "gt" | "gte" | "lt" | "lte";
                  value?: any;
                }>;
                table: string;
              };
        }>,
        Name
      >;
      listPage: FunctionReference<
        "query",
        "internal",
        {
          cursor: string | null;
          numItems: number;
          state?: "running" | "blocked" | "failed" | "canceled" | "done";
          table?: string;
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            blockedBy?: {
              field: string;
              id: string;
              parentId: string;
              parentTable: string;
              table: string;
            };
            byTable: Record<string, number>;
            deleted: number;
            error?: string;
            finishedAt?: number;
            jobId: string;
            metadata?: any;
            nulled: number;
            startedAt: number;
            state: "running" | "blocked" | "failed" | "canceled" | "done";
            steps: number;
            target:
              | { id: string; kind: "row"; table: string }
              | {
                  index: string;
                  kind: "range";
                  ops: Array<{
                    field: string;
                    op: "eq" | "gt" | "gte" | "lt" | "lte";
                    value?: any;
                  }>;
                  table: string;
                };
          }>;
        },
        Name
      >;
      load: FunctionReference<
        "query",
        "internal",
        { gen: number; jobId: string; maxFrames: number },
        null | {
          batchSize: number;
          frames: Array<{
            frame:
              | {
                  id: string;
                  kind: "row";
                  root: boolean;
                  table: string;
                  via?: { field: string; id: string };
                }
              | {
                  index: string;
                  kind: "range";
                  ops: Array<{
                    field: string;
                    op: "eq" | "gt" | "gte" | "lt" | "lte";
                    value?: any;
                  }>;
                  table: string;
                };
            frameId: string;
          }>;
          hasMoreBelow: boolean;
        },
        Name
      >;
      retry: FunctionReference<
        "mutation",
        "internal",
        { jobId: string },
        null,
        Name
      >;
      start: FunctionReference<
        "mutation",
        "internal",
        {
          counts: {
            byTable: Record<string, number>;
            deleted: number;
            nulled: number;
          };
          dedupKey: string;
          frames: Array<
            | {
                id: string;
                kind: "row";
                root: boolean;
                table: string;
                via?: { field: string; id: string };
              }
            | {
                index: string;
                kind: "range";
                ops: Array<{
                  field: string;
                  op: "eq" | "gt" | "gte" | "lt" | "lte";
                  value?: any;
                }>;
                table: string;
              }
          >;
          metadata?: any;
          stepHandle: string;
          target:
            | { id: string; kind: "row"; table: string }
            | {
                index: string;
                kind: "range";
                ops: Array<{
                  field: string;
                  op: "eq" | "gt" | "gte" | "lt" | "lte";
                  value?: any;
                }>;
                table: string;
              };
        },
        string,
        Name
      >;
      status: FunctionReference<
        "query",
        "internal",
        { jobId: string },
        {
          blockedBy?: {
            field: string;
            id: string;
            parentId: string;
            parentTable: string;
            table: string;
          };
          byTable: Record<string, number>;
          deleted: number;
          error?: string;
          finishedAt?: number;
          jobId: string;
          metadata?: any;
          nulled: number;
          startedAt: number;
          state: "running" | "blocked" | "failed" | "canceled" | "done";
          steps: number;
          target:
            | { id: string; kind: "row"; table: string }
            | {
                index: string;
                kind: "range";
                ops: Array<{
                  field: string;
                  op: "eq" | "gt" | "gte" | "lt" | "lte";
                  value?: any;
                }>;
                table: string;
              };
        } | null,
        Name
      >;
      statusFor: FunctionReference<
        "query",
        "internal",
        { dedupKey: string },
        {
          blockedBy?: {
            field: string;
            id: string;
            parentId: string;
            parentTable: string;
            table: string;
          };
          byTable: Record<string, number>;
          deleted: number;
          error?: string;
          finishedAt?: number;
          jobId: string;
          metadata?: any;
          nulled: number;
          startedAt: number;
          state: "running" | "blocked" | "failed" | "canceled" | "done";
          steps: number;
          target:
            | { id: string; kind: "row"; table: string }
            | {
                index: string;
                kind: "range";
                ops: Array<{
                  field: string;
                  op: "eq" | "gt" | "gte" | "lt" | "lte";
                  value?: any;
                }>;
                table: string;
              };
        } | null,
        Name
      >;
    };
  };
