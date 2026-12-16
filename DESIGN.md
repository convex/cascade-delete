# @convex-dev/cascade-delete: design (draft v0.1)

The name is a working one. This component gives Convex apps `ON DELETE` for
`v.id` references (`cascade`, `setNull`, `restrict`), and it works on parents of
any size. A delete runs in small batches across transactions, picks up where it
left off after a failure, and shows progress the app can display. The same
machinery deletes everything in an index range, for TTL clean-up.

Why: when agents port open-source Postgres and Rails apps to Convex, this is the
4th biggest ask on the Convex Port scorecard (87 asks from 6 of 15 ports). Without it,
apps hand-code cascades with unbounded `.collect()`, which breaks once a parent
has thousands of children, or they write one-off `take(N)` loops that reschedule
themselves. The Convex guidelines will name this component, so the API has to be
hard for an agent to misuse.

This draft merges three independent designs: mine, Fable 5.2's and Gemini 4
Neon's (24 Nov 2026, from the same brief). Where they disagreed, the choice and
the reason are noted. Root order was settled with Mike (see below).

## What exists and why it isn't enough

- `@sholajegede/convex-cascading-deletes` 0.1.2: an action that calls app
  callbacks one row at a time. The README says it batches through the scheduler,
  but the code doesn't. There's no atomicity, no resume, and no setNull or restrict.
- `@00akshatsinha00/convex-cascading-delete` 0.1.0: its "batched" mode
  `.collect()`s the whole tree in one mutation and stores every id in one job
  doc, so it fails at the size it exists for. It has a nice progress hook.
- convex-ents: does scheduled, paginated cascades, but only if you adopt its
  whole schema layer.
- convex-helpers Triggers: same transaction only.

## App-facing API

