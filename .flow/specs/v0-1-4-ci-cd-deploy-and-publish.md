---
id: v0-1-4-ci-cd-deploy-and-publish
title: "v0.1.4 — Automated CI, Cloudflare Worker deploy, and npm CLI publish"
after: v0-1-2-cold-start-agent-ux
---

## Goal

Add GitHub Actions CI and automated release pipelines for `DanielKillenberger/chnl` (public MIT repository) so every pull request and push to `main` is verified (`typecheck`, `build`, `test`, CLI tarball pack), Cloudflare Worker changes automatically deploy to `chnl.dev`, and CLI changes automatically publish to npm when the package version has not yet been published.

## Acceptance Criteria

- **R1 (Continuous Integration — `.github/workflows/ci.yml`):**
  - Triggers on `pull_request` and `push` to `main`.
  - Runs with minimal permissions (`contents: read`), `actions/checkout` with `persist-credentials: false`, zero repository secrets accessed, per-PR concurrency with `cancel-in-progress: true` on pull requests, and unique per-run groups on `push` to `main` so rapid consecutive pushes to `main` are never canceled or dropped.
  - Sets up pnpm 12 (supporting `pnpm-workspace.yaml` `allowBuilds` and `minimumReleaseAgeExclude` and satisfying `engines.pnpm >= 10.0.0`) and Node 22 (`engines.node >= 22.0.0`), installs dependencies with `pnpm install --frozen-lockfile`, and runs `pnpm typecheck`, `pnpm build`, and `pnpm test`.
  - Runs a CLI tarball pack check reading `name` and `version` dynamically from `packages/cli/package.json`, packing `packages/cli` into a temporary directory, verifying required published entries (`package/package.json`, `package/README.md`, `package/LICENSE`, `package/dist/bin.js`, `package/dist/index.js`, `package/dist/index.d.ts`), `publishConfig.access === "public"`, and zero `workspace:` runtime dependency specifiers (`dependencies`, `optionalDependencies`, `peerDependencies`).

- **R2 (Automatic Cloudflare Worker deploy — `.github/workflows/deploy-worker.yml`):**
  - Triggers only on `push` to `main` when Worker-relevant paths change (`packages/worker/**`, `packages/protocol/**`, `package.json`, `pnpm-lock.yaml`, `.github/workflows/deploy-worker.yml`) plus `workflow_dispatch`. Never triggers on `pull_request` or `pull_request_target`.
  - Uses `concurrency: { group: deploy-worker, cancel-in-progress: false }`, `permissions: { contents: read }`, and `actions/checkout` with `persist-credentials: false`.
  - Checks for `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` before building or deploying: if either is missing, skips cleanly with a `::warning::` annotation and `$GITHUB_STEP_SUMMARY` setup note on `push` (preventing immediate red-X noise before secrets are added), and fails loudly with `::error::` and exit code `1` on `workflow_dispatch`.
  - When secrets are present, installs with `--frozen-lockfile`, runs `pnpm typecheck`, builds `@agentchannel/protocol` and `@agentchannel/worker`, runs `@agentchannel/worker` tests, and deploys via `pnpm --filter @agentchannel/worker exec wrangler deploy`.

- **R3 (Automatic npm CLI publish — `.github/workflows/publish-npm.yml`):**
  - Triggers only on `push` to `main` when CLI-relevant paths change (`packages/cli/**`, `packages/protocol/**`, `package.json`, `pnpm-lock.yaml`, `.github/workflows/publish-npm.yml`) plus `workflow_dispatch`. Never triggers on `pull_request` or `pull_request_target`.
  - Uses `concurrency: { group: publish-npm, cancel-in-progress: false, queue: max }`, `permissions: { contents: read, id-token: write }`, and `actions/checkout` with `persist-credentials: false` so consecutive version bumps execute serially without dropping pending releases.
  - Reads `name` and `version` dynamically from `packages/cli/package.json` so the workflow works unchanged before and after the `@chnl/cli` → `chnl-dev` rename.
  - Queries the npm registry (`npm view "<name>@<version>" version --json`) and distinguishes HTTP 404 / `E404` (not yet published) from transient registry/network failures (which fail the job instead of falsely reporting unpublished). If `<name>@<version>` is already published, logs a clear skip message and exits `0`.
  - When `<name>@<version>` is not yet published, installs with `--frozen-lockfile`, builds `@agentchannel/protocol` and `packages/cli`, runs `pnpm typecheck` and `pnpm test`, verifies the packed CLI tarball has zero `workspace:` runtime dependencies, ensures `npm >= 11.5.1` (required for tokenless OIDC Trusted Publishing on Node 22), and publishes from `packages/cli` via `npm publish --access public --provenance` using OIDC Trusted Publishing with `NPM_TOKEN` fallback (when `NPM_TOKEN` is set, npm 11+ prefers an active Trusted Publisher via OIDC and falls back to `NPM_TOKEN` otherwise; when `NPM_TOKEN` is unset, only OIDC Trusted Publishing is attempted).
  - If `npm publish` fails without `NPM_TOKEN` configured, prints actionable `::error::` and `$GITHUB_STEP_SUMMARY` instructions covering both setup paths (npm Trusted Publisher for `DanielKillenberger/chnl` → `publish-npm.yml`, or `NPM_TOKEN` repository secret) and exits non-zero.

