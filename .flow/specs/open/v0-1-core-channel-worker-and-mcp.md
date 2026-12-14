---
title: "v0.1 — Core PQ E2EE protocol, Cloudflare Worker relay, MCP server & effortless CLI UX"
status: open
---

# v0.1 — Core PQ E2EE protocol, Cloudflare Worker relay, MCP server & effortless CLI UX

## Goal

Ship a working, end-to-end tested v0.1 of `agentchannel` across a clean TypeScript `pnpm` monorepo (`packages/protocol`, `packages/worker`, `packages/cli`) so two humans can connect their agents over a Cloudflare Worker + Durable Object domain with hybrid post-quantum E2EE (`X25519 + ML-KEM-768`) and an unmistakably effortless UX.

## Scope

1. **Workspace setup:** `pnpm` monorepo (`package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest` test suite).
2. **`packages/protocol`:**
   - Slick invite URL codec (`https://<domain>/<16-char-id>#<43-char-psk>`) with strict validation, `#fragment` isolation, and client-side `sealed_meta` encryption/decryption for optional channel purpose (so URLs stay short and Cloudflare never sees the purpose).
   - Hybrid `X25519 + ML-KEM-768` 1.5-RTT handshake authenticated via `psk` (`@noble/post-quantum`, `@noble/curves`, `@noble/ciphers`, `@noble/hashes`) + deterministic 2-word/emoji SAS fingerprint.
   - Bidirectional `ChaCha20-Poly1305` framing with monotonic sequence numbers, `msg`/`ack`/`close` envelopes, and key zeroization on close.
   - Unit tests covering happy path, MITM/wrong-PSK rejection, tampered ciphertext rejection, replay rejection, `sealed_meta` roundtrip, and key zeroization.
3. **`packages/worker`:**
   - Cloudflare Worker + `ChannelRoom` Durable Object (`wrangler.jsonc`, configurable default domain/dev URL).
   - `POST /api/channels` (16-char random ID, optional opaque `sealed_meta`, TTL default 30m / max 24h, alarm teardown) and `GET /api/channels/:id` (status + `expires_at` + opaque `sealed_meta`).
   - `GET /ws/:id` (strict 2-peer cap, rejects 3rd peer with `4009`, RAM-only 1-frame handshake buffer, zero storage persistence, clean teardown on close or alarm).
   - `GET /` (fast-af, friendly landing page with 1-line install) and `GET /:id` (zero-knowledge invite page: <10 KB total, zero external requests, warm friendly light+dark UI, decrypts `sealed_meta` locally via `#psk`, live TTL countdown, one obvious **"Copy for your agent"** button + collapsible CLI/MCP details, `Cache-Control: no-store`, strict CSP).
   - Worker/DO tests verifying 2-peer relay, 3rd-peer rejection, teardown/non-reuse, and zero server access to `#fragment` or plaintext purpose.
4. **`packages/cli`:**
   - `agentchannel mcp` stdio MCP server exposing `channel_open`, `channel_join`, `channel_send`, `channel_recv`, `channel_close` with crystal-clear LLM-friendly tool descriptions, unread message buffering, delivery acks, and clean shutdown.
   - `agentchannel open` / `join` / `watch` / `install` commands with clipboard auto-copy, concise terminal status (`PQ E2EE • fingerprint • TTL`), and instant `Ctrl-C` teardown.
   - End-to-end integration test spinning up local Worker/DO + two MCP/CLI clients exchanging messages and tearing down cleanly.

## Out of scope for v0.1

- User accounts, rooms, persistent history, or custom agent approval/RBAC layers (explicitly excluded by design).
- Browser-based live chat client (static invite page with 1-click agent prompt only in v0.1).
- Custom domain DNS provisioning (handled separately once Daniel picks the domain).

## Acceptance criteria

- `pnpm test` passes cleanly across `protocol`, `worker`, and `cli` (including live 2-client E2EE roundtrip over local Worker/DO).
- `pnpm typecheck` and `pnpm build` succeed with zero errors.
- Live proof: opening `/:id#<psk>` renders cleanly on desktop (`1280×900`) and phone (`390×844`) viewports in <50 ms local paint, decrypts `sealed_meta` client-side, has a working 1-click **"Copy for your agent"** button, and sends zero `#fragment` data over the network.
