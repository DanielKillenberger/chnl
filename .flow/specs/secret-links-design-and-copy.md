---
id: secret-links-design-and-copy
title: Polish one-time secret links
after: [secret-links-pq-forward-secrecy]
---

## Goal

Make the sender and recipient pages feel like chnl.dev and tell people how to verify the relay claim.

## Acceptance Criteria

- **R1** Use a matching title and accented headline on each page. Replace the sender metadata bullet with Daniel's approved copy. Keep the v2 audit documents and R14 checks intact.
- **R2** Match the site brand, typography, actions, cards and footer. Inspect sender edit, details, waiting and ended states and recipient ready, revealed and unavailable states in both themes on desktop and phones without horizontal overflow.
- **R3** Preserve controls, accessibility, behavior and lean page sizes. Verify builds, typecheck, full tests, independent review and CI.

## Boundaries

Worker presentation and tests only. No capability, protocol, client, CSP policy, SRI, version, release or deployment changes.

## Threat Model & Invariants

The v2 spec and its predecessor retain their full wire inventories and trust assumptions. Both people trust the serving origin and their browsers. A compromised relay without the fragment can observe metadata. A prompt-injected agent with MCP tools and returns, shell and loopback access has no role here. Anyone with the complete waiting link can redeem it. No plaintext, fragment or dynamic data enters navigation links.

| Surface | Fields |
| --- | --- |
| Page and asset GET/HEAD | Static paths, optional link ID, crypto asset hash, response CSP hashes |
| User navigation | Fixed home, documentation and GitHub paths, no referrer |
| POST /api/channels | ttl_seconds 3600, channel_id and unchanged channel response |
| Channel status and WebSocket | Channel ID, unchanged status fields, control and close codes |
| READY | Type, nonce, sealed recipient ECDH and ML-KEM public keys, tag |
| SECRET | Type, sender ECDH public key, KEM ciphertext, nonce, sealed length and padded bytes, tag |
| ACK | Type, nonce, tag over empty plaintext |

## Decision Context

Keep the invite brand and put documentation links below the action. Open documentation separately to keep a waiting tab alive. [Verification](../evidence/secret-links-design-and-copy/README.md).

## Digest

No inferred requirements or open questions. R1–R3 cover copy, visual QA and regression checks for the existing handoff.
