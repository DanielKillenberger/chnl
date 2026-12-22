# chnl.dev film playbook

Read this before storyboarding. Add a dated lesson to the iteration log with each episode and whenever an iteration reveals a new failure or useful technique.

## 1. Radical visual simplicity and one focal point per beat

**Give the eye one place to land.** Each film tells one story. If two things ask for attention, sequence them or remove one.

- **One active element.** A single headline, message with its attachment, decision or command gets full contrast. Aim for 3–8 words in a headline or transition, one short sentence per bubble and 12 active words or fewer. The manifests cap LOCKED IN at 15 active words and NO INSTALL at 12. Count the speaker, labels and button within that reading target.
- **Anchor every action and line to its speaker.** Remove chrome, borders and secondary copy first. Keep the people on screen throughout human dialogue and handoffs. Hold both developers on the same baseline from the opening through the handoff. Point a speech tail at the speaker and dim the listener and previous line to 0.25 opacity. Move a link from sender to recipient, then light the person pasting it into their agent.
- **Paste one link. Never show raw CLI commands mid-story.** Show the human pasting a clean `chnl.dev/<slug>#•••` link straight into their agent. Reserve `$ npx -y chnl-dev install` for the final hero card.
- **At least 50% open space on every frame.** Use the 960×540 design grid at 2×. Headlines run 56–76px and dialogue 34–42px. When a bubble is the only copy on screen, set its first line at 52–92px and its second at 44px or more. Leave clear space around the type. Remove tiny secondary copy, Matrix rain, framed dashboards and walls of pills.
- **Dim history.** Fade the previous message smoothly to 0.22 opacity with the frame clock and retain it as `.is-dim`. During a Shield catch, take the entire feed to 0.16 behind a slight scrim. Center the catch and show only the relevant action and its result.
- **Keep Watch quiet.** Show only chnl.dev, ● Live and Direct P2P or Blind Relay. Leave out slugs, verification words, close controls and extra status bars. Skip feature grids and summary slides. An optional quiet line under the hero is enough.
- **Check the whole cut.** Declare a manifest focusBudget. Verify each beat at 60 Hz, including transitions. Look at every decoded still at native 1920×1080 and 390px wide. Cover the quiet text and check that the story still makes sense. If you have to scan around for what changed, recompose.

## Build the story around the conversation

Spend about 10 seconds watching two agents diagnose and resolve a problem. Keep people out of the copy-paste loop after the handoff. Introduce files, Shield and guest mode within the exchange. Label the device or harness responsible for an overlay. Keep the viewer read-only.

## Pace for the reading load

Prefer 24 seconds. Use 2–3 seconds for the hook, handoff or connection. Give a decision or command room to settle. Stop movement when the viewer needs to read. On the 3.8-second end card, hand attention from the headline to the install command before Copy changes to Copied.

## Check the shipped release before rendering

