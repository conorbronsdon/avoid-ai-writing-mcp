# Releasing

Releases publish automatically from `main` through
[`.github/workflows/publish.yml`](.github/workflows/publish.yml), using npm
Trusted Publishing (OIDC). There is no npm token for this package, and nobody
publishes by hand. The npm trusted publisher matches this repository and the
workflow filename, not the branch: until it also names a GitHub environment
restricted to `main`, anyone who can push a branch here can publish from it.

npm package versions are immutable, so complete the preflight before merging a
version bump.

## Detector updates

Dependabot checks npm every day for a newer `avoid-ai-writing-detector` and
opens one pull request that moves the exact pin to the newest version in
`package.json` and `package-lock.json`. Two detector releases between checks
arrive as one bump to the later one (configured in
[`.github/dependabot.yml`](.github/dependabot.yml)). The Test workflow runs on it.
The tests assert exact scores and findings, so a detector rule change can turn
them red. Then the expected values need a look, not just an update.

Merging that pull request publishes nothing: the package version is unchanged.
If that version is on npm, the Publish workflow skips publishing (it only
creates the GitHub release if that is missing). If it is not, because an earlier
release run failed, the check fails instead of publishing it with the new
detector (see **check** below). To ship the new
detector, open a release pull request as below. Several detector bumps can go
out in one release.

Version updates are on for the detector only. Every other dependency gets
security updates only, and `test/dependency-pin.test.js` fails when a new direct
dependency is missing from the Dependabot ignore list. If no pull request appears
within a day of a detector release, first merge or close any older detector
bump still open (it holds the one version-update slot), then open **Insights >
Dependency graph > Dependabot > Recent update jobs** to read the logs, or select
**Check for updates** there. Dependabot pauses all its updates, security updates included,
when one of its pull requests has been open for 90 days and nobody has merged or
closed a Dependabot pull request, edited `dependabot.yml`, run a manual check, or
used an `@dependabot` command in that time. Merging or closing each bump avoids
that.

## Preflight (in the release pull request)

1. Set the new version in `package.json`, `package-lock.json` and both
   `version` fields of `server.json` (`test/server-json.test.js` fails if they
   differ).
2. Add the same version and the release date to `CHANGELOG.md`, covering
   everything that ships since the previous release.
3. Confirm that the version is not already published. A not-found response is
   expected for a new version:

   ```bash
   npm view avoid-ai-writing-mcp@X.Y.Z version
   ```

4. Install and verify the exact locked dependency tree and package contents:

   ```bash
   npm ci
   npm test
   npm audit --omit=dev
   npm pack --dry-run
   ```

   The dry-run file list should contain only the runtime source and the intended
   documentation and license files.
   `server.json` is not in it on purpose: `mcp-publisher` reads it from the
   checkout, and the registry checks ownership through `mcpName` in the
   published `package.json`.

## What merging does

Merging a change to `package.json` on `main` runs the Publish workflow. Its jobs
run only on `main`:

1. **check** fails if `package.json` and `package-lock.json` disagree on the
   version. It then asks npm whether this exact version is published. Only npm's
   `E404` counts as unpublished; any other error fails the run instead of guessing.
   A push publishes only a version it changed: if the version is unpublished but
   the push left it as it was (for example a detector bump merged after a failed
   release run), the run fails rather than publish different contents under that
   version. Check what `main` holds, then publish it with a dispatch, which
   publishes the current tip of `main`. To publish the commit that bumped the
   version instead, re-run that push's failed run.
2. **verify** (only for an unpublished version) runs `npm ci`, `npm test` and a
   runtime dependency audit. It has no write permission and no OIDC token.
3. **publish** runs `npm publish --provenance --access public` without installing
   anything, then waits (up to about five minutes) for npm to serve the version.
   It is the only job that can mint the npm OIDC token.
4. **release** creates the GitHub release and tag `vX.Y.Z` if they are missing,
   at exactly the commit npm recorded as published (`gitHead`). It stops instead
   of guessing when npm errors or that commit is not on `main`, and it refuses a
   stray `vX.Y.Z` tag that points anywhere else.

The `publish` concurrency group queues every pending run (`queue: max`) and
runs them in order, so a version bump merged while another run is going still
publishes. After several quick version bumps, check that each version published.

## MCP Registry

`server.json` describes this package for the
[MCP Registry](https://registry.modelcontextprotocol.io). The registry stores
metadata only and checks that the npm package's `mcpName` equals the
`server.json` name, so publish to npm first, then to the registry from a clean
checkout of the released commit:

```bash
npm view avoid-ai-writing-mcp@X.Y.Z mcpName   # must print io.github.conorbronsdon/avoid-ai-writing-mcp
mcp-publisher login github   # device flow; personal io.github.conorbronsdon/* namespace
mcp-publisher publish
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.conorbronsdon/avoid-ai-writing-mcp"
```

If `npm view` prints nothing, that version was published without `mcpName`
(0.3.0 and earlier) and the registry will refuse it; list the next release
instead.

Install `mcp-publisher` with `brew install mcp-publisher` or from the
[registry releases](https://github.com/modelcontextprotocol/registry/releases).
Registry publishing is manual; the Publish workflow does not do it.

## Verify

```bash
npm view avoid-ai-writing-mcp@X.Y.Z version dist.integrity
npm audit signatures            # in a project that installs it: provenance
gh release view vX.Y.Z
```

## When a run fails part-way

npm sometimes takes longer than the wait step allows to serve a version it
accepted. Do not bump the version and do not publish by hand. Once
`npm view avoid-ai-writing-mcp@X.Y.Z version` answers, re-run the workflow on
`main`:

```bash
gh workflow run publish.yml --ref main
```

`npm publish` and the GitHub release each check their own target first, so a
dispatch or "Re-run failed jobs" skips what already exists and finishes the rest.
Never reuse or move a release tag after publication.
