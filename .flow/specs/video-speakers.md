---
id: video-speakers
title: Keep the speaker in the shot
after: [video-focus]
---

## Goal

Viewers should immediately know who reports the failure, answers, hands off the invite and chooses to install.

## Acceptance Criteria

- **R1** Add speaker context to the playbook and iteration log. Keep both developers in place across the first two scenes, with a tail or terminal anchored to the actor and the other developer at 0.25 opacity.
- **R2** In LOCKED IN the right developer reports the failure at 2.6s with a red laptop glow. At 3.8s dim him and his alert while the left developer answers without looking away.
- **R3** In NO INSTALL the host sends the link across the stage at 2.5–3.7s. The guest takes over at 3.7s, runs the pinned command with the JSONL option, then smiles beside the install prompt at 17.5–20.2s.
- **R4** Preserve the other scenes. Export both 24s films and 16 stills each. Verify one active group, at most 15 active words, over half the stage open, −2.40 dBTP and zero clips. Inspect each still at 1080p and 390px. Record [evidence](../evidence/video-speakers/checks.md), get Flow SHIP and check CI.

## Boundaries

Keep the work under video and Flow. Leave PR #28 open and unmerged.

## Decision Context

The operator asked for these changes on the same PR as video-focus. Keep that cut's framing and timing outside the named handoffs.
