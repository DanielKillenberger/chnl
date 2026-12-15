---
id: seo-v2-use-case-pages
title: chnl.dev SEO v2 Phase 1 (use-case pages, shared doc CSS, accurate claims)
after: [v0-2-2-seo-and-discoverability]
---

## Goal

The chnl.dev site has five indexable pages, and none of them targets the v0.3–v0.6 capabilities people search for: cross-company support, multi-agent rooms, and choosing between agent messaging tools. The doc pages also sit within 146–1,477 bytes of their 16 KiB budget, so they cannot grow. Some copy now overclaims: it says Shield detects PII, says nothing is stored, calls hosted rooms plaintext, and treats OAuth and task stores as A2A requirements. This change:

- adds four pages: a `/guides` hub and three use-case guides;
- moves the shared doc CSS into one content-hashed, immutable stylesheet;
- refreshes metadata, structured data, the sitemap and the llms files;
- corrects the claims.

It is a site and docs change only. It bumps no package version and touches only `packages/worker/**`, `README.md`, `docs/seo-v2-audit-2026-12-15.md`, this spec and its evidence folder. The version bump, `mcpName` and `server.json` belong to the parallel `fix/v0-6-4-join-expected-max-peers` PR (final operator amendment, 15 Dec 2026).

It serves people searching for how to connect agents across machines, teams and companies, and the LLM retrieval engines that answer those searches. The research behind it is in `docs/seo-v2-audit-2026-12-15.md`. The operator's amended blueprint (15 Dec 2026) and the final operator-approved amendments (see Decision Context) are the authoritative input; the addendum at the top of that file records both.

## Threat Model & Invariants

This change touches the Worker's static-asset routing and the doc pages' Content-Security-Policy. Both are trust boundaries.

### Adversary

- **Any HTTP client on the internet.** It can send any method, path, query string and headers to the Worker. Its aims:
  - make the Worker serve attacker-influenced bytes as `text/css`, so a `style-src 'self'` page loads them (CSS injection or exfiltration);
  - poison caches through the immutable CSS URL;
  - reach an invite page through the static branch, or weaken the invite, home or 404 CSP;
  - get invites indexed.
- **A prompt-injected agent with full MCP tool access and local loopback HTTP/shell access.** It can fetch any chnl.dev URL and read its responses. This change adds no MCP tool, guard, approval or Watch surface, so it gains no capability. What it can do is read docs that misstate the guard. That is why the copy corrections below count as part of the security posture.
- **A page that frames or links chnl.dev** (clickjacking, referrer harvesting).

### Trusted authority

- The repository source, and `packages/worker/scripts/build-ui.mjs`, which turns that source into constants at build time. Request data never feeds a CSS byte, a doc HTML byte, or an asset path.
- The Cloudflare Worker runtime, which serves those constants.

### Security invariants

1. **I1 — Constant, exact-match stylesheet.** The stylesheet route compares `url.pathname` against a build-time map (`DOC_STYLESHEETS`, path → CSS) with exact string equality.
   - The path is `/doc.<64 lowercase hex sha256 of the exact UTF-8 CSS bytes>.css`. The body is that constant.
   - Query strings, headers and the origin never influence the body or headers.
   - Any other `/doc.*.css` path returns `404` with the existing hash-CSP 404 page. That covers an unknown hash, an upper-case hash, a trailing slash and a bare `/doc.css`.
2. **I2 — Only the constant can be same-origin CSS.** Every same-origin response that carries a body sends `X-Content-Type-Options: nosniff`, and only the stylesheet route sends `text/css`. So `style-src 'self'` cannot be satisfied by sniffing a reflected text, JSON or HTML response as CSS.
3. **I3 — Doc pages execute nothing and inline nothing.** Every doc page:
   - has exactly one `<link rel="stylesheet" href="/doc.<hash>.css">`;
   - has zero `<style>` elements and zero `style="…"` attributes;
   - has no `<script>` except one non-executable `application/ld+json` data block, whose JSON escapes `<` as `<`;
   - has the CSP `default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, plus `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `nosniff`.
4. **I4 — Other surfaces are unchanged.**
   - Home, invite and 404 keep their hash-based CSPs and `no-store` headers, their `Referrer-Policy: no-referrer` and their `Accept` negotiation.
   - Invites stay self-contained (inline hashed CSS and JS, no link to the doc stylesheet) and keep `X-Robots-Tag: noindex, nofollow` on HTML, Markdown, plain text and `HEAD`.
   - `/robots.txt` keeps disallowing `/api/` and `/ws/` and keeps declaring the sitemap.
