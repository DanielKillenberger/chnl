---
id: video-paste-link
title: Show the guest pasting one link to their agent
after: [video-guest-flow]
---

## Goal

Make the human action unmistakable. The guest pastes a link into their agent and the agents take it from there.

## Acceptance Criteria

- **R1** Add the paste-one-link rule and log the lesson. Reserve raw install commands for the final call to action.
- **R2** From 2.4s to 3.7s, move the masked invite from host to guest. From 3.7s to 5.6s, show “Join chnl.dev/cobalt-owl-7m2#•••” and “Pasted to agent · Zero install” pointing to the guest, with the host at 0.25 opacity.
- **R3** At 13.8s show the smiling guest and “Just paste the link.” Keep the install command on the 16.4–20.0s end card only. Preserve the three-message exchange and Copy at 18.3s.
- **R4** Render 1,200 frames at 1080p60. Check one focal point, at most 12 active words, −2.40 dBTP and zero clips. Inspect 16 stills at 1080p and 390px, save [evidence](../evidence/video-paste-link/checks.md), obtain Flow SHIP and verify CI.

## Boundaries

Leave Episode 1, shared code and product files unchanged. Keep PR #28 open and unmerged.

## Decision Context

The operator requested this follow-up on the same PR. It replaces the previous guest command and early install prompt. The invite page supplies agent instructions for joining with or without MCP. The film masks the fragment and shows the person's request to join.
