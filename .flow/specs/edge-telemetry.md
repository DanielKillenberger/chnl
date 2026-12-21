---
id: edge-telemetry
title: Server-side privacy-preserving edge telemetry and local metrics script
---

## Goal

Give the `chnl.dev` operator anonymous, aggregated funnel visibility (browser visits, agent text fetches, external referrers, geo split, channel creation, and 2-peer/room WebSocket attachments) using Cloudflare Workers Analytics Engine (`chnl_telemetry`) plus a local `pnpm metrics` reporting script, without adding any client-side tracking, cookies, third-party requests, or PII/secret egress.

## Threat Model & Invariants

### Untrusted parties (adversaries)

1. **Prompt-injected or malicious client / agent.** Controls every HTTP request method, path, query string, request body (`sealed_meta`, `id_format`, `max_peers`, `ttl_seconds`), HTTP headers (`User-Agent`, `Referer`, `Accept`, `Origin`, `Sec-Fetch-*`, and arbitrary spoofed `x-chnl-*` headers), and WebSocket binary/text frames sent to `chnl.dev`.
2. **External link sharer / bearer-link observer.** Sends crafted `Referer` headers containing secret URLs, paths, query strings, or internal hostnames when visiting `/<channelId>`, `/s/<id>`, `/api/*`, `/ws/*`, or public pages.
3. **Curious operator / analytics reader.** Has SQL read access to the `chnl_telemetry` Analytics Engine dataset. Must never see channel IDs, secret link IDs, `#key`, client IPs, peer display names, `sealed_meta`, message bytes, private referrer paths/queries, or private/local/dev referrer hostnames in any telemetry row. **Honest limit:** Cloudflare Analytics Engine retains per-event timestamps alongside `country`/`colo` (~90 days); at low traffic volumes, an operator who separately obtains a channel/secret-link ID and its timing (`expires_at`) could timing-correlate coarse `country`/`colo` to that session. This residual timing-correlation risk is disclosed on `/security`, `/llms-full.txt`, and `README.md`.
4. **Failing or absent Analytics Engine runtime.** Self-hosted deployments or local test environments where `env.ANALYTICS` is `undefined`, or where `writeDataPoint` throws synchronously. Must never break, delay, or alter any HTTP or WebSocket response.

### Trusted authority

- **Cloudflare Worker edge (`packages/worker/src/index.ts`)**: trusted to read `request.cf.country`, `request.cf.colo`, and `request.cf.botManagement?.verifiedBot`, strip incoming `x-chnl-*` headers on `/ws/<id>`, and pass sanitized internal headers to `ChannelRoom`.
- **Cloudflare Durable Object (`ChannelRoom`)**: trusted to re-validate internal `x-chnl-*` headers against closed allowlists and emit `ws_attach` only after accepting a WebSocket connection.
- **Cloudflare Workers Analytics Engine (`env.ANALYTICS`)**: stores only anonymous per-event records (timestamp plus the bounded, allowlisted dimensions defined below, aggregated at query time).

### Security & privacy invariants

