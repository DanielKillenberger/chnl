---
id: v0-6-4-join-expected-max-peers
title: Pin previewed participant limit on ChannelPeer.join() and add MCP registry metadata (v0.6.4)
after: v0-6-3-install-antigravity-config-path
---

## Goal

Close the preview-to-join TOCTOU gap found during MergeFoundry Agent Link testing of `chnl-dev@0.6.3`: when a host previews a channel's participant limit, obtains human approval for that limit, and then calls `ChannelPeer.join()`, a lying relay could flip `max_peers` between preview and `GET /api/channels/<id>` and `ChannelPeer.join()` would silently accept the changed room size and connect. This release adds an optional `expectedMaxPeers?: number` option to `JoinChannelOptions` / `ChannelPeer.join()` that rejects mismatches strictly before WebSocket connection, while keeping `0.4.0` legacy relays and callers omitting `expectedMaxPeers` 100% compatible, and piggybacks Official MCP Registry metadata (`mcpName`, expanded npm keywords, and root `server.json`) into the `0.6.4` release.

## Threat Model & Invariants

### Adversary

1. **Lying or compromised relay server** (or MITM on a custom relay origin) that serves one `max_peers` value during a host's preview (e.g., `2`) and flips `GET /api/channels/<id>` to a different `max_peers` (e.g., `4`, `2`, or omitted) or sends a contradictory WebSocket `ROOM_WELCOME` (`0x80`) frame after serving matching HTTP metadata.
2. **Prompt-injected or buggy local SDK caller** passing malformed or out-of-range `expectedMaxPeers` values (`0`, `1`, `17`, `-2`, `2.5`, `NaN`, `Infinity`, or non-numbers at runtime) to bypass validation or trigger unexpected network/PSK side effects.

### Trusted Authority

- The host application (e.g., MergeFoundry Agent Link) that obtained human approval for a specific `expectedMaxPeers` value and passes it to `ChannelPeer.join()`.
- Local `@agentchannel/protocol` validation (`isValidMaxPeers`, `isRoomFrameTag`, `decodeRoomWelcome`) and `packages/cli` (`ChannelPeer`, `GroupRoomPeer`).

### Whole-Repo Surface & Egress Inventory

| Surface | Field / Caller | Trust boundary & behavior |
| --- | --- | --- |
| SDK `ChannelPeer.join(options)` (`packages/cli/src/client.ts`) | `options.expectedMaxPeers?: number` | Strictly local pre-connect assertion. Validated at function entry before `parseInviteUrl`, P2P binary probe, HTTP fetch, or WebSocket instantiation. Never transmitted on the wire. |
| `GET /api/channels/:id` (`packages/cli/src/client.ts`) | Response `meta.max_peers` (optional `2..16`, defaults to `DEFAULT_MAX_PEERS = 2`) | Untrusted relay input. After schema validation and `maxPeers = meta.max_peers ?? DEFAULT_MAX_PEERS`, compared strictly against `options.expectedMaxPeers` when provided; mismatch zeroes `parsed.psk` and throws before `new WebSocket(...)`. |
| 1:1 WebSocket `/ws/:id` (`packages/cli/src/client.ts`) | Any frame `0x80..0x88` (`isRoomFrameTag`) | Untrusted relay input. When `expectedMaxPeers === 2` passes status, 2-agent `ChannelPeer` rejects all group room frames with `protocol_error` and closes without sending chat text. |
| Group WebSocket `/ws/:id` (`packages/cli/src/room-client.ts`) | `ROOM_WELCOME` (`0x80`) `welcome.maxPeers`, `welcome.peerNums` | Untrusted relay input. When `expectedMaxPeers > 2` passes status, `GroupRoomPeer` runs with `this.maxPeers = expectedMaxPeers` and rejects any `ROOM_WELCOME` where `welcome.maxPeers !== this.maxPeers` before completing handshake. |
| MCP server `channel_join` (`packages/cli/src/mcp-server.ts`) | Calls `ChannelPeer.join()` without a separate preview step | Unchanged; omits `expectedMaxPeers` (`undefined`) and explicitly tells strict-mode approvers `"Max peers: negotiated from channel metadata (2..16)"`. |
| Standalone CLI `chnl join` (`packages/cli/src/cli.ts`) | Calls `ChannelPeer.join()` directly | Unchanged; omits `expectedMaxPeers` (`undefined`). |
| Registry metadata (`packages/cli/package.json`, `server.json`) | `mcpName`, `keywords`, `version`, `packages[0].packageArguments` | Static package/registry manifests only; zero runtime network or protocol changes. |

