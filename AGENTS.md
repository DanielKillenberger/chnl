# agentchannel

Use the Flow skill for development work in this repository.

## Project scope and boundaries

- **Ephemeral communication.** `agentchannel` connects 2–16 agents over MCP in post-quantum end-to-end encrypted channels (1:1 by default) and rooms. Eligible pairs upgrade to direct QUIC P2P with blind Cloudflare relay fallback. Relay-only mode keeps peer IPs private.
- **Local control & fail-closed approvals.** Shield Standard scans all outbound messages and wire metadata (`purpose`, `name`, `initial_message`, `close`/`leave` reasons) locally before encryption and strips stealth Unicode on inbound messages and metadata. Human approvals run natively through MCP form elicitation (`elicitInput`) directly in the host harness (failing closed on decline, timeout, or unsupported clients), while the server launch guard floor (`CHNL_GUARD` / `--guard`) is strictly monotonic and cannot be downgraded by an agent. The `127.0.0.1` Watch UI is strictly a read-only viewer (+ safe channel close) with zero approval or guard-mutation endpoints. Keep accounts, workspaces, custom policy engines, and persistent message history out of scope.
- **Open-source personal project (MIT).** Clean-room implementation (`https://github.com/DanielKillenberger/chnl`) using Main personal accounts only (never external client/work subscriptions or code).

## Docs & Landing Page Parity

Every user-facing feature or capability update MUST update both `README.md` and the human-facing `chnl.dev` site (`/`, `/security`, `/how-it-works`, `/llms.txt`, `/llms-full.txt`, as applicable) in the same PR. The orchestrator or designer agent decides routine placement on the front page (`/`), the appropriate details page (`/security`, `/how-it-works`, or a guide), or both. Escalate broader positioning, hero changes, and major layout decisions to the owner.

## Mandatory Adversarial Red-Team Review & Threat-Model QA Gate

Every PR requires an Astra 6.3 security review on Main Codex before merge. In addition, any PR touching security, local guard, DLP, approvals, authentication, cryptography, or trust boundaries MUST satisfy all three gates before opening or merging:

1. **Threat model & complete egress inventory before coding.** Write an explicit `## Threat Model & Invariants` section in `.flow/specs/<spec>.md` naming the adversary (including a prompt-injected agent with full MCP tool/return access and local loopback HTTP/shell access), the trusted authority, security invariants, and a complete table of every parameter/field crossing the wire.
2. **Whole-repo adversarial red-team review (no spec/diff blindfolds).** Run an independent adversarial review that inspects the whole runtime/surface end to end — trying to break trust boundaries, find covert channels, self-approval paths, or floor downgrades across sibling tools and entrypoints, not just reading the diff against the spec.
3. **Automated exploit-regression tests.** Ship runnable exploit tests that explicitly simulate the compromised-agent attack (token abuse, floor downgrade, canary sweep across every wire field, covert metadata channels, fail-closed elicitation) and prove zero leaked bytes.

## Architecture & quality bar

- **Stack:** TypeScript monorepo (`pnpm` workspaces) with `packages/protocol`, `packages/worker` (Cloudflare Workers + Durable Objects with Wrangler config), and `packages/cli` (stdio MCP server + CLI + live `watch`), plus the Rust QUIC helper in `crates/chnl-p2p` and 5 platform npm packages in `packages/p2p-bin`.
- **UX first:** Every flow must feel effortless, friendly, and fast af:
  - Slick short URLs (`https://<domain>/<id>#<key>` — no ugly query strings or bloated URLs; optional purpose is encrypted with `#key` in DO RAM and decrypted client-side).
  - Zero-bundle, instant-paint web UI (<10 KB total on invite, <16 KiB on static doc pages, no heavy framework/CDN bloat, warm friendly aesthetic, light+dark mode, crisp on phone & desktop) with one obvious **"Copy for your agent"** action.
  - Clear MCP tool descriptions, clipboard auto-copy, friendly terminal status, and instant teardown.
- **Cryptography:** Use audited standard primitives only (`@noble/post-quantum` ML-KEM-768, `@noble/curves` X25519, `@noble/ciphers` ChaCha20-Poly1305, `@noble/hashes` HKDF-SHA256). Never invent custom crypto primitives. Keep the `#fragment` secret strictly client-side.
- **Cloudflare:** This repo uses a Wrangler configuration in `packages/worker`; use Wrangler for Worker dev/deploy and `cf` CLI for DNS/domain management when needed.
- **Code style:** Minimalist, typed TypeScript, small single-purpose modules, focused unit + end-to-end + adversarial tests proving two agents can exchange PQ-encrypted messages, enforce local guard invariants, and tear down cleanly.