1. **Zero client-side instrumentation.** Zero client-side JS beacons, zero cookies, zero third-party requests, and zero changes to `Content-Security-Policy` or `Referrer-Policy` headers on any response.
2. **Zero PII or secret bytes in telemetry.** No `writeDataPoint` call may ever contain a channel ID, secret link ID, `#fragment` key, client IP address, URL query string, `sealed_meta`, WebSocket frame/message byte, peer name, 404/arbitrary path, or raw `User-Agent`.
3. **Strict route allowlisting.** `blob2` (`route`) is restricted to an explicit allowlist of public paths (`/`, `/s`, `/llms.txt`, `/llms-full.txt`, and `SEO_PAGE_PATHS`) or fixed constant buckets (`/<invite>`, `/s/<secret>`, `/api/channels`, `/ws`). Unknown paths and 404s emit zero events.
4. **Strict `Referer` isolation.** `blob4` (`referer_host`) is populated ONLY on public `page_view` events and normalized to a lowercase external public HTTP(S) hostname (`<= 128` chars, `^[a-z0-9.-]+$`, empty if missing, invalid, non-HTTP(S), same-host, IPv4/IPv6, embedded IPv4, single-label, or private/local/dev suffix such as `.local`, `.internal`, `.lan`, `.home.arpa`, `.ts.net`, `.github.dev`, `.nip.io`, `.sslip.io`). `blob4` is unconditionally `""` on `invite_view`, `secret_view`, `channel_create`, and `ws_attach` — the `Referer` header is never read on those paths.
5. **Anti-spoofing boundary between Worker and Durable Object.** Before forwarding `/ws/<id>` to `stub.fetch`, `packages/worker/src/index.ts` strips every incoming `x-chnl-*` header (case-insensitive) and writes freshly computed, allowlist-validated `x-chnl-country`, `x-chnl-colo`, and `x-chnl-client-kind`. `ChannelRoom` independently re-validates those headers against their closed allowlists (`^[A-Z]{2}$` else `XX`, `^[A-Z]{3}$` else `UNK`, `ws_browser | ws_client` else `ws_client`) before calling `writeDataPoint`.
6. **Accepted-only WebSocket telemetry.** `ChannelRoom` emits `ws_attach` only when a WebSocket connection is accepted and its initial attach path succeeds (never on 426, 4004 not found, 4010 closed, 4009 full, or immediate teardown).
7. **Strict fail-open telemetry.** Every `writeDataPoint` invocation is wrapped in `try/catch` and is optional (`ANALYTICS?: AnalyticsEngineDataset`), so a missing binding or runtime throw never affects request latency, status codes, or WebSocket delivery.
8. **Zero wire-format or CLI impact.** `packages/cli` and `packages/protocol` are untouched.

### Complete telemetry & wire field inventory

| Surface / Field | Type / Constraint | Allowed Values / Rule |
| --- | --- | --- |
| `indexes[0]` | `string` (allowlist) | `page_view` \| `channel_create` \| `ws_attach` \| `invite_view` \| `secret_view` |
| `blobs[0]` (`blob1`) | `string` (event) | Same closed union as `indexes[0]` |
| `blobs[1]` (`blob2`) | `string` (route) | Allowlisted public path (`/`, `/s`, `/llms.txt`, `/llms-full.txt`, `SEO_PAGE_PATHS`) or fixed bucket (`/<invite>`, `/s/<secret>`, `/api/channels`, `/ws`) |
| `blobs[2]` (`blob3`) | `string` (`client_kind`) | `browser_nav` \| `agent_text` \| `verified_bot` \| `bot_or_script` \| `cli_node` \| `ws_browser` \| `ws_client` |
| `blobs[3]` (`blob4`) | `string` (`referer_host`) | Lowercase external HTTP(S) hostname (`<= 128` chars, `^[a-z0-9.-]+$`, `""` if missing/invalid/same-host) on public `page_view` only; unconditionally `""` on `invite_view`, `secret_view`, `channel_create`, `ws_attach` |
| `blobs[4]` (`blob5`) | `string` (`country`) | 2-letter uppercase ISO code from `request.cf.country` (`^[A-Z]{2}$`), else `"XX"` |
| `blobs[5]` (`blob6`) | `string` (`colo`) | 3-letter uppercase IATA code from `request.cf.colo` (`^[A-Z]{3}$`), else `"UNK"` |
| `blobs[6]` (`blob7`) | `string` (`detail`) | `html` \| `text` \| `markdown` (views); `1to1` \| `room` \| `legacy_secret` (`channel_create`); `1to1_peer1` \| `1to1_peer2` \| `room_peer1` \| `room_peer2` \| `room_peer3plus` (`ws_attach`) |
| `doubles[0]` (`double1`) | `number` | Constant `1` (event count weight) |
| `doubles[1]` (`double2`) | `number` | `maxPeers` (`2..16`) on `channel_create`; active peer count (`1..16`) on `ws_attach`; `0` otherwise |
| Internal DO header `x-chnl-country` | Worker -> DO only | Stripped from client requests; set by Worker to sanitized `country` (`^[A-Z]{2}$` \| `"XX"`) |
| Internal DO header `x-chnl-colo` | Worker -> DO only | Stripped from client requests; set by Worker to sanitized `colo` (`^[A-Z]{3}$` \| `"UNK"`) |
| Internal DO header `x-chnl-client-kind` | Worker -> DO only | Stripped from client requests; set by Worker to `"ws_browser"` \| `"ws_client"` |