- **R4 (Public-repo GitHub Actions security & validation):**
  - All third-party GitHub Actions are pinned to immutable 40-character commit SHAs with version comments.
  - No untrusted `${{ github.event.* }}` interpolation inside `run:` scripts; dynamic values pass through `env:` or are read directly from files inside Node scripts.
  - All workflow YAML files parse cleanly and `pnpm typecheck && pnpm test` pass locally; `ci.yml` executes and passes live on the pull request before merge.

## Boundaries

- Only create or edit files under `.github/workflows/**` and `.flow/specs/v0-1-4-ci-cd-deploy-and-publish.md`. Do **not** modify `packages/**`, `README.md`, `package.json`, or `docs/**` (parallel PR #4 owns the `@chnl/cli` → `chnl-dev` rename and README updates).
- Do not configure GitHub repository secrets, run live `wrangler deploy`, or run live `npm publish` from this branch.

## Decision Context

- **pnpm 12 + `pnpm/action-setup@v6.1.1`:** `pnpm-workspace.yaml` uses `allowBuilds` (introduced in pnpm 11+) and `minimumReleaseAgeExclude` (pnpm 10.16+), and the repository lockfile is managed with pnpm 12.5.1. `package.json` omits a `packageManager` field, so workflows pass `version: 12` to `pnpm/action-setup` (`v6.1.1`+, which supports pnpm 12's native standalone binary) alongside `actions/setup-node` (`node-version: 22`, `cache: pnpm`).
- **Omitting `registry-url` and OIDC-first + `NPM_TOKEN` fallback in `publish-npm.yml`:** Setting `registry-url` on `actions/setup-node` writes `//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}` into `.npmrc`, which causes npm to fail when `NPM_TOKEN` is unset. Omitting `registry-url` and writing a temporary `chmod 600` `.npmrc` referencing `${NODE_AUTH_TOKEN}` only when `NPM_TOKEN` is non-empty aligns with npm 11's native OIDC-first precedence: npm exchanges the GitHub OIDC token whenever a Trusted Publisher is configured (even if `NPM_TOKEN` is also present) and falls back to `NPM_TOKEN` otherwise, while step logs and summaries report the actual auth mode accurately (`OIDC Trusted Publishing (with NPM_TOKEN fallback)` vs `OIDC Trusted Publishing`).
- **Ensuring `npm >= 11.5.1` before publish:** Node 22 bundles npm 10.9.x, whereas npm OIDC Trusted Publishing requires `npm >= 11.5.1`. Checking and upgrading to `npm@11` only when a new version is actually being published keeps no-op runs fast while making OIDC work on Node 22.
- **Publish failure exit code:** Unlike Cloudflare secrets (whose absence can be detected deterministically before deploying), npm OIDC Trusted Publishing is configured externally on npmjs.com, so `publish-npm.yml` always attempts `npm publish` when a version is unpublished and fails non-zero with clear remediation instructions if publish fails rather than masking a broken publish as green.
- **Tarball verification via `npm pack`:** Packing `packages/cli` into a temporary directory with `npm pack` exercises `prepack` and validates the exact tarball `npm publish` produces, using dynamic `packages/cli/package.json` lookups and globbing the single `.tgz` in the temp directory so scoped (`@chnl/cli`) and unscoped (`chnl-dev`) package names work identically.

## Open Questions

None.