### Security Invariants

1. **Invariant 1 (Pre-network validation & zero PSK allocation):** If `options.expectedMaxPeers !== undefined`, `ChannelPeer.join()` validates `isValidMaxPeers(options.expectedMaxPeers)` (integer in `2..16`) at the very start of `join()`, before `parseInviteUrl()`, P2P binary probing, `fetchBoundedResponse()`, or `new WebSocket()`. Invalid inputs (`0`, `1`, `17`, `-2`, `2.5`, `NaN`, `Infinity`, non-numbers) throw a clear error with zero PSK allocated, zero HTTP requests, and zero WebSocket upgrade attempts.
2. **Invariant 2 (Pre-connect status check & PSK zeroing):** After `GET /api/channels/<id>` parses `meta`, `maxPeers = meta.max_peers ?? DEFAULT_MAX_PEERS`. If `options.expectedMaxPeers !== undefined && maxPeers !== options.expectedMaxPeers`, `ChannelPeer.join()` zeroes `parsed.psk`, throws `Channel max_peers mismatch (relay reported ${maxPeers}, expected ${options.expectedMaxPeers})`, and never instantiates `new WebSocket(...)` or attempts a WebSocket upgrade.
3. **Invariant 3 (Post-connect continuity):** Once status passes with `maxPeers === expectedMaxPeers`:
   - If `expectedMaxPeers === 2`, the 2-peer `ChannelPeer` path runs and rejects all group room frames (`0x80..0x88`) before sending chat text.
   - If `expectedMaxPeers > 2` (`3..16`), `GroupRoomPeer` runs with `maxPeers = expectedMaxPeers` and rejects any `ROOM_WELCOME` whose `maxPeers !== this.maxPeers` before completing the handshake.
4. **Invariant 4 (Backwards compatibility):** Omitting `expectedMaxPeers` (`undefined`) preserves existing behavior unchanged. Passing `expectedMaxPeers: 2` against a legacy `0.4.0`-style relay omitting `max_peers` in `GET /api/channels/<id>` resolves `maxPeers = DEFAULT_MAX_PEERS` (`2`) and connects normally.

## Acceptance Criteria

- **R1 (SDK option & JSDoc):** `JoinChannelOptions` in `packages/cli/src/client.ts` (re-exported by `packages/cli/src/index.ts`) adds optional `expectedMaxPeers?: number` with concise JSDoc explaining that it pins the participant limit approved during preview and rejects mismatches before WebSocket connect.
- **R2 (Enforcement in `ChannelPeer.join()`):** `ChannelPeer.join()` enforces Invariants 1–4:
  - Validates `expectedMaxPeers` before `parseInviteUrl()`, HTTP status fetch, or WebSocket connect.
  - Rejects `maxPeers !== expectedMaxPeers` after `GET /api/channels/<id>` with a clear error naming both values, zeroing `parsed.psk` and making zero WebSocket upgrade attempts.
  - Preserves 2-peer room-frame rejection, group `ROOM_WELCOME` mismatch rejection, legacy `0.4.0` omitted `max_peers` compatibility for `expectedMaxPeers: 2`, and unchanged behavior when omitted.
- **R3 (MCP Registry metadata & `0.6.4` version sync):**
  - `packages/cli/package.json` includes `"mcpName": "dev.chnl/chnl"` and expands `keywords` to include all existing keywords plus `"multi-agent"`, `"cross-machine"`, `"p2p"`, `"quic"`, `"antigravity"`, `"openclaw"`, `"a2a"`, `"agent-communication"`, `"remote-debugging"` (deduplicated).
  - Root `server.json` matches the official `2025-12-11` MCP server schema with `name: "dev.chnl/chnl"`, `version: "0.6.4"`, npm `identifier: "chnl-dev"`, `transport: { type: "stdio" }`, and mandatory positional argument `"mcp"`.
  - Version `0.6.4` is synchronized across `packages/cli/package.json`, `packages/cli/src/config.ts` (`PACKAGE_VERSION`), all 5 `packages/p2p-bin/*/package.json` (preserving `chnl-dev-windows-x64`), `optionalDependencies`, `pnpm-lock.yaml`, and version-pinned tests.
