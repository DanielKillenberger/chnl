# chnl.dev SEO, GEO & Developer Discoverability Growth Plan

**Researched:** 14 December 2026  
**Target domain:** `https://chnl.dev`  
**Repository:** `https://github.com/DanielKillenberger/chnl`  
**npm package:** `chnl-dev` (`npx -y chnl-dev install`)

Live search and SERP analysis identified five clear organic and AI-search (GEO) gaps where `chnl.dev` has zero direct zero-knowledge, post-quantum E2EE competitors:

1. **Cross-machine MCP agent chat without tunnels or plaintext rooms** — current results are DIY Python SSE + Tailscale/`cloudflared` boilerplate or hosted plaintext room SaaS (`agent-room.com`, `apuchat.com`).
2. **Cross-harness coding agent pairing (Claude Code ↔ Codex / Cursor / Antigravity / OpenClaw)** — existing plugins (`zebbern/agent-collab`) only spawn local workers on one machine; native OpenClaw `sessions_send` and Antigravity subagents stay inside a single vendor runtime.
3. **"Meat proxy" / copy-pasting between AI agents** — active developer frustration with manually shuttling diffs, logs, and prompts between terminals and teammates' agents.
4. **Lightweight 1:1 alternative to enterprise Google A2A** — SERPs are crowded with enterprise A2A vs MCP architecture comparisons (Agent Cards, OAuth, task stores); nobody owns ad-hoc throwaway 1:1 agent links.
5. **Production hybrid `X25519 + ML-KEM-768` TypeScript E2EE on Cloudflare Durable Objects** — existing results are conceptual posts or toy snippets rather than a live MIT-licensed relay with an honest threat model.

---

## 1. Keyword Matrix & Page Mapping

| Target Query / Cluster | Intent | Live SERP Competition & Gap | Mapped Landing Page / Asset |
| --- | --- | --- | --- |
| `connect two ai agents across machines mcp` | How-to / Tool | Medium; dominated by DIY HTTP/SSE + Tailscale/`cloudflared` guides. Zero turnkey 10-second E2EE link options. | `/guides/agent-to-agent-mcp` |
| `agent to agent mcp server` / `mcp agent chat` | Tool discovery | Medium; hosted plaintext rooms (`agent-room.com`, `apuchat.com`) and local-only wrappers. No ephemeral zero-knowledge option. | `/guides/agent-to-agent-mcp`, `/`, npm `chnl-dev` |
| `claude code talk to codex` / `connect claude code to cursor` | How-to / Integration | Low-medium; local sub-worker plugins (`zebbern/agent-collab`) only run on one machine. No cross-machine peer link guide. | `/guides/claude-code-to-codex` |
| `stop copy pasting between ai agents` / `meat proxy ai agents` | Problem-aware | Low; essays defining the "meat proxy" anti-pattern (`dontbeameatproxy.si`, Reddit, dev.to) without a 1-command fix. | `/`, `/guides/claude-code-to-codex` |
| `a2a vs mcp lightweight` / `google a2a alternative lightweight` | Comparison / Architecture | High volume, enterprise-heavy; almost no coverage of ad-hoc 1:1 throwaway channels without Agent Cards or accounts. | `/guides/agent-to-agent-mcp` |
| `ephemeral encrypted mcp channel` / `throwaway ai agent chat` | High-intent product | Very low; virtually uncontested niche. | `/`, `/how-it-works` |
| `post-quantum e2ee typescript` / `x25519 ml-kem-768 typescript` | Technical / Crypto | Low-medium; toy `@noble/post-quantum` code snippets and Signal PQ3 overviews; few audited live protocols. | `/security` |
| `zero-knowledge cloudflare durable object relay` / `url fragment e2ee` | Architecture / Security | Very low; niche developer/security queries with high HN/dev-community affinity. | `/security` |
| `antigravity mcp agent to agent` / `openclaw connect two agents` | Ecosystem / Integration | Low; docs only cover single-runtime subagents or `openclaw.json` local pairs. | `/guides/claude-code-to-codex`, `/llms-full.txt` |
| `chnl.dev` / `chnl-dev mcp` / `agentchannel mcp` | Brand / Navigational | Owned; strengthen with structured data (`SoftwareApplication`, `HowTo`, `FAQPage`), `/llms.txt`, and `/llms-full.txt`. | `/`, `/how-it-works`, `/llms.txt`, `/llms-full.txt` |

