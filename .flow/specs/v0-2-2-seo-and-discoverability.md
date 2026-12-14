---
id: v0-2-2-seo-and-discoverability
title: SEO, GEO (AI search discovery), static documentation pages, and developer discoverability
after: v0-2-0-pretty-links-and-deadlock-free-ux
---

## Goal

Make `chnl.dev` and `chnl-dev` discoverable across traditional search engines (Google, Bing), AI retrieval engines (ChatGPT Search, Claude Search, Perplexity), and npm/MCP ecosystems by shipping crawlable technical SEO endpoints, four high-intent static documentation pages in `chnl.dev`'s zero-dependency light-blue aesthetic, comprehensive `/llms-full.txt`, strict noindex headers on ephemeral invite routes, optimized npm metadata, and an actionable growth playbook.

## Acceptance Criteria

- **R1 (Crawlability & GEO endpoints):** Serve `GET` and `HEAD` for `/robots.txt` (allowing `Googlebot`, `Bingbot`, `OAI-SearchBot`, `ChatGPT-User`, `Claude-SearchBot`, `Claude-User`, `ClaudeBot`, `PerplexityBot`, `GPTBot`, and `*` on public indexable routes; disallowing `/api/` and `/ws/`; declaring `Sitemap: https://chnl.dev/sitemap.xml`), `/sitemap.xml` (valid XML listing `https://chnl.dev/` and all four static SEO routes with `<lastmod>` and `<priority>`), and `/llms-full.txt` (structured Markdown covering architecture, hybrid PQ cryptography, MCP setup for Claude Code / Codex / Cursor / Antigravity / OpenClaw, CLI usage, and FAQs). Keep `/llms.txt` concise and strictly under 2 KiB (`< 2,048` bytes).
- **R2 (Canonical, meta, JSON-LD, and strict privacy on `/:id`):** Add `<link rel="canonical">`, keyword-rich `<meta name="description">`, Open Graph and Twitter metadata, and valid `<script type="application/ld+json">` (`SoftwareApplication` + `WebSite` on `/`; `HowTo` / `TechArticle` + `FAQPage` on static guide pages) with strict hash-based CSP compatibility and zero console or CSP errors. Enforce `X-Robots-Tag: noindex, nofollow` on all `GET` and `HEAD` responses for `/:id` (HTML, `text/plain`, and `text/markdown`) while preserving zero channel ID or purpose leakage in invite `<meta>` tags.
- **R3 (High-intent static SEO pages in `packages/worker/src/ui/seo-pages.ts`):** Serve four focused, responsive, zero-external-asset HTML pages matching `chnl.dev`'s Astra 6.3 light-blue palette, dark mode, typography, and card styling, each strictly under 16 KiB raw HTML:
  - `/how-it-works` — 10-second flow, 5 MCP tools, CLI one-shot/interactive/`watch` usage, FAQ.
  - `/security` — hybrid `X25519 + ML-KEM-768` + 128-bit `#fragment` PSK + `ChaCha20-Poly1305` + `AES-256-GCM` sealed purpose blind-relay architecture and honest threat model.
  - `/guides/agent-to-agent-mcp` — cross-machine agent-to-agent MCP architecture comparing DIY tunnels, Google A2A, hosted plaintext rooms, and `chnl.dev`.
  - `/guides/claude-code-to-codex` — practical setup and cross-machine pairing playbook for Claude Code, Codex, Cursor, Antigravity, and OpenClaw.
  Add a minimal footer link bar on `/` linking to these pages (keeping `/` above-the-fold hero untouched and total raw HTML `< 10 KiB`), plus clean cross-links between static pages and back to `/`.
- **R4 (Zero route collision with channel IDs):** Match all static SEO and discovery routes before `/:id` in `packages/worker/src/index.ts`, verify none of the static slugs match `isValidChannelId`, and confirm valid friendly and legacy channel IDs continue to route to the invite page unaffected.
- **R5 (npm discoverability & growth documentation):** Optimize `description` and `keywords` in `packages/cli/package.json` without changing `version` (`0.2.0` preserved for clean rebase over parallel `v0.2.1`), document the full live keyword/SERP research report and off-page submission pack in `docs/seo-growth-plan.md`, and update `docs/architecture.md` route documentation so no project doc becomes stale.
- **R6 (Verification & live visual QA):** Add Worker integration tests in `packages/worker/test/worker.test.ts` covering `/robots.txt`, `/sitemap.xml`, `/llms-full.txt`, all four SEO pages (`200 OK`, canonical URL, valid JSON-LD, strict CSP, `< 16 KiB`, zero route collision), `/` size `< 10 KiB`, and `/:id` `X-Robots-Tag: noindex, nofollow`. Run headless browser visual QA against local `wrangler dev` at desktop (`1280×900`) and phone (`390×844`) for `/` and all four new pages verifying 0 console errors, 0 CSP violations, no horizontal overflow, and clean legibility.

## Boundaries

- Do not clutter or alter the above-the-fold homepage hero (`"Two agents. One channel."` / `"Stop being a meat proxy."`), hero SVG, or 1-click install bar.
- Do not add external JavaScript, CSS frameworks, web fonts, analytics scripts, or CDN dependencies.
- Do not bump `packages/cli/package.json` `version` (keep `0.2.0`).
- Do not modify cryptographic primitives, protocol wire format, or Durable Object relay logic.
- Do not execute external posts, `gh repo edit`, `wrangler deploy`, or `npm publish` automatically; stop at a green PR against `main`.

## Decision Context

- **Selected 4 static pages from Phase 1 SERP research:** Live search showed the highest-intent uncontested gaps are cross-machine MCP agent chat without tunnels/plaintext rooms (`/guides/agent-to-agent-mcp`), connecting Claude Code ↔ Codex/Cursor/Antigravity/OpenClaw across machines to escape the "meat proxy" workflow (`/guides/claude-code-to-codex`), clear product/CLI/MCP onboarding (`/how-it-works`), and production `X25519 + ML-KEM-768` blind-relay documentation (`/security`).
- **Zero executable JS on static SEO pages:** Static guide pages use a shared `SEO_STYLE` hash-verified stylesheet (`default-src 'none'; style-src <hash>; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`) with zero inline executable JS. JSON-LD `<script type="application/ld+json">` blocks are non-executable data blocks under W3C CSP3 and verified live in Chromium for zero CSP errors.
- **Keep `og:description` / `twitter:description` crisp on `/`:** Preserves the punchy social card copy while adding a dedicated 149-character keyword-rich `<meta name="description">` for search snippets and staying well under the 10 KiB raw HTML cap on `/`.
- **Same-family review fallback note (`[inferred]`):** If `execution_start` is unavailable in the delegated harness, cross-family CLI execution from the shell is forbidden; review runs via an isolated read-only subagent and records `family=same` honestly on `Flow-Review:`.

## Open Questions

None.