This example uses [the app's triggers](./example/convex/triggers.ts).
Wrap the generated internal mutation here so the step runs the same triggers
as app mutations without importing `./functions` back into `./cascade`.

```ts
// convex/cascade.ts
import { defineCascade } from "@convex-dev/cascade-delete";
import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { components, internal } from "./_generated/api";
import { internalMutation as rawInternalMutation } from "./_generated/server";
import schema from "./schema";
import { triggers } from "./triggers";

const rules = defineCascade(components.cascadeDelete, schema, {
  channels:  { workspaceId: "cascade" },
  messages:  { channelId: "cascade", authorId: "setNull" },
  reactions: { messageId: "cascade" },
  invoices:  { workspaceId: "restrict" },
  auditLogs: { actorId: "noAction" },        // explicit opt-out
});

const stepInternalMutation = customMutation(
  rawInternalMutation,
  customCtx((ctx) => triggers.wrapDB(rules.wrapDB(ctx))),
);

export const step = rules.step(stepInternalMutation);
export const cascade = rules.client(internal.cascade.step);
```

- **Every field that holds an app table's id needs a rule** (Fable). The keys
  are typed from the data model, so a missing one is a type error and a throw
  when the module loads. This is what fixes "the agent forgot ON DELETE".
  `noAction` is the explicit way out.
- **Nested `{ table: { field: action } }` rather than `"table.field"` strings**
  (Neon): it autocompletes better and leaves room for
  `{ action: "cascade", index: "by_author_date" }`.
- **Checks when the module loads**, each with an error that says how to fix it:
  - the child table has an index whose first field is the field, and the error
    prints the exact `.index(...)` line to add;
  - a `setNull` field accepts `null` (patched to null) or is `v.optional`
    (field removed);
  - a field that holds ids any other way than one `v.id` (an array of ids, a
    union of different tables or types, ids nested in an object, array or
    record, a `v.id` beside a `v.any()`) only takes `"noAction"`: a missing
    rule says why, and any other action points to join tables. Every `v.id`
    written in the schema is read, so a `v.any()` hides only what is stored
    in it, never a `v.id` written beside it;
  - a field with a `v.any()` in it and no `v.id` of an app table owes no
    rule, and accepts `"noAction"` and nothing else: it may hold ids, and
    saying so changes nothing about the plan. A field with neither accepts no
    rule;
  - a table defined as a union of objects is checked field by field like an
    object table, each field being the union of what its members let it hold;
    a table with rows that have no named fields (`v.record` rows, or `v.any()`
    rows beside object rows) is rejected when a `v.id` is written in it, since
    those rows have no field to put a rule on. Convex itself refuses to deploy
    such a table (a table is an object, a union of objects, or `v.any()`), so
    this only shows up in tests;
  - a `cascade` path that leads into a `restrict` throws unless it is marked
    `{ action: "restrict", allowPartialBlock: true }` (Neon). Otherwise an agent
    copying a Postgres schema won't realise a big delete can stop half-way.
- **`step` is built from `rules`, not from the client**, so the types aren't
  circular (`cascade` → `internal.cascade.step` → `cascade`). Fable spotted this;
  it mirrors `migrations.runner(internal.migrations.x)`. It still needs a compile
  check.

```ts
// delete a row, from any mutation
await cascade.delete(ctx, "workspaces", id);
// → { status: "done", deleted, nulled }
// | { status: "running", jobId, deleted, nulled }
// throws ConvexError({ kind: "restricted", table, id, by }) if restrict blocks it

// TTL, from a mutation the app's crons.ts calls
await cascade.deleteRange(ctx, "events", "by_createdAt",
  (q) => q.lt("createdAt", Date.now() - 30 * DAY));

// progress, inside the app's own query so it does its own auth
cascade.status(ctx, idOrJobId)
// → null | { state, deleted, nulled, byTable, blockedBy?, error? }
cascade.isDeleting(ctx, id)
cascade.cancel(ctx, jobId); cascade.retry(ctx, jobId)
```

- `deleteRange` runs the builder against a recording proxy (`eq/gt/gte/lt/lte`),
  stores the bounds as data and replays them on every step (Fable). Only one
  job runs per table, index and set of `eq` bounds. An overlapping call adds
  its bounds to that job (unless the same bounds are already queued), so
  nothing it asked for is dropped. Calls whose `eq` bounds differ match
  different rows (one tenant's, another's), so each has its own job: a small
  sweep for one tenant never waits behind, or is canceled with, a big or
  blocked one for another. Bounds that differ only in `lt`/`gt` share a job, so
  a cron with a moving cutoff doesn't stack up jobs over the same rows.
- There is no total or percentage, because counting up front would need the
  unbounded read we're avoiding.

## Component

Tables:

- `jobs`: `kind` (row or range), the root or the range bounds, `dedupKey`,
  `state` (running, blocked, failed, canceled or done), `gen`, `batchSize`,
  `failures`, `stepHandle`, `blockedBy`, `error`, `metadata`.
- `frames`: `jobId`, `seq`, `{ table, id }`, indexed `by_job_seq`. Each pending
  frame is its own row, not an array in the job doc, so a deep chain can't hit
  the 1 MiB or 8,192-element limits (Neon). It also means progress subscribers
  don't re-download the stack.
- `progress`: the counters, kept apart from `jobs` so `isDeleting` subscribers
  don't re-run on every batch (Fable).

Steps run through a Workpool nested in the component (both reviewers, and I
agree). A scheduled mutation that dies on a limit is not retried, and its
try/catch never runs, so a self-rescheduling chain would sit in "running"
forever. If the worker also dies, Workpool can take five minutes or more to
recover it. When `onComplete` reports a failure, the job quarters `batchSize`
(256, 64, 16, 4, 1), backs off and retries; the fifth failure in a row marks
the job `failed` with the error. On success the batch size grows back slowly, which also copes with big
documents and expensive triggers. A `gen` token stops two chains running for
one job.

## One step

The step always runs as the app's `step` mutation, so every write goes through
the app's trigger-wrapped `ctx.db`.

1. Load the job and up to 64 top frames. Exit if the job isn't `running` or
   `gen` doesn't match.
2. Re-read every saved row. A row frame remembers the reference that condemned
   it (`via`: field and parent id). If the row no longer points there, the app
   moved it since the last step. Drop its frame and queued descendants up to
   the next root. A deleted descendant has its own cleanup root, so moving an
   ancestor cannot discard children added by a trigger. A row removed by
   another delete keeps its frame as well. These re-reads are never
   skipped and count toward the byte budget.
3. Work the top frame while the budget lasts. The defaults are 128 writes,
   about 4 MiB read and about 2k range reads, and the write budget shrinks on
   failure. Rows are read one at a time and their size is counted the
   way Convex counts it: once per read, and a patch or delete reads its row
   too. So a row about to be written counts three times (the query, the
   re-read before the write, the write), and a step stops reading once it is
   past the byte budget (it can run over by three reads of one document). A step never reads rows to write that it has no budget left
   to write, so no row is read by two steps. For each relation pointing at the frame's table:
   - `restrict`: read up to two rows. A hit that isn't the row itself stops the
     job as blocked.
   - `setNull`: read up to `n` rows and patch.
   - `cascade` into a **leaf table** (nothing points at it): read up to `n`
     rows and delete directly. No frames are pushed, so 200k messages cost no
     frames.
   - `cascade` into a **non-leaf table**: push a frame for the first child that
     isn't already on the path. A deleted root breaks a cycle, so its direct
     children can still be reached independently of any earlier path.

   A row read before another write in the same step is read again before it is
   written, because that write's triggers may have deleted or moved it.
   Finish the pass if the budget allows, then repeat it after any writes.
   A trigger can put a child under the same parent on any of its relations.
4. Once a pass finds no more work, delete the non-root row if it still points
   at its parent. Replace the frame with a cleanup root in case that delete's
   own trigger created children. Pop the frame once a pass needs no writes.
5. `commitStep` adds to the counters, pops and pushes frames, and marks the job
   done when no frames are left. All of this is in the same transaction as the
   app deletes.

**No cursors.** Every row a step handles is either deleted or patched out of
`withIndex(field, eq(parentId))`, so "the first K rows" is always the work that
remains. The final pass reads every child range. A concurrent insert that
changes a range before this transaction commits causes a conflict. Once the
frame is gone the app must avoid new references to the deleted parent.

**Inline first step.** `cascade.delete` runs the first step with a small budget
through `ctx.runMutation(step)`. That gives small and large deletes the same
code path and the same triggers, and a caught restrict rolls back only the
sub-transaction (Fable). If it finishes, no job row is written. If not, the job
is created and enqueued in the caller's transaction.

## Hard cases

- **Restrict:** checked at every row before anything under it is touched, not
  just at the root (both reviewers). A hit inside the inline first step throws,
  and everything rolls back as in Postgres. A hit later puts the job in
  `blocked`, naming the row and its blocker, with nothing undone; `retry`
  continues once it's cleared. Treat `blocked` as an ordinary state, and the
  load-time path check makes it opt-in.
- **Inserts under a parent being deleted:** the walker can pick them up while
  the parent frame is still open. A trigger that keeps inserting can keep a
  job alive forever. Check that the parent still exists before linking to it.
- **Diamonds:** whichever path reaches a row first deletes it, and the other
  range no longer contains it.
- **Cycles** (self-referencing folders, A ↔ B): see root order. A row already
  on the path counts as cleared. A step loads only the top 64 frames, so when
  the job has more below, it asks the component whether a row is saved further
  down (`jobs.hasRow`); that closes a loop of any length. If a step still
  writes nothing and goes no deeper three times in a row, the job fails with
  "no progress".
- **Overlapping deletes:** a second delete of the same root, or a sweep of the
  same table, index and `eq` bounds, joins the existing job: it does no inline work, its
  frames are queued under the job's stack, so the work in progress finishes
  first, and it is told the job's real state (`running`, `blocked` or
  `failed`). A stopped job still takes joins, so a cron keeps adding ranges to
  a job that stays `blocked`. After clearing the hold, `retry` runs them.
  Calling `cancel` drops them. The same happens when a job for the key
  appears during the caller's inline step (a trigger started one): the counts
  of that step are added to the job, and so are its ranges and root rows. The
  child rows it had saved under a root are left out, because the root finds
  them again. That keeps one delete's half-cleared children from sitting under
  another delete's frames, where a move of one would be read as a move of
  everything above it. Nested roots both run and both
  tolerate rows that have already gone.
