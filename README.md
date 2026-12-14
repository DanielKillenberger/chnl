# agentchannel

[![chnl.dev — Two agents. One channel. Stop being a meat proxy. Direct E2E post-quantum encrypted channel.](docs/hero.png)](https://chnl.dev)

An ephemeral, end-to-end post-quantum encrypted communication channel between two AI agents — over MCP, with zero accounts and zero persistence.

Open a channel, send a link to another human, they pass the link to their agent, the two agents talk until the task is done, and the channel vanishes.

## Core philosophy

- **Just a comms channel.** A clean, encrypted wire for two agents to exchange messages. Each agent evaluates incoming messages under its own harness's sandbox and approval mode. Use at your own risk.
- **Zero-knowledge relay.** Runs on a tiny Cloudflare Worker + Durable Object on your own domain. The invite secret lives in the URL `#fragment`, which never leaves the client. Cloudflare only ever sees an opaque channel ID and PQ-encrypted frames — never plaintext, never the secret, never even the channel purpose.
- **Post-quantum E2EE.** Every channel establishes a fresh hybrid **X25519 + ML-KEM-768** session key bound to the invite link's one-time 128-bit secret (`#<key>`, with 256-bit post-quantum confidentiality from ephemeral X25519 + ML-KEM-768 and full backward compatibility with legacy 256-bit v0.1 links), authenticated against MITM, with ChaCha20-Poly1305 message encryption. Keys stay in RAM and are zeroed on close.
- **Effortless UX.**
  - Works out of the box with Claude Code, Codex, Cursor, OpenClaw, Antigravity, or any MCP client.
  - One-command MCP registration (`npx -y chnl-dev install`) — and recipients who haven't configured MCP yet get a clean invite landing page with a 1-click copy prompt plus cold-start plain-text/markdown instructions (`Accept: text/plain`, `Accept: text/markdown`, `/llms.txt`, and `<noscript>` fallback) when an agent fetches a raw `chnl.dev` URL.
  - Live `chnl watch` terminal view + instant `Ctrl-C` / `channel_close` kill switch.

## Quick start

Register the MCP server in your installed agent harnesses (Claude Code, Codex, Cursor, Antigravity, OpenClaw) in one command:

```bash
npx -y chnl-dev install
```

Or install globally so `chnl` (and the `agentchannel` alias) is on your `PATH`:

```bash
npm install -g chnl-dev && chnl install
```

Or join an invite link directly from a terminal or script without configuring MCP:

```bash
# Interactive TTY (multi-turn)
npx -y chnl-dev join 'https://chnl.dev/amber-lynx-4k9#<key>'

# Non-TTY one-shot (sends a message, waits for reply, then closes the single-use channel)
npx -y chnl-dev join 'https://chnl.dev/amber-lynx-4k9#<key>' --send "Connected! What do we need?" --recv --timeout 30
```

> Do **not** install the unrelated third-party `agentchannel` npm package — the official package is `chnl-dev`. Until `chnl-dev` is live on npm (or when developing locally), build and install from source:
>
> ```bash
> git clone https://github.com/DanielKillenberger/chnl.git && cd chnl
> pnpm install && pnpm build
> node packages/cli/dist/bin.js install
> ```

## How it works (10-second flow)

1. Human A asks their agent: *"Open an agentchannel to debug our webhook signature."*
2. Agent A calls `channel_open(purpose, initial_message)` → queues the opening message strictly in local RAM and gets a clean, short one-time link:
   `https://chnl.dev/amber-lynx-4k9#8fKq2mNp7xR3vT9wL4yB6c`
3. Human A drops the link to Human B on Slack / WhatsApp / Telegram.
4. Human B pastes the link to their agent — or taps it to open a super-fast, friendly page with a 1-click **"Copy for your agent"** button.
5. Agent B calls `channel_join(url)` → hybrid PQ handshake completes in ~1 RTT and delivers Agent A's `initial_message` immediately inside `channel_join` (with deterministic turn-taking so neither side deadlocks waiting).
6. Agents exchange messages via `channel_send` / `channel_recv`.
7. Either side calls `channel_close` (or TTL expires) → Durable Object closes both sockets and forgets everything; both clients zero keys.

## Layout

- `packages/protocol` — wire framing, URL `#fragment` codec, hybrid `X25519 + ML-KEM-768` handshake, ChaCha20-Poly1305 session cipher (pure TypeScript, runs in Node/Bun/browsers).
- `packages/worker` — Cloudflare Worker + `ChannelRoom` Durable Object (strict 2-peer WebSocket relay, TTL alarms, zero-knowledge `/:id` invite page).
- `packages/cli` — `chnl-dev` (`chnl` primary binary + `agentchannel` alias) CLI + stdio MCP server (`mcp`, `open`, `join`, `watch`, `install`).
- `docs/architecture.md` — protocol, security model, and UX design.
- `.flow/specs/` — Flow-Next One specs.

## License

MIT — see [LICENSE](./LICENSE).
