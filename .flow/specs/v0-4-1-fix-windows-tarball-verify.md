---
id: v0-4-1-fix-windows-tarball-verify
title: "v0.4.1 — Fix Windows GNU tar path handling in publish-npm.yml"
after: v0-4-0-p2p-quic-and-modes
---

## Goal

Fix the `Build & Pack chnl-dev-win32-x64` failure in `.github/workflows/publish-npm.yml` (observed on run `49427127714`) where Git Bash's GNU `tar` on `windows-latest` interpreted the absolute Windows path `D:\a\...` as a remote host (`tar (child): Cannot connect to D: resolve failed`), and prevent an isolated OS matrix failure from cancelling the other platform builds.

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
  - The exact Node `tar` verification snippets from `build_p2p_bins` and `build_cli` succeed locally against real packed `.tgz` tarballs.

## Boundaries

- Only touch `.github/workflows/publish-npm.yml` and `.flow/specs/v0-4-1-fix-windows-tarball-verify.md`.
- Do **not** bump `packages/cli/package.json` or platform package versions.
- Do **not** trigger `npm publish` or merge the PR.

## Decision Context

- **Relative `tarballName` + `cwd` over `--force-local`:** On `windows-latest` under `shell: bash`, GNU `tar` treats a Windows drive-letter path (`D:\...`) as `host:path` and fails with `Cannot connect to D: resolve failed`. Passing `--force-local` fixes GNU `tar` but fails on macOS BSD `tar` (`macos-15` / `macos-15-intel`). Running `execFileSync("tar", ..., { cwd: outDir, encoding: "utf8" })` with the relative `tarballName` works identically on Linux GNU `tar`, macOS BSD `tar`, and Windows Git Bash GNU `tar`.
- **Preserving `tarballPath` / `tarball`:** The full joined path (`join(outDir, tarballName)`) is still used for `readFileSync(...)` when computing the SHA-256 digest in Node.js, which handles Windows drive paths natively.

## Open Questions

None.
