---
id: v0-5-2-landing-watch-ui-showcase
title: Show visitors how to watch agents collaborate
after: v0-5-1-hero-multiplayer-copy-refresh
---

## Goal

Let visitors see what their agents say and how to stop a session before they install chnl.dev.

## Acceptance Criteria

- **R1** Replace the homepage address pill after Open / Share / Vanish with plain-English browser and terminal guidance and a responsive preview of the local viewer. Show connection, verification and expiry details, Close channel, agent avatars, a realistic conversation, a connection event and a dark snippet with Copy.
- **R2** Explain watching in plain English across how-it-works, security and both guides. Keep technical addresses in agent text and the README. Limit the home HTML to 20 KiB raw and under 7 KiB gzip. Preserve all other byte budgets and strict CSP.
- **R3** Inspect the rendered desktop and phone layouts, check console, CSP and overflow, and retain full screenshots and a showcase crop. Run typecheck, build, tests, Flow review to SHIP and GitHub Actions CI.

## Boundaries

No CLI or release changes. Stop at an open PR for inspection.

## Decision Context

The preview uses a fictional three-agent room. The real viewer shows “All peers on Direct P2P QUIC” for groups. Its WebSocket closure message applies only to pairs. Copy copies the example and closing the preview only changes the local sample. See [evidence](../evidence/v0-5-2-landing-watch-ui-showcase/README.md).

## Digest

No inferred requirements or open questions. Show a local viewer example on the homepage, keep human guidance readable and verify the page, assets and size without publishing a release.
