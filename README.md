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

- Every field that holds an id of one of your tables needs a rule. A missing
  one is a type error, and a startup error that tells you what to add. Use
  `"noAction"` to leave a reference alone.
- Each rule that acts needs an index starting with its field, such as
  `.index("by_workspaceId", ["workspaceId"])`. The startup error prints the
  line to add.
- `setNull` works on `v.optional(v.id(...))` (the field is removed) and
  `v.union(v.id(...), v.null())` (it's set to `null`).
- Build `step` with the same `internalMutation` the rest of your app uses. If
  you use convex-helpers `Triggers`, that's the wrapped one, so aggregates and
  counts stay right for every document the cascade deletes.
- A field that holds ids any other way than one `v.id` (an array of ids, a
  union of different tables or types, ids nested in an object, array or
  record) only takes `"noAction"`. Convex can't index into those, so the
  component can't find or clear them: declare `"noAction"` and clean them up
  yourself, or use a join table. A missing rule, or any other action, is a
  type error and a startup error.
- Tables defined with `defineTable(v.union(v.object(...), ...))` work the same
  way: a field needs a rule if any member holds an id in it, and `setNull`
  needs every member that has the id to take `null`, or every one of them to
  be optional.
- Ids inside `v.any()` can't be seen, so they get no rule and no error. The
  same goes for a plain `v.id` field of a union table when another member of
  the union declares that field, or the whole row, as `v.any()`: the field's
  type is then `any`, and no rule is asked for.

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

## Guard against raw `ctx.db.delete`

To make sure app code (or an agent) never accidentally bypasses your rules with
a direct `ctx.db.delete(...)` on a parent table, add both the runtime guard and
the ESLint rule:

### Runtime guard (`cascade.wrapDB`)

Wrap your custom `mutation` / `internalMutation` builders with `cascade.wrapDB`.
Direct `ctx.db.delete(...)` and `ctx.db.table(name).delete(id)` calls on any
table with active ON DELETE rules throw a `DirectDeleteError` pointing to
`cascade.delete(...)`, while leaf tables still work normally.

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

`cascade.delete` also works when a wrapper passes on only `db`, as the
row-level-security pattern does:

```ts
customCtx((ctx) => ({ db: wrapDatabaseWriter(ctx, cascade.wrapDB(ctx).db, rules) }));
```

The cascade step finds the guard through `db.normalizeId`, which convex-helpers'
wrappers pass down. A wrapper of your own that passes on only `db` has to do the
same (or pass on the whole `ctx` that `cascade.wrapDB` returned); if it doesn't,
`cascade.delete` throws an error that says so.

`DirectDeleteError` is a `ConvexError`. `isDirectDeleteError(err)` recognizes it
in the mutation that threw it and in a mutation that caught it from
`ctx.runMutation` (or from `cascade.delete`, when a trigger made the direct
delete), and `err.table` and `err.relations` say what was protected.

Because it is a `ConvexError`, its data reaches your clients too, in production
as well: `{ kind: "directDelete", table, relations }`, where `relations` lists
the child table, field and action of each rule on that table. If those names
shouldn't leave your backend, catch the error in the mutation and throw your
own. `isDirectDeleteError` is exported from `@convex-dev/cascade-delete`, the
entry your Convex functions import, which also pulls in the server code. In
browser code, check the data instead:

```ts
import { ConvexError } from "convex/values";

if (error instanceof ConvexError && error.data?.kind === "directDelete") {
  // error.data.table, error.data.relations
}
```

The guard is a safety net against mistakes, not a security boundary. It stops
app code, a trigger or an agent from deleting a protected row directly by
accident. Code in the same deployment that sets out to get past it can: a
mutation built without `cascade.wrapDB`, a writer method taken from the
prototype and called with `.call`, or the guard's own handles (the symbol it
puts on `ctx`, and the slot the cascade step listens on).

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
