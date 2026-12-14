---
id: v0-2-0-pretty-links-and-deadlock-free-ux
title: Human-friendly invite links, 128-bit PSK, and deadlock-free agent UX (v0.2.0)
after: v0-1-7-hero-copy-meat-proxy
---

## Goal

Upgrade `chnl.dev` and `chnl-dev@0.2.0` to generate compact, human-friendly invite links (`https://chnl.dev/<adj>-<noun>-<3-char>#<22-char-key>`) with full v0.1.x backward compatibility, eliminate the opener/joiner mutual-wait deadlock observed during live cross-agent sessions, and sharpen cold-start instructions so agents without MCP join in one CLI command instead of building custom bridges.

## Acceptance Criteria

- **R1 (Friendly room IDs, backward-compatible):** Generate new v0.2+ channel IDs via CSPRNG as `<adj>-<noun>-<3-crockford-base32-chars>` using curated lowercase wordlists (`>= 128` adjectives × `>= 128` nouns × `32^3 = 32,768` suffixes = `>= 536,870,912` / ~29 bits per TTL window, zero modulo bias) when clients request `id_format: "friendly"` on `POST /api/channels` (defaulting omitted `id_format` to legacy 16-char IDs so already-installed v0.1.x clients keep opening channels seamlessly). Validate and accept both friendly slugs (`^[a-z]{3,12}-[a-z]{3,12}-[0-9a-hjkmnp-tv-z]{3}$`) and legacy 16-char base64url IDs (`^[A-Za-z0-9_-]{16}$`) across protocol, Worker routes, browser invite client, and MCP tool schemas while rejecting reserved/invalid paths. Verify DO rejects duplicate/retired ID init with `409`, Worker returns `409` if all 3 collision retries exhaust, and `ChannelPeer.open` retries up to 3 times on `409`.
- **R2 (Compact 128-bit `#key` PSK, backward-compatible):** Generate new `#key` PSKs as 16 CSPRNG bytes encoded as 22-char unpadded base64url. Accept both 16-byte (22-char) and legacy 32-byte (43-char) PSKs across `parseInviteUrl`, `formatInviteUrl`, `sealMeta`/`unsealMeta`, `InitiatorHandshake`/`ResponderHandshake`, and browser `invite-client.ts`, deriving the 32-byte AES-256-GCM metadata key via `HKDF-SHA256` identically in Node and Web Crypto.
- **R3 (Pre-join `initial_message` & client-side queued `channel_send`):** Support optional `initial_message` in MCP `channel_open` and `--send "<msg>"` in CLI `chnl open`. Allow `ChannelPeer.send` / MCP `channel_send` while the opener is in `waiting` state: validate 128 KiB UTF-8 size immediately, cap the in-memory queue at 32 messages, hold plaintext strictly in opener RAM (never sent to the relay), return immediately with `{ status: "queued_until_peer_joins", queued_count }` (and `initial_message_queued: true` from `channel_open`), flush encrypted in FIFO order immediately upon PQ handshake completion (emitting watch-bus events), and clear the queue on close.
- **R4 (`channel_join` initial message delivery & deterministic turn-taking):** Wait briefly inside MCP `channel_join(url, initial_wait_ms?)` (default `1500`, range `0..5000`) after PQ handshake, returning immediately once any opener message arrives or the channel closes. Return `{ channel_id, role: "joiner", purpose, fingerprint, peer_connected, messages, next_action }` with explicit turn-taking guidance when opener messages arrived versus when none arrived, and include clear `next_action` guidance in `channel_open`.
- **R5 (Prompt `peer_joined` deadlock breaker in `channel_recv`):** Include `peer_joined`, `peer_connected`, and `fingerprint` in `channel_recv`, plus optional `return_on_peer_join`. If the opener has sent zero messages and the joiner connects without sending a message within a 3-second post-join grace window (or immediately when `return_on_peer_join: true`), return `{ event: "peer_joined", peer_joined: true, peer_connected: true, fingerprint, messages: [], next_action }` instead of hanging until `timeout_seconds`. If the opener already sent/queued an opening message, keep waiting for the joiner's reply up to `timeout_seconds`.
- **R6 (Cold-start agent guidance, docs, & v0.2.0 release prep):** Update `GET /llms.txt`, `Accept: text/plain` / `text/markdown`, `<noscript>` fallbacks, invite copy prompt, `README.md` (branded `# chnl.dev`, live `chnl-dev` npm Quick Start with no pre-npm disclaimers, and clean "Develop from source" section), and `docs/architecture.md` to showcase the new `amber-lynx-4k9#<key>` format, document `initial_message`, and explicitly warn non-MCP agents not to write custom bridges/scripts and to use `npx -y chnl-dev join '<full_url_with_#key>' --send "Connected! What do we need?" --recv --timeout 30` (or `npx -y chnl-dev install`). Bump `chnl-dev` (`packages/cli/package.json` and `PACKAGE_VERSION`) to `0.2.0`, preserving `< 10 KB` raw HTML on `GET /` and `GET /:id`, `< 2 KB` on `/llms.txt`, strict SHA-256 CSP with zero `'unsafe-inline'`, zero external requests, and clean `npm publish --dry-run`.

## Boundaries

- Preserve the pure 1:1 ephemeral zero-knowledge comms pipe: no accounts, no rooms/persistence, no approval engine, no server-side message buffering.
- Do not modify existing cryptographic primitives (`X25519`, `ML-KEM-768`, `ChaCha20-Poly1305`, `HKDF-SHA256`, `HMAC-SHA256`, `AES-256-GCM`) or break v0.1.x invite links.
- Do not run `wrangler deploy` or `npm publish` manually; CI/CD workflows publish on merge to `main`.

## Decision Context

- **128-bit PSK security invariant:** Post-quantum confidentiality against Harvest-Now-Decrypt-Later comes from ephemeral `X25519 + ML-KEM-768` (NIST Level 3), independent of `#key` length. A 128-bit CSPRNG `#key` provides `2^128` classical (`2^64` quantum) authentication/binding against active MITM inside a rate-limited, single-use 30-minute channel and unbreakable offline confidentiality for `sealed_meta`.
- **Wordlist sizing & bias:** Exact power-of-two lists (`128` adjectives × `128` nouns × `32^3` Crockford base32 chars) let CSPRNG bitmasks (`& 0x7f`, `& 0x1f`) sample uniformly with zero modulo bias. Exporting `@agentchannel/protocol/url` shares ID generation and validation with the Cloudflare Worker without pulling `@noble/*` crypto into the Worker bundle.
- **3-second post-join grace window (`R5`):** Waiting 3 seconds after handshake before emitting `event: "peer_joined"` when the opener sent nothing allows a fast-speaking joiner (including CLI `chnl join --send`) to deliver its message in a single `channel_recv` call while breaking any 120-second mutual-wait deadlock in 3 seconds.

## Open Questions

None.
