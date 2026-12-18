# Publishing Cascade Delete

## First release (0.1.0)

Use Node 24.22.1 with npm 11.19.1 or a newer npm with
[`--allow-stage-publish`](https://docs.npmjs.com/cli/v11/commands/npm-trust/).

The original `v0.1.0` tag points to `f911b7e`, before the [release fixes](https://github.com/convex/cascade-delete/pull/7).
Its [failed run](https://github.com/convex/cascade-delete/actions/runs/49202492774)
cannot pick up later changes on a rerun. Keep the version at 0.1.0 only if
the package is still unpublished and no staged package is waiting for approval.

1. Merge the release preparation on top of the fixes. Wait for CI on that
   exact commit. Check **Staged Packages** in the npm account menu or run
   `npm stage list @convex-dev/cascade-delete` while signed in. Stop if a
   version is already staged or published. Check the whole package on the
   public registry, including prereleases.
2. With release approval, move the unpublished tag once using an explicit
   lease. Use the reviewed merge commit as `REV`. If the lease fails, stop
   and inspect the remote tag.

   ```sh
   (
     set -eu
     : "${REV:?Set REV to the full reviewed merge commit SHA}"
     git fetch origin main
     test "$(git rev-parse --verify "$REV^{commit}")" = "$REV"
     git merge-base --is-ancestor "$REV" origin/main
     test "$(curl -sS -o /dev/null -w '%{http_code}' 'https://registry.npmjs.org/@convex-dev%2fcascade-delete')" = 404
     git push --force-with-lease=refs/tags/v0.1.0:f911b7ef5c8fdb97f603798a00eab6eb6e82b765 \
       origin "${REV}:refs/tags/v0.1.0"
   )
   ```

3. Verify the [Release run](https://github.com/convex/cascade-delete/actions/workflows/release.yml)
   has the expected commit. If GitHub didn't start it, run
   `gh workflow run release.yml -R convex/cascade-delete --ref v0.1.0`. The first release only builds,
   checks and packs. The npm staging job is deliberately skipped.
4. Download the tested artifact in an empty directory. Set `RUN` to the
   successful Release run ID and `SHA256` to the digest in its summary.
   Set `NPM_USER` to your npm org member username. Confirm there is still
   no staged release before publishing with 2FA.

   ```sh
   (
     set -eu
     : "${RUN:?Release run ID}" "${REV:?reviewed commit}" "${SHA256:?tarball digest}"
     repo=convex/cascade-delete
     test "$(gh run view "$RUN" -R "$repo" --json headSha --jq .headSha)" = "$REV"
     test "$(gh run view "$RUN" -R "$repo" --json conclusion --jq .conclusion)" = success
     dir=$(mktemp -d)
     gh run download "$RUN" -R "$repo" -n "npm-release-$REV" -D "$dir"
     cd "$dir"
     file=convex-dev-cascade-delete-0.1.0.tgz
     if command -v sha256sum >/dev/null; then
       printf '%s  %s\n' "$SHA256" "$file" | sha256sum -c -
     else
       printf '%s  %s\n' "$SHA256" "$file" | shasum -a 256 -c -
     fi
     tar -xOf "$file" package/package.json | jq -e '.name == "@convex-dev/cascade-delete" and .version == "0.1.0"'
     registry=https://registry.npmjs.org/
     scope=$(npm config get @convex-dev:registry)
     test "$scope" = undefined || test "$scope" = "$registry"
     test "$(npm config get registry)" = "$registry"
     : "${NPM_USER:?npm username}"
     npm whoami || npm login
     test "$(npm whoami)" = "$NPM_USER"
     test "$(gh api "repos/$repo/git/ref/tags/v0.1.0" --jq .object.sha)" = "$REV"
     test "$(curl -sS -o /dev/null -w '%{http_code}' "${registry}@convex-dev%2fcascade-delete")" = 404
     npm publish "./$file" --ignore-scripts --access public --tag latest --registry="$registry"
     npm view @convex-dev/cascade-delete@0.1.0 version dist.integrity
   )
   ```

5. Once the package exists, register **staging only** and verify the
   repository, workflow and permissions. Leave the environment unset.
   Complete npm's 2FA prompt. If a configuration already exists, inspect
   it before changing anything.

   ```sh
   npm trust github @convex-dev/cascade-delete --repo convex/cascade-delete --file release.yml --allow-stage-publish
   npm trust list @convex-dev/cascade-delete
   ```

## Subsequent releases

Changesets prepares a version PR. GitHub Actions needs permission to open PRs.
Require the `Build, lint, unused-exports, tests & oracles` check on main.
Approve workflow runs on bot PRs when GitHub requests it.

When a version PR merges, the version workflow tags the commit that set the
new version and starts [Release](.github/workflows/release.yml). The shared
stage action requests [npm provenance](https://docs.npmjs.com/trusted-publishers/#automatic-provenance-generation),
which needs a public source repository. Confirm visibility before the first
automated stage. Publishing a public tarball manually does not change GitHub
visibility. A maintainer checks the staged package and approves it with 2FA.

For a manual release, create a new `v<version>` tag at the reviewed commit.
The version must match `package.json`. Stable releases must be on `main`.
For prereleases the first identifier selects the npm channel, such as
`alpha` for `v0.2.0-alpha.1`.

## Recovery

- If the tag exists but no workflow started, run
  `gh workflow run release.yml -R convex/cascade-delete --ref v0.1.1`
  with the actual tag name.
- If the run failed before staging, `gh run rerun <run-id> --failed` retries
  the same commit. For another commit, check the published and staged versions
  first. Verify the old tag with `git ls-remote origin refs/tags/v0.1.1`.
  Follow the explicit lease pattern above using the inspected SHA and the
  correct tag name. Never move a published tag.
- To reject a staged package and free its version, run
  `npm stage reject <stage-id>`. A published version always needs a new version number.