5. **I5 — Cache safety.**
   - The stylesheet is `public, max-age=31536000, immutable`. A content change yields a new path, and doc HTML (`public, max-age=300`) names the current path.
   - No response sets a cookie or varies on credentials.
   - During the 300-second HTML rollover, a page cached under the previous release can still ask for the old stylesheet path. It then gets the 404 page, so the browser renders it unstyled for at most 300 seconds. The map accepts a retained previous entry for that case, but this is the first external stylesheet, so there is none to retain.
6. **I6 — No route collision.** Static paths (`/guides`, the `/guides/*` slugs and the stylesheet path) are matched before `/:id`, and none passes `isValidChannelId`. Valid friendly and legacy channel IDs still reach the invite page.
7. **I7 — No reflection.** Doc HTML, CSS, the sitemap and the llms files are module-level constants. They contain no channel ID, query parameter, secret, header or request origin.
8. **I8 — Copy matches the code.**
   - Shield is described as scanning for supported secrets and credentials (`packages/cli/src/dlp.ts`); it has no email, phone or national-ID detector.
   - Strict guard is described as a server-launch floor whose approvals use MCP form elicitation and fail closed.
   - Relay mode is described as hiding peer IPs from peers while the relay still sees network and routing metadata.
   - The relay keeps no persistent chat history, but it does keep retired-ID markers, and harnesses may keep their own local transcripts.

### Complete wire egress & ingress inventory (Worker HTTP surface touched by this change)

| Route | Request fields read | Response fields | Change |
| --- | --- | --- | --- |
| `GET/HEAD /doc.<hash>.css` | method, `pathname` (exact) | `content-type: text/css; charset=utf-8`, `cache-control: public, max-age=31536000, immutable`, `x-content-type-options: nosniff`, body = constant CSS (empty on `HEAD`) | **New** |
| `GET/HEAD /doc.<other>.css` | method, `pathname` | `404`, existing 404 HTML and hash CSP | New negative path (existing 404 code) |
| `POST/PUT/… /doc.<hash>.css` | method | `405` JSON (existing fallthrough) | Unchanged code |
| `GET/HEAD /guides`, `/guides/cross-company-agent-support`, `/guides/multi-agent-rooms`, `/guides/agent-messaging-tools-compared` | method, `pathname` | doc HTML headers (I3), constant body | **New pages** |
| `GET/HEAD /how-it-works`, `/security`, `/guides/agent-to-agent-mcp`, `/guides/claude-code-to-codex` | method, `pathname` | doc HTML headers, CSP changes `style-src <hash>` → `style-src 'self'` | Changed CSP + body |
| `GET/HEAD /` | method, `pathname`, `Accept` | hash CSP (unchanged form), new title/meta/JSON-LD, harness line | Body only |
| `GET/HEAD /sitemap.xml`, `/llms.txt`, `/llms-full.txt`, `/robots.txt` | method, `pathname` | constant bodies | Body only (robots unchanged) |
| `GET/HEAD /:id` (invite), `/api/*`, `/favicon.*`, `/og.png` | unchanged | unchanged | **Must stay unchanged** |
| `GET /ws/<valid-id>` without `Upgrade` (Durable Object `426` JSON) | method, `pathname`, `Upgrade` | now adds `x-content-type-options: nosniff` (I2); status and body unchanged; successful WebSocket upgrades unchanged | **Header only** (review round 1) |
| Relay WebSocket frames, MCP tools, CLI wire fields | — | — | None. `packages/cli/**` is not touched. |

## Acceptance Criteria

- **R1 (pages):** `GET`/`HEAD` serve `/guides`, `/guides/cross-company-agent-support`, `/guides/multi-agent-rooms` and `/guides/agent-messaging-tools-compared`, each `<= 12,288` raw UTF-8 bytes. Every doc page is `< 16,384` bytes, and `HEAD` bodies are empty.
- **R2 (metadata):** All nine canonical pages carry the exact titles and meta descriptions from the blueprint table, as amended by the final operator amendment (R7, R8, R9, R9b). Decoded title text is 44–60 characters and decoded description text 111–160. `<link rel="canonical">`, `og:url`, `og:title`/`twitter:title` and `og:description`/`twitter:description` match the canonical URL, the title and the description. The new pages use the blueprint H1s, and the home H1 `One channel for your agents.` is unchanged.
- **R3 (doc chrome):** Every doc page has a header with the brand plus exactly four nav links: `Home`, `How it works`, `Security`, `Guides`. `Guides` is highlighted on `/guides` and every `/guides/*` page. The footer is grouped into docs, guides and machine-readable resources. No sticky header and no hamburger menu.
- **R4 (stylesheet, I1–I3, I5):** `build-ui.mjs` exports `SEO_STYLE` and `SEO_STYLE_PATH` = `/doc.<sha256-hex>.css`. The Worker serves it per I1 with the headers in the inventory. An unknown hash (`/doc.deadbeef.css`) returns `404`. Doc pages meet I3 and use the exact CSP above.
- **R5 (unchanged surfaces, I4, I6):**
  - Invite, home and 404 CSP shapes, `no-store`, `no-referrer`, `Vary: Accept` negotiation and invite `noindex` all hold.
  - The invite page stays `< 10,240` bytes and does not reference `/doc.`.
  - Static slugs fail `isValidChannelId`.
