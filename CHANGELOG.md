# @convex-dev/cascade-delete

## 0.1.0

First release. Requires Convex `^1.49.0` to satisfy the peer dependencies of Workpool and `convex-helpers`.

- Declare `cascade`, `setNull`, `restrict` or `noAction` for each table reference with `defineCascade`. TypeScript and startup checks catch missing rules. References alongside `v.any()` are checked at startup only.
- Small deletes finish in the calling mutation. Larger deletes remove the root first and continue in Workpool batches. The walker rechecks children added by triggers while it clears a parent, including children added by the parent's own delete trigger.
- Use `deleteRange` for expiry sweeps. Overlapping ranges with the same table, index and equality prefix share a job. The cron example retries failed sweeps on the next tick.
- Register the step with an internal mutation. Check permissions in the caller and keep read filters off the step so it can find every child. The docs show how to keep triggers and the direct-delete guard active together.
- Catch accidental direct deletes with `cascade.wrapDB` and the ESLint plugin, including references declared with `.optional()`.
- Track progress and retry or cancel jobs with the React hooks. The package also includes `convex-test` helpers and setup instructions in `llms.txt`.
