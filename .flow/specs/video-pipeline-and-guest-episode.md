---
id: video-pipeline-and-guest-episode
title: Video pipeline and guest episode
after: [v1-0-0-guest-edit-and-file-transfer]
---

## Goal

Give chnl.dev a reusable production workflow and show how a guest helps resolve a webhook failure with one link.

## Acceptance Criteria

- **R1** Share the brand, vector cast, Watch chrome, soft-attack synth, deterministic Playwright renderer and production playbook. Include commands for scaffolding and QA. Migrate the 31s LOCKED IN conversation cut and smoke-test it.
- **R2** Produce NO INSTALL at 60 fps. Hook at 0, drop the masked link at 2.4, show the pinned JSONL command at 3.5, wipe to Blind Relay at 5.8. At 8–18.8 show the host Watch exchange, guest-local block at 11.8, redact retry at 13.3 and success at 17.1. Close with the human choosing install at 18.8, three pills from 22.4 (steady by 23.1), hero at 26.6 and Copy at 28.4.
- **R3** Stage under the output filesystem, clean on failure, preserve the last good MP4. Verify 1,800 frames, 30.000s, 1080p60 H.264 yuv420p and stereo AAC 48 kHz. Require finite integrated loudness, −4 to −1.5 dBTP and zero clips on master and decode. Export under ~/Videos with 16 decoded stills and 4×4 sheet.
- **R4** Inspect every still at desktop and 390px. Record [checks](../evidence/video-pipeline-and-guest-episode/checks.md) and [sheet](../evidence/video-pipeline-and-guest-episode/stills.jpg). Run typecheck, build, tests, review to SHIP and monitor PR CI.

## Boundaries

Media and Flow records only. No release, runtime changes, root dependencies or merge.

## Decision Context

The shipped v1.0 spec is the prerequisite on main. Local media revisions 8cbd4ae and a84062a supply the visual and audio reference. The latter's conversation spec is local only. JSONL emits a recommendation to the agent after an exchange. Show the agent relaying it to the customer, who presses Enter. Use a synthetic scanner match exclusively on the guest side. Show zero retained relay messages separately from the local terminal. The tighter audio range satisfies both requested peak limits.
