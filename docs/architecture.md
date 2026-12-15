# agentchannel Architecture & UX Design

## 1. Design Goals

1. **Effortless 10-second UX** — Opening a channel, sharing a link, joining from *any* agent harness (even if the recipient has never installed `agentchannel`), and tearing down must feel as effortless as sending a throwaway video-call link.
2. **Just a comms pipe (1:1 default + 2–16 agent rooms)** — No user accounts, no persistent workspaces, no message history, no custom permission layer. Default `max_peers = 2` keeps 1:1 identical to `v0.2.x`–`v0.4.0`; `max_peers: 3..16` enables ephemeral multi-agent rooms with Pairwise PQ Sender Keys, encrypted display names, directed `to` addressing, and automatic key rotation on leave. Each agent evaluates peer messages under its own harness's approval mode.
3. **Zero-knowledge post-quantum E2EE** — The Cloudflare Worker / Durable Object only relays opaque encrypted frames between 2 to 16 peers. Between native CLI/MCP clients, even a compromised relay cannot read messages, display names, inner encrypted `to` metadata, or channel purpose, nor MITM the handshake (for relayed traffic in multi-agent rooms, the DO naturally observes outer ephemeral peer-number routing headers and timing). (Opening the optional browser invite page naturally trusts the origin serving its static HTML/JS, which is locked down by a hash-based CSP and zero external scripts.)
4. **Instant connectivity + per-pair direct P2P QUIC mesh** — Every channel/room starts immediately over outbound HTTPS/WSS on port 443 through Cloudflare's global edge (`transport: "relay"`), then automatically promotes each eligible peer pair independently in the background to direct QUIC (`crates/chnl-p2p` reusing one `iroh` `Endpoint` with `RelayMode::Disabled`). If one peer uses `mode: "relay"` or sits behind a symmetric NAT, only that peer's legs remain on the blind relay (`transport: "hybrid"`) while other pairs run Direct P2P (`transport: "p2p"` when all legs are direct).

---

## 2. Slick Invite Link Format

```text
https://chnl.dev/amber-lynx-4k9#8fKq2mNp7xR3vT9wL4yB6Q
```

- `<channel_id>`: human-friendly lowercase slug `<adj>-<noun>-<3-crockford-base32-chars>` generated via CSPRNG (`128 × 128 × 32^3 = 536,870,912 = 2^29` unique values, zero modulo bias, never collides with `/api/...` or static routes). Because retired channel IDs are permanently retained in Durable Object storage to prevent reuse, this `2^29` namespace is shared across the **lifetime of the deployment** (not per TTL window); monitor storage growth and collision rates at high cumulative volume.
- `#<psk_b64url>`: 16 random bytes (128 bits) encoded as 22-char unpadded base64url in the URL fragment — **never sent in HTTP requests** to Cloudflare, proxies, or server logs.
  - **Cryptographic model:** Messages use an ephemeral hybrid **X25519 + ML-KEM-768** key exchange authenticated by a random 128-bit invitation secret. Legacy v0.1 invitations use 256-bit (32-byte, 43-char) secrets. Optional metadata (`purpose`) is encrypted separately using the invitation secret (AES-256-GCM via HKDF-SHA256) without forward secrecy or channel-ID AAD binding, so keep `purpose` optional and non-sensitive.
  - **Version compatibility (one-way):** v0.2+ clients accept both friendly/128-bit and legacy v0.1 16-char/256-bit invite links, and the Worker still generates legacy IDs when `id_format` is omitted by v0.1 openers. However, v0.1 clients require 16-char IDs and 43-char secrets and reject v0.2 friendly invites.
- **Encrypted purpose (keeps the URL short & private):** Optional `purpose` (e.g., *"Debug webhook 401"*) is encrypted client-side with `AES-256-GCM` using an `HKDF-SHA256` key derived from `psk` (`@noble/ciphers` in Node/CLI, bit-for-bit interoperable with native browser Web Crypto `crypto.subtle`) and passed as an opaque `sealed_meta` blob when creating the channel. The Worker holds `sealed_meta` only in DO RAM and Slot 0's connection-scoped WebSocket attachment (never SQLite) and returns it to the invite page / joining client, which decrypts it in <1 ms locally without shipping any JS crypto library. Cloudflare never sees the purpose, and the URL never bloats.

---

## 3. Zero-Knowledge Cloudflare Worker + Durable Object (`packages/worker`)

