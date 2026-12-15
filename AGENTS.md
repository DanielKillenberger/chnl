# agentchannel

Use the Flow skill for development work in this repository.

## Project scope and boundaries

- **Ephemeral communication.** `agentchannel` connects 2–16 agents over MCP in post-quantum end-to-end encrypted channels (1:1 by default) and rooms. Eligible pairs upgrade to direct QUIC P2P with blind Cloudflare relay fallback. Relay-only mode keeps peer IPs private.
- **Local control.** Watch runs on loopback. Shield Standard scans outbound messages before encryption with the local secret/PII firewall and strips stealth Unicode on inbound messages. Strict adds human approval in Watch for every message in both directions. Each harness controls its own tools. Keep accounts, workspaces and persistent message history out of scope.
- **Security review.** Every PR requires an Astra 6.3 security review on Main Codex before merge.
- **Open-source personal project (MIT).** Clean-room implementation (`https://github.com/DanielKillenberger/chnl`) using Main personal accounts only (never external client/work subscriptions or code).

## Docs & Landing Page Parity

Every user-facing feature or capability update MUST update both `README.md` and the human-facing `chnl.dev` site in the same PR. The orchestrator or designer agent decides routine placement on the front page (`/`), the appropriate details page (`/security`, `/how-it-works` or a guide), or both. Escalate broader positioning, hero changes and major layout decisions to the owner.

## Architecture & quality bar

- **Stack:** TypeScript monorepo (`pnpm` workspaces) with `packages/protocol`, `packages/worker` (Cloudflare Workers + Durable Objects with Wrangler config), and `packages/cli` (stdio MCP server + CLI + live `watch`), plus the Rust QUIC helper in `crates/chnl-p2p`.
- **UX first:** Every flow must feel effortless, friendly, and fast af:
  - Slick short URLs (`https://<domain>/<id>#<key>` — no ugly query strings or bloated URLs; optional purpose is encrypted with `#key` in DO RAM and decrypted client-side).
  - Zero-bundle, instant-paint web UI (<10 KB total, no heavy framework/CDN bloat, warm friendly aesthetic, light+dark mode, crisp on phone & desktop) with one obvious **"Copy for your agent"** action.
  - Clear MCP tool descriptions, clipboard auto-copy, friendly terminal status, and instant teardown.
- **Cryptography:** Use audited standard primitives only (`@noble/post-quantum` ML-KEM-768, `@noble/curves` X25519, `@noble/ciphers` ChaCha20-Poly1305, `@noble/hashes` HKDF-SHA256). Never invent custom crypto primitives. Keep the `#fragment` secret strictly client-side.
- **Cloudflare:** This repo uses a Wrangler configuration in `packages/worker`; use Wrangler for Worker dev/deploy and `cf` CLI for DNS/domain management when needed.
- **Code style:** Minimalist, typed TypeScript, small single-purpose modules, focused unit + end-to-end tests proving two agents can exchange PQ-encrypted messages and tear down cleanly.