- **Rows moved mid-delete:** see step 2. Only frames in the loaded window are
  checked, so a moved ancestor more than 64 frames down is noticed when the
  stack shrinks back to it; what was queued above it has been deleted by then.
  A row matched by a range is only checked to still exist: a trigger that
  moves one out of the range's bounds in the same step doesn't save it.
  Saved rows are checked once, at the start of a step. A trigger that moves a
  saved row while the step is deleting its children saves the row (it is read
  again before it is deleted) and not the children the step goes on to delete.
  Checking the row before every child write would read it once per write,
  which the byte budget can't afford for a large row.
  A row the app re-points on one reference while another still ties it to
  what is being deleted is found again through the other one, also in the
  same step: the walker doesn't ask the job about frames it has just dropped.
- **Paths of very large rows:** step 2 re-reads every loaded row frame
  whatever the budget. Once those reads pass the byte budget, the step does
  one unit of work and stops, so the delete crawls. If the loaded frames
  together pass Convex's 16 MiB read limit (64 rows of 300 KB would), the
  step fails every time and the job ends `failed`.
- **Triggers:** the step must use the trigger wrapper for cascade writes to
  fire triggers. A child trigger must handle a missing parent because the
  first transaction deletes the root before its children.
- **Cancel:** sets the state and bumps `gen`. Rows already deleted stay deleted.

