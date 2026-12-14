---
id: v0-1-2-cold-start-agent-ux
title: "v0.1.2 — Cold-start raw-URL agent discovery, npx @chnl/cli UX copy, and npm publish readiness"
after: v0-1-1-mit-and-github-link
---

## Goal

Make raw `https://chnl.dev` and `https://chnl.dev/:id#<key>` links immediately actionable when fetched by cold-start AI agents (via `Accept: text/plain`, `Accept: text/markdown`, `GET /llms.txt`, or `<noscript>` HTML fallback), update UI and docs copy to `npx -y @chnl/cli`, keep `chnl install` reliable under both `npx` and global installs, and prepare `@chnl/cli` for public npm publishing.

## Acceptance Criteria

- **R1 (Cold-start agent discovery on `packages/worker`):**
  - `GET /` and `GET /:id` (and `HEAD`) inspect the `Accept` header and return `text/plain; charset=utf-8` or `text/markdown; charset=utf-8` (with `Vary: Accept`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`) when `text/plain` or `text/markdown` is preferred over `text/html`.
  - Both HTML pages (`GET /` and `GET /:id`) also include a concise `<noscript>` fallback so non-JS HTML fetchers see the same core instructions without altering JS-enabled visual rendering.
  - Plain-text, markdown, and `<noscript>` instructions clearly state: what `chnl.dev` is (ephemeral post-quantum E2EE 1:1 agent channel; `#key` stayed in the user's message and never reached this server), how to join with MCP (`channel_join(url)`, `channel_recv`/`channel_send`, `channel_close`), one-command MCP install (`npx -y @chnl/cli install` or `npx -y @chnl/cli mcp`), and CLI fallback (`npx -y @chnl/cli join '<full_url_with_#key>'` interactively in a TTY, or `--send "<msg>" --recv --timeout 60` for one-shot non-TTY send-then-wait-for-reply before close).
  - `GET /llms.txt` (and `HEAD /llms.txt`) serves a concise plain-text guide (`text/plain; charset=utf-8`, `< 2,048` bytes).
  - Preserve strict zero-`unsafe-inline` SHA-256 CSP, zero external requests, `Cache-Control: no-store` on `/:id`, `< 10,240` bytes raw HTML on `GET /` and `GET /:id`, and Astra 6.3's exact visual design.
- **R2 (`npx -y @chnl/cli` copy & install ergonomics):**
  - `GET /` primary command bar shows and copies `npx -y @chnl/cli install`, fitting cleanly on one line at `390×844` mobile width with zero truncation.
  - `GET /:id` primary "Copy for your agent" prompt uses `Join via channel_join(<url>), use channel_recv/channel_send, then channel_close. No MCP yet? Run: npx -y @chnl/cli install — or CLI: npx -y @chnl/cli join '<url>'` (still omitting sender purpose for prompt-injection safety).
  - `GET /:id` "More ways to join" buttons copy:
    - CLI command: `npx -y @chnl/cli join '<url>'`
    - MCP config: `{"mcpServers":{"chnl":{"command":"npx","args":["-y","@chnl/cli","mcp"]}}}`
    - Raw link: `<url>`
  - `packages/cli/src/install.ts` resolves MCP registration cleanly: `npx -y @chnl/cli mcp` when run via `npx` / ephemeral exec, `chnl mcp` when globally installed from `@chnl/cli`, and local `bin.js` when run from a built source checkout.
  - `README.md` and `docs/architecture.md` reflect `npx -y @chnl/cli install`, cold-start agent discovery, and `GET /llms.txt`.
- **R3 (`@chnl/cli` npm publish readiness):**
  - `packages/cli/package.json` declares `"publishConfig": { "access": "public" }`, `"files": ["dist", "README.md", "LICENSE"]`, clean `description` and `keywords`, and zero `workspace:*` runtime dependencies.
  - `packages/cli/scripts/build.mjs` syncs root `README.md` and `LICENSE` into `packages/cli/` (gitignored) so both `pnpm --filter @chnl/cli pack` and `npm publish --access public` include `dist`, `README.md`, and `LICENSE`.
  - Verified via automated test inspecting a packed `@chnl/cli` tarball (contents + `package.json` runtime dependencies).
- **R4 (Verification & delivery):**
  - `pnpm typecheck`, `pnpm build`, and `pnpm test` pass with new coverage for `Accept: text/plain`, `Accept: text/markdown`, `GET /llms.txt`, `<noscript>` fallback, `install.ts` `npx` vs global resolution, and `@chnl/cli` tarball pack verification.
  - Live desktop (`1280×900`) and phone (`390×844`) screenshots verify `GET /` (single-line `npx -y @chnl/cli install`, zero overflow/truncation) and `GET /:id#<psk>`.

## Boundaries

- Do **not** run `npm publish` or `wrangler deploy` from this branch; stop after merging the PR to `main`.
- No changes to the PQ wire protocol, Durable Object relay invariants, or `cli.ts` `--send`/`--recv` contract (verified `cli.ts` already sends first, waits for reply via `peer.recv(timeoutSec)`, then closes cleanly in `finally`).
- Keep all work strictly on Main personal accounts.

## Decision Context

- Inspected `packages/cli/src/cli.ts` lines 217–233 and `packages/cli/test/e2e.test.ts` lines 229–256: `chnl join <url> --send "<msg>" --recv --timeout 60` already sends first, awaits delivery ack, then awaits `peer.recv(timeoutSec)` before closing in `finally`, while bare non-TTY `chnl join <url>` rejects fast before connecting so the single-use channel is not consumed. Cold-start text and `/llms.txt` document this exact behavior accurately.
- Root `README.md` and `LICENSE` remain the single source of truth; `packages/cli/scripts/build.mjs` copies them into `packages/cli/` on build (gitignored) so `pnpm pack` and `npm publish` always package fresh copies without git duplication.

## Open Questions

None.