### Whole-repo surface inventory

| Entry point | Interacts with telemetry boundary how | Change |
| --- | --- | --- |
| `packages/worker/wrangler.jsonc` | Declares `ANALYTICS` -> `chnl_telemetry` dataset binding | Add `analytics_engine_datasets` |
| `packages/worker/src/telemetry.ts` | Single choke-point for classification, sanitization, allowlisting, and fail-open `writeDataPoint` | **New** |
| `packages/worker/src/index.ts` | Emits `page_view`, `invite_view`, `secret_view`, `channel_create`; strips client `x-chnl-*` and sets sanitized internal headers on `/ws/<id>` | Update `Env` + emit calls + WS header sanitization |
| `packages/worker/src/channel-room.ts` | Emits `ws_attach` on accepted 1:1 and room WebSockets using re-validated internal headers | Type `ChannelRoomEnv` + emit `ws_attach` |
| `packages/worker/src/index.ts` non-tracked routes (`/favicon.*`, `/og.png`, `/doc.*.css`, `/secret.*.js`, `/robots.txt`, `/sitemap.xml`, `GET /api/channels/<id>`, `HEAD` requests, 404/405) | Must emit zero telemetry events | Unchanged (verified by tests) |
| `packages/worker/src/ui/seo-pages.ts` & `README.md` | Human & agent security disclosure (`/security`, `/llms-full.txt`, `README.md`) | Disclose anonymous edge counters & never-collected fields within byte budget |
| `scripts/metrics.mjs` & root `package.json` | Local operator query tool (`pnpm metrics`) using `cf analytics-engine sql query`, npm API, and `gh` | **New** |
| `packages/cli`, `packages/protocol` | Out of scope; wire formats and MCP tools unchanged | None |

## Acceptance Criteria

- **R1 (Wrangler & Env binding):** `packages/worker/wrangler.jsonc` declares `analytics_engine_datasets: [{ "binding": "ANALYTICS", "dataset": "chnl_telemetry" }]`. `Env` in `packages/worker/src/index.ts` and `ChannelRoom` in `packages/worker/src/channel-room.ts` type `ANALYTICS?: AnalyticsEngineDataset`. Missing `ANALYTICS` or a throwing `writeDataPoint` never fails or delays any HTTP or WebSocket flow.
- **R2 (Schema & allowlist helper):** `packages/worker/src/telemetry.ts` writes only the exact 7-blob, 2-double, 1-index schema with strict allowlists for `event`, `route`, `client_kind`, `referer_host`, `country`, `colo`, and `detail`.
- **R3 (HTTP event emission):**
  - `page_view` on `200` `GET` (never `HEAD`) for `/`, `/s`, `/llms.txt`, `/llms-full.txt`, and `SEO_PAGE_PATHS` — never for assets, `/robots.txt`, `/sitemap.xml`, `GET /api/channels/<id>`, or 404/405.
  - `invite_view` on `200` `GET` (never `HEAD`) for `/<channelId>` with `route = "/<invite>"` and `referer_host = ""`.
  - `secret_view` on `200` `GET` (never `HEAD`) for `/s/<id>` with `route = "/s/<secret>"` and `referer_host = ""`.
  - `channel_create` on `201` `POST /api/channels` (never on 4xx/429) with `route = "/api/channels"`, `referer_host = ""`, `detail = maxPeers > 2 ? "room" : idFormat === "legacy" ? "legacy_secret" : "1to1"`, and `doubles = [1, maxPeers]`.
