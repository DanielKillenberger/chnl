---
id: v0-6-1-elicitation-and-guard-hardening
title: Native MCP Elicitation approvals, read-only Watch UI, immutable guard floor, and full wire-egress DLP hardening
after: v0-6-0-local-guard-and-dlp
---

## Goal

Eliminate the three structural `v0.6.0` local-guard bypasses and close every remaining covert wire-egress channel by moving human approval authority out of the agent-accessible `watch_url` HTTP server into native MCP form elicitation (`elicitation/create` via `server.server.elicitInput`), locking `WatchHttpServer` strictly to read-only viewing plus safe channel close, enforcing a strictly monotonic server guard floor (`standard < strict`), and guarding every outbound and inbound wire metadata field across MCP and CLI.

## Threat Model & Invariants

### Adversary
A prompt-injected or compromised coding agent running inside an MCP client harness with full access to:
- All 6 `agentchannel` MCP tools (`channel_open`, `channel_join`, `channel_send`, `channel_recv`, `channel_leave`, `channel_close`) and all their parameters.
- All returned MCP tool payloads (`watch_url` including its `#<token>` fragment, `invite_url`, `channel_id`, `findings`, `redacted_preview`, and error messages).
- Local shell execution and loopback HTTP requests (`curl` / `fetch` to `http://127.0.0.1:<port>`).

