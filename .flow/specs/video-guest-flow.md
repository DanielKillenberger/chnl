---
id: video-guest-flow
title: Show a guest joining in one uninterrupted flow
after: [video-speakers]
---

## Goal

Show how easy it is to join as a guest. Keep the full conversation together.

## Acceptance Criteria

- **R1** Open on both developers. At 2.4s the host sends the link. Dim the host to 0.25 when the guest runs the pinned interactive command. Connect the robots via Blind Relay at 5.6s.
- **R2** Show the host question at 7.6s, guest reply at 9.8s and host success at 11.9s in Watch. Dim previous messages to 0.22. Remove the Shield interruption and JSONL option.
- **R3** At 13.8s show the smiling guest beside the install prompt. Start the hero at 16.4s, click Copy at 18.3s and include Zero Accounts in the footer. Log the one-feature lesson.
- **R4** Export 20s of NO INSTALL at 1080p60 with 1,200 frames, warm synchronized audio at −2.40 dBTP and no clips. Inspect 16 stills at 1080p and 390px. Record [checks](../evidence/video-guest-flow/checks.md), get Flow SHIP and verify CI on PR #28.

## Boundaries

Limit production edits to Episode 2 and one iteration log entry. Keep Episode 1, the library and product code unchanged. Leave PR #28 open and unmerged.

## Decision Context

The operator asked to shorten only the guest cut and leave the Shield story in LOCKED IN. This supersedes the prior guest timing and JSONL sequence.