- **R4 (WebSocket attach & anti-spoofing):** `index.ts` strips all client-supplied `x-chnl-*` headers on `/ws/<id>` and sets sanitized `x-chnl-country`, `x-chnl-colo`, and `x-chnl-client-kind` (`ws_browser` | `ws_client`). `ChannelRoom` re-validates them and emits `ws_attach` only when a WebSocket is accepted (`1to1_peer1` -> `1to1_peer2`; `room_peer1` -> `room_peer2` -> `room_peer3plus`; `doubles = [1, activePeerCount]`), emitting nothing on rejected/404/closed/full/failed attaches.
- **R5 (`client_kind` & `referer_host` rules):**
  - `agent_text` when `text/markdown` or `text/plain` is negotiated; `verified_bot` for known bot/crawler UAs or `request.cf` verified-bot indicators; `browser_nav` only when `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest: document` (excluding headless/bot/CLI UAs); `cli_node` for `node`/`undici`/`chnl` UAs; `bot_or_script` otherwise.
  - `referer_host` only on public `page_view`, normalized lowercase external HTTP(S) hostname (`<= 128` chars, `^[a-z0-9.-]+$`), `""` if missing/invalid/same-host (`chnl.dev` or request host). Always `""` on `invite_view`, `secret_view`, `channel_create`, `ws_attach`.
- **R6 (Zero CSP / client-side / Referrer-Policy changes):** Zero client-side JS, cookies, or third-party requests added; CSP and `Referrer-Policy` headers on every route remain identical.
- **R7 (Unit & adversarial canary tests):** Unit tests cover all 5 event types, `client_kind` classification, `Referer` sanitization, fail-open behavior, and `ChannelRoom` `ws_attach` transitions + rejected WS silence. Adversarial canary tests inject unique canary strings into channel IDs, `sealed_meta`, query strings, `Referer` headers on `/<channelId>`, `/s/<id>`, `/api/channels`, `/ws/<id>`, spoofed `x-chnl-*` headers, and WebSocket frames, asserting zero canary bytes appear in any `writeDataPoint` call.
- **R8 (Docs & `/security` parity):** `/security` (staying strictly `< 16_384` bytes), `/llms-full.txt`, and `README.md` accurately disclose the anonymous edge counters and what is never collected.
- **R9 (Local `pnpm metrics` script):** `scripts/metrics.mjs` wired to root `package.json` `"metrics"` queries `chnl_telemetry` via `cf analytics-engine sql query` (honoring `CLOUDFLARE_ACCOUNT_ID`, non-interactive with closed stdin), npm downloads (`chnl-dev`), and GitHub stats (`DanielKillenberger/chnl`), supports `--days <N>` (default 7) and `--json`, prints a concise funnel report (browser navigations, top external referrers, `CH` vs external geo split, channel creates, 2-peer completions), and degrades gracefully when the dataset is empty/absent or `cf`/`gh`/npm is unavailable.
- **R10 (Full verification & review gates):** `pnpm typecheck`, `pnpm --filter @agentchannel/worker build`, `pnpm --filter @agentchannel/worker test`, and workspace `pnpm test` pass, and Astra 6.3 security review + whole-repo adversarial trust-boundary verification reach `SHIP`.

## Boundaries

- Do NOT add Cloudflare RUM, client-side JS beacons, cookies, or relax CSP / `Referrer-Policy`.
- Do NOT modify `packages/cli` or `packages/protocol` wire formats or bump npm versions.
- Do NOT touch `chnl-platform`.
- Do NOT commit any Cloudflare account IDs, tokens, or secrets.

## Decision Context

- **No-hang `cf` invocation:** Running `cf -q analytics-engine sql query` with multiple Cloudflare accounts configured opens an interactive account selector when stdin is a TTY and `CLOUDFLARE_ACCOUNT_ID` is unset. Spawning `cf` with `stdio: ["ignore", "pipe", "pipe"]` makes `cf` exit immediately with a clear message asking for `CLOUDFLARE_ACCOUNT_ID`, allowing `scripts/metrics.mjs` to degrade gracefully without hanging.
- **Weighted counts (`SUM(_sample_interval)`):** Workers Analytics Engine uses adaptive sampling; `scripts/metrics.mjs` aggregates with `SUM(_sample_interval)` so counts remain accurate whether or not Cloudflare samples rows.
- **`/security` byte budget:** Measured `/security` at `16,381 / 16,384` bytes before this change (3 bytes of headroom). Tightening minor redundant phrasing in `/security` without altering any tested security terms keeps `/security` cleanly under `16,384` bytes while disclosing the anonymous edge counters.