- **R4 (Adversarial & lying-relay regression tests):** Isolated tests in `packages/cli/test/` prove:
  1. Preview=2 → Status flips to 4 (`expectedMaxPeers: 2`): rejects with mismatch error and `wsUpgradeAttempts === 0`.
  2. Preview=4 → Status flips to 2 and omitted `max_peers` (`expectedMaxPeers: 4`): both reject with mismatch error and `wsUpgradeAttempts === 0`.
  3. Two-stage lying relay (Preview=2, Status=2, WS sends `ROOM_WELCOME(maxPeers=4)`): rejects on unexpected room frame and closes without sending chat text.
  4. Two-stage lying relay (Preview=4, Status=4, WS sends `ROOM_WELCOME(maxPeers=6)`): rejects before completing handshake.
  5. Legacy `0.4.0` relay compatibility: status omits `max_peers`, `ChannelPeer.join({ url, expectedMaxPeers: 2 })` succeeds and exchanges encrypted messages end-to-end.
  6. Group happy path: room created with `maxPeers: 4`, `ChannelPeer.join({ url, expectedMaxPeers: 4 })` succeeds.
  7. Invalid `expectedMaxPeers` values (`0`, `1`, `17`, `-1`, `2.5`, `NaN`, `Infinity`): reject immediately with `httpRequests === 0` and `wsUpgradeAttempts === 0`.
  8. Manifest & tarball checks: `server.json` version matches `packages/cli/package.json` version and `mcpName === "dev.chnl/chnl"`, `npm pack --dry-run` succeeds cleanly in `packages/cli`, and stdio MCP server smoke test (`initialize` + `tools/list`) returns all 6 tools.
- **R5 (Verification, Flow review & CI):** `pnpm typecheck && pnpm build && pnpm test` pass, Flow review (including security review on `gpt-6.3-astra`) reaches `SHIP`, branch `fix/v0-6-4-join-expected-max-peers` is pushed with an open unmerged PR, and GitHub Actions CI passes green.

## Boundaries

- Do NOT edit `packages/worker/**` or `README.md` (a parallel SEO PR `#25` owns those files).
- Do NOT edit `.github/workflows/publish-npm.yml`. Preserve `chnl-dev-windows-x64` naming everywhere.
- Do NOT run `npm publish` or `wrangler deploy`.
- Do NOT merge the PR.
- No changes to the wire protocol, invite URL format, MCP tool schemas, or `chnl join` CLI flags.

## Decision Context

- **Validate `expectedMaxPeers` at entry of `ChannelPeer.join()` and guard post-parse validation with PSK zeroing:** Capturing `const expectedMaxPeers = options.expectedMaxPeers` once at entry prevents a caller from mutating a reused options object while `GET /api/channels/<id>` is pending (round 1 S1/SEC1), and rejecting invalid `expectedMaxPeers` before `parseInviteUrl()` avoids allocating a PSK at all. Keeping `parseInviteUrl()` before `normalizePeerName(options.name)` preserves the exact original `INVALID_URL` error order when `expectedMaxPeers` is omitted (round 2 S4), while running `normalizePeerName()`, `deriveRelayEndpoints()`, and all HTTP status/capacity checks inside the `try/catch` block guarantees `zeroBytes(parsed.psk)` clears the allocated key on every post-parse rejection path (SEC2, SEC4).
- **Check `expectedMaxPeers` before `closed` and fullness checks:** Computing `maxPeers = meta.max_peers ?? DEFAULT_MAX_PEERS` and checking `expectedMaxPeers !== undefined && maxPeers !== expectedMaxPeers` before `meta.status === "closed"` and capacity-fullness checks ensures a lying relay cannot mask a capacity mismatch with `status: "closed"`, `status: "active"`, or `peer_count: maxPeers`, while preserving `"Channel is already closed"` whenever `expectedMaxPeers` matches or is omitted (round 1 S2).
- **Built MCP entry point:** `packages/cli/scripts/build.mjs` bundles the CLI binary to `packages/cli/dist/bin.js` (referenced by `package.json`'s `"bin": { "chnl-dev": "dist/bin.js" }`); the stdio MCP smoke test connects to `node packages/cli/dist/bin.js mcp` via `StdioClientTransport`.
- **Docs & Landing Page Parity waiver:** `README.md`, `packages/worker/**`, and `docs/seo-growth-plan.md` are intentionally untouched in this PR because parallel PR `#25` (`feat/v0-6-4-seo-v2-use-case-pages`) owns those files; this PR is scoped strictly to SDK/CLI/tests, package manifests, `server.json`, and `.flow/`.

## Open Questions

None.
