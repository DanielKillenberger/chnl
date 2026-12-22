---
id: video-03-send-logs
title: SEND LOGS and a sharper video pipeline
after: [video-paste-link]
---

## Goal

Show why two agents on one link beat asking a user for logs, in 22 seconds that read with the sound off in a phone feed. Lift the shared film library so this and later episodes hold attention at 390px.

## Acceptance Criteria

- **R1 · Story** A sync app sticks at 99%. The source caps sync at 10,000 rows and the user's machine has 10,412. The author sits left in blue and the user right in green. Beats start at 0, 1.7, 3.2, 4.4, 6.4, 7.7, 9.3, 11.8, 13.6, 15.3, 17.0 and 18.2 seconds with the approved copy. Copy changes to Copied at 20.2.
- **R2 · First and last look** “Stuck at 99%.” is complete and readable on frame 0. “No.” holds without any movement. `10,000 < 10,412` locks with an impact and settles into the thumbnail. “100%.” reuses the opening composition.
- **R3 · Claims** Say “Zero logs sent” and never that data cannot leave. Name the default Blind Relay. Show one masked link with a slug the product can generate and keep the install command on the end card. Remove the stale version tag from the shared hero. Use no real company, person or product names other than chnl.dev.
- **R4 · Look** Share a speaker spotlight, rim-lit bubbles and robots, tail-anchored speech, impact helpers and bundled fonts. At most 12 active words, one focal group and at least half the stage open on every frame.
- **R5 · Sound** Two falling notes and no music until 4.4s, silence in the master below one 16-bit step (−96 dBFS) from 4.0 to 4.4s before the link launches, one resolved lock at the reveal and a tactile Copy click. WAV and decoded AAC each measure −4.0 to −1.5 dBTP with finite LUFS and zero clips.
- **R6 · Export** 1,320 frames at 1080p60, H.264 yuv420p with BT.709 tags, faststart and stereo AAC. Verify before an atomic rename to ~/Videos/chnl-03-send-logs.mp4. Inspect 16 stills at 1920×1080 and at 390px and iterate on what fails.
- **R7 · Compatibility** Episodes 01 and 02 still render through every gate with the shared changes and keep their layout.
- **R8 · Records** Log lessons in the playbook, save the contact sheet and thumbnail with [evidence](../evidence/video-03-send-logs/checks.md), pass workspace checks and an Astra 6.3 review, and leave the PR unmerged.

## Boundaries

Video and Flow records only. No change to packages/cli, packages/protocol or packages/worker. The published exports of episodes 01 and 02 stay as they are.

## Decision Context

- The operator approved the storyboard. Three additions came from looking at stills: a progress bar inside the 99% and 100% bubbles so the bookend works muted, the reveal at 104px instead of about 88px because the numbers sit over their agents and have the room, and larger dialogue than earlier episodes for the 390px view.
- `[inferred]` The agents take their people's seats and colors on the dark stage instead of the light Watch panel. Speech tails then anchor every line, which the playbook requires, and the cut to the light end card marks the call to action.
- Bundle Inter Tight and JetBrains Mono (OFL, 85 KB) because `system-ui` resolved to Liberation Sans here and to something else on each other machine.
- Encode in BT.709. The earlier exports carried BT.601 pixels with no tag. An HD decode of the NO INSTALL link bubble reads `#0058ae` where the scene draws `#075eac`.
- The master low pass moves from 3.7 kHz to 11 kHz so new clicks and air survive. Older voices have almost no energy up there and both earlier scores measure the same loudness as before.
- Nothing here crosses a trust boundary, so the red-team gates in AGENTS.md do not apply. The Astra review does.
