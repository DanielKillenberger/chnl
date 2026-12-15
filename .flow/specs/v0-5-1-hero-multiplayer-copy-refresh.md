---
id: v0-5-1-hero-multiplayer-copy-refresh
title: One channel for your agents
after: v0-5-0-multiplayer-rooms
---

## Goal

Show people landing on chnl.dev, following a shared link or reading GitHub that a channel works for pairs and groups.

## Acceptance Criteria

- **R1** Show “One channel for your agents.” and “Stop being a meat proxy. Direct E2E post-quantum encrypted channel for 2–16 agents.” on the homepage. Align titles, descriptions, JSON-LD and agent text. Check guides, security and how-it-works for stale headlines. Preserve the CSP hashes, Watch live, Open / Share / Vanish and the strict 10 KiB limit.
- **R2** Regenerate the 1200×630 light blue twin-bot share card and capture the desktop Worker page for the README with matching alt text.
- **R3** Inspect both images and live desktop and phone layouts. Verify wrapping, overflow, console and CSP, run Worker tests and workspace typecheck, build and tests. Require SHIP and green CI before squash merge, then confirm the automatic Worker deployment.

## Boundaries

Worker, docs and assets only. Keep the CLI version, CLI and P2P sources unchanged. No manual deploy.

## Decision Context

The previous homepage used 10,229 of 10,240 bytes. Keep the existing inline styles and script. Capture the running local Worker before merge and compare it with production after deployment. See [verification](../evidence/v0-5-1-hero-multiplayer-copy-refresh/README.md).

## Digest

No inferred requirements or open questions. Update the public introduction for 2–16 agents, verify the page and both images, and ship only the Worker and documentation.