## Left out of v0.1

- acting on arrays of ids, unions of id types and nested ids (they have to be
  declared `noAction`);
- skipping blocked rows in a sweep (that needs cursors);
- fan-out across parallel workers within one job;
- totals and ETAs;
- undo and soft delete;
- `_storage` clean-up and per-relation hooks (triggers cover them);
- automatic crons.

The guard that makes a raw `ctx.db.delete(parent)` throw, and the lint rule
for the same, were on this list; both shipped (see "Direct-delete guard" under
"Decided while building").

## Root order (decided 24 Nov 2026: root first, the rest post-order)

The row the user deleted goes in the first transaction, and everything under it
is walked post-order (a row is deleted once everything pointing at it is gone).

- It matches what a user and a Postgres port expect: the thing they deleted is
  gone at once, and apps that check `db.get(parentId)` before inserting refuse
  new children for free.
- Below the root, every row that's deleted has had its child ranges read as
  empty in the same transaction, so OCC guarantees nothing under it is left
  orphaned, and a blocked job leaves the remaining subtree intact.
- Only the root's direct children ever point at a missing row, and only while
  the job runs. Triggers on those tables must not assume the parent exists.
- Cycles below the root: a row already on the current path counts as cleared,
  so A ↔ B can't deadlock (Fable).

Rejected: root last (Fable; the workspace stays visible for minutes unless the
app checks `isDeleting`) and every row on reach (Neon; leaves loose rows at
every level and a blocked job leaves children pointing at nothing).

## Risks

1. **Restrict isn't Postgres's default.** Postgres's default is NO ACTION, so
   ports will write `restrict` everywhere, and big deletes will end `blocked`
   half-way. The load-time path check and the exhaustive rule (which makes
   `noAction` a deliberate choice) are the guard; watch what agents actually
   write.
2. **Trigger cost.** The walker estimates its own reads. Convex exposes actual
   usage through `ctx.meta.getTransactionMetrics()`, but the walker doesn't
   use that to pace triggers. A hard limit can abort the inline call or tie
   up a background worker until recovery. A single expensive trigger can
   exceed the limit even at batch size one.
3. **A raw `ctx.db.delete` skips everything where the guard isn't installed.**
   `cascade.wrapDB` and the lint rule now catch it, but only in mutations
   built with the wrapped builders and in files the linter sees, so the
   guidelines still say "delete through `cascade.delete`". The guard is a
   safety net against mistakes, not a security boundary: code in the same
   deployment can reach past it (a mutation built without the wrapper, a
   writer method taken from the prototype and called with `.call`, the guards
   list the wrapper puts on `ctx`, the slot the step listens on).

## Still to verify before building

- that `ctx.runMutation` from a mutation runs as a sub-transaction that rolls
  back when its throw is caught;
- that a Workpool nested in a component can run an app function handle (Fable
  checked that `enqueue` accepts `function://` strings);
- that the `rules.step` / `rules.client` split compiles without circular types;
- the per-transaction index-range read limit.

## Decided while building (2026-11-24)

The prototype is in `src/` with an example app in `example/convex`. There are
22 tests (`npm test`), and a run on a local backend deleted a workspace with
7,412 rows under it in 46 steps (about 7 s) with trigger-kept counts right.

- **Types:** `CascadeRules<DataModel>` makes every field that holds an app
  table's id a required key, only allows `setNull` where the field can be null
  or missing, and only allows `"noAction"` where the ids aren't a single
  `v.id`. It demands exactly what `resolvePlan` accepts, field kind by field
  kind (`src/client/rules.test.ts` holds the two together), with one stated
  exception: where a validator has a `v.any()`, TypeScript sees `any` and
  can't tell whether a `v.id` is written beside it, so the type accepts an
  optional `"noAction"` there. `resolvePlan` accepts the same `"noAction"`
  and nothing else, and adds the one thing the type can't: it asks for the
  rule when a `v.id` is beside the `v.any()`. A table `resolvePlan` always
  rejects (ids in `v.record` rows) is a type no rules object satisfies, also
  when the record's key takes a literal beside its other keys. One limit: a
  record whose keys are all literals is an object to TypeScript, so the type
  asks for rules on it while `resolvePlan` rejects it; Convex refuses to
  deploy any record table, so this only shows up in tests. `rules.client(internal.cascade.step)` in the same file as
  `export const step` compiles, but only because the client takes the step as a
  loose `FunctionReference<"mutation", "internal", any, any>`. The exact type was
  circular and came out as `unknown`.
