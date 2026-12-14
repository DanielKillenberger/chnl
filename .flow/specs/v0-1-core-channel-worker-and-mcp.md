---
id: v0-1-core-channel-worker-and-mcp
title: "v0.1 — Core PQ E2EE protocol, Cloudflare Worker relay, MCP server & effortless CLI UX"
---

## Goal

Ship a working, end-to-end tested v0.1 of `agentchannel` across a TypeScript `pnpm` monorepo (`packages/protocol`, `packages/worker`, `packages/cli`) so two humans can connect their AI agents over a zero-knowledge Cloudflare Worker + Durable Object relay with hybrid post-quantum E2EE (`X25519 + ML-KEM-768`) and an effortless, fast UX.

## Acceptance Criteria

- **R1:** `pnpm` workspace (`package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest`) builds, typechecks, and runs all package suites cleanly (`pnpm typecheck`, `pnpm build`, `pnpm test` exit 0).
- **R2:** `packages/protocol` implements slick invite URL encoding/decoding (`https://<domain>/<16-char-id>#<43-char-psk>`) with strict validation, `#fragment` isolation, and client-side `sealed_meta` encryption/decryption for optional channel purpose so URLs stay short and the relay never sees plaintext purpose or `psk`.
- **R3:** `packages/protocol` implements the hybrid `X25519 + ML-KEM-768` 1.5-RTT handshake authenticated via `psk` using audited `@noble/*` primitives, deterministic SAS fingerprint (`words` + 4 emoji + hex), bidirectional `ChaCha20-Poly1305` framing with monotonic sequence numbers and `msg`/`ack`/`close` envelopes, and key zeroization on close; unit tests verify happy path, MITM/wrong-PSK rejection, tampered ciphertext rejection, replay/out-of-order rejection, `sealed_meta` roundtrip, and key zeroization.
- **R4:** `packages/worker` implements the Cloudflare Worker + `ChannelRoom` Durable Object (`wrangler.jsonc`), `POST /api/channels` (16-char random ID, optional opaque `sealed_meta`, TTL default 30m / max 24h, alarm teardown, per-IP rate limiting), `GET /api/channels/:id`, and `GET /ws/:id` (strict 2-peer cap rejecting a 3rd peer with close code `4009`, RAM-only 1-frame handshake buffer <= 8 KiB, zero message storage persistence, clean non-reusable teardown); Worker/DO tests verify 2-peer relay, 3rd-peer rejection, teardown/non-reuse, and zero server access to `#fragment` or plaintext purpose.
- **R5:** `packages/worker` serves an instant-paint landing page (`GET /` with 1-line install) and a zero-knowledge invite page (`GET /:id`) strictly `< 10 KB` total with zero external requests, warm light+dark UI, `Cache-Control: no-store`, strict CSP, local `sealed_meta` decryption via `#psk`, live TTL countdown, one primary **"Copy for your agent"** button, and collapsible CLI/MCP options.
- **R6:** `packages/cli` implements the `agentchannel mcp` stdio MCP server (`channel_open`, `channel_join`, `channel_send`, `channel_recv`, `channel_close`) with unread message buffering, delivery acks, MCP logging notifications, and clean shutdown, plus `open`, `join`, `watch` (`0600` local Unix socket with `q`/`Ctrl-C` kill switch), and `install` commands with clipboard auto-copy and concise status output (`PQ E2EE • fingerprint • TTL`).
- **R7:** End-to-end tests spin up the local Worker/DO and verify two real MCP/CLI clients exchanging PQ-encrypted messages and tearing down cleanly.
- **R8:** Live browser proof confirms `GET /` and `GET /:id#<psk>` render cleanly on desktop (`1280×900`) and phone (`390×844`) viewports with zero horizontal overflow, local `sealed_meta` decryption, working 1-click **"Copy for your agent"**, and zero `#fragment` network leakage.

## Boundaries

- Pure comms channel only: no user accounts, workspaces/rooms, persistent message history, or custom agent approval/RBAC layers (each agent harness applies its own approval mode).
- No browser-based live chat client in v0.1 (static zero-knowledge invite page with 1-click agent copy flow only).
- Live Worker production deployment & npm registry publishing are handled separately after review/merge (wrangler custom domain route for `chnl.dev` and Workers Free plan SQLite/Hibernation config ship in v0.1).

## Decision Context

- **`sealed_meta` cipher (`AES-256-GCM` + `HKDF-SHA256`):** Channel transport framing uses `@noble/ciphers` `ChaCha20-Poly1305`, while optional `sealed_meta` (encrypting the channel purpose for the invite page) uses `HKDF-SHA256` + `AES-256-GCM` (`@noble/ciphers/aes.js` in Node/CLI, bit-for-bit interoperable with native browser Web Crypto `crypto.subtle`). Bundling `@noble/ciphers/chacha.js` into the inline browser script measured `10,484` bytes raw before any HTML/CSS, which would exceed the `< 10 KB` raw page budget. Native Web Crypto keeps zero custom crypto, 0 bytes of bundled JS crypto, sub-millisecond decryption, and total raw invite HTML under 10 KB (`~9.9 KB`, inline script `4,489` bytes). Because `POST /api/channels` mints `channel_id` on the server after receiving `sealed_meta`, the metadata key derives solely from the per-channel 256-bit `psk` with `info = aad = "ac-v1-meta"`.
- **Production domain (`https://chnl.dev`) & $0 Cloudflare Workers Free plan hosting:** Configured `chnl.dev` as the default production domain in `packages/cli/src/config.ts` (`DEFAULT_RELAY_URL`) and `packages/worker/wrangler.jsonc` (`routes: [{ pattern: "chnl.dev", custom_domain: true }]`). Declared the Durable Object migration with `"new_sqlite_classes": ["ChannelRoom"]` (required on Workers Free plan to avoid error 10097) and implemented `ChannelRoom` using the Durable Object **WebSocket Hibernation API** (`ctx.acceptWebSocket`, `webSocketMessage`, `webSocketClose`, `webSocketError`) so idle channels burn zero duration quota. Zero peer-supplied bytes (chat frames, `ClientHello`, or `sealed_meta`) are ever written to DO SQLite storage: the initiator waits for a 1-byte `0x00` peer-attached signal before sending `ClientHello` (with an optional RAM-only 1-frame buffer for eager senders), `sealed_meta` stays in V8 RAM + Slot 0's ephemeral WebSocket attachment, and DO storage retains only minimal relay-generated lifecycle status (`{ status, expiresAt, everAttached }`, keeping `status: "closed"` after close/alarm so expired/closed IDs can never be reused).
- **Distribution for private v0.1 repo:** Because `agentchannel` on npmjs.org belongs to an unrelated package and this repository is private during v0.1, `packages/cli` bundles `@agentchannel/protocol` into a standalone tarball (`pnpm --filter agentchannel pack`) with zero private workspace dependencies, `install.ts` registers the installed binary path directly, and web UI/README instruct tarball install (`npm i -g ./agentchannel-0.1.0.tgz && agentchannel install`) until an npm package name is chosen and published.

## Open Questions

None.
