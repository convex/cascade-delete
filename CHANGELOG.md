# @convex-dev/cascade-delete

## 0.1.0

Initial release of `@convex-dev/cascade-delete`.

- **Exhaustive `defineCascade` rules**: Declare `"cascade"`, `"setNull"`, `"restrict"`, or `"noAction"` for every `v.id(...)` reference in your Convex schema, checked at TypeScript compile time and module load (including union tables, nested IDs, and missing-index hints; IDs beside `v.any()` are checked at module load only).
- **Hybrid atomic and background deletes**: Small trees finish atomically in the caller's mutation; large trees delete the root immediately and continue bottom-up in adaptive Workpool-backed batches with live progress, retry, and cancel.
- **Batched TTL sweeps (`deleteRange`)**: Sweep index ranges with full `ON DELETE` rules applied and deduplicated per table, index, and `q.eq(...)` prefix.
- **Bypass protection**: Runtime `cascade.wrapDB` guard (throwing `DirectDeleteError`, composable with `convex-helpers` `Triggers`) plus a fail-closed ESLint plugin (`@convex-dev/cascade-delete/eslint`).
- **React hooks, testing helpers, and agent docs**: `useCascadeDelete`, `useCascadeProgress`, and `useCascadeJobs` from `@convex-dev/cascade-delete/react`, `convex-test` registration from `@convex-dev/cascade-delete/test`, and copy-paste agent instructions in `@convex-dev/cascade-delete/llms.txt`.