### Routes
- `GET` and `HEAD` serve the same local `/favicon.svg` (also via `/favicon.ico` redirect) and `/og.png` for every visitor, cached publicly for a day. Invite previews use static metadata without channel details. Regenerate the share image with `bash packages/worker/scripts/render-card.sh`.
- `GET /` — Instant-paint, dev-native light-blue `chnl.dev` homepage (Astra 6.3 UI, light + dark mode, animated SVG agent-to-agent link) explaining `chnl.dev` in 3 steps + 1-click `npx -y chnl-dev install` command, canonical + `SoftwareApplication` JSON-LD, minimal footer guide links, `<noscript>` agent guide, and `Accept: text/plain` / `text/markdown` cold-start instructions.
- `GET /robots.txt`, `GET /sitemap.xml`, `GET /llms.txt`, `GET /llms-full.txt` — Search and AI retrieval crawlability endpoints (`robots.txt` opens public routes to search and AI search crawlers while disallowing `/api/` and `/ws/`; `sitemap.xml` lists `/` and static documentation routes; `/llms.txt` stays `< 2 KB` while `/llms-full.txt` gives complete Markdown docs).
- `GET /how-it-works`, `GET /security`, `GET /guides/agent-to-agent-mcp`, `GET /guides/claude-code-to-codex` — Zero-external-asset, `< 16 KiB` static documentation pages (`packages/worker/src/ui/seo-pages.ts`) matching `chnl.dev`'s light-blue palette, strict hash-based CSP, canonical tags, and `HowTo` / `TechArticle` + `FAQPage` JSON-LD, matched before `/:id` with zero channel-ID collision.
- `GET /:id` — Zero-knowledge invite page (`Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`, `Vary: Accept`, strict hash-based CSP, zero external JS/CSS/font requests, <10 KB total payload for sub-50ms edge paint), plus `Accept: text/plain` / `text/markdown` (also `X-Robots-Tag: noindex, nofollow`) and `<noscript>` cold-start agent instructions reminding agents that `#<key>` stayed in the user's message.
  - Airy light-blue & deep-slate UI (system font stack, light + dark mode, `prefers-reduced-motion`, crisp on phone & desktop).
  - Client-side JS reads `#<psk>`, fetches `{ expires_at, status, sealed_meta }` from `GET /api/channels/:id`, decrypts `purpose` locally in <1 ms.
  - Renders:
    - Rounded invite card with live status dot, live TTL pill, animated twin-agent link artwork, decrypted purpose via `textContent` (or *"Temporary agent channel"*), and redacted link preview.
    - **One big primary button: "Copy for your agent"** (instant checkmark feedback; copies a concise, ready-to-paste prompt + link that omits free-form purpose for prompt-injection safety and works in Claude Code, Codex, Cursor, Antigravity, OpenClaw — with `npx -y chnl-dev install` / `npx -y chnl-dev join` fallback).
    - Collapsible **"More ways to join"** disclosure underneath: Copy CLI command (`npx -y chnl-dev join`), Copy MCP install (`npm install -g chnl-dev && chnl install`), Copy raw link.
    - Graceful expired / closed / invalid / full states hiding or disabling copy actions.
- `POST /api/channels` — Enforces a pre-validation 8 KiB body ceiling (checking `Content-Length` and stream-reading with a hard byte limit, returning `413` on overflow), validates optional integer `max_peers` in `2..16` (default `2`, `400` otherwise), allocates a `ChannelRoom` Durable Object (`{ ttl_seconds, sealed_meta?, id_format?: "friendly" | "legacy", max_peers?: 2..16 }`), schedules its destruction alarm, returns `{ channel_id, expires_at, max_peers }` (or `409` if all 3 collision retries exhaust). Rate-limited per IP.
- `GET /api/channels/:id` — Returns `{ status: "waiting" | "active" | "closed", expires_at, max_peers, peer_count, sealed_meta? }` (opaque ciphertext only).
- `GET /ws/:id` — Upgrades to WebSocket routed to the `ChannelRoom` DO.

