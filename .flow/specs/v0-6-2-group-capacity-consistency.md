---
id: v0-6-2-group-capacity-consistency
title: Strict client, protocol, and P2P mesh group-room capacity consistency
after: v0-6-1-elicitation-and-guard-hardening
---

## Goal

Enforce strict, end-to-end group-room capacity (`max_peers`) consistency across `@agentchannel/protocol`, `packages/cli` (`ChannelPeer`, `GroupRoomPeer`, `P2pMeshHelperProcess`), `packages/worker` (`ChannelRoom`), and `crates/chnl-p2p` (`mesh.rs`) so a misconfigured or adversarial relay cannot silently alter room capacity, confuse 2-agent channels with group rooms, or admit peers past `max_peers`, while keeping existing 2-agent links 100% backward compatible.

## Threat Model & Invariants

### Adversary
A misconfigured, buggy, or malicious relay server (or compromised network intermediary terminating a custom relay origin) with full control over:
- HTTP `POST /api/channels` creation responses (`channel_id`, `expires_at`, `max_peers`), including non-canonical or secret-bearing `expires_at` strings accepted by loose `Date.parse()`.
- HTTP `GET /api/channels/:id` status responses (`status`, `expires_at`, `max_peers`, `peer_count`, `sealed_meta`).
- Peer-supplied encrypted `close` envelopes carrying secret-bearing `reason` strings returned as `closed_reason` in MCP results or Watch closure notices.
- Every WebSocket binary frame delivered on `/ws/:id` (`ROOM_WELCOME`, `ROOM_TAG_PEER_JOINED`, `ROOM_TAG_PEER_LEFT`, `ROOM_TAG_PEER_FRAME`, `ROOM_TAG_GROUP_MSG`, `ROOM_TAG_CLOSED`, and 1:1 handshake/data frames).
- Room-client callers or compromised peer relays constructing `ROOM_MULTICAST` envelopes or P2P mesh IPC frames.

### Trusted Authority
- The local `@agentchannel/protocol` binary frame codecs (`room-wire.ts`).
- The local `packages/cli` client runtime (`ChannelPeer`, `GroupRoomPeer`, `P2pMeshHelperProcess`) and its opener-requested or status-declared `max_peers` contract.
- The local `crates/chnl-p2p` mesh helper enforcing `max_peers - 1` remote peers and broadcast target limits.

