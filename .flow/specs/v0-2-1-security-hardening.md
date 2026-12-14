---
id: v0-2-1-security-hardening
title: Security hardening addressing Astra 6.3 audit of v0.2.0 (v0.2.1)
after: v0-2-0-pretty-links-and-deadlock-free-ux
---

## Goal

Harden `chnl.dev` and `chnl-dev@0.2.1` across the application, runtime, installer, Worker, documentation, and CI/CD boundaries identified in the Astra 6.3 security audit ([docs/security-audit-2026-12-14.md](../../docs/security-audit-2026-12-14.md)), while preserving the exact wire protocol, compact `https://chnl.dev/<slug>#<22-char-key>` URL format, legacy v0.1 invite support, and fast zero-friction UX.

## Acceptance Criteria

- **R1 (Audit record retention):** Copy the full Astra 6.3 security audit report verbatim into `docs/security-audit-2026-12-14.md`.
- **R2 (H1 — MCP channel identity isolation):** Reject duplicate active or in-flight `channel_id` registrations in `AgentChannelMcpRuntime` (reserving IDs during async `channel_join`, rejecting collisions on `channel_open`, and releasing reservations on failure) so a second relay origin with the same ID can never overwrite or hijack an active peer. Make all channel deletions conditional on the exact `ChannelPeer` instance.
- **R3 (H2 — Safe persistent MCP executable resolution):** Prevent globally registered MCP servers from executing a project-local `node_modules/.bin/chnl-dev` inside untrusted repositories. Prefer a stable absolute user-controlled binary path when installed globally; when falling back to `npx`, pin the exact `PACKAGE_VERSION` (`--package=chnl-dev@0.2.1`) and isolate package/bin resolution to a user-owned private `--prefix` directory (`~/.agentchannel/npx`) so `libnpmexec` cannot pick up `cwd/node_modules/.bin/chnl-dev`, `cwd/node_modules/chnl-dev`, `cwd/package.json#bin`, or `cwd/.npmrc`. Update docs/UI MCP config snippets where applicable and verify with an automated regression test using decoy local `node_modules/.bin/chnl-dev` in a temp `cwd`.
- **R4 (M1 — Bounded inbound plaintext queues & watch backpressure):** Bound `ChannelPeer` unread inbound messages by count (`MAX_UNREAD_MESSAGES`) and total UTF-8 bytes (`MAX_UNREAD_BYTES`), closing the channel cleanly (`inbound_queue_overflow`) without sending a false delivery ack on overflow. Bound `recv()` batch size (`MAX_RECV_BATCH`). Ensure interactive CLI consumes each message once without retaining it in `unread`. Bound incoming watch control-line buffers (`MAX_WATCH_CONTROL_LINE_BYTES`) and disconnect slow watch clients when buffered output exceeds `MAX_WATCH_CLIENT_BUFFERED_BYTES`.
- **R5 (M2 — Connect & handshake timeout cleanup):** Keep an `error` listener attached through `ws.terminate()` on WebSocket connect timeout so `ws@8.23.2` cannot emit an unhandled EventEmitter error crashing the MCP server. Ensure `ChannelPeer.join()` (and `ChannelPeer.open()`) always closes/cleans up the socket/peer on handshake timeout or any failure.
- **R6 (M3 — Relay origin, redirect, timeout & response bounds):** Normalize relay origin via `normalizeRelayOrigin` before the first HTTP request (`ChannelPeer.open`, `resolveRelayUrl`, `runInstall`). Require `https://` by default, allowing `http://` only for explicit loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) across both relay origins and `parseInviteUrl`. Enforce `redirect: "error"`, explicit HTTP request timeouts, bounded response body reads, and runtime `zod` schema validation on relay JSON responses instead of unchecked casts.
- **R7 (M5 — Remove plaintext previews from default MCP logs):** Strip `preview: msg.text.slice(0, 120)` from default MCP logging notifications in `mcp-server.ts`; emit only `event`, `channel_id`, and message byte `length`.
- **R8 (M6 — Terminal control-character sanitization):** Escape ANSI/C0/C1 control characters (and visibly delimit embedded newlines/CR/tabs and bidi controls) at the terminal presentation boundary for untrusted peer text, purpose, close reasons, and remote errors in `cli.ts` / `client.ts`, while keeping authenticated protocol bytes and structured MCP JSON results unmodified.
- **R9 (M7 — Pre-validation Worker body limits & Node WS bounds):** Enforce a strict byte ceiling (`MAX_CREATE_BODY_BYTES`) before fully buffering `POST /api/channels` in `packages/worker/src/index.ts` (check `Content-Length` and stream-read with a hard byte limit, returning `413`). Configure Node `ws` client with `maxPayload: 1_048_576` and `perMessageDeflate: false`.
- **R10 (L1 — Watch socket ownership & cleanup):** Use `lstat` in `watch-bus.ts` (and `cli.ts` discovery) to verify directory ownership, non-symlink type, and permissions; fail closed on unsafe paths; restrict stale unlink to owned Unix socket files; never `chmod` arbitrary pre-existing supplied parent directories.
- **R11 (L2 — Installer filesystem & TOML safeguards):** Create installer temp files with exclusive-open flags (`flag: "wx"`, mode `0o600`), verify target file/directory safety via `lstat` (no symlinks, regular file, owned by current user on POSIX), and validate resulting Codex TOML structure before atomic rename.
- **R12 (L3 — Prompt cleanup of closed peers & invite strings):** Never retain the full `#key` invite URL on responder peers, release initiator invite URLs once no longer needed (on `releaseInviteUrl()`, handshake completion, or close), promptly remove closed peers from `AgentChannelMcpRuntime` (immediately on local close or after a short bounded drain retention window on remote close), and describe JS memory zeroization accurately as best-effort on owned mutable buffers.
- **R13 (L4, I3, I5, I6, M4 — Fingerprint & documentation accuracy):** Expose `fingerprint_hex` (64-bit) alongside human-readable `fingerprint` (32-bit word+emoji SAS) in MCP `channel_join` and `channel_recv` results. Update `docs/architecture.md`, `README.md`, and code comments to accurately state 32-bit display / 64-bit hex SAS, precise `X25519 + ML-KEM-768` + 128-bit PSK crypto guarantees, single-use room availability trade-off (M4), lifetime retired slug namespace (I5), and one-way v0.1↔v0.2 compatibility (I6).
- **R14 (L5 — Exact bigint `MAX_SEQ`):** Replace the lossy `Number` literal in `packages/protocol/src/session.ts` with exact bigint `0xffff_ffff_ffff_ffffn` and cleanly close/finalize the session on sequence exhaustion.
- **R15 (L6 & I8 — CI/CD workflow hardening & v0.2.1 bump):** Guard `workflow_dispatch` on `.github/workflows/deploy-worker.yml` and `.github/workflows/publish-npm.yml` to run only on `refs/heads/main`. In `publish-npm.yml`, split build/verify from a dedicated `publish` job with `id-token: write` scoped only to `publish`, remove the unused `NPM_TOKEN` fallback, and publish the exact verified `.tgz` artifact without rebuilding. Bump `packages/cli/package.json` and `PACKAGE_VERSION` to `0.2.1`.

