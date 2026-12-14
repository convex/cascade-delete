# Developing guide

## Running locally

```sh
npm ci
npm run dev
```

## Testing

```sh
npm run build
npm run check
npm run test:e2e
```

The local Convex smoke test (`test:e2e`) runs after the fast checks and
verifies component codegen and typechecking against `example/convex`. Commit
generated files used by the tests and release workflow.

## Releases

Add a Changeset for each user-visible package change with `npx changeset`.

Once your PR is open, add its number in parentheses at the end of the first
paragraph of each changeset, for example `(#42)`.

Review the generated version PR and its changelog before merging. Approve its
GitHub Actions runs if GitHub requests approval, and wait for
`Build, lint, unused-exports, tests & oracles` to pass. Merging the version PR
tags its commit and stages the tested package on npm from that commit; a
maintainer reviews and approves it with 2FA. See
[PUBLISHING.md](PUBLISHING.md) for setup, releasing other commits and recovery.
