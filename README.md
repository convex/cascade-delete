# Convex Cascade Delete

`ON DELETE` for Convex. You declare once what happens to each `v.id` reference
when the document it points at is deleted (`cascade`, `setNull`, `restrict` or
`noAction`), and `cascade.delete` follows those rules for a parent of any size.
Small deletes finish in your mutation. Big ones carry on in the background in
batches, pick up where they left off after a failure, and report progress you
can show in your UI. The same machinery deletes everything in an index range,
for TTL clean-up from a cron.

> **Using an AI coding agent?** Point it at [`node_modules/@convex-dev/cascade-delete/llms.txt`](./llms.txt) for copy-paste setup, wrapper order with `Triggers`, and gotchas.

## Install

Use Convex 1.49.0 or later in the 1.x series. Workpool uses `convex-helpers`, which requires this version.

```sh
npm install @convex-dev/cascade-delete
```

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
import { internalMutation } from "./_generated/server";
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
- Build `step` with `internalMutation`. If you use Triggers, follow the
  [wrapper example](#runtime-guard-cascadewrapdb) below.
- Check permission to delete the **whole tree** in the calling mutation.
  Keep row-level read filters off `step`, including its first batch. A filter
  can hide children and the step can report `done` with those rows still there.
  Background steps have no signed-in user. Their triggers must work without one.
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
- A `v.id` written beside a `v.any()` is still an id the field holds, so it
  only takes `"noAction"` too: `v.union(v.id("users"), v.any())`, an array of
  those, or a union table where one member gives the field a `v.id` and another
  gives it `v.any()`. A missing rule is a startup error that names the table
  and the field. TypeScript sees `any` there, so the type accepts the
  `"noAction"` but can't ask for it: only the startup error does.
- Ids stored in a `v.any()` with no `v.id` written beside it can't be seen, so
  no rule is owed and there's no error. You can still declare `"noAction"` on
  a field that takes a `v.any()`, to say it may hold ids you clean up
  yourself: it changes nothing about how deletes behave, and any other action
  there is a type error and a startup error.
- A union table with a `v.any()` member beside object members that hold a
  `v.id` is a startup error that names the table, because the `v.any()` rows
  have no field to put a rule on.

## Delete

```ts
export const removeWorkspace = mutation({
  args: { id: v.id("workspaces") },
  handler: async (ctx, { id }) => await cascade.delete(ctx, "workspaces", id),
});
// → { status: "done", deleted, nulled, byTable }
// → { status: "running", jobId, deleted, nulled, byTable }  (carrying on in the background)
// → { status: "blocked" | "failed", jobId, ... }  (this row's job already exists and has stopped)
// → { status: "skipped", ... }                    (the row was already gone)
```

`deleted`, `nulled` and `byTable` count what this call did itself. Use the
exported `vDeleteResult` as your mutation's `returns` validator.

The workspace itself is gone as soon as this returns. Everything under it is
deleted bottom-up: a document goes only after everything pointing at it is gone.
If a `restrict` rule stops the delete in this first transaction, it throws
(check with `isRestrictedError`) and nothing changes. If it stops a background
delete, the job goes `blocked` and names the document in the way; clear it and call
`cascade.retry(ctx, jobId)`.

Deleting a row that already has a job doesn't start a second one. The call
does no deleting itself and returns that job's id and its state, so `blocked`
or `failed` here means the job is waiting for `cascade.retry` or
`cascade.cancel`.

Your app keeps running between batches, and the delete checks again before
each write:

- While the walker is clearing a parent, it also clears children added by
  triggers, even on a relation it already checked. Once it finishes that
  parent it won't go back. Avoid writing new references to a deleted row.
  A trigger that replaces every row the walker deletes can keep a job
  running forever.
- A document moved to another parent before the delete reaches it is left
  alone, with everything under it.
- A trigger that deletes or moves a document the delete was about to handle
  doesn't break it.
- The walker budgets about 4 MiB of reads per batch. The calling mutation and
  triggers share the transaction limits with it. Split large, unrelated
  deletes across mutations so their first batches don't all share one limit.
- A document whose own `restrict` field points at itself doesn't block its
  own delete.

The edges of that, which [DESIGN.md](./DESIGN.md) covers in full:

- Only the 64 deepest levels a delete is working through are checked for
  moves in each batch. In a tree deeper than that, some of what was far under
  a moved document can be gone before the move is noticed.
- `deleteRange` checks a matched document still exists before deleting it,
  not that it still matches. A trigger that edits one out of the range in the
  same batch doesn't save it.
- A document is checked for a move at the start of each batch. A trigger that
  moves it while a batch is deleting what's under it saves the document, and
  not what that batch goes on to delete.
- A path of very large documents (each close to 1 MiB, dozens deep) can use
  the whole 4 MiB re-checking itself, which slows the delete to a document a
  batch.
- A `restrict` check looks at the rows present when it runs. A row scheduled
  for deletion through a different relation can still block it. Table order
  can affect which relation runs first. Clear such a reference explicitly
  before deleting the parent.
- Keep trigger work bounded. For example, update a count by one instead of
  reading every message to count them again. A limit hit in the first batch
  rolls back the call before a job exists. In the background, Workpool can
  take five minutes or more to recover a lost worker. If all four workers
  stall, other jobs wait too.
- Canceling a row delete is permanent. The root is already gone, so calling
  delete again can return `skipped` and leave children behind. To finish a
  failed or blocked job, fix the cause and retry it instead.
- Jobs store the function handle for `step`. If you move it, keep the old
  export until existing jobs finish.
- Before restoring a tree, stop any job still deleting it. Restoring a root
  with the same ID won't stop its job from clearing the restored children.
  After a backup restore, check that running jobs still advance. If scheduled work is missing, inspect the
  nested Workpool's recovery tools before starting more jobs.

Progress, from your own query (so you do your own auth checks):

```ts
export const deleteStatus = query({
  args: { id: v.id("workspaces") },
  handler: async (ctx, { id }) => await cascade.statusFor(ctx, id),
});
// → { state: "running" | "blocked" | "failed" | "canceled" | "done",
//     deleted, nulled, byTable, blockedBy?, error? }
```

If you have a job ID, use `await cascade.status(ctx, jobId)` after checking
that the caller may see that job.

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

Define `triggers` in `convex/triggers.ts`. In `convex/cascade.ts`, replace
the original `step` declaration with the following. Keep the import of
`internalMutation` from `./_generated/server`. Importing it from
`./functions` here would create a cycle because that module imports `cascade`.

```ts
import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { triggers } from "./triggers";

const stepInternalMutation = customMutation(
  internalMutation,
  customCtx((ctx) => triggers.wrapDB(rules.wrapDB(ctx))),
);
export const step = rules.step(stepInternalMutation);
```

Ordinary app mutations can return only `{ db }` from a row-level security
wrapper. Use the unfiltered builder above for the cascade itself.

The cascade step finds the guard through `db.normalizeId`, which convex-helpers'
wrappers pass down. A wrapper of your own that passes on only `db` has to do the
same (or pass on the whole `ctx` that `cascade.wrapDB` returned); if it doesn't,
`cascade.delete` throws an error that says so.

`DirectDeleteError` is a `ConvexError`. `isDirectDeleteError(err)` recognizes it
in the mutation that threw it and in a mutation that caught it from
`ctx.runMutation` (or from `cascade.delete`, when a trigger made the direct
delete).

A direct delete is a bug in your code, so the error tells you about it and
tells your users nothing. Its message names the table, lists the rules that
protect it and says what to call instead, and shows up in your function logs.
In the function that made the direct delete, the error is a `DirectDeleteError`
(`err instanceof DirectDeleteError`), with `err.table` and `err.relations`.
What leaves the function is only the `ConvexError` data, which is one fixed
tag with no table, field or action names in it:

```ts
{ kind: "@convex-dev/cascade-delete:directDelete" }
```

So a client in production gets a `ConvexError` with that data and Convex's
usual redacted `Server Error` message (on a dev deployment the message is
shown, as for any error). A mutation that catches the error from
`ctx.runMutation` gets the tag too, not `table` or `relations`.

`isDirectDeleteError` is exported from `@convex-dev/cascade-delete`, the entry
your Convex functions import, which also pulls in the server code. In browser
code, check the data instead:

```ts
import { ConvexError } from "convex/values";

if (error instanceof ConvexError && error.data?.kind === "@convex-dev/cascade-delete:directDelete") {
  // A bug on the server: there is nothing here to show the user.
}
```

The guard is a safety net against mistakes, not a security boundary. It stops
app code, a trigger or an agent from deleting a protected row directly by
accident. Code in the same deployment that sets out to get past it can: a
mutation built without `cascade.wrapDB`, a writer method taken from the
prototype and called with `.call`, or the guard's own handles (the symbol it
puts on `ctx`, and the slot the cascade step listens on).