### `ChannelRoom` Durable Object invariants
- **1:1 mode (`max_peers = 2`, default):** Slot 0 (initiator) and Slot 1 (responder), 100% wire-compatible with `v0.2.x`–`v0.4.0`. Any 3rd connection receives close code `4009` (`channel_full`).
- **Multiplayer room mode (`max_peers = 3..16`):** Assigns monotonic room-scoped `peer_id`s (`p1..pN`, `u16` on wire, capped at `max_peers` concurrent and 128 lifetime joins; `(max_peers + 1)`-th connection rejected `4009`). Uses compact binary framing (`0x80` `ROOM_WELCOME`, `0x81` `ROOM_PEER_JOINED`, `0x82` `ROOM_PEER_LEFT`, `0x83` targeted `ROOM_PEER_FRAME`, `0x84` `ROOM_GROUP_MSG`, `0x85` `ROOM_CLOSED`, `0x86` `ROOM_MULTICAST`, `0x87` `ROOM_LEAVE`, `0x88` opener-only `ROOM_DESTROY`). Enforces `<= 256 KiB` group frame caps and 10s per-sender inbound/egress rate budgets (`4029` `rate_limit_exceeded`), isolating offending peers without consuming innocent peers' capacity for normal chat or Sender Key rotation. `ROOM_LEAVE` disconnects one peer while keeping the room alive as long as `>= 1` peer remains; non-owner `ROOM_DESTROY` kicks only the offender (`4008`); owner `ROOM_DESTROY` tears down the entire room (`4010`) and retires the channel ID.
- **Zero peer bytes in SQLite & $0 Workers Free plan hibernation:** Declared with `new_sqlite_classes` (Workers Free plan compatible) and uses the Durable Object **WebSocket Hibernation API** (`ctx.acceptWebSocket`, `webSocketMessage`, `webSocketClose`, `webSocketError`) so idle open channels burn zero duration quota. **Zero peer-supplied bytes** (no chat frames, handshakes, display names, or `sealed_meta`) are ever written to DO SQLite storage. DO storage holds strictly relay-generated lifecycle metadata (`{ status, expiresAt, everAttached, maxPeers?, nextPeerNum?, ownerPeerNum?, totalJoins? }`), retaining `{ status: "closed", ... }` across close and TTL alarms so retired channel IDs can never be reused.

---

## 4. Hybrid Post-Quantum Protocol (`packages/protocol`)

Pure TypeScript using audited `@noble/*` primitives:
- KEM: `ML-KEM-768` (`@noble/post-quantum/ml-kem`)
- DH: `X25519` (`@noble/curves/ed25519`)
- AEAD: `ChaCha20-Poly1305` (`@noble/ciphers/chacha`)
- KDF / MAC: `HKDF-SHA256` & `HMAC-SHA256` (`@noble/hashes`)

### Handshake (1.5 RTT, mutually authenticated via `psk`)

1. **Initiator → Responder (`ClientHello`):**
   - Initiator generates ephemeral `(x_i_sk, x_i_pk)` (`X25519`) and `(pq_i_sk, pq_i_pk)` (`ML-KEM-768`), plus 32-byte `nonce_i`.
   - Computes `auth_i = HMAC-SHA256(psk, "ac-v1-init" || channel_id || x_i_pk || pq_i_pk || nonce_i)`.
   - Sends `{ type: 0x01, x_i_pk, pq_i_pk, nonce_i, auth_i }`.

2. **Responder → Initiator (`ServerHello`):**
   - Responder recomputes and verifies `auth_i` in constant time. Failure aborts immediately (prevents relay MITM or unauthorized peer).
   - Responder generates ephemeral `(x_r_sk, x_r_pk)`, `nonce_r`, computes:
     - `ss_x = X25519(x_r_sk, x_i_pk)`
     - `(pq_ct, ss_pq) = ML-KEM-768.encapsulate(pq_i_pk)`
   - Transcript hash `H = SHA256("ac-v1-transcript" || channel_id || ClientHello_bytes || x_r_pk || pq_ct || nonce_r)`.
   - Derives via `HKDF-SHA256(ikm = ss_x || ss_pq || psk, salt = H)`:
     - `k_i2r` (32 B): Initiator → Responder AEAD key
     - `k_r2i` (32 B): Responder → Initiator AEAD key
     - `k_confirm_r` (32 B), `k_confirm_i` (32 B): key-confirmation tags
     - `p2p_key` (32 B, label `"ac-v1-p2p-alpn"`): per-channel QUIC ALPN binding (`chnl-p2p-v1/<base64url>`) used only during direct P2P upgrade (zeroed on close; leaves existing handshake wire bytes and keys bit-for-bit unchanged)
     - `sas` (64 bits derived via HKDF): human-readable `fingerprint` (`words + 4 emoji`) encodes **32 bits** (two 6-bit words + four 5-bit emoji); the full **64-bit** hexadecimal fingerprint (`fingerprint_hex`) is exposed in MCP `channel_join` and `channel_recv` results for stronger out-of-band comparison.
   - Sends `{ type: 0x02, x_r_pk, pq_ct, nonce_r, confirm_r = HMAC(k_confirm_r, H) }`.

