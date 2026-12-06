# Convex Cascade

`ON DELETE` for Convex. You declare once what happens to each `v.id` reference
when the document it points at is deleted (`cascade`, `setNull`, `restrict` or
`noAction`), and `cascade.delete` follows those rules for a parent of any size.
Small deletes finish in your mutation. Big ones carry on in the background in
batches, pick up where they left off after a failure, and report progress you
can show in your UI. The same machinery deletes everything in an index range,
for TTL clean-up from a cron.

Working name and a prototype: not published. See [DESIGN.md](DESIGN.md).

## Install

```ts
// convex/convex.config.ts
import { defineApp } from "convex/server";
import cascade from "@convex-dev/cascade/convex.config.js";

const app = defineApp();
app.use(cascade);
export default app;
```

## Declare the rules

```ts
// convex/cascade.ts
import { defineCascade } from "@convex-dev/cascade";
import { components, internal } from "./_generated/api";
import { internalMutation } from "./_generated/server"; // or your trigger-wrapped one
import schema from "./schema";

const rules = defineCascade(components.cascade, schema, {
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