A trigger that calls `cascade.wrapDB(ctx)` again and deletes a protected row
through that gets a `DirectDeleteError` like any other direct delete. The one
exception is the very row `cascade.delete` is deleting at that moment: there
the error says a wrapper is hiding the guard, because the cascade step can't
tell the two apart.

### ESLint rule (`@convex-dev/cascade-delete/eslint`)

```js
// eslint.config.js
import cascadePlugin from "@convex-dev/cascade-delete/eslint";

export default [
  // ...your existing configs
  ...cascadePlugin.configs.recommended,
];
```

Run `npx eslint convex` from each app directory in CI. If you set
`functions` in `convex.json`, pass that directory instead of `convex`.
Framework lint commands can skip the functions folder.

The `no-direct-delete` rule reports a direct delete of a table that has ON
DELETE rules pointing at it: `ctx.db.delete("workspaces", id)`,
`ctx.db.table("workspaces").delete(id)` (also when the table writer is kept in
a variable first, or the name is a `const` string; a `let` that is assigned
more than once counts as every table it is given) and, with
[typed linting](https://typescript-eslint.io/getting-started/typed-linting/),
`ctx.db.delete(id)`.

**Turn on typed linting.** The one-argument `ctx.db.delete(id)` only says which
table it hits through the type of `id`. Without type information the rule can't
check it, so once any table is protected every one-argument delete is an error.
Give the parser your tsconfig:

```js
// eslint.config.js
import tseslint from "typescript-eslint";
import cascadePlugin from "@convex-dev/cascade-delete/eslint";

export default [
  // ...your existing configs
  {
    files: ["convex/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
        // or, instead of projectService: project: ["./convex/tsconfig.json"],
      },
    },
  },
  ...cascadePlugin.configs.recommended,
];
```

If you'd rather not, write the two-argument form everywhere:
`ctx.db.delete("reactions", id)`.

**It works out the protected tables for you.** For each file it finds the Convex
functions directory the file belongs to (the nearest folder with a
`convex.config.ts`, else the `functions` folder named in `convex.json`, else
`convex/` next to `package.json`), reads that folder's `schema.ts`, and reads
every `defineCascade(...)` call in it, subfolders included. Rules and tables
kept in a `const` are followed, and so are imports: relative paths, and packages
through their `exports`, so `...authTables` from `@convex-dev/auth/server` is
read from the installed package. It reads the files with the TypeScript parser,
so `typescript` has to be installed (it is, if you lint TypeScript). The search
for these files stops at the repository root.

**It fails closed.** A database delete the rule can't check is an error too,
with a message that says what is missing:

- _The rules can't be found or read_: no `defineCascade(...)` call, a
  `schemaFile` / `cascadeFile` path that doesn't exist, an unreadable file, or
  rules built in a way that can't be read from the source. That covers a rules
  or tables object that is a function parameter, a `let`, or the result of a
  call; one that is written to after it is declared (`rules.users = ...`,
  `Object.assign(rules, ...)`, also through a copy of it or a namespace import)
  or passed to a function of yours; and an import that can't be followed (a
  tsconfig path alias, a CommonJS or bundled package).
  Fix what the message names, or list the tables yourself with `tables`.