## Boundaries

- Preserve the exact wire protocol, compact `https://chnl.dev/<slug>#<22-char-key>` URL format, legacy v0.1 invite support, and existing MCP tool names and core schemas.
- Preserve Worker CSP SHA-256 hashes (zero `'unsafe-inline'`, zero external requests) and page size budgets (`/` < 10 KiB, `/:id` < 11 KiB, `/llms.txt` < 2 KiB).
- Do not add accounts, rooms/persistence, custom approval engines, or server-side message buffering.
- Do not merge PR #10 or publish to npm/Cloudflare manually.

## Decision Context

- **H2 `libnpmexec` isolation:** Inspected installed `npm@11.20.0` (`libnpmexec/lib/index.js`, `npm/lib/commands/exec.js`, `@npmcli/run-script/lib/set-path.js`). Verified live that pinning `--package=chnl-dev@<ver>` alone still executes a spoofed `cwd/node_modules/.bin/chnl-dev` when `cwd/node_modules/chnl-dev` claims the matching version. Passing `--prefix=<user-owned-empty-dir> -y --package=chnl-dev@<ver> -- chnl-dev mcp` isolates `localPrefix`, `localBin`, `pkgPath`, and project `.npmrc` away from `cwd`, forcing `npx` to prepend its cache bin dir ahead of `cwd/node_modules/.bin` in `PATH`.
- **Closed peer drain retention (L3):** On local `channel_close` or watch kill, the peer is removed from the MCP registry immediately and `unread` is cleared. On remote close/error, the peer stays queryable for a short bounded drain window (default 10s, `.unref()`'d timer) so an agent calling `channel_recv` right after remote close still observes `closed_reason` and any final messages before the entry is evicted and cleared.

## Open Questions

None.
