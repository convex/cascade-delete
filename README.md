# Convex Cascade Delete

`ON DELETE` for Convex. You declare once what happens to each `v.id` reference
when the document it points at is deleted (`cascade`, `setNull`, `restrict` or
`noAction`), and `cascade.delete` follows those rules for a parent of any size.
Small deletes finish in your mutation. Big ones carry on in the background in
batches, pick up where they left off after a failure, and report progress you
can show in your UI. The same machinery deletes everything in an index range,
for TTL clean-up from a cron.

Working name and a prototype: not published. See [DESIGN.md](DESIGN.md).

> **Using an AI coding agent?** Point it at [`node_modules/@convex-dev/cascade-delete/llms.txt`](./llms.txt) for copy-paste setup, wrapper order with `Triggers`, and gotchas.

## Install

```ts
// convex/convex.config.ts
import { defineApp } from "convex/server";
import cascadeDelete from "@convex-dev/cascade-delete/convex.config.js";

const app = defineApp();
app.use(cascadeDelete);
export default app;
```

## Declare the rules

```ts
// convex/cascade.ts
import { defineCascade } from "@convex-dev/cascade-delete";
import { components, internal } from "./_generated/api";
import { internalMutation } from "./_generated/server"; // or your trigger-wrapped one
import schema from "./schema";

const rules = defineCascade(components.cascadeDelete, schema, {
  users: { workspaceId: "cascade" },
  channels: { workspaceId: "cascade" },
  messages: { channelId: "cascade", authorId: "setNull" },
  invoices: { workspaceId: "restrict" },
  auditLogs: { actorId: "noAction" },
});

export const step = rules.step(internalMutation);
export const cascade = rules.client(internal.cascade.step);
```

- Every `v.id` field in your schema needs a rule. A missing one is a type
  error, and a startup error that tells you what to add. Use `"noAction"` to
  leave a reference alone.
- Each rule that acts needs an index starting with its field, such as
  `.index("by_workspaceId", ["workspaceId"])`. The startup error prints the
  line to add.