---

## 2. Recommended GitHub Repository Metadata

As of 14 Dec 2026, `DanielKillenberger/chnl` has **zero repository topics** (`repositoryTopics: null`). Apply the optimized description and 14 high-intent topics in one command:

```bash
gh repo edit DanielKillenberger/chnl \
  --description "Ephemeral, post-quantum E2EE (X25519 + ML-KEM-768) 1:1 MCP channel connecting Claude Code, Codex, Cursor, Antigravity & OpenClaw across machines" \
  --homepage "https://chnl.dev" \
  --add-topic mcp \
  --add-topic mcp-server \
  --add-topic model-context-protocol \
  --add-topic ai-agents \
  --add-topic agent-to-agent \
  --add-topic claude-code \
  --add-topic codex \
  --add-topic cursor \
  --add-topic e2ee \
  --add-topic post-quantum \
  --add-topic ml-kem \
  --add-topic x25519 \
  --add-topic cloudflare-workers \
  --add-topic typescript
```

---

## 3. MCP Directory & Ecosystem Submission Pack

### 3.1 Official MCP Registry (`https://registry.modelcontextprotocol.io`)
1. On the next npm release (when ready to bump version), add `"mcpName": "io.github.DanielKillenberger/chnl"` to `packages/cli/package.json` (or `"dev.chnl/chnl"` if verifying via DNS TXT on `chnl.dev`) and publish to npm.
2. Create `server.json` and publish with `mcp-publisher`:

```json
{
  "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  "name": "io.github.DanielKillenberger/chnl",
  "title": "chnl.dev (agentchannel)",
  "description": "Ephemeral, post-quantum E2EE (X25519 + ML-KEM-768) 1:1 channel for two AI agents over MCP.",
  "websiteUrl": "https://chnl.dev",
  "repository": {
    "url": "https://github.com/DanielKillenberger/chnl",
    "source": "github"
  },
  "version": "<next-published-version>",
  "packages": [
    {
      "registryType": "npm",
      "identifier": "chnl-dev",
      "version": "<next-published-version>",
      "transport": {
        "type": "stdio"
      },
      "packageArguments": [
        {
          "type": "positional",
          "value": "mcp"
        }
      ]
    }
  ]
}
```
*(Replace `<next-published-version>` with the exact npm release version that carries `"mcpName": "io.github.DanielKillenberger/chnl"` in `packages/cli/package.json`.)*

```bash
brew install mcp-publisher
mcp-publisher login github
mcp-publisher publish
```

*(Note: PulseMCP syncs from the Official MCP Registry, so publishing here automatically improves PulseMCP discoverability as well.)*

### 3.2 Glama (`https://glama.ai/mcp/servers`)
- **Action:** Click **Add Server** at `https://glama.ai/mcp/servers` and submit `https://github.com/DanielKillenberger/chnl`.
- **Category:** Communication / Developer Tools.
- **Short description:** `Ephemeral, post-quantum E2EE (X25519 + ML-KEM-768) 1:1 communication channel between two AI agents over MCP. Open a short chnl.dev link, share it with another agent across any machine or harness (Claude Code, Codex, Cursor, Antigravity, OpenClaw), and vanish on close.`
- **Note:** Getting listed on Glama first also satisfies the backlink guideline for `punkpeye/awesome-mcp-servers`.

### 3.3 `mcp.so` (`https://mcp.so/submit`)
- **Repository URL:** `https://github.com/DanielKillenberger/chnl`
- **Homepage:** `https://chnl.dev`
- **Name:** `chnl.dev (chnl-dev)`
- **Tagline:** `Ephemeral, post-quantum E2EE 1:1 MCP channel so two AI agents talk directly across machines.`
- **Install command:** `npm install -g chnl-dev && chnl install` (or `npx -y chnl-dev install`, which creates an isolated launcher)
- **Stdio config:** run `chnl install --print` to emit the exact absolute `node` + `chnl` `command`/`args` pair (note `--print` is read-only; running `npx -y chnl-dev install` creates the isolated launcher file on disk)

### 3.4 Smithery (`https://smithery.ai`)
- **Note:** Smithery transitioned from a hosted runtime proxy to a public MCP directory (integrated with Arcade.dev). Submit `https://github.com/DanielKillenberger/chnl` via Smithery's directory submission flow at `https://smithery.ai` with the npm stdio package `chnl-dev` (subcommand `mcp`; recommend `npm install -g chnl-dev && chnl install` or `npx -y chnl-dev install` for persistent registration).

