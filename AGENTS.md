# agentchannel

Use the Flow skill for development work in this repository.

## Project scope and boundaries

- **Pure comms channel.** `agentchannel` is strictly an ephemeral, E2E post-quantum encrypted 1:1 message pipe for agents over MCP, relayed through a zero-knowledge Cloudflare Worker + Durable Object.
- **No policy duplication.** Do not build a custom approval engine, workspace/rooms model, accounts/login, or message persistence. Each agent's harness applies its own approval mode.
- **Open-source personal project (MIT).** Clean-room implementation (`https://github.com/DanielKillenberger/chnl`) using Main personal accounts only (never external client/work subscriptions or code).

## Architecture & quality bar

- **Stack:** TypeScript monorepo (`pnpm` workspaces) with `packages/protocol`, `packages/worker` (Cloudflare Workers + Durable Objects with Wrangler config), and `packages/cli` (stdio MCP server + CLI + live `watch`).
- **UX first:** Every flow must feel effortless, friendly, and fast af:
  - Slick short URLs (`https://<domain>/<id>#<key>` — no ugly query strings or bloated URLs; optional purpose is encrypted with `#key` in DO RAM and decrypted client-side).
  - Zero-bundle, instant-paint web UI (<10 KB total, no heavy framework/CDN bloat, warm friendly aesthetic, light+dark mode, crisp on phone & desktop) with one obvious **"Copy for your agent"** action.
  - Clear MCP tool descriptions, clipboard auto-copy, friendly terminal status, and instant teardown.
- **Cryptography:** Use audited standard primitives only (`@noble/post-quantum` ML-KEM-768, `@noble/curves` X25519, `@noble/ciphers` ChaCha20-Poly1305, `@noble/hashes` HKDF-SHA256). Never invent custom crypto primitives. Keep the `#fragment` secret strictly client-side.
- **Cloudflare:** This repo uses a Wrangler configuration in `packages/worker`; use Wrangler for Worker dev/deploy and `cf` CLI for DNS/domain management when needed.
- **Code style:** Minimalist, typed TypeScript, small single-purpose modules, focused unit + end-to-end tests proving two agents can exchange PQ-encrypted messages and tear down cleanly.
