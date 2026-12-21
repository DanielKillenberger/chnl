---
id: indexnow
title: IndexNow verification endpoint and post-deploy auto-ping
---

## Goal

Enable automatic IndexNow re-indexing of `chnl.dev`'s public documentation pages (for Bing, DuckDuckGo, and Yandex) after every Worker deploy by serving a strict public verification key file from `packages/worker` and running a reusable, non-fatal post-deploy ping script that submits only canonical `sitemap.xml` URLs.

## Acceptance Criteria

- **R1 (Worker verification endpoint & config):** `packages/worker/src/index.ts` adds optional `INDEXNOW_KEY?: string` on `Env` and `packages/worker/wrangler.jsonc` sets `vars.INDEXNOW_KEY` to the deterministic 32-char lowercase hex public verification key `88201c715918e2830200c32fe89b7329`. `env.INDEXNOW_KEY` is strictly validated against `/^[a-f0-9]{32}$/`. When valid, `GET` and `HEAD` at `/${key}.txt` return `200 OK` with `content-type: text/plain; charset=utf-8`, `cache-control: public, max-age=86400`, `x-content-type-options: nosniff`, and body equal to the 32-hex key (empty body on `HEAD`). Missing or invalid `INDEXNOW_KEY` matches no route (falls through to `404` on `GET`/`HEAD`), non-`GET`/`HEAD` requests fall through to `405` `[inferred]`, `/<channelId>` invite routing has zero collision (`isValidChannelId` rejects `.txt`), and zero telemetry is emitted for `/${key}.txt`.
- **R2 (Canonical public URL single source of truth):** `packages/worker/src/ui/site-paths.json` defines the canonical public path list shared by `packages/worker/src/ui/seo-pages.ts` (`SITE_PAGES` / `renderSitemapXml()`) and `scripts/ping-indexnow.mjs`. Ephemeral invite URLs (`/<channelId>`) and secret-link URLs (`/s/<id>`) are never included.
- **R3 (Reusable ping script & npm script):** `scripts/ping-indexnow.mjs`, wired to root `package.json` as `"indexnow:ping"`, resolves `INDEXNOW_KEY` from `process.env.INDEXNOW_KEY` falling back to `vars.INDEXNOW_KEY` in `packages/worker/wrangler.jsonc`. When the key is absent (unset or empty), it logs a skip message and exits `0` with zero network calls. When a non-empty key fails `/^[a-f0-9]{32}$/`, it exits non-zero with zero network calls `[inferred]`. Otherwise it builds `{ host: "chnl.dev", key, keyLocation: "https://chnl.dev/<key>.txt", urlList }` matching `sitemap.xml`, prints the JSON payload without network calls under `--dry-run`, or POSTs it to `https://api.indexnow.org/indexnow` with a bounded `AbortSignal.timeout`.
- **R4 (Non-fatal post-deploy workflow step):** `.github/workflows/deploy-worker.yml` runs `node scripts/ping-indexnow.mjs` with `continue-on-error: true` after `wrangler deploy` succeeds so transient IndexNow errors or timeouts never fail a Worker deploy.
- **R5 (Tests & docs parity):** Worker tests cover `GET`/`HEAD` `/${key}.txt`, wrong/missing/malformed keys (traversal, uppercase, wrong length) returning `404`, zero interference with `/<channelId>` invite routing, and zero telemetry emitted. Unit tests for `scripts/ping-indexnow.mjs` verify `--dry-run` output matches `renderSitemapXml()` URLs exactly, payload shape, key resolution and clean degradation when absent, and HTTP error/timeout handling. `README.md` briefly documents `scripts/ping-indexnow.mjs` and notes that self-hosters can replace or remove `INDEXNOW_KEY`. `pnpm typecheck`, `pnpm --filter @agentchannel/worker build`, `pnpm test`, and all CSP and static page byte budgets remain green.
- **R6 (Review & unmerged PR):** Mandatory Astra 6.3 security review (`gpt-6.3-astra` on Main Codex `codex:codex_local`) reaches `SHIP`, and a PR is opened on `DanielKillenberger/chnl` without merging.

## Boundaries

- Do NOT add `/.well-known/agent-card.json` or `/.well-known/agent.json`.
- Do NOT modify `packages/cli` or `packages/protocol`, or bump npm versions.
- Do NOT relax CSP or `Referrer-Policy` on any page.
- Do NOT merge automatically.

## Decision Context

- **Deterministic public key:** `88201c715918e2830200c32fe89b7329` is `sha256("chnl.dev:indexnow:v1").slice(0, 32)`. Per the IndexNow protocol, the key is a public domain-ownership token served at `/<key>.txt`, never a secret; self-hosters can replace or omit `vars.INDEXNOW_KEY` in `packages/worker/wrangler.jsonc`.
- **Single source of truth without a build step:** Storing the 10 canonical public paths in `packages/worker/src/ui/site-paths.json` lets `seo-pages.ts` import it natively (`resolveJsonModule: true`) and lets `scripts/ping-indexnow.mjs` read it directly via `node` with zero transpilation, guaranteeing `urlList` and `sitemap.xml` never drift.
- **Env override semantics:** Treating explicit `process.env.INDEXNOW_KEY=""` as absent (rather than falling back to `wrangler.jsonc`) lets operators and tests disable pings without editing tracked config, while rejecting non-empty malformed keys fast (`exit 1`, zero network calls) catches typos locally without breaking deploys (`continue-on-error: true` in CI).
- **Docs placement:** Mention IndexNow only in `README.md` (not `/`, `/security`, `/how-it-works`, `/llms.txt`, `/llms-full.txt`) because IndexNow is operator/SEO plumbing like `robots.txt` and `sitemap.xml`, and static pages stay within their strict `<16 KiB` byte budget.