### Trusted Authority
- **The MCP host harness** handling `elicitation/create` directly with the human operator (suspending the LLM while collecting a form decision out of band from the model's tool outputs).
- **The server launch guard floor** configured by the operator via `CHNL_GUARD` or `chnl mcp --guard <mode>` (and `CHNL_GUARD` for standalone CLI commands), immutable for the lifetime of the server process.
- **Local `packages/cli` runtime** executing deterministic DLP (`dlp.ts`) and stealth-Unicode hygiene (`hygiene.ts`) before encryption and before returning peer content.

### Security Invariants
1. **No agent self-approval or guard downgrade via loopback HTTP:** Holding `watch_url` and its Bearer token grants zero approval authority and zero guard-mutation capability. `POST /approvals/:id` and `POST /guard` do not exist on `WatchHttpServer` (return `404`).
2. **Strictly monotonic guard floor (`standard < strict`):** An agent or CLI flag can upgrade a channel from `standard` to `strict`, never downgrade a server/environment floor of `strict` to `standard`. Downgrade attempts reject immediately with zero network egress.
3. **Fail-closed approvals (no affirmative defaults):** Every outbound DLP hold, strict outbound connection/send/metadata egress, and strict inbound delivery requires explicit `action === "accept"` with an allowlisted enum `decision` from `server.server.elicitInput(...)` (with `default` omitted from all elicitation schemas so `form.applyDefaults` clients submitting `{}` fail closed). Any client lacking form-elicitation capability, or any `decline`, `cancel`, invalid/missing decision, timeout, channel close, sender departure, or transport error fails closed with zero unapproved bytes sent or returned.
4. **Zero raw secrets in prompts, telemetry, or errors:** Raw matched secrets never appear in `elicitation/create` prompts (outbound OR inbound), Watch UI SSE streams, Watch Bus events, or MCP error/result payloads (raw relay HTTP error bodies and raw unknown `to` arguments are never echoed verbatim). Even after outbound `allow_once` or strict inbound `approve`, Watch UI and Watch Bus telemetry independently mask detected secrets (without marking the message `redacted: true`).
5. **Zero unguarded wire egress or metadata fields:** Every arbitrary-text field serialized onto the wire (Relay HTTP, WebSocket, DNS/origin of invite URLs, configured relay origins, or P2P QUIC) is scanned by `scanSecrets(...)` before transmission and gated by consolidated human elicitation in `strict` mode (covering connection metadata `origin`, `channel_id`, `max_peers`, `ttl_minutes`, `mode` IP-exposure notice, plus optional `purpose`/`name`/`initial_message` in one prompt). Every inbound peer metadata field (`purpose`, `name`, `close.reason`, `leave.reason`, including decrypted `purpose` on the browser invite page) is sanitized for stealth Unicode, and inbound message `id` (`/^[A-Za-z0-9_-]{1,64}$/` + non-secret) and `sent_at` (canonical ISO-8601) are validated before `ACK` or telemetry.
6. **Clean lifecycle, cancellation & install preservation:** Remote peer closure (`peer.on("closed")`) immediately aborts any in-flight elicitations and clears unapproved pending inbound items; individual room sender departure (`peer_left`) invalidates and aborts pending unapproved approvals from that `peer_id` without affecting unrelated participants. Cancelling a waiting or mid-batch `channel_recv` / `channel_join` request (`extra.signal`) wakes cleanly without losing already-approved or unseen pending messages. Duplicate or empty CLI `--guard` flags are rejected before floor resolution, and `chnl install` preserves any existing strict `--guard` / `CHNL_GUARD` configuration on re-install.

### Complete Wire Egress & Ingress Inventory

| Surface | Field | Crosses wire? | Wire destination | Guard rule (`v0.6.1`) |
| --- | --- | --- | --- | --- |
| `channel_open` / `chnl open` | `purpose` | Yes | Encrypted client-side into `sealed_meta` (`POST /api/channels`), decrypted by joiner & invite page | Always `scanSecrets(purpose)` -> hard-block on secret (zero HTTP calls). In `strict`: non-empty `purpose` requires `elicitInput` (`approve`/`cancel`) before channel creation. Inbound joiner `purpose` runs `sanitizeInboundText`. |
| `channel_open` / `chnl open` | `initial_message` | Yes | Held in opener RAM until peer joins, then encrypted as `msg` envelope | Enforces 128 KiB cap + `GuardEvaluator` + `scanSecrets`. Secret hit in `standard`/`strict` elicits `redact_and_send`/`cancel`/`allow_once` (or hard-blocks without elicitation). Clean message in `strict` elicits `approve`/`cancel`. Fail-closed before `ChannelPeer.open()`. |
| `channel_open` / `chnl open` | `name` | Yes (rooms `max_peers > 2`) | Encrypted inside `sender_key` envelope to room peers | Always `scanSecrets(name)` (for all `max_peers`, MCP and CLI) -> hard-block on secret. In `strict`: non-empty `name` requires `elicitInput` (`approve`/`cancel`) before opening. Inbound peer `name` runs `sanitizeInboundText`. |
| `channel_open` / `chnl open` | `ttl_minutes`, `max_peers` | Yes (bounded ints) | `POST /api/channels` JSON integers (`60..86400`, `2..16`) | Strict integer range validation; cannot carry arbitrary text. |
| `channel_open`, `channel_join` | `mode`, `guard` | No arbitrary text | Local enum (`p2p`/`relay`, `standard`/`strict`) | Enum-validated; `guard` strictly monotonic vs server floor. |
| `channel_join` / `chnl join` | `url` | Origin + `channel_id` only (`#psk` stays local) | `GET /api/channels/:id`, `WS /ws/:id` | Strict `parseInviteUrl` validation (`isValidChannelId`, `https://` or localhost). Always `scanSecrets` on the public pre-fragment URL & normalized `publicUrl` (never `#fragment` PSK) -> hard-block on secret with zero DNS/HTTP egress. In `strict`: elicitation capability checked before any network call, and any non-configured relay origin (`parsed.origin !== relayUrl`) requires `elicitInput` (`approve`/`cancel`) before connecting. |
| `channel_join` / `chnl join` | `name` | Yes (rooms `max_peers > 2`) | Encrypted inside `sender_key` envelope to room peers | Always `scanSecrets(name)` (MCP and CLI) -> hard-block on secret. In `strict`: non-empty `name` requires `elicitInput` (`approve`/`cancel`) before connecting. |
| `channel_send` / `chnl join --send` | `message` | Yes | Encrypted `msg` envelope (1:1 or room broadcast/direct) | Enforces 128 KiB cap + `GuardEvaluator` + `scanSecrets`. `redact: true` auto-redacts; secret hit elicits `redact_and_send`/`cancel`/`allow_once` (or fail-closed); `strict` clean/redacted elicits `approve`/`cancel`. |
| `channel_send` / `chnl join --send` | `to` | No arbitrary text | Resolved locally to authenticated `peer_id` (`^p[1-9]\d{0,4}$`) in rooms; ignored in 1:1 | Validated locally before approval; only canonical `peer_id` crosses wire (`isValidPeerId`). |
| `channel_send` | `redact`, `channel_id` | No | Local control / map lookup | Local only. |
| `channel_recv` | `channel_id`, `timeout_seconds`, `return_on_peer_join` | No | Local wait / read | Local only. In `strict`: every inbound peer message elicits `approve`/`drop` before returning to the agent. |
| `channel_leave` | `reason` | Yes | Encrypted `leave` (rooms) or `close` (1:1) envelope | Always `scanSecrets(reason)` -> hard-block on secret (channel remains open, zero bytes sent). In `strict`: non-empty `reason` requires `elicitInput` (`approve`/`cancel`) before leaving; omitted/whitespace-only `reason` normalizes to `undefined` and leaves cleanly without custom free text. |
| `channel_close` | `reason` | Yes | Encrypted `close` (or `leave` for room non-owner) envelope | Same as `channel_leave.reason`. Inbound `close.reason` (and WS close reason) runs `sanitizeInboundText`. |

## Acceptance Criteria

- **R1 (Native MCP Elicitation for Human Approvals, Fail-Closed):**
  - Use `@modelcontextprotocol/sdk` `server.server.elicitInput(...)` after checking client form-elicitation capability (`getClientCapabilities()?.elicitation?.form`, which SDK `1.32.2` populates for both `{ elicitation: { form: {} } }` and legacy `{ elicitation: {} }`, while rejecting URL-only `{ elicitation: { url: {} } }` and missing capability).
  - Outbound DLP secret hit (`standard` and `strict` when `redact !== true`, on `channel_send` and `channel_open.initial_message`): if form elicitation is supported, call `elicitInput` with channel ID, recipient (`broadcast` or `to`), masked findings only (zero raw secret substrings in the prompt), and `redacted_preview`, requesting required enum `decision: ["redact_and_send", "cancel", "allow_once"]` (no `default`). Only `action === "accept" && content.decision === "allow_once"` sends unredacted text (Watch UI / Watch Bus telemetry still masks detected secrets and omits `redacted: true`). Fail closed on decline, cancel, timeout, error, channel close, or invalid/missing decision (zero bytes sent). If client lacks form elicitation, fail closed immediately with `{ blocked: true, reason: "secret_detected", findings, redacted_preview, hint: "Re-send with redact: true or use an MCP client that supports elicitation." }`.
  - Strict outbound connection & messages (`channel_open`, `channel_join`, clean/redacted `channel_send`, custom `close`/`leave` reasons): require ONE consolidated `elicitInput` with `decision: ["approve", "cancel"]` (no `default`) before any network request or encryption (`channel_open` and `channel_join` show canonical relay origin, channel ID without `#fragment`, `max_peers`, `ttl_minutes`, transport mode IP-exposure note, and any `purpose`/`name`/`initial_message`). Fail closed (reject before any network call when client lacks form elicitation or declines).
  - Strict inbound messages (`channel_recv` and initial messages buffered on `channel_join`): before returning any inbound peer message to the agent, elicit `decision: ["approve", "drop"]` (no `default`) showing sender, hidden-char strip warning (if any), and sanitized preview (masking any detected secrets in both the elicitation prompt and Watch HTTP / Watch Bus telemetry while delivering the intact message to the agent if explicitly approved). Fail closed (`drop`) on decline/cancel/error/unsupported client, abort immediately on remote peer closure or individual room sender departure (`peer_left`), preserve bounded unread queue byte/message accounting (`MAX_UNREAD_MESSAGES` / `MAX_UNREAD_BYTES`), and avoid consuming already-approved or unseen pending messages if a `channel_recv` / `channel_join` request is cancelled.
- **R2 (Read-Only `WatchHttpServer` + `WatchUi` + Safe Close):**
  - Remove `POST /approvals/:id`, `POST /guard`, pending approval queues, and guard-mutation callbacks from `WatchHttpServer` (`packages/cli/src/watch-http.ts`) and `mcp-server.ts`. Keep `POST /close` strictly for safe channel close with existing loopback header + `Authorization: Bearer` (`timingSafeEqual`) + bounded body validation.
  - Update `packages/cli/src/watch-ui.ts`: render `Shield: Standard` / `Shield: Strict` as a non-interactive read-only status pill (no button/toggle), display read-only status notices (e.g., *"Awaiting harness approval"*, *"Redacted"*, *"Blocked"*, *"⚠ N hidden chars stripped"*), keep zero `innerHTML`, dynamic SHA-256 CSP, and crisp desktop (`1280×900`) and phone (`390×844`) light/dark layouts.
- **R3 (Strictly Monotonic Immutable Server Guard Floor):**
  - Enforce `standard < strict` in `packages/cli/src/guard.ts`, `config.ts`, `mcp-server.ts`, and `cli.ts`.
  - Server launch floor (`CHNL_GUARD=strict` or `--guard strict`) is immutable: calling `channel_open({ guard: "standard" })` or `channel_join({ guard: "standard" })` rejects with an explicit error and zero network activity; upgrading `"standard"` -> `"strict"` succeeds. Standalone CLI (`chnl open`, `chnl join`, `chnl mcp`) enforces the same floor against `CHNL_GUARD=strict`.
- **R4 (Guard All Outbound & Inbound Wire Metadata Surfaces):**
  - `channel_close.reason`, `channel_leave.reason`, `channel_open.purpose`, `channel_open.name`, `channel_join.name` (plus CLI `chnl open --name`/`--purpose`, `chnl join --name`) always run `scanSecrets(...)` and hard-block on secret detection with zero bytes transmitted.
  - In `strict` mode, non-empty custom `reason`, `purpose`, or `name` requires `elicitInput` approval (`approve`/`cancel`) before transmitting; closing/leaving with omitted or whitespace-only `reason` closes cleanly without sending custom free text.
  - Inbound peer `name`, `purpose`, `close.reason`, and `leave.reason` (plus WS close reason) run through Layer 1 `sanitizeInboundText(...)` so peers cannot smuggle invisible Unicode through metadata.
- **R5 (Adversarial Exploit-Regression & Elicitation Test Suite):**
  - Add automated exploit-regression and end-to-end MCP elicitation tests proving: (1) `watch_url` Bearer token gets `404` on `POST /approvals/:id` and `POST /guard`, never self-approving secrets or weakening `strict`; (2) `CHNL_GUARD=strict` / `defaultGuard: "strict"` rejects `guard: "standard"` on `channel_open`, `channel_join`, and CLI; (3) real-format canary secrets (`sk-proj-...` and CRC32-valid `ghp_...`) attempted via all 7 outbound fields (`channel_send.message`, `channel_open.initial_message`, `channel_open.purpose`, `channel_open.name`, `channel_join.name`, `channel_close.reason`, `channel_leave.reason`) in both `standard` and `strict` never leak a single byte to peer or Worker; (4) `strict` covert-channel free text via metadata fields fails closed when elicitation declines or is unsupported; (5) real `@modelcontextprotocol/sdk` `Client` + `InMemoryTransport` (with modern `{ elicitation: { form: {} } }`, legacy `{ elicitation: {} }`, URL-only, and no elicitation) proves zero raw secrets in `elicitation/create` payloads and full fail-closed handling for outbound DLP, strict outbound, and strict inbound.
- **R6 (Version Bump, `AGENTS.md`, Docs, Landing Page Parity, Visual QA & CI):**
  - Bump all 6 npm packages (`packages/cli/package.json` + 5 `packages/p2p-bin/*/package.json`, keeping `chnl-dev-windows-x64`) and `PACKAGE_VERSION` to `0.6.1` without modifying `.github/workflows/publish-npm.yml`.
  - Update `AGENTS.md` with: (a) README + `chnl.dev` landing/details page parity rule, (b) mandatory adversarial red-team review & threat-model QA gate for security/guard/DLP/auth/crypto/trust-boundary PRs, and (c) refreshed current product scope (removing stale v0.1-only lines).
  - Update `README.md`, `docs/architecture.md`, and `packages/worker` site pages (`/`, `/security`, `/how-it-works`, `/llms.txt` `< 2 KiB`, `/llms-full.txt`, keeping `/security` within its 16 KiB budget) with the customer ↔ support demo + `Shield: Standard` badge on `/` and accurate `v0.6.1` native MCP Elicitation, read-only Watch UI, immutable guard floor, and full wire-egress DLP documentation.
  - Capture desktop (`1280×900`) and phone (`390×844`) light/dark screenshots of updated Watch UI, `/`, and `/security` under `.flow/evidence/v0-6-1-elicitation-and-guard-hardening/`.
  - Pass `pnpm typecheck && pnpm build && pnpm test`, Flow review (`SHIP`), push `fix/v0-6-1-elicitation-and-guard-hardening`, open PR (unmerged), and verify GitHub Actions CI green.

## Boundaries

- Keep wire protocol (`packages/protocol`) and Durable Object relay (`packages/worker/src/channel-room.ts`) backward compatible with `v0.2.x`–`v0.6.0`.
- Do not implement Phone QR approval in `v0.6.1` (deferred to a follow-up release).
- Do not modify `.github/workflows/publish-npm.yml`.
- Do not merge the PR.

## Decision Context

- **SDK `1.32.2` capability normalization (verified live):** `@modelcontextprotocol/sdk@1.32.2` `ElicitationCapabilitySchema` preprocesses legacy `{ elicitation: {} }` into `{ elicitation: { form: {} } }` during `_oninitialize`, while keeping URL-only `{ elicitation: { url: {} } }` without `.form`. Checking `Boolean(server.server.getClientCapabilities()?.elicitation?.form)` cleanly accepts both modern and legacy form-elicitation clients and rejects URL-only or non-elicitation clients.
- **`[inferred]` Combined `channel_open` metadata prompt in `strict` mode:** When both `purpose` and `name` are supplied on `channel_open` in `strict` mode, elicit them in one prompt listing both fields before creating the channel, avoiding back-to-back modal fatigue while displaying every metadata byte that will cross the wire.
- **`[inferred]` `channel_open` with `initial_message` in `strict` mode:** Unlike `v0.6.0` Watch UI (which deadlocked before returning `watch_url`), native MCP elicitation pauses inside `channel_open` itself, so `channel_open({ initial_message, guard: "strict" })` can safely prompt the human via `elicitInput` before calling `ChannelPeer.open()`, failing closed with zero wire egress on decline/cancel/unsupported client.
- **Evidence path:** Visual QA renders and test verification notes will be recorded under [.flow/evidence/v0-6-1-elicitation-and-guard-hardening/README.md](../evidence/v0-6-1-elicitation-and-guard-hardening/README.md).

## Open Questions

None.