- _Nothing says which table a delete hits_: the table name is a variable, or the
  id is typed `any`. Without typed linting this includes every one-argument
  `ctx.db.delete(id)`. Write the table name as a string literal
  (`ctx.db.delete("reactions", id)`), give the id a real type, or call
  `cascade.delete`.
- _The delete isn't called where it's written_: `ids.map(ctx.db.delete)`,
  `ctx.db.delete.bind(ctx.db)` and `const { delete: remove } = ctx.db` hand the
  function to code the rule can't follow, and `ctx.db[method](...)` may be a
  delete or not. Call `ctx.db.delete(...)` directly.

A project whose rules were all read and protect no table gets no reports.
Neither does one that can't have rules, because it doesn't install the
component:

- _Its `convex.config.ts` installs other things only._ The rule has to be able
  to read every `app.use(...)` for that: each component is imported in that
  file, from an installed package or a local folder. A config that hands `app`
  to a helper, or installs something the rule can't follow (a tsconfig path
  alias, a package that isn't installed), is reported, and the message names
  the line.
- _It has no `convex.config.ts`_, which is the only way to install a component.
  The folder has to be a functions directory beyond doubt: it holds
  `_generated/`, or it has a `schema.ts` and is the folder `convex.json` names
  or `convex/` next to a `package.json`. The word `defineCascade` anywhere in
  it, or a `schemaFile` / `cascadeFile` option, says rules are expected, and
  then a missing `defineCascade(...)` call is reported as usual.

