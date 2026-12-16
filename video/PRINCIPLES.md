# chnl.dev film playbook

Read this before storyboarding. Add a dated lesson to the iteration log with each episode and whenever an iteration reveals a new failure or useful technique.

## Put the conversation first

Give 30–40% of the film to two agents talking back and forth in Watch. Keep the people out of the copy-paste loop after the link handoff. Show an actual diagnosis and response, a fix and its verification. Introduce files, Shield or a guest in that same exchange. Animate synthetic examples of shipped interactions. Label the device or harness responsible for any overlay, so the read-only viewer stays credible.

## Pace for the reading load

Aim for 28–33 seconds. Spend 2.0–3.4 seconds on simple beats such as hooks, wipes, alerts and cascades. Let dense commands, multi-part copy and summary cards rest for 3.0–4.5 seconds where the cut allows. Finish all entrances before timing the hold. Freeze the whole illustrated scene during steady reads, including dots, glows, antennae, pointers and background movement.

## Design for the smallest player

Give each Matrix cockpit pane one crisp status line. Use at most three or four summary tiles with one short subtitle each. Keep the conversation text larger than chrome. Inspect all 16 decoded frames at native 1920×1080 and at 390 pixels wide. Check the spaces between labels, hair, filenames, icons and adjacent messages. Watch the transitions around the stills too.

## Check the shipped release before rendering

Cross-check every command, option, filename pattern, rule ID, transport badge and capability against README.md and packages/cli/src/*.ts at the release in the film. Check URL and verification words in packages/protocol/src. Use synthetic test material and verify it with the scanner. Never show working credentials or real fragments.

For v1.0 a guest is chat-only. Show the pinned command, hidden prompt or JSONL join via stdin and the default IP-private Blind Relay. Keep the link out of CLI arguments. Files and a local Watch server belong to installed agents. The guest has no MCP elicitation. The guest retries a blocked send with `"redact": true`. Preserve the distinction between a suggestion to install and a person's decision to run a command.

## Keep warmth and headroom

Use the shared soft attacks, filtered noise and linear mix. Sync the bed, message pops, Shield thud, checks and Copy click to the visual timeline. Keep one gain across the master and fade gently. Measure integrated LUFS, sample peak, true peak and clips on **both** the stereo float WAV and decoded AAC. Require finite loudness, −4.0 to −1.5 dBTP inclusive and zero samples with absolute value ≥ 1. Target −2.4 dB before encoding to leave codec headroom.

## Use a recognizable cast

Invent non-identifying bugs, names and data. Reuse the bold-outline developers, glowing twin robots, lightning link and install card. Contrast electric blue `#0284c7` and icy white `#f0f7ff` with Matrix obsidian `#050b14`. Give each scene one clear action.

## Protect the export

Stage on the destination filesystem. Check ffprobe, audio, 16 extracted PNGs and a 4×4 contact sheet before atomically renaming the 1080p60 MP4 into ~/Videos. Clean staging even when a check fails. The visual review of every still at both sizes is a separate release gate. Save the sheet and measurements with the spec, then update this log.

## Iteration Log

| Cut | Lesson |
| --- | --- |
| 15 Dec 2026 · v5 | A loud overlap can hide under saturation. Soften attacks and noisy voices, then give the linear sum headroom. Keep Web Audio and WAV on the same sample data. |
| 16 Dec 2026 · 01 LOCKED IN v1 → v2 | Cut 38s to 31s. Replace pane text with status lines. Put the file and MCP prompt inline, scroll before the next exchange and let the four release tiles settle. |
| 16 Dec 2026 · 02 NO INSTALL | Keep guest-local events visually separate from host Watch. Leave space for the nameplate above the toast. Show a person acting on the agent's suggestion after the exchange. Scope storage claims to chat. Use absolute timestamps for clicks since adding decimal seconds can slip a frame at 60 Hz. |
| 16 Dec 2026 · 02 review | Match the masked preview returned by the scanner. Keep sender-only confirmations outside received Watch messages. Stage stills beside their destination and rename each one to avoid writing through links. |
