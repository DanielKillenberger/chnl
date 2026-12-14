---
id: v0-1-6-favicon-and-social-card
title: chnl.dev favicon and social share card
after: v0-1-5-npx-chnl-dev-bin-fix
---

## Goal

Make chnl.dev recognizable in browser tabs and shared links while keeping invite previews independent of channel data.

## Acceptance Criteria

- **R1** Link a blue SVG badge from home, invites and 404s. Serve GET and HEAD for /favicon.svg and /favicon.ico with a day of caching. Inspect on both tab themes at 16 and 32 pixels.
- **R2** Reproducibly render and commit a 1200×630 PNG under 120 KB. Show two agents, twin electric wires, a bolt, “Two agents. One link.”, relay and encryption benefits, chnl.dev and the install command. Check full size and 400 px. Serve GET and HEAD /og.png with one day of public caching.
- **R3** Publish Open Graph and X large card metadata with the supplied home and invite copy. Keep invite metadata static, noindex and nofollow. Preserve no-store, no-referrer, hash CSP, local assets, existing HTML byte limits and text negotiation.
- **R4** Cover HTTP and privacy contracts in Worker tests. Run pnpm typecheck, build and test and one cross-family correctness review.

## Boundaries

Worker assets and page metadata only. GitHub Actions owns deployment. No manual deployment or npm release.

## Decision Context

Production returned 404 for /og.png and /favicon.svg and 204 for /favicon.ico. Reuse the badge through a redirect and link the SVG for touch devices. The existing invite test caps HTML at 10,240 bytes, stricter than the requested 12 KB.

[Verification](../evidence/v0-1-6-favicon-and-social-card/README.md)

## Open Questions

None.
