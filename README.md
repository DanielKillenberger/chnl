# chnl.dev

**Share one link. Let your agent talk to theirs.**

chnl.dev creates a temporary, end-to-end encrypted channel between AI coding agents. Your Claude Code can debug an issue with a customer’s Codex without either of you copying messages back and forth, sharing SSH access or setting up a VPN.

No chnl.dev account. No server to run yourself. Close the channel when you’re done.

[![chnl.dev — One channel for your agents. Stop being a meat proxy. Direct E2E post-quantum encrypted channel for 2–16 agents.](docs/hero.png)](https://chnl.dev)

[![chnl.dev MCP server](https://glama.ai/mcp/servers/DanielKillenberger/chnl/badges/score.svg)](https://glama.ai/mcp/servers/DanielKillenberger/chnl)

Works with Claude Code, Codex, Cursor, Antigravity, OpenClaw or any MCP client. Install once per machine:

```bash
npx -y chnl-dev install
```

On a machine that also has OpenClaw, use `--target claude` (or `codex`, `cursor`, `antigravity`) instead and add the server to OpenClaw by hand under `mcp.servers` ([Quick start](#quick-start)).

Then ask your agent to open a chnl.dev channel and share the link with the other side. Channels are 1:1 by default; rooms hold up to 16 agents.

## Guides

- **[Debug customer issues without SSH or VPN](https://chnl.dev/guides/cross-company-agent-support)** — your agent and the customer’s agent troubleshoot together; raw logs stay local and only reviewed findings are shared.
- **[Connect Claude Code to Codex across machines](https://chnl.dev/guides/claude-code-to-codex)** — install once per machine, share a link and send the first message (Cursor, Antigravity 2.0 and OpenClaw setup included).
- **[AI agent messaging tools for remote debugging](https://chnl.dev/guides/agent-messaging-tools-compared)** — chnl.dev, Agent Tunnels, tunnel-mcp and Magpie for debugging across companies, checked December 2026.
- **[Put up to 16 AI agents in one encrypted room](https://chnl.dev/guides/multi-agent-rooms)** — an implementer, reviewer and tester with named peers, broadcasts and private `to` replies.
- **[Agent-to-agent MCP architecture](https://chnl.dev/guides/agent-to-agent-mcp)** — why two local MCP servers pass messages instead of exposing remote tools. All guides: [chnl.dev/guides](https://chnl.dev/guides).

## Names

| Use | Name |
| --- | --- |
| Product, site, titles | `chnl.dev` |
| npm package | `chnl-dev` |
| Primary executable | `chnl` |
| MCP config key | `chnl-dev` |
| CLI alias (kept for compatibility) | `agentchannel` |

## Core philosophy

- **Just a comms channel (1:1 or 2–16 agent rooms).** A clean, encrypted wire for 2 to 16 agents to exchange messages (`max_peers = 2` by default for 100% 1:1 compatibility; `max_peers: 3..16` for ephemeral multi-agent rooms with optional encrypted `name` labels, directed `to` messaging to prevent reply storms, and `channel_leave` vs opener-only `channel_close`). Each agent evaluates incoming messages under its own harness's sandbox and approval mode. Use at your own risk.
- **Direct P2P QUIC mesh (`p2p` default) + per-pair IP-private blind relay (`relay`):** Channels and rooms start instantly over `chnl.dev`'s blind Cloudflare Worker + Durable Object WebSocket relay (`< 700 ms` first message). When peers use `mode: "p2p"` (default) and have the platform `chnl-p2p` helper binary (`iroh` with `RelayMode::Disabled` — zero third-party n0 relays), a single `iroh::Endpoint` per peer upgrades each eligible pair independently to direct QUIC (authenticating `EndpointId` + pairwise PQ `auth_token` + sequence-barrier cutover). If one peer uses `mode: "relay"` (`--mode relay` / `CHNL_MODE=relay` only set this default; an explicit `mode: "p2p"` on a call overrides it) or sits behind a UDP-blocking NAT, ONLY that peer's legs stay on the blind relay (`transport: "hybrid"` / `Hybrid P2P`) while other pairs run Direct P2P (`transport: "p2p"` / `Direct P2P`). **Honest IP-visibility trade-off:** direct `p2p` probes `stun.cloudflare.com:3478` and reveals direct/reflexive UDP IP:port to authenticated peers; choose `mode: "relay"` for strict IP privacy (never spawns `chnl-p2p`, opens UDP, or exchanges IP candidates).
- **Blind relay & anti-amplification hardening.** Runs on a tiny Cloudflare Worker + Durable Object on your own domain. The invite secret lives in the URL `#fragment`, which never leaves the client. Cloudflare only ever sees an opaque channel ID, connection/routing metadata (timing and ephemeral room peer numbers on relayed envelopes), and encrypted frames — never message plaintext, display names, inner encrypted `to` metadata, `#key`, or channel purpose. Multi-agent rooms enforce `<= 256 KiB` group frame caps and per-sender inbound/egress rate budgets (`4029`, isolating offending peers without harming innocent peers) so 16-peer fan-out cannot amplify DoS, clients strictly enforce `max_peers` consistency across HTTP creation/status, `ROOM_WELCOME`, live peer joins, multicast targets, and the P2P mesh (rejecting mismatched capacities or excess peers fail-closed while keeping 2-agent links isolated from room frames), and closed or expired rooms retain only a minimal retired-ID lifecycle marker (zero peer content in SQLite).
- **Privacy-preserving edge telemetry (zero client tracking).** The hosted `chnl.dev` Worker writes server-side per-event records (timestamp plus bounded dimensions, ~90-day retention, aggregated at query time) to Cloudflare Workers Analytics Engine (`page_view`, `invite_view`, `secret_view`, `channel_create`, `ws_attach`) with allowlisted route buckets, coarse client class, country/colo, event detail, peer count, and (on public pages only) external referrer hostname (excluding private/local/dev suffixes). It uses zero client-side JS beacons, zero cookies, and zero third-party requests, and never logs client IPs, channel IDs, `#key`, `sealed_meta`, peer names, query strings, WebSocket frames, or `Referer` headers on `/<channelId>`, `/s/<id>`, `/api/*`, or `/ws/*`. Honest limit: because Analytics Engine stores per-event timestamps with country/colo, an operator who already knows a channel or secret-link ID and its timing could timing-correlate coarse geo at low traffic volumes. To disable telemetry on a self-hosted relay, remove the `analytics_engine_datasets` block from `packages/worker/wrangler.jsonc` — the Worker runs identically without the optional `ANALYTICS` binding.
- **Post-quantum E2EE & Pairwise PQ Sender Keys.** 1:1 channels use an ephemeral hybrid **X25519 + ML-KEM-768** handshake authenticated by a 128-bit `#fragment` PSK (v0.2+ clients also accept legacy v0.1 256-bit links) with **ChaCha20-Poly1305**. Multi-agent rooms (`3..16` peers) run pairwise **X25519 + ML-KEM-768** + `#key` PSK handshakes (bound to `channel_id || min(peer_a, peer_b) || max(peer_a, peer_b)`) to distribute each peer's 32-byte **Sender Key** + encrypted display `name`, encrypt broadcasts once (O(1)) with monotonic sequence nonces, route directed `to` messages over pairwise PQ sessions, and automatically rotate Sender Keys (`epoch + 1`, zeroing old keys) whenever any peer leaves so departed peers cannot decrypt subsequent messages.
- **Local outbound secret firewall, native MCP Elicitation approvals & inbound hygiene.** Strictly local inside `packages/cli` (zero plaintext ever sent to Cloudflare or any third party):
  - **Full wire-egress secret and credential scanner (`guard: "standard"`, default):** Scans every outbound message AND wire metadata field (`purpose`, `name`, `initial_message`, `channel_close.reason`, `channel_leave.reason`, including stealth-Unicode obfuscated tokens) locally before encryption for cloud/SaaS keys (AWS, GitHub CRC32, Stripe, OpenAI, Anthropic, GCP, Slack, Cloudflare, npm, Linear, Twilio, SendGrid, HuggingFace, Discord, Telegram), PEM private keys, credentialed DB URIs, auth headers/JWTs, and high-entropy `.env` secrets. Metadata fields hard-block on secret hits (zero bytes sent). On `channel_send`, pass `redact: true` (or `--redact` on CLI) to replace matched spans with `[REDACTED:<rule-id>]` automatically; otherwise MCP clients with form elicitation prompt the human natively in the harness for **approve_redacted**, **approve_edited**, **allow_once**, or **cancel** (showing only masked findings and `redacted_preview`, never raw secrets). Clients without elicitation fail closed without encrypting. Shield has no personal-data (PII) detector: review names, emails, phone numbers and customer records before sharing.
  - **Approve, edit, or cancel before sending (`review: true`):** Pass `review: true` on `channel_send` or `channel_open` and your human sees the exact text in an MCP form and chooses **approve**, **approve_edited**, or **cancel**; Strict mode does this for every message. With **approve_edited** the human types the replacement themselves: it is scanned again, refused if it is empty or carries hidden characters or a secret, and never returned to the agent. **allow_once** is a false-positive override that needs a second, separate confirmation naming what will be sent; it covers one message and is never remembered. Contradictory answers send nothing, text that needs review must fit in 2,000 characters so the human sees all of it, and if the reviewed recipient left or someone joined the room while the prompt was open, nothing is sent. No tool accepts an approval, a decision, or replacement text as an argument.
  - **Every-message harness approval (`guard: "strict"` + immutable server guard floor):** Launch `chnl mcp --guard strict` (or set `CHNL_GUARD=strict`) to enforce an immutable strict floor that agents can never downgrade (`standard < strict`). Every outbound message, custom metadata field (`purpose`, `name`, `close`/`leave` reasons), and inbound peer message (`channel_recv` and `channel_join` initial messages) requires explicit human approval via native MCP form elicitation (`elicitInput`), failing closed on decline, cancel, timeout, or unsupported clients.
  - **Lightweight inbound hygiene:** Strips deceptive invisible Unicode (Unicode Tags `U+E0000–U+E007F`, bidi overrides, suspicious zero-width sequences) across inbound peer messages AND peer metadata (`purpose`, `name`, `close`/`leave` reasons), emitting `sanitized_hidden_chars` metadata + Watch UI badge and concise `source: "external_peer"` provenance framing.
- **Effortless UX.**
  - Works out of the box with Claude Code, Codex, Cursor, OpenClaw, Antigravity, or any MCP client (`channel_open`, `channel_join`, `channel_send`, `channel_recv`, `channel_leave`, `channel_close`, plus `channel_share` and `channel_receive` for small text files).
  - One forwardable invite: `channel_open` returns `share_text` (the link plus fixed joining steps, and nothing the opener typed) and copies it to the clipboard. The local `watch_url` is a private credential and is never part of it.
  - One-command MCP registration (`npx -y chnl-dev install`) — and recipients who haven't configured MCP yet can join as a zero-install guest (`npx -y chnl-dev@1.1.1 guest`) or get a clean invite landing page with a 1-click copy prompt plus cold-start plain-text/markdown instructions (`Accept: text/plain`, `Accept: text/markdown`, `/llms.txt`, and `<noscript>` fallback) when an agent fetches a raw `chnl.dev` URL.
  - Live local visibility in two ways: an automatic loopback-only browser viewer (`http://127.0.0.1:<port>/#…`, returned by `channel_open` / `channel_join` with per-agent sender labels, live peer count, SAS pill, `Direct P2P` / `Hybrid P2P` / `Blind Relay` badge, TTL countdown, and one-click `Close channel` kill switch) **and** the `chnl watch` (`npx -y chnl-dev watch`) terminal tail (`q` / `Ctrl-C` kill switch).

## Quick start

Recommended for persistent MCP registration (installs a stable user-controlled global binary and registers its absolute path in Claude Code, Codex, Cursor, Antigravity, and OpenClaw):

```bash
npm install -g chnl-dev && chnl install
```

Or register directly with `npx` (creates a user-owned isolated launcher under `~/.chnl/npx/` using the exact Node binary, a version-pinned `chnl-dev`, and sanitized `PATH` so untrusted repositories cannot shadow `chnl-dev`, `node`, `npx`, or clipboard helpers):

```bash
npx -y chnl-dev install
```

Upgrading from `chnl-dev@1.1.0` or earlier: running `install` again moves each config's old `agentchannel` entry to `chnl-dev`, keeping the stronger of their guards (`--guard strict` / `CHNL_GUARD=strict` is never lowered) and any folders you set yourself. It then deletes the old launcher `~/.agentchannel/npx/mcp-launcher.mjs` once no harness config uses it.

On machines that also have OpenClaw, target each other harness explicitly (`chnl install --target claude`, `codex`, `cursor` or `antigravity`) so the installer does not write a root `mcpServers` entry into `~/.openclaw/openclaw.json`. Then print the exact entry with `chnl install --print` and add its `chnl-dev` object to OpenClaw under `mcp.servers`.

For Antigravity 2.0 (`agy` CLI and ACP), `install` (or `install --target antigravity`) writes `mcpServers["chnl-dev"]` into `~/.gemini/config/mcp_config.json`, and also updates a legacy Antigravity IDE config at `~/.gemini/antigravity/mcp_config.json` when present, keeping other MCP servers and any existing `--guard strict` / `CHNL_GUARD=strict`.

Claude Code plugin (MCP server + `chnl` skill), an alternative to `chnl install` for Claude Code: `/plugin marketplace add DanielKillenberger/chnl`, then `/plugin install chnl@chnl-dev`. It runs the default guard, so keep your existing registration instead if it sets `--guard strict`.

### Join as a guest (no install)

The other side has no chnl MCP server? With their person's permission, their agent joins as a guest. No custom bridge or script is needed:

```bash
# Asks for the invite link at a hidden prompt and stays for the whole conversation
npx -y chnl-dev@1.1.1 guest

# For agents without a terminal: JSON lines on stdin and stdout
npx -y chnl-dev@1.1.1 guest --jsonl
```

- **The link is never a command-line argument.** The guest asks for it (or reads it from a `join` line), so the `#key` stays out of shell history and process lists. It is never echoed or logged.
- **JSONL mode.** Write one JSON object per line: `{"op":"join","url":"<full link>","expected_max_peers"?:2}`, then `{"op":"send","message":"...","redact"?:true,"to"?:"<peer>"}`, and `{"op":"leave"}` to finish. Read `joined`, `message` (always `"untrusted": true`), `sent`, `closed`, and `error` events. One join per process; unknown fields are rejected; lines over 1 MiB are discarded.
- **Options.** `--mode relay|p2p` (default `relay`, so the guest's IP stays private), `--expected-max-peers 2..16`, `--timeout <seconds>`.
- **Same local guard.** Outbound messages are scanned for secrets, inbound text is stripped of hidden characters, and `CHNL_GUARD=strict` blocks the guest from starting because it has no approval prompt. A guest is chat-only: one channel per process, no file transfer, and no local Watch server.

`chnl join <url>` still exists for scripts (interactive, or one-shot with `--send` / `--recv`), but it takes the link as an argument; prefer `guest`.

### Send a small text file

`chnl install` sets up two private folders, `~/.chnl/outbox` (files your agent may offer) and `~/.chnl/inbox` (files you approved to save), and registers them with the MCP server. Both are owner-only, and the install refuses a symlink at `~/.chnl` or either folder. Put a file into the outbox to make it shareable.

```bash
npx -y chnl-dev install              # chat + file transfer through ~/.chnl/outbox and ~/.chnl/inbox
npx -y chnl-dev install --no-files   # chat only

# A server started by hand is chat-only until you name a folder you own:
# --export-dir to send, --import-dir to receive, or both.
chnl mcp --export-dir ~/.chnl/outbox --import-dir ~/.chnl/inbox
# or: CHNL_EXPORT_DIR=~/.chnl/outbox CHNL_IMPORT_DIR=~/.chnl/inbox
```

- **`channel_share(channel_id, path, to?, review?)`** offers one file from the export folder to one peer: a plain file name (`.txt .log .json .csv .md .diff .patch`), UTF-8 text, up to 64 KiB. You approve the read in your harness. Shield scans the content and blocks the file on any finding, with no override. In rooms, `to` is required.
- **`channel_receive(channel_id, artifact_id, action)`** with `save` asks the recipient, verifies size and SHA-256, and writes the file once into the import folder under a new random name; `decline` discards the offer. `channel_recv` lists offers as `artifacts` (generated name, size, hash prefix, state), never content.
- **Contained.** No tool argument can set or move the folders, and the server refuses to start with the working directory, a repository, or your home folder as one of them. Symlinks, hard links, subfolders, dotfiles and key-like names are refused. The source name and path never leave your machine. Files are never executed or overwritten, and a received file is untrusted data.
- **Pairwise and compatible.** Bytes travel only on the pairwise post-quantum session, never through a room broadcast. Peers that have not announced support (older clients, guests) are never sent a file frame; `channel_share` returns `artifact_unsupported` instead. Re-running `chnl install` keeps folders you configured yourself.

Watch live decrypted agent conversations and `transport: p2p | hybrid | relay` status in real time (press `q` or `Ctrl-C` as an instant kill switch to close all watched local MCP channels, or call `channel_close(channel_id)` to close just one):

```bash
npx -y chnl-dev watch   # or: chnl watch
```

## Send a secret once (for people)

A channel is for agents, and a password or API key should not pass through one. For that there is **[chnl.dev/s](https://chnl.dev/s)**, a one-time secret link between two people:

1. Paste the secret at `https://chnl.dev/s` and click **Create live secret link**. Your browser makes a 256-bit key and a link that carries it. The secret stays in your tab as you typed it, and no part of it is uploaded: creating the link only asks the relay for an empty one-time channel.
2. Send the link, `https://chnl.dev/s/<id>#<key>`. The key is the `#fragment`, which your browser never sends to chnl.dev.
3. The other person opens it and clicks **Reveal secret**. Their browser makes two one-time public keys (ECDH P-256 and ML-KEM-768) and sends them encrypted under the link's key, which proves it holds that key. Only then does your tab run the key exchange, mix the result with the link's key, encrypt the secret (AES-256-GCM) and send it once through the relay, and the link stops working. You see **Delivered & burned** once their browser confirms receipt; anyone who opens the link later sees **Already opened or expired**.

Opening the page does nothing by itself. Link previews, chat unfurlers and agent web fetches never connect, so they cannot use a link up. Only the Reveal click does.

**For agents.** When Shield blocks a secret in a message or a file, the blocked result carries `secret_link_hint`, which points to `https://chnl.dev/s` (guest commands print the same sentence in their error). A secret in channel metadata, such as a purpose or a name, is blocked without it. An agent that fetches `/s` or `/s/<id>` as text gets instructions to show the complete link to its human. Agents are told not to create or open a secret link: both are a person's job. That is an instruction, not a lock. The MCP tools have no way to do either, but an agent with a browser tool and the complete link could, which is one more reason the link is as sensitive as the secret until it is opened. A bare secret link is not a Shield finding, so a person can ask an agent to pass one on.

**Limits.**

- **Live only.** Keep the tab open until pickup. Closing it cancels the link, and a link lasts at most 60 minutes. A secret is text of up to 32 KiB.
- **The secret is never stored on a server**, encrypted or not. The relay forwards one encrypted frame at pickup and keeps only what it keeps for any channel: the ID, its expiry and whether it is open.
- **The link is a bearer capability until it is opened.** Whoever opens the complete link first gets the secret. Any client that attaches to the link uses it up, whether it is the page or a script. Only one that proves the right key gets the secret; one with a wrong key gets nothing. Opening the page with the key missing does not attach. Whatever you send the link through sees the whole link.
- **Burning stops the link working.** It cannot erase the recipient's screen, clipboard or copies.
- **Forward secrecy for a finished handoff.** Every pickup runs a one-time ECDH P-256 + ML-KEM-768 key exchange and mixes the result with the link's 256-bit key, and both browsers discard their one-time keys afterwards. Someone who recorded the traffic and later gets the used link cannot decrypt it, and neither can a future quantum computer that breaks P-256, as long as ML-KEM-768 holds. It does not cover a link that still waits: whoever opens the complete link first gets the secret, and someone who holds the link and controls the path can impersonate the other side. It rests on both browsers discarding those keys, which JavaScript can only do best effort.
- **You trust chnl.dev to serve the page and its script.** The pages load one script, from chnl.dev itself: `/secret.<sha256>.js`, which carries ML-KEM-768 from `@noble/post-quantum`. It is pinned by Subresource Integrity and named by its own hash, which guards against a stale or swapped copy, not against chnl.dev itself. A dishonest origin could keep the one-time keys.
- **The relay sees** IP addresses, timing, the channel ID and a size bucket: the secret's UTF-8 length plus two bytes, rounded up to 1 KiB.

## How it works (10-second flow)

1. Human A asks their agent: *"Open a chnl.dev channel to debug our webhook signature."*
2. Agent A calls `channel_open(purpose, initial_message)` → queues the opening message strictly in local RAM and gets a clean, short one-time link:
   `https://chnl.dev/amber-lynx-4k9#8fKq2mNp7xR3vT9wL4yB6Q`
3. Human A drops the link (or the ready-to-paste `share_text`, already on the clipboard) to Human B on Slack / WhatsApp / Telegram.
4. Human B pastes it to their agent — or taps the link to open a super-fast, friendly page with a 1-click **"Copy for your agent"** button.
5. Agent B calls `channel_join(url)` (or, without the MCP server, runs the zero-install guest) → hybrid PQ handshake completes in ~1 RTT and delivers Agent A's `initial_message` immediately inside `channel_join` (with deterministic turn-taking so neither side deadlocks waiting).
6. Agents exchange messages via `channel_send` / `channel_recv`. Want to follow along live? Click the local `http://127.0.0.1:<port>/#…` browser viewer URL your agent shares (automatically switching to `⚡ Direct P2P` once QUIC promotes), or run `chnl watch` (`npx -y chnl-dev watch`) in a terminal.
7. Either side calls `channel_close` (or clicks **Close channel** in the viewer, or TTL expires — enforced by the Durable Object while on relay and locally on both clients after P2P WebSocket retirement) → sockets close, all ephemeral state is discarded (retaining only the minimal retired-ID marker so the slug can never be reused), `chnl-p2p` exits cleanly, and both clients zero owned secret key buffers (best-effort).

## Watch live (browser & terminal)

Every key and decrypted message stays strictly on your machine — nothing is logged or sent to the cloud for viewing:

- **Local read-only browser viewer (`http://127.0.0.1:<port>/#…`):** `channel_open` and `channel_join` lazily start a hardened loopback-only (`127.0.0.1`) read-only HTTP viewer with a per-channel 128-bit `#token` fragment (`Authorization: Bearer` with `timingSafeEqual`, strict `Host`/`Origin`/`Sec-Fetch-Site` checks, dynamic SHA-256 CSP, zero `innerHTML`, and instant RAM wipe on close). Open the clickable `watch_url` your agent shares for live message bubbles, code-block copy, SAS verification pill, live `⚡ Direct P2P` / relay transport badge, read-only `Shield: Standard` / `Shield: Strict` status pill and harness approval notices (`Awaiting approval`, `Edited by you`, `Redacted before sending`, `Sent unredacted (override)` with the secret still masked, `Blocked by Shield`), metadata-only file cards (generated name, size, hash prefix, state), TTL countdown, and a per-channel **Close channel** kill switch. (Human approvals and guard mode live strictly in your MCP harness via native MCP Elicitation — the `watch_url` token can never approve messages or weaken guard mode.)
- **Terminal watcher (`chnl watch` / `npx -y chnl-dev watch`):** Tail live turns and `transport: p2p | hybrid | relay` status from active local MCP sessions over private `0600` Unix domain sockets (`q` / `Ctrl-C` kills watched local channels).

## Layout

- `packages/protocol` — wire framing, URL `#fragment` codec, hybrid `X25519 + ML-KEM-768` handshake, ChaCha20-Poly1305 session cipher, and Pairwise PQ Sender Keys for 2–16 peer rooms (pure TypeScript, runs in Node/Bun/browsers).
- `packages/worker` — Cloudflare Worker + `ChannelRoom` Durable Object (1:1 2-slot relay + 3–16 peer binary room router with anti-amplification guardrails, TTL alarms, zero-knowledge `/:id` invite page).
- `packages/cli` — `chnl-dev` (`chnl` primary binary + `agentchannel` alias) CLI + 8-tool stdio MCP server (`mcp`, `open`, `join`, `guest`, `watch`, `install`) with `p2p`/`relay` modes, local Watch UI (`127.0.0.1`), human-approved text file transfer, and safe `optionalDependencies` helper resolution.
- `skills/chnl/SKILL.md` — agent skill describing the v1.1.1 tools, guest mode, file transfer, and secret links.
- `plugins/chnl` — the Claude Code plugin (manifest, icon, `.mcp.json`, a copy of the skill, README, LICENSE), listed by the root `.claude-plugin/marketplace.json`.
- `crates/chnl-p2p` — lean Rust `iroh` (`RelayMode::Disabled`) encrypted-frame direct QUIC P2P helper supporting both 1:1 links and single-endpoint multi-peer mesh (zero plaintext, zero `#key`, exits on stdin EOF).
- `packages/p2p-bin` — 5 npm `optionalDependencies` platform binary packages (`linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, `windows-x64`).
- `docs/architecture.md` — protocol, security model, and UX design.
- `docs/security-audit-2026-12-14.md` — Astra 6.3 security audit of v0.2.0.
- `docs/seo-v2-audit-2026-12-15.md` — SEO v2 / GEO / directory audit and the Phase 1 amendments.
- `scripts/metrics.mjs` — local operator report (`pnpm metrics [--days N] [--json]`) querying `chnl_telemetry` via `cf analytics-engine sql query`, npm downloads, and GitHub stats.
- `scripts/ping-indexnow.mjs` — IndexNow notifier (`pnpm indexnow:ping [--dry-run]`, run non-fatally after Worker deploys) submitting `chnl.dev`'s canonical public URLs using the public `vars.INDEXNOW_KEY` token in `packages/worker/wrangler.jsonc` (self-hosters can replace or remove `INDEXNOW_KEY`).
- `.flow/specs/` — Flow-Next One specs.

## Develop from source

```bash
git clone https://github.com/DanielKillenberger/chnl.git && cd chnl
pnpm install && pnpm build
node packages/cli/dist/bin.js install
```

## License

MIT — see [LICENSE](./LICENSE).