That covers a second Convex app in the same repository, and a component folder
inside your functions directory. Such a component is always judged by its own
`convex.config.ts`, never by the `tables`, `schemaFile` or `cascadeFile` you set
for the app around it. When the rule can't read such a component's rules there
are two ways out: point `schemaFile` or `cascadeFile` at the component's own
files in a config block for that folder, or switch the rule off there. `tables`
is not one of them. On its own it is ignored inside a component, because the
rule can't tell a `tables` you scoped to the component from the app's.

```js
{
  files: ["convex/widgets/**"],
  rules: { "@convex-dev/cascade-delete/no-direct-delete": "off" },
},
```

`cascadePlugin.recommended({...})` takes options:

| Option        | What it does                                                                                                                                               |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tables`      | The protected tables, instead of discovering them: `{ tables: ["workspaces", "users"] }`. `{ tables: [] }` says no table has rules and turns the rule off. |
| `schemaFile`  | Path to `schema.ts`, when it isn't found. The folder it is in is searched for `defineCascade(...)`.                                                        |
| `cascadeFile` | Path to the one file that calls `defineCascade(...)`, when it lives outside the functions directory.                                                       |
| `files`       | Globs of the files to check, replacing the default below. Set it when your functions are somewhere the default doesn't reach.                              |
| `ignores`     | More globs to skip. `**/_generated/**`, `**/*.test.*` and `**/*.spec.*` are always skipped.                                                                |

Without `files`, the preset (`configs.recommended` too) checks every source file
(`.ts`, `.tsx`, `.js`, `.mjs`, ...) in three places: any `convex/` folder, the
`functions` folder named by a `convex.json` in the directory ESLint runs from
(normally the one with `eslint.config.js`), and the folder `schemaFile` is in. It works that out when your ESLint config is
loaded. Anywhere else needs `files`, for example a monorepo linted from the root
where a package's own `convex.json` names a folder that isn't called `convex`:

```js
...cascadePlugin.recommended({ files: ["packages/api/backend/**/*.{ts,js}"] }),
```

With only `cascadeFile` set, the schema is looked for next to that file first,
then in the functions directory of the file being checked.

What it still can't see:

- _A writer the file doesn't show, without typed linting._ `db` and `innerDb`
  are recognized by name, and a variable is followed back to where it was set
  (`const writer = ctx.db`, `const { db: writer } = ctx`,
  `const users = ctx.db.table("users")`, and every later assignment to a
  `let` or a parameter). A writer that only arrives as a function parameter
  with another name, or sits in an object or class field, is not seen. With
  typed linting the writer is recognized by its type whatever it is called. A hand-written type that isn't Convex's is checked by name, as
  without types.
- _A delete reached through reflection._ `Reflect.get(ctx.db, "delete")`.
- _Rules changed from another file._ A rules object that a different file
  imports and writes to, or that is changed after a function returns it, is read
  as declared.
- _A second `defineCascade(...)` hidden behind a wrapper function_, when a
  direct call exists as well.
- _Functions the preset's globs don't reach._ A folder that is neither called
  `convex` nor named by a `convex.json` where ESLint runs is not linted at all
  until you list it in `files`.

The runtime guard above catches what lint can't.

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
import { internalMutation } from "./functions";
import { cascade } from "./cascade";

const DAY = 86_400_000;

export const purgeOld = internalMutation({
  args: {},
  handler: async (ctx) => {
    const result = await cascade.deleteRange(ctx, "events", "by_at", (q) =>
      q.lt("at", Date.now() - 30 * DAY),
    );
    if (result.status === "failed" && result.jobId) {
      await cascade.retry(ctx, result.jobId);
      return { ...result, status: "running" as const };
    }
    return result;
  },
});
```

The cron retries a failed job once per tick. Monitor repeated failures.
If a job is `blocked`, clear the blocking reference before retrying it.

Each matched document is deleted with its rules applied. One job runs per
table, index and set of `q.eq(...)` values. If one is still going, the call
joins it: its bounds are queued behind the work that job already has, and it
returns the job's id and state without deleting anything itself. A job that is
`blocked` or `failed` still takes them, and `cascade.cancel` drops them with
the rest. So an hourly cron with a moving cutoff never loses the newer cutoff.

Calls whose `q.eq(...)` values differ match different documents, so each gets
a job of its own and none waits for another:
`deleteRange(ctx, "events", "by_userId", (q) => q.eq("userId", a))` and the
same call for user `b` run side by side.
The bounds can be anything the index takes, including
`q.eq("authorId", undefined)` for an unset optional field.

## Developing

```sh
npm i
npm run dev        # local backend, codegen and build on change
npm test
```

See [DESIGN.md](DESIGN.md) for architecture details and [CONTRIBUTING.md](CONTRIBUTING.md) for testing and release workflows.