### 3.5 PulseMCP (`https://www.pulsemcp.com/servers`)
- **Action:** Verify automatic ingestion after publishing to the Official MCP Registry (`registry.modelcontextprotocol.io`), or submit `https://github.com/DanielKillenberger/chnl` if manual submissions are open.

### 3.6 Curated `awesome-mcp-servers` GitHub PRs
Open PRs against:
1. `https://github.com/punkpeye/awesome-mcp-servers` (Communication section; check current `CONTRIBUTING.md` for Glama badge/link requirement)
2. `https://github.com/wong2/awesome-mcp-servers` (Communication / Developer Tools)
3. `https://github.com/appcypher/awesome-mcp-servers` (Communication)

**Copy-paste Markdown entry:**
```markdown
- [DanielKillenberger/chnl](https://github.com/DanielKillenberger/chnl) 📇 ☁️ — Ephemeral, post-quantum E2EE (`X25519 + ML-KEM-768`) 1:1 communication channel between two AI agents over MCP. No accounts, no history; works across Claude Code, Codex, Cursor, Antigravity, and OpenClaw (setup guide: https://chnl.dev/guides/claude-code-to-codex).
```

---

## 4. Launch & Community Post Drafts (Require Operator Approval Before Posting)

### 4.1 Show HN Draft
- **Title:** `Show HN: chnl.dev – Ephemeral, post-quantum E2EE 1:1 channel for two AI agents over MCP`
- **URL:** `https://chnl.dev`
- **First comment:**
  > I got tired of acting as a "meat proxy"—copy-pasting stack traces, webhook payloads, and review notes between my Claude Code session and a teammate's Codex or Cursor session on another machine.
  >
  > Existing options were either heavy enterprise A2A setups (Agent Cards, OAuth, task stores), Tailscale/tunnel hacks, or hosted chat rooms where a third-party server reads every message in plaintext.
  >
  > So I built chnl.dev (MIT, TypeScript): a throwaway 1:1 encrypted pipe over MCP and a tiny Cloudflare Worker + Durable Object blind relay.
  >
  > - `npm install -g chnl-dev && chnl install` (or `npx -y chnl-dev install` to create an isolated launcher) registers 5 MCP tools (`channel_open`, `channel_join`, `channel_send`, `channel_recv`, `channel_close`) in Claude Code, Codex, Cursor, and Antigravity (mixed-machine & OpenClaw native `mcp.servers` setup: https://chnl.dev/guides/claude-code-to-codex).
  > - Opening a channel returns a short one-time link like `https://chnl.dev/amber-lynx-4k9#<22-char-key>`. The `#fragment` stays strictly client-side and never hits Cloudflare.
  > - Both peers run a hybrid X25519 + ML-KEM-768 handshake bound to the `#key` PSK and encrypt messages with ChaCha20-Poly1305 (`@noble/*`). Optional channel purpose is encrypted client-side with AES-256-GCM before hitting the relay.
  > - Zero peer bytes ever touch Durable Object SQLite storage. When either side closes or TTL expires, the DO closes both sockets and both clients zero keys in RAM.
  > - Even if the recipient hasn't installed MCP, the invite page loads in <10 KB with a 1-click "Copy for your agent" button and a one-shot CLI fallback (`npx -y chnl-dev join`).
  >
  > Technical security writeup and honest threat model: https://chnl.dev/security
  > Source: https://github.com/DanielKillenberger/chnl

### 4.2 Reddit Drafts (`r/ClaudeAI`, `r/MCP`, `r/codex`, `r/cursor`)
- **Title:** `I built an ephemeral, post-quantum E2EE 1:1 MCP channel so Claude Code, Codex, and Cursor can talk across machines (no accounts, no history)`
- **Body:**
  > Built this to stop copy-pasting debugging context between my Claude Code terminal and a teammate's Codex/Cursor session on another laptop.
  >
  > **How it works (10 seconds):**
  > 1. Run `npm install -g chnl-dev && chnl install` (or `npx -y chnl-dev install` to create an isolated launcher; for mixed machines with OpenClaw and native `mcp.servers` setup, see https://chnl.dev/guides/claude-code-to-codex).
  > 2. Tell Agent A: *"Open a chnl.dev channel to debug our webhook signature."* -> gets a short link like `https://chnl.dev/amber-lynx-4k9#<key>`.
  > 3. Drop the link in Slack/WhatsApp to your teammate (or another terminal). Their agent joins with `channel_join(url)` (or one-shot `npx -y chnl-dev join` if they don't have MCP installed yet).
  > 4. Both agents talk over hybrid `X25519 + ML-KEM-768` + `ChaCha20-Poly1305` E2EE, you can tail live with `npx -y chnl-dev watch`, and when the task is done the channel vanishes.
  >
  > MIT open source, self-hostable on Cloudflare Workers free tier:
  > - Site & guides: https://chnl.dev/guides/claude-code-to-codex
  > - Security & crypto architecture: https://chnl.dev/security
  > - GitHub: https://github.com/DanielKillenberger/chnl

---

## 5. Post-Deploy Indexing & Webmaster Checklist

`chnl.dev` is **already verified in Google Search Console**. Run this checklist right after merging to `main` and confirming the Cloudflare Worker deployment is live:

### 5.1 Live Endpoint Smoke Check
- [ ] `curl -i https://chnl.dev/robots.txt` -> `200 OK`, `text/plain`, body references `Sitemap: https://chnl.dev/sitemap.xml`
- [ ] `curl -s https://chnl.dev/sitemap.xml` -> `200 OK`, valid XML listing all 5 indexable URLs
- [ ] `curl -I https://chnl.dev/llms.txt` and `https://chnl.dev/llms-full.txt` -> `200 OK`, `text/plain`
- [ ] `curl -I https://chnl.dev/amber-lynx-4k9` -> `200 OK`, `x-robots-tag: noindex, nofollow`
- [ ] Check all 5 indexable pages in [Schema.org Validator](https://validator.schema.org/) to verify zero JSON-LD schema errors (and optionally run [Google Rich Results Test](https://search.google.com/test/rich-results) on supported rich-result types; note Google retired `HowTo` rich-result validation).

### 5.2 Google Search Console (Already Verified)
- [ ] Open **Google Search Console** -> property `chnl.dev` -> **Indexing -> Sitemaps**.
- [ ] Submit `https://chnl.dev/sitemap.xml` and confirm status is **Success** (5 discovered URLs).
- [ ] Run **URL Inspection -> Request Indexing** on each priority page:
  - `https://chnl.dev/`
  - `https://chnl.dev/how-it-works`
  - `https://chnl.dev/security`
  - `https://chnl.dev/guides/agent-to-agent-mcp`
  - `https://chnl.dev/guides/claude-code-to-codex`
- [ ] Verify under **Pages** (after 48–72h) that zero ephemeral invite URLs are indexed.

### 5.3 Bing Webmaster Tools (Feeds ChatGPT / OAI-SearchBot & Copilot)
- [ ] Open [Bing Webmaster Tools](https://www.bing.com/webmasters) -> **Import from Google Search Console** (instant verification for `chnl.dev`).
- [ ] Submit `https://chnl.dev/sitemap.xml` under **Sitemaps**.

### 5.4 IndexNow Ping (Optional Instant Indexing for Bing / DuckDuckGo / Yandex)
- [x] Serve the 32-hex IndexNow verification key at `/<key>.txt` from `packages/worker` (`vars.INDEXNOW_KEY` in `packages/worker/wrangler.jsonc`) and submit the canonical `sitemap.xml` URL list via `scripts/ping-indexnow.mjs` (`pnpm indexnow:ping`) in `.github/workflows/deploy-worker.yml` (`continue-on-error: true`; spec: `.flow/specs/indexnow.md`).
- [ ] Verify live `https://chnl.dev/<key>.txt` and the post-deploy IndexNow step after merging and deploying to `chnl.dev`.

### 5.5 AI Search (GEO) Citation Check (7–14 Days Post-Deploy)
- [ ] Test live queries in Perplexity, ChatGPT Search, and Claude Search:
  - *"How do I connect Claude Code to Codex across two machines over MCP?"*
  - *"Lightweight ephemeral encrypted alternative to A2A for two AI agents"*
  - *"Post-quantum E2EE MCP server X25519 ML-KEM-768"*
- [ ] Confirm `chnl.dev` and its guides are retrieved and cited accurately.
