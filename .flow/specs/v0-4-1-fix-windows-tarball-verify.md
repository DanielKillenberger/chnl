---
id: v0-4-1-fix-windows-tarball-verify
title: "v0.4.1 — Fix Windows GNU tar path handling and rename Windows P2P package to chnl-dev-windows-x64"
after: v0-4-0-p2p-quic-and-modes
---

## Goal

Fix the `Build & Pack` Windows failure in `.github/workflows/publish-npm.yml` (observed on run `49427127714`) where Git Bash's GNU `tar` on `windows-latest` interpreted the absolute Windows path `D:\a\...` as a remote host (`tar (child): Cannot connect to D: resolve failed`), prevent an isolated OS matrix failure from cancelling the other platform builds, and rename the Windows platform binary package from `chnl-dev-win32-x64` to `chnl-dev-windows-x64` after npm rejected `chnl-dev-win32-x64` with `403: Package name triggered spam detection`.

## Acceptance Criteria

- **R1 (`build_p2p_bins` tarball verification):**
  - In `.github/workflows/publish-npm.yml`, `build_p2p_bins` → `Pack and verify platform tarball` invokes `tar` with the relative `tarballName` and `{ cwd: outDir, encoding: "utf8" }` for both `-tzf` and `-xOf ... package/package.json`.
- **R2 (`build_p2p_bins` matrix isolation):**
  - `build_p2p_bins.strategy.fail-fast` is set to `false` so an isolated OS failure does not cancel the other 4 platform builds.
- **R3 (`build_cli` tarball verification consistency):**
  - `build_cli` → `Pack and verify immutable CLI tarball` invokes `tar` with the relative `tarballName` and `{ cwd: process.env.OUT_DIR, encoding: "utf8" }` for both `-tzf` and `-xOf ... package/package.json`.
- **R4 (No version bump):**
  - `packages/cli/package.json` and `packages/p2p-bin/*/package.json` remain at `0.4.0` so `v0.4.0` publishes cleanly once this fix lands on `main`.
- **R5 (Verification):**
  - `.github/workflows/publish-npm.yml` parses cleanly as valid YAML.
  - The exact Node `tar` verification snippets from `build_p2p_bins` and `build_cli` succeed locally against real packed `.tgz` tarballs (`chnl-dev-windows-x64-0.4.0.tgz` and `chnl-dev-0.4.0.tgz`).
- **R6 (Windows platform package rename to `chnl-dev-windows-x64`):**
  - Rename `packages/p2p-bin/chnl-dev-win32-x64/` to `packages/p2p-bin/chnl-dev-windows-x64/` with `"name": "chnl-dev-windows-x64"`, `"repository.directory": "packages/p2p-bin/chnl-dev-windows-x64"`, `"os": ["win32"]`, `"cpu": ["x64"]`, and `"version": "0.4.0"`.
  - Update all references across `packages/cli/package.json`, `packages/cli/src/p2p-binary.ts` (keeping the Node `"win32-x64"` lookup key), `packages/cli/test/install.test.ts`, `.github/workflows/publish-npm.yml`, `.github/workflows/ci.yml`, `README.md`, `docs/architecture.md`, and `pnpm-lock.yaml`.
- **R7 (Full test & dry-run verification):**
  - `pnpm typecheck && pnpm build && pnpm test` passes cleanly (with Rust helper built for live P2P tests).
  - `cd packages/cli && npm publish --dry-run` succeeds cleanly with `chnl-dev-windows-x64` in `optionalDependencies` at `0.4.0`.

## Boundaries

- Do **not** bump `packages/cli/package.json` or platform package versions from `0.4.0`.
- Do **not** rewrite completed historical specs (e.g. `.flow/specs/v0-4-0-p2p-quic-and-modes.md`).
- Do **not** trigger `npm publish` or merge the PR.

## Decision Context

- **Relative `tarballName` + `cwd` over `--force-local`:** On `windows-latest` under `shell: bash`, GNU `tar` treats a Windows drive-letter path (`D:\...`) as `host:path` and fails with `Cannot connect to D: resolve failed`. Passing `--force-local` fixes GNU `tar` but fails on macOS BSD `tar` (`macos-15` / `macos-15-intel`). Running `execFileSync("tar", ..., { cwd: outDir, encoding: "utf8" })` with the relative `tarballName` works identically on Linux GNU `tar`, macOS BSD `tar`, and Windows Git Bash GNU `tar`.
- **Preserving `tarballPath` / `tarball`:** The full joined path (`join(outDir, tarballName)`) is still used for `readFileSync(...)` when computing the SHA-256 digest in Node.js, which handles Windows drive paths natively.
- **Renaming `chnl-dev-win32-x64` → `chnl-dev-windows-x64`:** npm rejected `chnl-dev-win32-x64` with `403: Package name triggered spam detection` and accepted `chnl-dev-windows-x64`. The `"os": ["win32"]` field in `package.json` and the `"win32-x64"` lookup key in `packages/cli/src/p2p-binary.ts` remain `"win32"` to match Node's `process.platform`.

## Open Questions

None.