- **The inline step runs as `ctx.runMutation(step, { start })`**, so the first
  batch uses the app's builder too. It does up to 128 writes. A restrict
  anywhere in it throws `ConvexError({ kind: "restricted", ... })` and rolls
  everything back.
- **Background steps** are queued by a Workpool nested in the component
  (`maxParallelism` 4), which accepts the app's function handle. `onComplete`
  grows the batch size by 1.5× after a success, up to 256 writes. A failure
  quarters it (`256 → 64 → 16 → 4 → 1`) and backs off up to 16 s. Five failures
  in a row mark the job `failed` with the error, never giving up before trying
  batch size 1. Tested with heavy rows that fail above 2 deletes per mutation
  (shrinks to 1 and finishes) and with a trigger that throws on one row (fails,
  then `retry` finishes once fixed).
- **Per-step budget:** writes = batch size, reads = 16× that (64 at least),
  index ranges = max(16, maxRelations + 4, 2× batch size) so wide schemas never
  stall checking empty relations.
- **Non-leaf children are pushed 16 at a time**, as frames. Children in leaf
  tables are deleted straight from the range, so 200k messages under a channel
  cost no frames. A step loads at most 64 frames and stops when it has finished
  the ones it loaded.
- **No-progress guard & cleanup cron:** 3 consecutive steps with no writes, no
  popped frames, and no fresh pushed frames mark the job `failed` (catching
  deep cycles or infinite concurrent inserts without false-failing deep trees).
  A daily component cron (`src/component/crons.ts`) prunes `done`/`canceled`
  jobs older than 7 days along with their progress rows and leftover frames in
  bounded batches; `cascade.cleanup` exposes the same cleanup manually.
- **The job doc doesn't change on every step.** The seq for a new frame comes
  from the current top frame, not a counter on the job, so `isDeleting`
  subscribers only re-run when the state changes.
- **The state moves** are listed in one place, `transitions` in
  `src/component/shared.ts`. The component isn't on the state machines library
  because it's a Convex repo and that library is private.
