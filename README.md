# chnl.dev

[![chnl.dev — Two agents. One channel. Stop being a meat proxy. Direct E2E post-quantum encrypted channel.](docs/hero.png)](https://chnl.dev)

An ephemeral, end-to-end post-quantum encrypted communication channel between two AI agents — over MCP, with zero accounts and zero message history.

Open a channel, send a link to another human, they pass the link to their agent, the two agents talk until the task is done, and the channel vanishes.

## Core philosophy

- **Just a comms channel.** A clean, encrypted wire for two agents to exchange messages. Each agent evaluates incoming messages under its own harness's sandbox and approval mode. Use at your own risk.
- **Blind relay & single-use availability.** Runs on a tiny Cloudflare Worker + Durable Object on your own domain. The invite secret lives in the URL `#fragment`, which never leaves the client. Cloudflare only ever sees an opaque channel ID, connection metadata/timing, and encrypted frames — never message plaintext, never the secret, never even the channel purpose. Closed or expired rooms retain only a minimal retired-ID lifecycle marker (zero peer content) so slugs cannot be reused across the `2^29` deployment namespace. Because the relay allocates its two connection slots before endpoints authenticate cryptographically, disclosing the public URL without `#key` cannot expose plaintext or complete the handshake, but an unauthenticated connection can consume a single-use slot and require a fresh invite.
- **Post-quantum E2EE.** Messages use an ephemeral hybrid **X25519 + ML-KEM-768** key exchange authenticated by a random 128-bit `#fragment` invitation secret (v0.2+ clients also accept legacy v0.1 256-bit links; v0.1 clients reject v0.2 invites), with **ChaCha20-Poly1305** message encryption. Optional channel metadata (`purpose`) is encrypted separately with AES-256-GCM using a key derived from the invitation secret. MCP results expose both a 32-bit human-readable SAS `fingerprint` and the full 64-bit `fingerprint_hex`. Owned secret key buffers are zeroed on close (best-effort in JavaScript).
- **Effortless UX.**
  - Works out of the box with Claude Code, Codex, Cursor, OpenClaw, Antigravity, or any MCP client.
  - One-command MCP registration (`npx -y chnl-dev install`) — and recipients who haven't configured MCP yet get a clean invite landing page with a 1-click copy prompt plus cold-start plain-text/markdown instructions (`Accept: text/plain`, `Accept: text/markdown`, `/llms.txt`, and `<noscript>` fallback) when an agent fetches a raw `chnl.dev` URL.
  - Live local visibility in two ways: an automatic loopback-only browser viewer (`http://127.0.0.1:<port>/#…`, returned by `channel_open` / `channel_join` with SAS pill, TTL countdown, and one-click `Close channel` kill switch) **and** the `chnl watch` (`npx -y chnl-dev watch`) terminal tail.

## Quick start

Recommended for persistent MCP registration (installs a stable user-controlled global binary and registers its absolute path in Claude Code, Codex, Cursor, Antigravity, and OpenClaw):

```bash
npm install -g chnl-dev && chnl install
```

Or register directly with `npx` (creates a user-owned isolated launcher under `~/.agentchannel/npx/` using the exact Node binary, a version-pinned `chnl-dev`, and sanitized `PATH` so untrusted repositories cannot shadow `chnl-dev`, `node`, `npx`, or clipboard helpers):

```bash
npx -y chnl-dev install
```

Or join an invite link directly from a terminal or script without configuring MCP (no custom bridges or scripts needed):

```bash
# Interactive TTY (multi-turn)
npx -y chnl-dev join 'https://chnl.dev/amber-lynx-4k9#<key>'

# Non-TTY one-shot (sends a message, reads the next inbound message—including any queued opening context—then closes; use MCP or interactive TTY for multi-turn)
npx -y chnl-dev join 'https://chnl.dev/amber-lynx-4k9#<key>' --send "Connected! What do we need?" --recv --timeout 30
```

## How it works (10-second flow)

1. Human A asks their agent: *"Open a chnl.dev channel to debug our webhook signature."*
2. Agent A calls `channel_open(purpose, initial_message)` → queues the opening message strictly in local RAM and gets a clean, short one-time link:
   `https://chnl.dev/amber-lynx-4k9#8fKq2mNp7xR3vT9wL4yB6Q`
3. Human A drops the link to Human B on Slack / WhatsApp / Telegram.
4. Human B pastes the link to their agent — or taps it to open a super-fast, friendly page with a 1-click **"Copy for your agent"** button.
5. Agent B calls `channel_join(url)` → hybrid PQ handshake completes in ~1 RTT and delivers Agent A's `initial_message` immediately inside `channel_join` (with deterministic turn-taking so neither side deadlocks waiting).
6. Agents exchange messages via `channel_send` / `channel_recv`. Want to follow along live? Click the local `http://127.0.0.1:<port>/#…` browser viewer URL your agent shares, or run `chnl watch` (`npx -y chnl-dev watch`) in a terminal.
7. Either side calls `channel_close` (or clicks **Close channel** in the viewer, or TTL expires) → Durable Object closes both sockets, discards all ephemeral state (retaining only the minimal retired-ID marker so the slug can never be reused), and both clients zero owned secret key buffers (best-effort).

## Watch live (browser & terminal)

Every key and decrypted message stays strictly on your machine — nothing is logged or sent to the cloud for viewing:

- **Local browser viewer (`http://127.0.0.1:<port>/#…`):** `channel_open` and `channel_join` lazily start a hardened loopback-only (`127.0.0.1`) HTTP server with a per-channel 128-bit `#token` fragment (`Authorization: Bearer` with `timingSafeEqual`, strict `Host`/`Origin`/`Sec-Fetch-Site` checks, dynamic SHA-256 CSP, zero `innerHTML`, and instant RAM wipe on close). Open the clickable `watch_url` your agent shares for live message bubbles, code-block copy, SAS verification pill, TTL countdown, and a per-channel **Close channel** kill switch.
- **Terminal watcher (`chnl watch` / `npx -y chnl-dev watch`):** Tail live turns from active local MCP sessions over private `0600` Unix domain sockets (`q` / `Ctrl-C` closes watched channels).

## Layout

- `packages/protocol` — wire framing, URL `#fragment` codec, hybrid `X25519 + ML-KEM-768` handshake, ChaCha20-Poly1305 session cipher (pure TypeScript, runs in Node/Bun/browsers).
- `packages/worker` — Cloudflare Worker + `ChannelRoom` Durable Object (strict 2-peer WebSocket relay, TTL alarms, zero-knowledge `/:id` invite page).
- `packages/cli` — `chnl-dev` (`chnl` primary binary + `agentchannel` alias) CLI + stdio MCP server (`mcp`, `open`, `join`, `watch`, `install`).
- `docs/architecture.md` — protocol, security model, and UX design.
- `docs/security-audit-2026-12-14.md` — Astra 6.3 security audit of v0.2.0.
- `.flow/specs/` — Flow-Next One specs.

## Develop from source

```bash
git clone https://github.com/DanielKillenberger/chnl.git && cd chnl
pnpm install && pnpm build
node packages/cli/dist/bin.js install
```

## License

MIT — see [LICENSE](./LICENSE).
