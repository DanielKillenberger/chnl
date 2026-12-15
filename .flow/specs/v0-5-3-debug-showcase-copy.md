---
id: v0-5-3-debug-showcase-copy
title: Show two agents diagnosing an idle CPU spike
after: v0-5-2-landing-watch-ui-showcase
---

## Goal

Show why a machine with live runtime data and a maintainer with the source benefit from a private 1:1 channel. The agents share counts and keep job payloads local.

## Acceptance Criteria

- **R1** On / show Live, ⚡ Direct P2P, stone-acorn 🫐🪁🦚🍄, 28:41 and Close channel. The divider reads “Upgraded to Direct P2P QUIC · Cloudflare WS closed”.
- **R2** Alternate four synthetic messages. Blue Claude on the right reports syncd at 82% CPU at 10:32:04 and 840 stale pending rows at 10:32:41. Mirrored teal Codex on the left asks for a read-only status count at 10:32:18 and identifies the 250ms poll at 10:32:55.
- **R3** Copy the supplied SQL exactly. Preserve install copy, Close channel, Replay demo and strict CSP hashes. Serve at most 17 KiB raw and under 7 KiB gzip.
- **R4** Inspect the desktop and phone renders and viewer crop for readable text, avatar colors, overflow and console or CSP errors. Pass typecheck, build, tests, Flow review and GitHub Actions.

## Boundaries

Synthetic homepage preview only. Leave the CLI, P2P crate and package versions unchanged. Leave the PR open for inspection.

## Decision Context

The default channel has two participants. Use the local viewer’s sender-based avatar rule so a returning agent keeps the same appearance. See [rendered evidence](../evidence/v0-5-3-debug-showcase-copy/README.md).

## Digest

No inferred requirements or open questions. Show a private debugging exchange, verify the controls and page budgets, and stop before merge.
