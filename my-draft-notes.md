# My own draft (written before reading Fable/Neon), 24 Nov 2026

- Relations from schema, one line each: "posts.authorId": "cascade" etc. Infer parent from v.id tableName, index = first index whose first field is the field. Throw at startup otherwise.
- App exports one step mutation built with its own (trigger-wrapped) builder; component stores jobs + frames (one row per pending frame, not one big doc).
- No cursors: always take first K of withIndex(field eq parentId); cascaded children are deleted, setNull ones patched out, so the range shrinks.
- Root-first (pre-order) vs root-last (post-order): leaning ROOT FIRST. The thing the user deleted vanishes at once; orphans get swept. Frames are ids of already-deleted parents; the children index still finds their rows.
- Restrict: checked with .first() before a node is deleted. Root: throws in the caller's tx, atomic. Deep: job -> blocked. Plus a STATIC check at startup: warn/throw when a table has a restrict child and is also reachable by a cascade path, so the ambiguity is chosen up front.
- Inline first: cascades.delete(ctx, table, id) does up to ~200 writes inline; if done, no job.
- TTL: deleteRange with bounds as data (index, eq prefix, lt). ttl config + one sweep mutation for a cron.
- Arrays of ids: can't index arrays, so out of v0.1 (use join tables).
- Budget per step: writes and reads counted, stop at ~1000 writes / 8000 reads.
- Progress: jobs table (status, root, per-table counts), status(jobId), pendingFor(table,id).