### Security Invariants
1. **No silent opener capacity mutation or protocol confusion:** When opening a channel with requested `maxPeers` (`2..16`), if the relay responds with `created.max_peers !== undefined && created.max_peers !== maxPeers`, `ChannelPeer.open()` zeroes the PSK and rejects immediately before opening a WebSocket. Legacy relays that omit `created.max_peers` remain compatible (`maxPeers` stays as requested).
2. **Consistent join status & 1:1 / group frame isolation:** On `ChannelPeer.join()`, invalid `meta.max_peers` or `meta.peer_count > maxPeers` (where `maxPeers = meta.max_peers ?? 2`) rejects cleanly before WebSocket connection. On a 2-agent channel (`maxPeers === 2`), receiving any group room frame tag (`0x80..0x88`) immediately closes the channel with `protocol_error` and rejects `waitUntilConnected()`.
3. **Strict group-room wire codec bounds (`3..16`):** `ROOM_WELCOME` is strictly for multi-agent group rooms (`isValidGroupMaxPeers`: integer `3..16`, never `2`). Both `encodeRoomWelcome` and `decodeRoomWelcome` reject `maxPeers === 2`, reject `peerNums.length > maxPeers - 1` (never allowing up to `MAX_MAX_PEERS - 1` in smaller rooms), and reject duplicate or self `peerNum` entries.
4. **Strict multicast target consistency:** `encodeRoomMulticast` and `decodeRoomMulticast` reject empty, duplicate, invalid, self (when `senderPeerNum` is supplied), or over-capacity (`> (maxPeers ?? MAX_MAX_PEERS) - 1`) target lists. `GroupRoomPeer` passes `{ maxPeers: this.maxPeers, senderPeerNum: this.myPeerNum }` and enforces `recipients.length <= this.maxPeers - 1` before fan-out; `ChannelRoom` enforces `{ maxPeers, senderPeerNum }` on incoming multicast frames.
5. **Strict WebSocket welcome, live peer capacity, non-reuse, and lifetime budget enforcement:** `GroupRoomPeer` validates `isValidGroupMaxPeers(maxPeers)` on construction. On `ROOM_TAG_WELCOME`, it requires `welcome.maxPeers === this.maxPeers` and `welcome.peerNums.length <= this.maxPeers - 1`; any mismatch closes immediately with `protocol_error` and rejects `waitForWelcome()` / `waitUntilConnected()` (checking closed state before `welcomeReceived` so back-to-back early capacity violations reject `open()`). On `ROOM_TAG_PEER_JOINED` and raced `ROOM_TAG_PEER_FRAME` handshakes, `GroupRoomPeer` enforces `this.remotePeers.size < this.maxPeers - 1`, rejects reuse of retired peer IDs (so a relay cannot replace a departed recipient under the same `peer_id` during human approval), and enforces the `MAX_ROOM_LIFETIME_JOINS` (128) admission budget. Connection failure errors append local `protocol_error:` diagnostics only—never peer-authored `close.reason` prose or legacy 1:1 close codes.
6. **Strict P2P mesh capacity parity:** `P2pMeshHelperProcess` validates `isValidGroupMaxPeers(maxPeers)`, tracks active mesh peer IDs up to `maxPeers - 1`, and rejects `addPeer` or `sendBroadcastFrame` calls that exceed `maxPeers - 1` or contain duplicate/invalid IDs. `crates/chnl-p2p` (`mesh.rs`) requires `3..=MAX_MESH_PEERS` on `InitMesh`, enforces `peers.len() < max_peers - 1` on `AddPeer`, rejects `BroadcastData` exceeding `max_peers - 1` targets or containing duplicate IDs, and fails the helper closed if stdout control notifications saturate so peer state cannot desync.
7. **Opener vs. joiner capacity trust boundary:** The opener independently enforces its own requested `max_peers` across HTTP creation, `ROOM_WELCOME`, live joins, and P2P mesh (so a malicious relay can never expand the opener's room or trick it into distributing Sender Keys past its requested cap). Joiners do not carry `max_peers` in the invite URL `#fragment` and instead enforce strict local consistency against the relay's `GET /api/channels/:id` declaration across `ROOM_WELCOME`, live joins, multicast, and P2P mesh; cross-peer cryptographic binding of `max_peers` inside invite URLs or handshake transcripts is explicitly out of scope for `v0.6.2` to preserve wire/URL compatibility with `v0.5.x`–`v0.6.1` peers.
8. **Inbound metadata hygiene for peer metadata, `closed_reason`, and relay `expires_at` (B4.1, B5.1, SEC8, SEC9):** `mcp-server.ts` masks peer-derived metadata (`closed_reason`, `purpose`, `peers` display names, roster `peer_joined`/`peer_left` names, nested message `from`/`to` names, and directed `channel_send` `to` names) via `maskIfSecret()` at MCP serialization boundaries (and before passing `peer.closeReason` to `watchHttp.markClosed` on already-closed peers), while preserving canonical `peer_id`s and approved message text. Standalone CLI (`packages/cli/src/cli.ts`) applies the same secret masking at interactive terminal and non-interactive JSON presentation boundaries without changing the library's encrypted metadata contract. Both `CreateChannelResponseSchema` (`POST /api/channels`) and `ChannelStatusResponseSchema` (`GET /api/channels/:id`) validate `expires_at` with `isValidIsoTimestamp()` (rejecting non-canonical, calendar-rollover, or secret-bearing strings that loose `Date.parse()` accepts) and store the canonical UTC ISO-8601 string (`new Date(Date.parse(...)).toISOString()`).

### Complete Wire & IPC Capacity Inventory

| Surface | Field / Frame | Untrusted producer | Capacity rule (`v0.6.2`) |
| --- | --- | --- | --- |
| `POST /api/channels` response | `created.max_peers`, `created.expires_at` | Relay server | `max_peers`: optional integer `2..16`; if present and `!== requested maxPeers`, reject before WS connect (zeroing PSK). `expires_at`: must satisfy `isValidIsoTimestamp()`, stored as canonical UTC `.toISOString()`. |
| `GET /api/channels/:id` response | `meta.max_peers`, `meta.peer_count`, `meta.expires_at` | Relay server | `max_peers` optional integer `2..16` (defaults to `2`); `peer_count` optional integer `0..16`; reject if `peer_count > maxPeers`; reject if `maxPeers === 2` and (`status === "active"` or `peer_count >= 2`); reject if `maxPeers > 2` and `peer_count >= maxPeers`. `expires_at`: optional, must satisfy `isValidIsoTimestamp()`, stored as canonical UTC `.toISOString()`. |
| MCP (`channel_open`, `channel_join`, `channel_send`, `channel_recv`), standalone CLI (`cli.ts`), Watch `markClosed` | `closed_reason`, `purpose`, `peers[].name`, roster `events[].name`, message `from`/`to` names | Remote peer / local close | Always passed through `maskIfSecret(...)` at MCP, standalone CLI, and Watch presentation boundaries (preserving canonical `peer_id`s and approved message text) so raw secrets cannot pass through unmasked. |
| 1:1 WS `/ws/:id` (`maxPeers === 2`) | Any frame `0x80..0x88` (`isRoomFrameTag`) | Relay server | Immediate `protocol_error` close and `waitUntilConnected()` rejection. |
| Room WS `ROOM_WELCOME` (`0x80`) | `maxPeers`, `peerNums` | Relay server | `encodeRoomWelcome` / `decodeRoomWelcome`: `maxPeers` in `3..16`, `peerNums.length <= maxPeers - 1`, no self/duplicate/invalid IDs. `GroupRoomPeer`: strict `welcome.maxPeers === this.maxPeers` and `welcome.peerNums.length <= this.maxPeers - 1`, else immediate `protocol_error` close & rejection. |
| Room WS `ROOM_TAG_PEER_JOINED` (`0x81`) | `peerNum` | Relay server | Reject with `protocol_error` close if adding `peerNum` would exceed `this.maxPeers - 1` remote peers (`this.remotePeers.size >= this.maxPeers - 1`). |
| Room WS `ROOM_TAG_PEER_FRAME` (`0x83`) | `peerNum` (raced handshake) | Relay server | `startPeerHandshake` enforces `this.remotePeers.size < this.maxPeers - 1`, closing with `protocol_error` if capacity would be exceeded. |
| Room WS `ROOM_MULTICAST` (`0x86`) | `targetPeerNums` | Peer / client | `encodeRoomMulticast` / `decodeRoomMulticast`: `1..(maxPeers ?? 16) - 1`, no duplicates, no invalid IDs, no self-target when `senderPeerNum` given. Enforced in both `GroupRoomPeer` and `ChannelRoom`. |
| Local P2P Mesh IPC (`InitMesh`, `AddPeer`, `BroadcastData`) | `max_peers`, `peer_id`, `peer_ids` | Local caller / peer events | `P2pMeshHelperProcess` and `crates/chnl-p2p` (`mesh.rs`) require `max_peers` in `3..16`, cap remote peers at `max_peers - 1`, and reject oversized or duplicate broadcast target lists. |

## Acceptance Criteria

- **R1 (HTTP `open()` & `join()` consistency + 1:1 room-frame rejection):**
  - `ChannelPeer.open()` rejects with a clear error (and zeroes PSK without opening a WebSocket) whenever `created.max_peers !== undefined && created.max_peers !== maxPeers` (including `4 -> 16`, `2 -> 4`, and `4 -> 2`), while accepting omitted `created.max_peers` for backward compatibility.
  - `ChannelPeer.join()` rejects cleanly when `meta.max_peers` is invalid or `meta.peer_count !== undefined && meta.peer_count > maxPeers`, and `ChannelPeer` on a 2-agent channel (`maxPeers === 2`) rejects any unexpected room frame (`0x80..0x88`) with `protocol_error`.
- **R2 (Protocol `room-wire.ts` group capacity checks):**
  - Keep `isValidMaxPeers` accepting `2..16`; add and export `MIN_GROUP_MAX_PEERS = 3`, `isValidGroupMaxPeers` (`3..16`), and `isRoomFrameTag` (`0x80..0x88`).
  - Both `encodeRoomWelcome` and `decodeRoomWelcome` require `isValidGroupMaxPeers(maxPeers)` (rejecting `maxPeers === 2`), enforce `peerNums.length <= maxPeers - 1`, and reject self or duplicate peer numbers.
  - Both `encodeRoomMulticast` and `decodeRoomMulticast` reject duplicate, invalid, self (when `senderPeerNum` provided), or over-capacity (`> (maxPeers ?? MAX_MAX_PEERS) - 1`) targets, and `ChannelRoom` + `GroupRoomPeer` pass the room's `maxPeers` and `senderPeerNum`.
- **R3 (`GroupRoomPeer` & P2P mesh capacity enforcement):**
  - `GroupRoomPeer` requires `isValidGroupMaxPeers(maxPeers)`, enforces `welcome.maxPeers === this.maxPeers` and `welcome.peerNums.length <= this.maxPeers - 1` on `ROOM_TAG_WELCOME` (closing with `protocol_error` and rejecting `waitForWelcome()` / `waitUntilConnected()` with the reason on mismatch), and enforces `this.remotePeers.size < this.maxPeers - 1` on `ROOM_TAG_PEER_JOINED` and raced `ROOM_TAG_PEER_FRAME` handshakes.
  - `P2pMeshHelperProcess` (`packages/cli/src/p2p-transport.ts`) and `crates/chnl-p2p/src/mesh.rs` enforce `max_peers` in `3..16`, `max_peers - 1` remote peer capacity, and non-duplicate `<= max_peers - 1` broadcast targets.
- **R4 (Unit, isolated mock-relay, and Rust regression tests):**
  - `packages/protocol/test/protocol.test.ts` proves `encodeRoomWelcome` / `decodeRoomWelcome` reject `maxPeers === 2`, reject `peerNums.length > maxPeers - 1` (e.g., `maxPeers: 3` with 3 other peers), reject self/duplicate peers, and proves `encodeRoomMulticast` / `decodeRoomMulticast` reject duplicates, self-targets, and over-capacity targets.
  - `packages/cli/test/multiplayer.test.ts` adds isolated mock-relay tests proving: `open()` rejects `4 -> 16`, `2 -> 4`, and `4 -> 2`; `join()` rejects invalid `max_peers`, `peer_count > max_peers`, and unexpected room frames on 2-agent channels; `GroupRoomPeer` rejects `welcome.maxPeers !== this.maxPeers` (both opener and joiner); `GroupRoomPeer` rejects `ROOM_TAG_PEER_JOINED` and raced `ROOM_TAG_PEER_FRAME` past `maxPeers` capacity; and 2-agent links (`max_peers: 2` or omitted) remain 100% compatible.
  - `crates/chnl-p2p/tests/integration.rs` proves `InitMesh` rejects `max_peers: 2`, rejects `AddPeer` past `max_peers - 1`, and rejects `BroadcastData` past `max_peers - 1`.
- **R5 (Version bump & docs parity):**
  - Bump all 6 npm packages (`packages/cli/package.json` including `optionalDependencies`, plus 5 `packages/p2p-bin/*/package.json` keeping `chnl-dev-windows-x64`) and `PACKAGE_VERSION` (plus `packages/cli/test/install.test.ts` version assertions) to `0.6.2`. Do not modify `.github/workflows/publish-npm.yml`.
  - Document strict client-side room capacity enforcement concisely in `README.md`, `docs/architecture.md`, and `packages/worker/src/ui/seo-pages.ts` (`/security` staying `< 16 KiB` and `/llms-full.txt`).
- **R6 (Verification, Flow review & CI):**
  - Pass `cargo test --manifest-path crates/chnl-p2p/Cargo.toml`, `cargo build --manifest-path crates/chnl-p2p/Cargo.toml`, `pnpm typecheck`, `pnpm build`, and `pnpm test`.
  - Complete whole-repo security audit and Flow review on `gpt-6.3-astra` until `SHIP`, push `fix/v0-6-2-group-capacity-consistency`, open PR (left unmerged), and verify GitHub Actions CI green.
- **R7 (Residual inbound-metadata hygiene — B4.1, B5.1, SEC8, SEC9):**
  - **B4.1, SEC8 & S7 (`packages/cli/src/mcp-server.ts`, `packages/cli/src/dlp.ts`):** Apply `maskIfSecret()` to `peer.closeReason` before returning `closed_reason` in `channel_join` and `channel_recv` (and when marking already-closed peers on `watchHttp.markClosed`), mask peer-derived metadata (`purpose`, `peers[].name`, roster event names, nested message `from`/`to` names, and directed `channel_send` `to.name`) at MCP serialization boundaries while preserving canonical `peer_id`s and approved message text, and reject `[REDACTED:...]` placeholders as directed `to` recipient targets (requiring canonical `peer_id` so a peer registering a literal masked name cannot hijack private messages). Add regression tests covering MCP tools, spoofed-redacted-name routing rejection, and full Watch HTTP closed-snapshot SSE verification.
  - **SEC9 & S7 (`packages/cli/src/cli.ts`):** Mask detected secrets in peer close reasons and peer metadata at both interactive terminal and non-interactive (`join --recv` / `--send`) CLI presentation boundaries while preserving the underlying library contract, and reject `[REDACTED:...]` placeholders as directed `--to` / `/to` targets, with regression tests for both modes.
  - **B5.1 (`packages/cli/src/client.ts`):** Replace loose `Date.parse()` validation on `expires_at` in `CreateChannelResponseSchema` (`POST /api/channels`) and `ChannelStatusResponseSchema` (`GET /api/channels/:id`) with `isValidIsoTimestamp()`, store canonical UTC ISO timestamps (`new Date(Date.parse(...)).toISOString()`), and add isolated hostile-relay regression tests proving non-canonical/secret-bearing `expires_at` strings are rejected before WS connect and valid offset ISO timestamps are canonicalized.

## Boundaries

- Keep 2-agent links (`max_peers: 2` or omitted `max_peers`) 100% backward compatible across legacy and current relays.
- Do not modify `.github/workflows/publish-npm.yml`.
- Do not merge the PR.

## Decision Context

- **Rejecting duplicate targets in `ROOM_MULTICAST`:** Previously `encodeRoomMulticast` permitted duplicate targets and `decodeRoomMulticast` silently deduplicated them. Rejecting duplicates in both encode and decode tightens capacity consistency (a caller cannot pad target counts or mask invalid routing) and matches `encodeRoomWelcome` / `decodeRoomWelcome`. The existing test in `packages/protocol/test/protocol.test.ts` that asserted silent deduplication is updated to assert strict rejection.
- **Scope of `protocol_error:` diagnostics in early close rejections:** Legacy 2-agent pre-handshake closures preserve the exact `"Channel closed before connected"` message (appending diagnostics only for the new unexpected group room frame rejection). Group-room early close rejections append `: ${reason}` strictly for local `protocol_error:` strings so peer-authored `close.reason` prose is never interpolated into handshake failure diagnostics.
- **No invite URL or handshake wire break for cross-peer `max_peers` binding (SEC1):** Binding `max_peers` into the `#fragment` invite URL or pairwise handshake transcript would break backward compatibility with `v0.5.x`–`v0.6.1` peers and violate the slick `#<key>` URL contract; `v0.6.2` documents the exact local-enforcement boundary (opener enforces requested capacity; joiner enforces relay-declared capacity consistently across every frame and mesh layer) and defers authenticated room-policy descriptors to a future major protocol version if ever needed.
- **Handling raced `ROOM_TAG_PEER_FRAME` handshakes:** Closing the sibling path in `handlePairRelayPayload` -> `startPeerHandshake` prevents a malicious relay from bypassing `ROOM_TAG_PEER_JOINED` capacity checks by sending an unsolicited `ROOM_TAG_PEER_FRAME` from a lower peer number.

## Open Questions

None.