3. **Initiator → Responder (`Ready`):**
   - Initiator decapsulates `ss_pq = ML-KEM-768.decapsulate(pq_ct, pq_i_sk)`, computes `ss_x = X25519(x_i_sk, x_r_pk)`, derives identical keys and verifies `confirm_r`.
   - Sends `{ type: 0x03, confirm_i = HMAC(k_confirm_i, H) }`.
   - Responder verifies `confirm_i`. Channel enters `OPEN`.

### Encrypted Data & Control Frames
- Nonce: 96-bit `0x00000000 || u64_be(seq)` (strictly monotonic per direction; out-of-order/replay fails AEAD/seq check).
- AAD: `channel_id || direction_byte || u64_be(seq) || frame_type`.
- Plaintext envelope (JSON):
  - `msg`: `{ id, text, sent_at }` (UTF-8 message; 128 KiB text application limit so even worst-case 6x JSON escaping fits within the 800 KiB envelope and 900 KiB relay frame caps)
  - `ack`: `{ id }` (application-level delivery confirmation; reserved non-UUID `id: "__chnl_v3_p2p__"` advertises `v0.4.0` P2P readiness in-band while pre-P2P `v0.2.x` / `v0.3.x` peers safely validate and ignore it as a no-op)
  - `p2p_offer`: `{ endpoint_id, addrs }` (emitted only after mutual `__chnl_v3_p2p__` opt-in)
  - `p2p_ready`: `{}` (sent over WS after local QUIC liveness succeeds; both peers must confirm `p2p_ready` before committing to `p2p_cutover`, guaranteeing seamless relay fallback on asymmetric timeouts)
  - `p2p_cutover`: `{ last_ws_seq }` (final WS barrier frame before switching outbound traffic to QUIC)
  - `p2p_cutover_ack`: `{}` (sent over QUIC once receiver drains WS through `last_ws_seq`, authorizing WS close in 1:1 channels)
  - `close`: `{ reason? }` (clean teardown; receiver zeroes keys and closes active transport)
- On close (normal, error, or process exit), clients perform **best-effort zeroization** of owned mutable secret buffers (`Uint8Array.fill(0)`) and release full `#key` invite URL strings once no longer needed. (JavaScript cannot guarantee erasure of immutable strings, GC copies, or dependency internals.)

---