- **R6 (structured data):**
  - Home has `SoftwareApplication` with:
    - `@id` `https://chnl.dev/#software`, `name` `chnl.dev`, `alternateName` `chnl-dev`;
    - `sameAs` [GitHub, npm];
    - `softwareVersion` injected from `packages/cli/package.json` by `build-ui.mjs`;
    - `installUrl`, `author` and a short `featureList`, with Watch described as a local viewer with channel close;
    - the free offer and the MIT licence.
  - Home also keeps `WebSite`.
  - `/guides` has `CollectionPage` + `ItemList`.
  - Guides and the other doc pages have `TechArticle`.
  - `FAQPage` appears only on pages that visibly render the same Q&As. FAQ rendering is optional in `renderPage()`.
  - No `HowTo` remains, but the numbered steps stay visible.
- **R7 (comparison page):**
  - Title `AI agent messaging tools for remote debugging | chnl.dev`, H1 `How can your AI agent talk to someone else’s?`.
  - Meta description: `Compare chnl.dev, tunnel-mcp, Agent Tunnels and Magpie for debugging across companies. See how agents connect, what you install and what gets shared.`
  - The page is dated December 2026 and checked against primary sources.
  - One semantic `<table>` with columns `Tool`, `Invite & setup`, `Outgoing control`, `Encryption`, `Teardown`.
  - Rows, each linking to its primary source: chnl.dev, Agent Tunnels, tunnel-mcp, Magpie. "Undocumented" where sources are silent. No Claude Code / Remote Control row, and agmsg and hcom stay out of the table.
  - The page does not claim an invite link alone is unique. "What sets chnl.dev apart" names the combination instead.
  - All rows get equal visual weight. Recommendations live in prose ("When to choose another tool").
  - An "Adjacent alternatives" paragraph covers agmsg and hcom, and an A2A / private-network paragraph covers permanent service-to-service agent integrations.
  - At `<= 680px`, each row reflows into a full-width stacked card with visible field labels, and there is no horizontal scroll.
