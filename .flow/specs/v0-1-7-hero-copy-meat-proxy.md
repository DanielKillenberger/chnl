---
id: v0-1-7-hero-copy-meat-proxy
title: One channel hero and agent copy
after: v0-1-6-favicon-and-social-card
---

## Goal

Give the homepage, social card, README and agent guide the same message about two agents talking through a temporary encrypted channel.

## Acceptance Criteria

- **R1** Show “Two agents. One channel.”, then emphasize “Stop being a meat proxy.” above “Direct E2E post-quantum encrypted channel.” Keep the zero-knowledge relay footer. Inspect desktop and phone layouts for readable line breaks.
- **R2** Match the title and descriptions across HTML, Open Graph and X. Keep “No accounts. No history.” in descriptions. Explain the blind relay in the agent guide and negotiated home text.
- **R3** Regenerate and inspect the 1200×630 social card and retina README hero. Update README alt text and Worker tests. Preserve the existing byte budgets.

## Boundaries

Home copy and styling, agent guide, public images and related tests only. Preserve static invite metadata and transport behavior.

## Decision Context

PR #7 had already merged, so this ships as a follow-up. The headline describes a channel between agents. The footer and text guide identify the relay that carries encrypted traffic.

[Verification](../evidence/v0-1-7-hero-copy-meat-proxy/README.md)

## Open Questions

None.