- `setNull` works on `v.optional(v.id(...))` (the field is removed) and
  `v.union(v.id(...), v.null())` (it's set to `null`).
- Build `step` with the same `internalMutation` the rest of your app uses. If
  you use convex-helpers `Triggers`, that's the wrapped one, so aggregates and
  counts stay right for every document the cascade deletes.
- Arrays of ids aren't supported, since Convex can't index arrays. Use a join
  table.

## Delete

```ts
export const removeWorkspace = mutation({
  args: { id: v.id("workspaces") },
  handler: async (ctx, { id }) => await cascade.delete(ctx, "workspaces", id),
});
// → { status: "done", deleted, nulled }
// → { status: "running", jobId, deleted, nulled }  (carrying on in the background)
```

The workspace itself is gone as soon as this returns. Everything under it is
deleted bottom-up: a document goes only after everything pointing at it is gone.
If a `restrict` rule stops the delete in this first transaction, it throws
(check with `isRestrictedError`) and nothing changes. If it stops a background
delete, the job goes `blocked` and names the document in the way; clear it and call
`cascade.retry(ctx, jobId)`.

Progress, from your own query (so you do your own auth checks):

```ts
export const deleteStatus = query({
  args: { id: v.id("workspaces") },
  handler: async (ctx, { id }) => await cascade.statusFor(ctx, id),
});
// → { state: "running" | "blocked" | "failed" | "canceled" | "done",
//     deleted, nulled, byTable, blockedBy?, error? }
```

## React hooks (`@convex-dev/cascade-delete/react`)

Subscribe to live progress or drive a delete button (handling inline small
deletes, background jobs, inline `restrict` errors, and `retry` / `cancel` in
one hook):

```tsx
import { useCascadeDelete, useCascadeProgress, useCascadeJobs } from "@convex-dev/cascade-delete/react";

const del = useCascadeDelete({
  delete: api.workspaces.remove,
  status: api.workspaces.jobStatus,
  retry: api.workspaces.retryDelete,
  cancel: api.workspaces.cancelDelete,
});

// Or subscribe to an existing delete by document id or jobId:
const progress = useCascadeProgress(api.workspaces.deleteStatus, { id: workspaceId });

// Or list recent jobs for an admin panel:
const { jobs, running, blocked, failed } = useCascadeJobs(api.workspaces.listJobs, {});
```

`useCascadeDelete` shows the latest `remove` call started. Gate your buttons on
two flags: show Retry while `del.canRetry` is true and Cancel while
`del.canCancel` is true. `del.state` says exactly where the delete stands:

| `state` | Meaning |
| --- | --- |
| `idle`, `submitting` | Nothing asked yet; `remove` is in flight. |
| `done`, `skipped` | Finished in the call; there was nothing to delete. |
| `restricted` | A restrict rule stopped it in the first transaction. Nothing was deleted and there is no job. `blockedBy` names the row in the way. |
| `error` | Your delete mutation threw (nothing was deleted), or it returned something that is not the result of `cascade.delete` (the delete may have run). `error` says which. |
| `running`, `blocked`, `failed`, `canceled`, `done` | A background job (`jobId`) owns the delete; this is its state, live from your status query. |
| `missing` | The job's record can't be seen (your status query answered `null`). Finished jobs are cleaned up after a week, so it has most likely finished, but the hook didn't see how. |

Counts come with it: `deleted`, `nulled`, `byTable`, plus `blockedBy` and
`error`. So do flags, and three of them need care:

- `isBlocked` is true for a `blocked` job and also for `restricted`, and
  `isFailed` is true for a `failed` job and also for `error`. In `restricted`
  and `error` there is no job, so `cancel()` rejects there: that is why buttons
  go on `canRetry` / `canCancel`, not on these.
- `missing` sets none of `isActive`, `isDone` and `isFailed`: only `isMissing`.
- `isActive` is `submitting` or `running`.

The functions:

- `del.remove(args)` resolves with what happened to that call and never
  rejects: your mutation's result, `{ status: "restricted", blockedBy }`, or
  `{ status: "error", error }`. Every call runs its mutation. The hook shows
  the latest call started, and an older call's result no longer changes what is
  shown. One exception keeps a double click honest: a `skipped` result never
  replaces a success the hook has for the same arguments, because then it was
  this hook that deleted it.
- `del.retry()` resumes a `blocked` or `failed` job. After `restricted` or
  `error` there is no job, so it sends the delete again with the last
  arguments. It resolves when that went through and rejects when it did not
  (restricted again, or it threw). Because it re-sends the last arguments, a
  component reused for another record should call `del.reset()` first, or be
  given a `key` per record.
- `del.cancel()` stops a `running`, `blocked` or `failed` job. `retry()` and
  `cancel()` reject when there is nothing to act on.
- `del.reset()` goes back to `idle` at any time. A call still in flight
  resolves for its caller but no longer changes what is shown; a job carries on
  in the background.
- A job the hook saw finish stays `done` (or `canceled`) with its last counts
  after its record is cleaned up. A job is never shown as `running` once its
  record is gone.

`useCascadeProgress` and `useCascadeJobs` report what their query says now.
Pass `"skip"` and they are `isSkipped`, not `isLoading`. There `isSkipped`
means the query was skipped; on `useCascadeDelete` it means there was nothing
to delete.

## Guard against raw `ctx.db.delete`

To make sure app code (or an agent) never accidentally bypasses your rules with
a direct `ctx.db.delete(...)` on a parent table, add both the runtime guard and
the ESLint rule:

### Runtime guard (`cascade.wrapDB`)

Wrap your custom `mutation` / `internalMutation` builders with `cascade.wrapDB`.
Direct `ctx.db.delete(...)` calls on any table with active ON DELETE rules throw
a `DirectDeleteError` pointing to `cascade.delete(...)`, while leaf tables still
work normally.

```ts
// convex/functions.ts
import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import {
  internalMutation as rawInternalMutation,
  mutation as rawMutation,
} from "./_generated/server";
import { cascade } from "./cascade";
import { triggers } from "./triggers"; // optional convex-helpers Triggers

// Wrap triggers.wrapDB outside cascade.wrapDB so deletes inside trigger
// handlers are guarded too:
export const mutation = customMutation(
  rawMutation,
  customCtx((ctx) => triggers.wrapDB(cascade.wrapDB(ctx))),
);
export const internalMutation = customMutation(
  rawInternalMutation,
  customCtx((ctx) => triggers.wrapDB(cascade.wrapDB(ctx))),
);
```

When using `convex-helpers` `Triggers`, keep `triggers` in its own
`convex/triggers.ts` file so `cascade.ts` and `functions.ts` don't form an
import cycle (see `example/convex/`).

### ESLint rule (`@convex-dev/cascade-delete/eslint`)

```js
// eslint.config.js
import cascadePlugin from "@convex-dev/cascade-delete/eslint";

export default [
  // ...your existing configs
  ...cascadePlugin.configs.recommended,
];
```

`recommended` auto-discovers protected parent tables from `convex/schema.ts` and
`convex/cascade.ts`, flags direct `ctx.db.delete(...)` calls on them (both
two-arg `ctx.db.delete("workspaces", id)` and, with typed linting, one-arg
`ctx.db.delete(id)`), and skips `**/_generated/**` and `**/*.test.ts`. You can
also pass explicit tables via
`...cascadePlugin.recommended({ tables: ["workspaces", "users"] })`.

## Return validators

Exported Convex validators (`vDeleteResult`, `vStatus`, `vBlockedBy`) let you
keep `returns:` validators on your mutations and queries without hand-copying
shapes:

```ts
import { vDeleteResult, vStatus } from "@convex-dev/cascade-delete";

export const removeWorkspace = mutation({
  args: { id: v.id("workspaces") },
  returns: vDeleteResult,
  handler: async (ctx, { id }) => await cascade.delete(ctx, "workspaces", id),
});

export const deleteStatus = query({
  args: { id: v.id("workspaces") },
  returns: v.union(vStatus, v.null()),
  handler: async (ctx, { id }) => await cascade.statusFor(ctx, id),
});
```

## Testing with `convex-test`

```ts
import { convexTest } from "convex-test";
import cascadeTest from "@convex-dev/cascade-delete/test";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.ts", "./**/*.js", "!./**/*.test.ts"]);
const t = convexTest(schema, modules);
cascadeTest.register(t); // registers both cascade and its nested workpool
```

## TTL clean-up

```ts
// convex/events.ts, run from crons.ts
export const purgeOld = internalMutation({
  args: {},
  handler: async (ctx) =>
    await cascade.deleteRange(ctx, "events", "by_at", (q) =>
      q.lt("at", Date.now() - 30 * DAY),
    ),
});
```

Each matched document is deleted with its rules applied. If the last sweep of the
same table and index is still running, the call returns that job instead of
starting another.

## Developing

```sh
npm i
npm run dev        # local backend, codegen and build on change
npm test
```
