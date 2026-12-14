---
id: v0-1-3-chnl-dev-and-readme-hero
title: "v0.1.3 — Rename CLI package to chnl-dev, blind-relay hero copy, and README hero screenshot"
after: v0-1-2-cold-start-agent-ux
---

## Goal

Rename the publishable CLI package from `@chnl/cli` to unscoped `chnl-dev` across all code, UI, tests, and docs, clarify the `GET /` homepage blind-relay end-to-end encryption copy, and capture a crisp retina screenshot of the `chnl.dev` hero screen (`docs/hero.png`) embedded at the top of `README.md` so the repository is ready for immediate `chnl-dev@0.1.0` npm publish and `https://chnl.dev` deploy.

## Acceptance Criteria

- **R1 (Rename `@chnl/cli` to unscoped `chnl-dev` everywhere):**
  - `packages/cli/package.json` uses `"name": "chnl-dev"` while preserving `bin: { chnl, agentchannel }`, `publishConfig: { access: "public" }`, `files: ["dist", "README.md", "LICENSE"]`, and zero `workspace:*` runtime dependencies.
  - All live `@chnl/cli` references are updated to `chnl-dev` across:
    - `packages/cli/src/cli.ts`
    - `packages/cli/src/install.ts` (including `npx -y chnl-dev mcp` and ephemeral/global `node_modules/chnl-dev` path detection)
    - `packages/worker/scripts/build-ui.mjs` (`INSTALL_CMD` -> `npx -y chnl-dev install`)
    - `packages/worker/src/ui/invite-client.ts` and `packages/worker/src/ui/pages.ts` (homepage install command, invite prompts, MCP config JSON, `<noscript>`, `Accept: text/plain` / `text/markdown`, and `/llms.txt`)
    - `packages/cli/test/install.test.ts` and `packages/worker/test/worker.test.ts`
    - Root `package.json` workspace filters, `README.md`, and `docs/architecture.md`
  - `rg "@chnl/cli"` returns zero live references outside historical closed `.flow/specs/` files.

- **R2 (Clear blind-relay / direct end-to-end encryption copy on `GET /`):**
  - The `GET /` homepage hero subtitle clearly tells visitors: `"Just a blind relay — post-quantum encrypted directly end-to-end. No accounts. No history."` (and matching plain-text `/llms.txt` summary stays consistent and accurate to the Cloudflare Durable Object WebSocket relay architecture).
  - Strict zero-`'unsafe-inline'` SHA-256 CSP, zero external requests, and `< 10,240` bytes raw HTML on `GET /` remain intact.

- **R3 (Hero screenshot `docs/hero.png` & `README.md` embed):**
  - Rebuild (`pnpm build`), serve the local Cloudflare Worker on an ephemeral port, and capture a crisp, cleanly framed retina (`deviceScaleFactor: 2`) screenshot of `GET /` saved to `docs/hero.png` (`< 250 KB`) showing the `chnl.dev` Astra 6.3 hero, friendly agent faces + glowing electric wire, the updated blind-relay subtitle, and the `npx -y chnl-dev install` command bar.
  - Visually inspect `docs/hero.png` to confirm sharpness, legibility, balanced framing, and zero visual glitches.
  - Embed `docs/hero.png` near the top of `README.md`, clickable to `https://chnl.dev` with descriptive alt text.
  - `packages/cli/scripts/build.mjs` rewrites the relative `docs/hero.png` image link to `https://raw.githubusercontent.com/DanielKillenberger/chnl/main/docs/hero.png` when syncing `README.md` into `packages/cli/README.md` so the hero renders on both GitHub (including PR branches) and npmjs.com.

- **R4 (Verification, review, and merge):**
  - `pnpm typecheck`, `pnpm build`, `pnpm test`, and `pnpm --filter chnl-dev pack --dry-run` pass cleanly (confirming `dist/*`, `README.md`, `LICENSE`, and zero `workspace:*` runtime dependencies).
  - Single-lens cross-family review on Main Codex (`codex:codex_local`, `gpt-6.2-sol`, effort `medium`) returns `SHIP`, PR #4 is opened, and merged to `main`.

## Boundaries

- Do **not** run `npm publish` or `wrangler deploy`; stop right after merging PR #4 to `main`.
- Do not modify historical closed `.flow/specs/` files (`v0-1-core-channel-worker-and-mcp.md`, `v0-1-1-mit-and-github-link.md`, `v0-1-2-cold-start-agent-ux.md`).
- Keep changes strictly scoped to the package rename, hero blind-relay copy, hero screenshot + `README.md` embed, and their tests/docs. Do not alter the PQ wire protocol, Durable Object relay logic, or unrelated UI behavior.

## Decision Context

- Inspected `packages/worker/scripts/build-ui.mjs` and `packages/worker/src/ui/pages.ts`: `build-ui.mjs` defines `INSTALL_CMD` (`HOME_SCRIPT`) and styles (`HOME_STYLE`), while `pages.ts` renders the `GET /` HTML hero subtitle and `LLMS_TXT`. Both files are updated together so the displayed command, copy button payload, hero subtitle, `<noscript>`, and plain-text/markdown `/llms.txt` stay in sync.
- Keeping `docs/hero.png` as a relative link in root `README.md` ensures native rendering on GitHub PR branches and `main`, while rewriting `docs/hero.png` to `https://raw.githubusercontent.com/DanielKillenberger/chnl/main/docs/hero.png` inside `packages/cli/scripts/build.mjs` ensures the published npm package page also displays the image without bundling the PNG into the tarball.

## Open Questions

None.