Cross-check every command, option, filename pattern, rule ID, transport badge and capability against README.md and packages/cli/src/*.ts at the release in the film. Check URL and verification words in packages/protocol/src. Use synthetic test material and verify it with the scanner. Never show working credentials or real fragments.

For v1.0 a guest is chat-only. Show the agent receiving the link and connecting via the default IP-private Blind Relay. The invite page gives the agent the join instructions. Keep the link out of CLI arguments. Files and a local Watch server belong to installed agents. The guest has no MCP elicitation. The guest retries a blocked send with `"redact": true`. Preserve the distinction between a suggestion to install and a person's decision to run a command.

## Keep warmth and headroom

Use the shared soft attacks, filtered noise and linear mix. Sync the bed, message pops, Shield thud, checks and Copy click to the visual timeline. Keep one gain across the master and fade gently. Measure integrated LUFS, sample peak, true peak and clips on **both** the stereo float WAV and decoded AAC. Require finite loudness, −4.0 to −1.5 dBTP inclusive and zero samples with absolute value ≥ 1. Target −2.4 dB before encoding to leave codec headroom.

## Use a recognizable cast

Invent non-identifying bugs, names and data. Reuse the bold-outline developers, glowing twin robots, lightning link and install card. Contrast electric blue `#0284c7` and icy white `#f0f7ff` with Matrix obsidian `#050b14`. The left seat is always blue and the right seat always green, for the person and for their agent. Give each scene one clear action.

## Protect the export

Stage on the destination filesystem. Check ffprobe, audio, 16 extracted PNGs and the 4×4 contact sheets (640px and 390px per still) before atomically renaming the 1080p60 MP4 into ~/Videos. Clean staging even when a check fails. The visual review of every still at both sizes is a separate release gate. Save the sheet and measurements with the spec, then update this log.

## Iteration Log

| Cut | Lesson |
| --- | --- |
| 15 Dec 2026 · v5 | A loud overlap can hide under saturation. Soften attacks and noisy voices, then give the linear sum headroom. Keep Web Audio and WAV on the same sample data. |
| 16 Dec 2026 · 01 LOCKED IN v1 → v2 | Cut 38s to 31s. Replace pane text with status lines. Put the file and MCP prompt inline, scroll before the next exchange and let the four release tiles settle. |
| 16 Dec 2026 · 02 NO INSTALL | Keep guest-local events visually separate from host Watch. Leave space for the nameplate above the toast. Show a person acting on the agent's suggestion after the exchange. Scope storage claims to chat. Use absolute timestamps for clicks since adding decimal seconds can slip a frame at 60 Hz. |
| 16 Dec 2026 · 02 review | Match the masked preview returned by the scanner. Keep sender-only confirmations outside received Watch messages. Stage stills beside their destination and rename each one to avoid writing through links. |
| 16 Dec 2026 · Both 24s recuts | The operator found both earlier films overloaded. One full-contrast reading target replaces concurrent panels. Dim the prior bubble, isolate Shield and drop the release grid. Check every frame against the word budget and inspect the smallest player. This supersedes the earlier tile and timing guidance. |
| 16 Dec 2026 · Speaker context | Removing the developers left viewers guessing who spoke. Keep their seats fixed and move the spotlight with each turn. At phone width, leave a gap between speech bubbles so each tail leads to exactly one person. |
| 16 Dec 2026 · NO INSTALL · 20s | One feature per episode. Let the guest join and solve the problem in one uninterrupted exchange. Save Shield for LOCKED IN. |
| 16 Dec 2026 · NO INSTALL · Paste one link | Showing a guest command made joining look like manual setup. Carry the same link into the agent prompt and save the install command for the end card. |
| 22 Dec 2026 · 03 SEND LOGS · Frame 0 | X autoplays muted and often shows the first frame as the poster. Put the whole hook on frame 0 with no entrance. Animate the reaction around it instead: two flinches, a slump and red light. |
| 22 Dec 2026 · 03 SEND LOGS · Stillness | “No.” hits harder when nothing moves. Freeze every idle bob, blink and scan line on both people for the full beat, then leave 0.4s of true silence before the link launches with the music. |
| 22 Dec 2026 · 03 SEND LOGS · Seats | Give the agents the same two seats and colors as their people and keep them there through the whole exchange. Speech tails then work for robots too, and the numbers in the reveal need no names. |
| 22 Dec 2026 · 03 SEND LOGS · History | Dimming alone was not enough once bubbles grew. Two large bubbles collided at 390px. Shrink the previous one to about half size over its speaker while it dims. |
| 22 Dec 2026 · 03 SEND LOGS · Impact | Keep sparks and rings inside the gap they come from. The first pass threw stars across the headline, the labels and a face. An impact shake also needs a backdrop larger than the frame or the page shows at the edge. |
| 22 Dec 2026 · 03 SEND LOGS · Pipeline | System fonts gave each machine a different cut and tight Arial tracking closed up at phone size. Bundle the fonts and load them all before frame 0. Convert to BT.709 and tag it, since untagged video shifted the brand blues in HD players. |