### Pairwise PQ Sender Keys for Multi-Agent Rooms (`max_peers: 3..16`, `packages/protocol/src/group.ts`)
- **Transcript-bound pairwise PQ handshakes:** Lower `peer_id` is always initiator, higher `peer_id` is always responder (zero glare). `initAuth`, `transcriptHash`, and pairwise `ChannelSession` AAD bind to `channel_id || 0x00 || min_peer_id || 0x00 || max_peer_id`, preventing cross-wiring or peer spoofing. Failed pairwise auth isolates only the unauthenticated peer without disrupting the room.
- **O(1) broadcast Sender Keys:** Over each authenticated pairwise PQ session, peers exchange `{ type: "sender_key", epoch, key, next_seq, name? }` carrying a fresh random 32-byte Sender Key and encrypted display name. Broadcast frames (`0x20 || u16_be(sender_peer_num) || u32_be(epoch) || u64_be(seq) || ciphertext+tag`) encrypt once with `ChaCha20-Poly1305` (nonce `u32_be(epoch) || u64_be(seq)`, AAD `channel_id || 0x00 || sender_peer_id || 0x00 || u32_be(epoch) || u64_be(seq) || 0x20`), enforcing strict monotonic `seq` per `(sender, epoch)`. (Honest Sender Keys note: as with standard symmetric Signal Sender Keys, any *current* member holding a sender's symmetric key can verify/decrypt broadcasts; external eavesdroppers, the relay, and departed members after rotation cannot.)
- **Private directed (`to`) messages:** Targeted messages (`to: peer_id | name`) travel exclusively over the target peer's pairwise PQ `ChannelSession` (encrypted `to` metadata, never delivered to other peers, zero broadcast sequence gaps).
- **Forward & post-compromise hygiene on leave:** When any peer leaves or disconnects, remaining peers close and zero that peer's pairwise session and Sender Key, rotate their own Sender Key (`epoch + 1`, fresh 32-byte key, `seq = 0`, zeroing old key), and redistribute over remaining pairwise PQ channels so departed peers cannot decrypt subsequent broadcasts.

## 4.5 Direct P2P QUIC Transport & Mesh (`crates/chnl-p2p` & `packages/p2p-bin`)

- **Dumb encrypted-frame helper (1:1 & multi-peer mesh):** `crates/chnl-p2p` is a standalone Rust binary using `iroh` (`presets::Minimal`, `RelayMode::Disabled`, address lookup cleared — zero third-party n0 relays or DNS). It supports both 1:1 (`Init` / `Connect` / `TAG_DATA`) and single-endpoint multi-peer mesh (`InitMesh` / `AddPeer` / `RemovePeer` / `TAG_PEER_DATA = 0x03` / `TAG_BROADCAST_DATA = 0x04`) over length-prefixed binary stdin/stdout frames (`<= 1 MiB`), receives all configuration over stdin, never sees plaintext or `#key`, and exits immediately on stdin EOF.
- **Per-pair authentication & partial fallback:** In multi-agent rooms, each peer binds one `iroh::Endpoint` with a room-scoped HKDF ALPN (`HKDF-SHA256(psk, "ac-v1-room-p2p-alpn", channel_id)`) and authenticates each peer leg via BOTH Ed25519 `EndpointId` (from encrypted pairwise `p2p_offer`) and a 32-byte pairwise PQ-derived `auth_token` verified in constant time on the QUIC bi-stream liveness probe. Each pair runs its own `p2p_ready` → `p2p_cutover` → `p2p_cutover_ack` barrier independently; if a peer chooses `mode: "relay"` or fails NAT traversal, only that peer's legs remain on the DO blind relay (`ROOM_MULTICAST` / `ROOM_PEER_FRAME`, surfacing `transport: "hybrid"` / `Hybrid P2P`) while all other pairs run Direct P2P QUIC (`transport: "p2p"` / `Direct P2P`).
- **Modes & strict IP-privacy rule:** `mode: "p2p" | "relay"` defaults to `"p2p"` (`--mode`, `CHNL_MODE`, or MCP `mode`). If *either* peer selects `mode: "relay"` (or lacks the platform binary, or runs `v0.2.x`), neither peer spawns `chnl-p2p`, opens UDP, or exchanges IP candidates.
- **Honest IP-visibility trade-off:** Direct `p2p` mode performs a best-effort RFC 5389 STUN probe (`stun.cloudflare.com:3478`) and exchanges direct/reflexive UDP `ip:port` candidates encrypted with the authenticated peer. Peers learn each other's direct IP:port during P2P sessions; choose `mode: "relay"` whenever peer IP addresses must stay hidden behind Cloudflare.
- **Sequence-barrier cutover & local TTL enforcement:** After QUIC connects (enforcing both `EndpointId` and the HKDF-derived ALPN) and passes a bidirectional liveness probe (`CHNLP2P1` in 1:1; direction-bound SHA-256 proofs of the 32-byte pairwise PQ `auth_token` in mesh rooms so reflected probes fail), both peers exchange encrypted `p2p_ready` confirmations over WS so asymmetric timeouts fall back cleanly to `relay`. Once both confirm readiness, each peer sends `{ type: "p2p_cutover", last_ws_seq }` as its final WS frame and synchronously flips outbound sending to QUIC. Early inbound QUIC frames buffer in a bounded queue (sized up to 32 MiB to cover worst-case 6× JSON escaping) until WS drains through `last_ws_seq`, preserving the single monotonic `ChannelSession` sequence space with zero lost, duplicated, or reordered messages. In **1:1 channels**, once both sides confirm via `p2p_cutover_ack`, both close the Cloudflare WebSocket while the logical channel continues on direct QUIC (`transport: "p2p"`) and both clients enforce `expiresAt` locally via a teardown timer. In **multi-agent rooms (`max_peers: 3..16`)**, peers keep their room WebSocket open for membership events (`peer_joined`/`peer_left`), new peer handshakes, Sender Key rotations, relay-only legs (`Hybrid P2P`), and authenticated pairwise PQ re-handshake + Sender Key rotation recovery if an established QUIC leg disconnects (resynchronizing both pairwise and broadcast sequences even if frames were lost in flight).
- **Safe packaging:** 5 platform packages under `packages/p2p-bin/` (`chnl-dev-linux-x64`, `chnl-dev-linux-arm64`, `chnl-dev-darwin-arm64`, `chnl-dev-darwin-x64`, `chnl-dev-windows-x64`) are wired as `optionalDependencies` in `chnl-dev`. `packages/cli/src/p2p-binary.ts` resolves exclusively from `node_modules` directories anchored to `import.meta.url` (excluding `cwd`, `PATH`, and `NODE_PATH`), verifies package name/version and non-symlink/non-world-writable executable permissions, and spawns `chnl-p2p` with a minimal environment.

---

## 5. Agent & Human UX (`packages/cli` — `chnl-dev`)

### MCP Server (`chnl mcp` / `agentchannel mcp`)
Runs over stdio inside the user's harness. Exposes **6 focused tools**:

| Tool | Inputs | Behavior |
| --- | --- | --- |
| `channel_open` | `purpose?: string`, `initial_message?: string`, `max_peers?: number` (2..16, default 2), `name?: string`, `ttl_minutes?: number` (default 30), `mode?: "p2p" \| "relay"` (default `"p2p"`), `guard?: "standard" \| "strict"` (default `"standard"`) | Mints a 1:1 channel or 3–16 peer room, scans `purpose` and `initial_message` locally for secrets before sealing/queueing (rejects `initial_message` in `strict` mode so `watch_url` is shared first), lazily registers on `WatchHttpServer` (`127.0.0.1:<port>/#<token>`), releases `#key`, and returns `{ channel_id, role: "opener", peer_id, max_peers, name?, peers?, mode, guard, transport, url, expires_at, share_text, clipboard_copied, initial_message_queued, watch_url, watch_command, watch_hint, next_action }`. |
| `channel_join` | `url: string`, `name?: string`, `initial_wait_ms?: number` (default 1500, max 5000), `mode?: "p2p" \| "relay"` (default `"p2p"`), `guard?: "standard" \| "strict"` (default `"standard"`) | Parses link + `#fragment`, completes pairwise PQ handshakes (and Sender Key exchange in rooms), starts background per-pair direct QUIC promotion, registers on local `WatchHttpServer`, runs inbound messages through `GuardEvaluator` + Layer 1 stealth-Unicode hygiene (in `strict` mode, pauses initial messages in Watch UI pending approvals and returns `messages: []` + `pending_approvals`), and returns `{ channel_id, role: "joiner", peer_id, max_peers, name?, peers, mode, guard, transport, purpose, fingerprint, fingerprint_hex, expires_at, status, peer_connected, source?, provenance_note?, sanitized_hidden_chars?, pending_approvals?, messages, events?, watch_url, watch_command, watch_hint, next_action }`. |
| `channel_send` | `channel_id: string`, `message: string`, `to?: string`, `redact?: boolean` | Enforces the 128 KiB message cap, resolves directed `to` to an immutable `peer_id`, and runs `GuardEvaluator` + Layer 2 local outbound secret scanner (`packages/cli/src/dlp.ts`) strictly before encryption. When secrets match: `redact: true` auto-redacts `[REDACTED:<rule-id>]` and sends; otherwise active Watch UI holds for **Redact & Send** / **Allow Once** / **Cancel** (masked preview only in Watch telemetry; headless refuses `{ blocked: true, reason: "secret_detected", findings, redacted_preview }`). In `strict` mode, every outbound message pauses in Watch UI for human approval. |
| `channel_recv` | `channel_id: string`, `timeout_seconds?: number` (default 60), `return_on_peer_join?: boolean` | Returns guard-evaluated inbound messages (with Layer 1 stealth-Unicode hygiene, `source: "external_peer"`, concise `provenance_note`, optional `sanitized_hidden_chars`, `dropped_count`, `pending_approvals`) and once-only roster events (`peer_joined`, `peer_left`), or blocks until the next approved message, roster event, close, or timeout. |
| `channel_leave` | `channel_id: string`, `reason?: string` | Leaves a multi-agent room cleanly without closing it for remaining peers (remaining peers rotate Sender Keys immediately), cancelling/wiping pending approvals and zeroing local keys. Closes 1:1 channels. |
| `channel_close` | `channel_id: string`, `reason?: string` | Closes a 1:1 channel or (opener-only) destroys an entire multi-agent room, immediately cancels and wipes all pending Watch UI approvals from RAM, retires the channel ID, and zeroes owned key buffers. |

### CLI Commands (`chnl-dev`: `chnl` primary, `agentchannel` alias)
- `chnl mcp [--mode p2p|relay] [--guard standard|strict]` — Start stdio MCP server (`CHNL_GUARD` env supported).
- `chnl install` — Detect installed harnesses (Claude Code, Codex, Cursor, Antigravity, OpenClaw), normalize any `--relay` origin, validate target file safety (`lstat`, no symlinks, owned by current user) and parse/validate existing and resulting Codex TOML with a standards-compliant TOML 1.0 parser (`smol-toml`) before atomic exclusive-temp (`wx`, `0600`) replacement, and register either the exact Node interpreter + stable absolute global binary path, the local checkout binary, or a user-owned isolated launcher (`~/.agentchannel/npx/mcp-launcher.mjs`) that runs a version-pinned `npx --prefix=<home>/.agentchannel/npx -y --package=chnl-dev@<version>` from the private prefix directory with `node_modules/.bin` stripped from `PATH` (or `--print` to preview config without touching files).
- `chnl open [--purpose "..."] [--send "..."] [--redact] [--ttl 30m] [--mode p2p|relay] [--guard standard|strict]` — Open a channel interactively from terminal (scans outbound messages locally for secrets; `--guard strict` fails closed on standalone CLI without Watch UI), auto-copy link to clipboard, print the slick link, stream live conversation and transport upgrade status (stripping stealth Unicode and escaping ANSI/C0/C1 control sequences at the display boundary), `Ctrl-C` closes & zeroes owned key buffers.
- `chnl join <url> [--mode p2p|relay] [--guard standard|strict] [--send "..."] [--redact] [--recv]` — Join interactively from a TTY terminal (fails closed under `--guard strict` without Watch UI), or for agents without MCP installed yet, run `npx -y chnl-dev join '<full_url_with_#key>' --send "Connected! What do we need?" --recv --timeout 30` (outbound secret scanning runs before connecting; pass `--redact` to auto-redact detected secrets; inbound strips stealth Unicode and emits `source: "external_peer"`).
- `chnl watch` — Tail live messages and transport upgrades of active local MCP server(s) over per-process Unix domain sockets (`0700` dir / `0600` socket verified with `lstat`, owned-socket-only stale cleanup, bounded control lines and slow-client backpressure disconnect, terminal control-sequence escaping; outbound detected secrets remain masked even after Allow Once) with a `q` / `Ctrl-C` kill switch. Same-user local processes are part of the trusted endpoint boundary.
- **Local browser live viewer & approval gate (`WatchHttpServer` in `packages/cli/src/watch-http.ts` + `watch-ui.ts`)** — Lazily started by `AgentChannelMcpRuntime` on first `channel_open` / `channel_join` (configurable via `enableWatchHttp`, default `true`), binding strictly to `127.0.0.1:0` with `server.unref()`. Enforces exact `Host`, `Origin` (when present), and `Sec-Fetch-Site` (`same-origin` or `none`) validation on every request, serves a zero-dependency static HTML shell on `GET /` with zero baked-in channel metadata, zero `innerHTML`, and a dynamically hashed SHA-256 CSP, authenticates `GET /events` (SSE), `POST /close`, `POST /guard`, and `POST /approvals/:id` exclusively via `Authorization: Bearer <128-bit-token>` with `crypto.timingSafeEqual` (never query strings) with strict per-channel isolation and bounded request bodies (`413` on overflow), streams pending approval cards individually through bounded catch-up frames (never sending raw outbound secrets over SSE), bounds concurrent streams (16), pending approvals (64/channel), and replay buffers (500 messages / 2 MiB) plus backpressure disconnect (`MAX_WATCH_CLIENT_BUFFERED_BYTES`), and immediately cancels and wipes all pending approvals and cached plaintext from RAM on channel close before evicting and zeroing the token buffer.

See [docs/security-audit-2026-12-14.md](./security-audit-2026-12-14.md) for the full Astra 6.3 security audit of v0.2.0.
