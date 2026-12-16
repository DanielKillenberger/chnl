---
id: claude-code-plugin-icon
title: Claude Plugin Directory icon
after: claude-code-plugin-manifest
---

## Goal

The chnl plugin ships the operator-approved Plugin Directory icon, so `claude plugin validate --strict --profile directory .` passes with no warning and the listing gets the chnl.dev mark on first submission. The Plugin Directory takes the icon only once, at first save or submit, so the file must be the approved one before submission. Evidence: [`.flow/evidence/claude-code-plugin-icon/`](../evidence/claude-code-plugin-icon/README.md).

## Acceptance Criteria

- **R1:** `.claude-plugin/icon.png` is byte-identical to the operator-approved Option A (1024×1024 PNG, full-bleed blue gradient `#38a8ff` → `#0063d9`, centred white chain-link and sparkle at 84% scale; sha256 `60998f2c5b6b652cdb8398e733496bfe1845fead7fa6ac56c6f45c85057dc761`).
- **R2:** `claude plugin validate --strict --profile directory .` reports `✔ These checks found nothing to report` and `✔ Validation passed` (before this change it failed on `ICON_MISSING`).
- **R3:** `scripts/check-plugin-manifests.mjs` (run by `pnpm test`) fails unless `.claude-plugin/icon.png` exists, is under 2 MiB, starts with the PNG signature and a complete `IHDR` chunk (length 13, at least 33 bytes in the file), and is square with a side of 512–2048 px.
- **R4:** `.claude-plugin/plugin.json` gains no `icon` key (the validator finds `.claude-plugin/icon.png` by path, and the SchemaStore manifest schema stays free of unknown keys); version stays `1.0.0`; `packages/**` and `crates/**` are unchanged.

## Boundaries

- No README or chnl.dev page change: the icon is listing artwork for the Plugin Directory, not a product capability, and no page describes the plugin listing's look.
- No Plugin Directory submission (owner step).
- No threat model: the change adds a static image and a local assertion, and touches no runtime, wire field, guard, approval or trust boundary.

## Decision Context

- **Path detection over an `icon` key:** the validator looks for `.claude-plugin/icon.png` itself (its `ICON_MISSING` text names that path first), so adding `icon` to `plugin.json` would only add a key the SchemaStore schema does not declare.
- **Header check, no image library:** the PNG signature plus the `IHDR` width and height at bytes 16–23 cover every limit the validator states (square, 512–2048 px, under 2 MB) without a new dependency.
