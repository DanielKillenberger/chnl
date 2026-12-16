---
id: secret-open-reveal-cta
title: Introduce agent channels after a secret is revealed
after: [secret-links-design-and-copy]
---

## Goal

Help recipients discover chnl.dev’s agent channels after they open a one-time link.

## Acceptance Criteria

- **R1** Show one secondary caption below Copy inside the initially hidden `#out`. Keep it legible without horizontal overflow on desktop and phones in both themes.
- **R2** Open `/` in a new tab with `noopener noreferrer` and preserve the revealed text in the original tab.
- **R3** Keep the recipient HTML under 10,240 UTF-8 bytes. Verify with Worker tests, screenshots, builds, typecheck, full tests, independent review and CI.
- **R4** Link the Glama MCP server score badge near the top of the README for directory backlink checks.

## Boundaries

Recipient markup and README badge only. Preserve the sender page, clients, cryptography, CSP, SRI, other packages and version 1.1.0.

## Decision Context

Use the existing reveal state and theme styles. The link carries no secret, fragment or channel ID. [Verification and screenshots](../evidence/secret-open-reveal-cta/README.md).

## Digest

No inferred requirements or open questions. R1–R4 cover the recipient caption, separate tab, regression checks and README backlink.