- **Direct-delete guard, real `Triggers`, ESLint rule & agent instructions:**
  `cascade.wrapDB` (and `rules.wrapDB`) wraps `ctx.db` with a Proxy that throws
  `DirectDeleteError` on 1-arg and 2-arg `ctx.db.delete(...)` and on
  `ctx.db.table(name).delete(id)` against any table with active ON DELETE
  rules, while allowing leaf tables and `"noAction"` targets. Wrapping
  `triggers.wrapDB(cascade.wrapDB(ctx))` guards both app mutations AND deletes
  inside trigger handlers: `cascade.step` uses a per-guard single-use
  authorization token (consumed before triggers drain), so triggers still run
  and remain guarded even during a cascade step. The step authorizes the
  guards named on the `ctx` that `cascade.wrapDB` returned, plus the ones a
  wrapper hid by passing on only `{ db }` (row-level security): before each
  delete it makes one synchronous `db.normalizeId` call that every guard
  beneath answers, so no shared state outlives the call and one mutation can't
  authorize another's delete. A wrapper that passes on only `db` and doesn't
  forward `normalizeId` hides its guard; when that guard refuses the step's
  delete, the step throws a configuration error that says so. A delete that
  names no table (`ctx.db.delete(undefined, id)`, `ctx.db.table(undefined)`)
  is judged by the table its id belongs to, as Convex itself resolves it.
  `DirectDeleteError` is a `ConvexError`, so `isDirectDeleteError` still
  recognizes it after `ctx.runMutation` and on the client. `ConvexError` data
  is sent to clients in production, past the redaction every other server
  error gets, and a direct delete is a programming bug, so the data is one
  opaque tag (`{ kind: "@convex-dev/cascade-delete:directDelete" }`) with no
  table, field or action names. Those are in the message, which Convex logs
  and redacts for production clients, and in `table` and `relations` on the
  instance in the function that threw it; after `ctx.runMutation` only the tag
  is left. `isDirectDeleteError` checks the tag and nothing else, never writes
  to the error and never throws. When a guard the step couldn't reach refuses
  the row the step was deleting, the step reports the hidden guard; a refusal
  of any other row (a trigger that wrapped its own `ctx` and deleted a sibling)
  stays a `DirectDeleteError`. The guarded `db` is a `Proxy` over the one it
  wraps, and it answers for the property descriptors of what it overrides
  (`delete`, `normalizeId`, `table`) and nothing else, so a spread,
  `Object.assign` or descriptor copy of it is as guarded as it is and keeps
  every other property as the wrapped `db` holds it. The one thing a `Proxy`
  can't do is stand in for a property that isn't configurable (a getter
  defined without `configurable: true`, or a frozen method): a copy would get
  the wrapped `db`'s own, and the unguarded `delete` with it. So
  `cascade.wrapDB` refuses such a `db`, and `db.table(name)` such a table
  writer, with an error that names the property and the fix. The refusal is at
  the wrap, not in the descriptor: a `Proxy` stacked on the guard reads that
  descriptor on every `db.delete`, so an error there would break ordinary
  calls too. The
  guard is a safety net against mistakes, not a security boundary (see Risk 3).
  `example/convex/` now uses real `convex-helpers` `Triggers` (`triggers.ts` →
  `cascade.ts` → `functions.ts`, acyclic). `@convex-dev/cascade-delete/eslint` ships a
  `no-direct-delete` rule that auto-discovers protected tables from `schema.ts`
  and every `defineCascade(...)` call in the functions directory. It reads both
  with the TypeScript parser (`src/eslint/analyze.ts`), never with regexes, and
  finds the files in `src/eslint/discover.ts`. Names are resolved by scope, an
  object that is written to or handed to unknown code is not read as final, and
  imports are followed into packages through `exports` (so Convex Auth's
  `authTables` is read). The rule fails closed: a
  database delete it can't verify is reported, whether because the rules
  couldn't be found or read (a wrong option path is an error, never "no
  rules") or because nothing narrows the delete to specific tables (an
  `any`-typed id, a generic table name, or the one-argument form without typed
  linting). Only a discovery that read everything and found no protected table
  is quiet. `llms.txt` ships copy-paste agent instructions in the npm package.

- **React hooks (`@convex-dev/cascade-delete/react`):** `useCascadeProgress`,
  `useCascadeDelete`, and `useCascadeJobs` wrap Convex's `useQuery` /
  `useMutation` with `"use client"`, unifying inline small deletes (`done` /
  `restricted`) with live background job tracking, `retry`, and `cancel`.

- **File-system demo app (`example/`):** Dark-mode Vite + React playground
  (`example/src/App.tsx`, `example/convex/fs.ts`) with expandable nested
  `fsFolders → fsFiles → fsLocks` tables, `+100` / `+1,000` / `+5,000` /
  `+Locked Tree` seeding, instant root-first deletion, live right-hand Deletion
  Queue (`useCascadeJobs`) with `Unlock & Retry` / `Cancel`, and live
  `Triggers` `rowCounts`.

- **Hosted cloud scale test (100,051 docs + `Triggers`, 8 Dec 2026):** Deleted
  1 root folder + 50 subfolders + 100,000 files on hosted Convex cloud
  (`mikec:cascade-playground`) in 392 steps (8m 24s, ~255 docs/step, zero
  failures) with `convex-helpers` `Triggers` `rowCounts` ending at
  `{ folders: 0, files: 0, locks: 0 }`.
- **Docs site (`site/`):** Dark-mode Vite + MDX + Shiki docs site, deployed to
  Cloudflare Workers (`convex-cascade-delete-docs`).
- **Cascade engine oracle (`src/client/walk.oracle.ts`):** 5-law `@tanstack/oracles`
  suite with `@tanstack/eslint-plugin-oracles` wired into `eslint.config.js`
  (69/69 tests, 170/170 mutants killed, 0 gaps). Proved and fixed 4 bugs
  (sibling post-order orphaning, unbounded frame pushes, non-leaf `deleteRange`
  mid-batch orphaning, and stale `error` on recovered `done` jobs) and removed
  2 redundant/dead guards.

Not done yet:

- before publishing to npm: drop `"private": true`, remove the "not published"
  line in `README.md`, flip `convex/cascade-delete` public, and optionally run
  a held-out eval (new table names, self-referencing ids, nested `restrict`, a
  30+ table schema, a trigger that pushes a batch over the write limit).