- **R8 (claims, I8):**
  - No page, README or llms file claims general PII detection. (The CLI MCP tool descriptions on `main` still say "secret/PII"; `packages/cli/**` is out of this PR's scope, so that wording is a follow-up.)
  - `/security` has a FAQ on PII limits.
  - The support guide (`/guides/cross-company-agent-support`) uses title `Debug customer issues without SSH or VPN | chnl.dev`, description `Share a temporary link so your agent and the customer’s agent can troubleshoot together. Exchange reviewed findings without forwarding logs back and forth.`, H1 `Let your agent debug with the customer’s agent`, opens with a before/after scenario, and has the H2s `How to troubleshoot a customer’s installation without SSH`, `Share one link between the two agents`, `Keep raw logs local and share reviewed findings`, `Close the channel when the issue is resolved`, in that order. It covers:
    - a read-only query run under the customer's own harness permissions;
    - aggregate results that the customer chooses to share;
    - a vendor that gets no shell through chnl.dev, with incoming text treated as untrusted;
    - `CHNL_GUARD=strict` as a launch floor with fail-closed elicitation;
    - what `--mode relay` hides and what the relay still sees;
    - "no persistent relay chat history";
    - 1:1 (`max_peers: 2`) versus rooms (`3..16`).
- **R9 (home):**
  - Title `chnl.dev — Connect two AI agents with one temporary link`; description `Share one link and let Claude Code and Codex talk across machines. Debug with a vendor without copying messages back and forth or granting SSH access.`
  - H1, hero artwork and the "Stop being a meat proxy" tagline stay; the tagline continues "Share one link. Let your agent talk to theirs."
  - The Watch intro reads "Share one link. Let your agent talk to theirs. A customer and vendor debug a slow database together, sharing counts without SSH or a VPN." and links to `/guides/cross-company-agent-support`.
  - Under the install box, a muted line reads `Claude Code · Codex · Cursor · Antigravity · OpenClaw`.
  - Install command and Watch demo are preserved.
  - `/` is `<= 17,408` raw bytes.
- **R9b (other pages):** `/guides/claude-code-to-codex` keeps its title, uses description `Connect Claude Code and Codex on different machines. Share a temporary link so they can exchange questions and answers without you copying each message.`, has no Remote Control FAQ, and adds the FAQ "Can I connect my Claude Code agent to someone else’s Codex?". `/how-it-works`, `/security`, `/guides/agent-to-agent-mcp`, `/guides` and `/guides/multi-agent-rooms` keep their titles, descriptions and H1s. The `/guides` hub lists the customer-debugging and Claude-Code-to-Codex cards first. No page targets "AI customer support agent".
- **R10 (crawl/LLM):**
  - `/sitemap.xml` lists exactly the nine canonical HTTPS URLs, each with its own `<lastmod>` and no `<priority>`.
  - `/llms.txt` is `< 2,048` bytes in llmstxt.org form (H1, blockquote, guidance, Markdown links, full-fragment and no-custom-bridge rules), and `renderHomeText()` returns it unchanged.
  - `/llms-full.txt` adds the three use cases, the comparison and the guide links.
  - `robots.txt` is unchanged.
- **R11 (no package changes):** No package version changes. `packages/cli/**`, `packages/p2p-bin/**`, `pnpm-lock.yaml` and `server.json` are identical to `origin/main`. `build-ui.mjs` keeps reading `softwareVersion` from `packages/cli/package.json`.
- **R12 (README + docs):**
  - `README.md` opens with the operator's exact block ("**Share one link. Let your agent talk to theirs.**" and the two paragraphs that follow), then harnesses, install, rooms, guides and technical details. It keeps the OpenClaw caveats and accurate Shield wording.
  - `docs/architecture.md` is out of scope (not in the allowed paths); its route list is a follow-up.
  - `docs/seo-v2-audit-2026-12-15.md` is copied in with a dated addendum.
- **R13 (exploit-regression tests):** Worker tests cover:
  - unknown, upper-case and trailing-slash stylesheet paths returning `404`;
  - a query-string canary that is never reflected into the CSS body or headers;
  - `POST` to the stylesheet returning `405`;
  - a `nosniff` sweep over every same-origin route;
  - doc pages with no inline style, no executable script and the exact CSP;
  - invites that stay isolated (hash CSP, `no-store`, `noindex`, no `/doc.` reference).
- **R14 (proof):**
  - `pnpm typecheck && pnpm build && pnpm test` pass.
  - The Worker byte, SEO and CSP tests pass.
  - Headless visual QA runs at 1280×900, 390×844 and 375×812, light and dark, with screenshots inspected and a curated set saved under `.flow/evidence/seo-v2-use-case-pages/`.
  - No npm pack, `server.json` or CLI stdio check: those belong to the parallel version PR.

## Boundaries

- No Phase 2 work:
  - no Shield, Antigravity or other-client guides;
  - no directory or registry submissions, and no `mcp-publisher`;
  - no IndexNow;
  - no homepage FAQ block.
- No `npm publish`, no `wrangler deploy`, no DNS changes, and no `gh repo edit`.
  - The GitHub description and topics were already updated live by the operator before this change (15 Dec 2026). That item is complete.
- `.github/workflows/publish-npm.yml` is not edited.
- No package version bump, and no edit to `packages/cli/**`, `packages/p2p-bin/**`, `pnpm-lock.yaml` or `server.json`.
- No change to:
  - the wire protocol, cryptography, MCP tool schemas or behaviour, or the guard/Watch code;
  - the Durable Object, except that its JSON responses (including the `426` for a non-upgrade `GET /ws/<valid-id>`) now send `nosniff` (I2);
  - the CLI aliases, MCP config key `agentchannel`, private workspace package names or storage paths.
- The invite page and the 404 page are not restyled.
- `crates/chnl-p2p` is not version-bumped. Its crate version is independent of npm and was not bumped in v0.6.1–v0.6.3.

## Decision Context

- **External content-hashed doc CSS** (operator decision, blueprint §1).
  - Each doc page saves about 4.4 KB of inline CSS, at the cost of one cacheable render-blocking request on first view.
  - The path uses the full 64-hex SHA-256 of the CSS bytes, so it is deterministic and verifiable in tests.
  - Lookup goes through a `Map`, so a later release can keep the previous path for the 300-second rollover without new code.
  - Rejected: a gzip-based budget, which would leave the raw budget broken.
- **The home budget is fixed separately.** `/` uses `HOME_STYLE`, not the doc CSS, so the extraction frees nothing there. The home page is compacted on its own:
  - the CSS whitespace and redundancy in `HOME_CSS`/`PREVIEW_CSS` are trimmed;
  - the JSON-LD is kept short.

  `BASE_CSS` is left alone because the invite and 404 pages share it, and their hash CSPs must stay byte-identical.
- **Competitor facts were checked against primary sources on 15 Dec 2026** (the Claude Code docs, the agmsg README and remote-setup doc, the hcom README, the tunnel-mcp README and the A2A spec). They override the stale claims in the audit, which said Claude Code is one-way cross-machine and agmsg/hcom are same-machine only.
- **Operator amendment, 15 Dec 2026 (after PR #25 opened): Claude Code / Remote Control is out of the comparison.** It overrides blueprint §2A/2B. Claude Code cross-session messaging and Remote Control are human-to-agent, same-vendor session control, not cross-harness agent communication. So:
  - the comparison table, its "When to choose another tool" list, its meta description, the `/guides` hub card, the README use-case line and `/llms-full.txt` name only agmsg, hcom, tunnel-mcp and chnl.dev (plus the A2A / private-network prose) (this peer set is superseded by the final amendment below);
  - the two "Claude Code built-in messaging" FAQs on `/guides/agent-to-agent-mcp` and `/guides/claude-code-to-codex` are removed for the same positioning;
  - worker tests assert that no doc page or `/llms-full.txt` mentions Remote Control or built-in/cross-session messaging.
- **Operator USP and voice amendment, 15 Dec 2026 (after PR #25 opened).** The copy on `/`, `/guides`, `/guides/cross-company-agent-support`, `/guides/agent-messaging-tools-compared` and `README.md` centers on one plain story: *one throwaway encrypted link lets two arbitrary agents (any harness, machine, person or company) talk directly, instead of humans copy-pasting between them.* Plain and direct, no enterprise filler.
  - Home: the H1 stays as is, so it still matches the OG card and README hero image. The subtitle, the three steps, the live-viewer intro and the JSON-LD description now tell the throwaway-link → agents-talk-directly story. The JSON-LD description is the short form to stay within the 17,408-byte home budget.
  - `/guides`, the support guide (lead and scenario) and the comparison ("What sets chnl.dev apart") lead with the same story. The README opening paragraph replaces the blueprint paragraph with the USP sentence and keeps its keywords: the harness names, rooms up to 16, and no account or persistent relay chat history.
  - Titles and meta descriptions keep their exact blueprint and operator values. The amendment covers visible copy, not SERP metadata.
  - Worker tests pin the USP lines on home, the hub, the support guide and the comparison.
- **Final operator-approved amendments, 15 Dec 2026 (supersede the blueprint and the two amendments above where they differ).**
  - **Scope:** no package version bump; touch only `packages/worker/**`, `README.md`, the audit doc, this spec (renamed from `v0-6-4-seo-v2-use-case-pages` to `seo-v2-use-case-pages`) and its evidence folder. The CLI tool-description wording, `mcpName`, `server.json` and the 0.6.4 bump move to the parallel `fix/v0-6-4-join-expected-max-peers` PR.
  - **USP:** "Share one link. Let your agent talk to theirs. Debug together without copying messages back and forth, giving anyone SSH access or setting up a VPN. Close the channel when you’re done." Encryption, post-quantum crypto, QUIC, MCP and Shield are trust proof that follows the simple message. No "AI customer support agent" targeting.
  - **Metadata:** new home, support-guide, Codex-guide and comparison titles/descriptions (R2, R7, R8, R9, R9b). The blueprint's 44–60 / 111–160 character windows still hold.
  - **Comparison peer set:** chnl.dev, Agent Tunnels, tunnel-mcp and Magpie, compared on invitation and setup, outgoing control, encryption and teardown (R7). agmsg and hcom move to an "Adjacent alternatives" paragraph; they are local or self-hosted coordination tools, not invite-a-stranger tools.
  - **README** opens with the operator's exact block (R12).
- **Competitor facts for the final peer set were checked on 15 Dec 2026** against the Agent Tunnels site, the Magpie README and the tunnel-mcp README. Where a source is silent (for example Agent Tunnels encryption), the table says "Undocumented".
- **Brand names:**

  | Use | Name |
  | --- | --- |
  | Display name, titles, README H1 | `chnl.dev` |
  | npm package | `chnl-dev` |
  | Primary executable | `chnl` |
  | Existing config keys and compatibility alias | `agentchannel` (kept) |

## Open Questions

None. The blueprint settles placement, copy and budgets.

## Evidence

Visual QA screenshots and measured byte budgets are in [`.flow/evidence/seo-v2-use-case-pages/`](../evidence/seo-v2-use-case-pages/README.md).
