# NO INSTALL · 16 December 2026

[20-second contact sheet](stills.jpg) · [Spec](../../specs/video-guest-flow.md)

## R1–R3 · Guest flow

Checked the pinned interactive command and default relay against [guest instructions](../../../README.md#join-as-a-guest-no-install) and [the guest CLI](../../../packages/cli/src/guest.ts). The prompt takes the invite separately. The closing line is abbreviated and the guest chooses to install.

Stepped Chromium over all 1,200 frames at 1920×1080. Checked the active SVG group and text on each frame. The link starts at frame 144. The host dims to 0.25 at frame 216 as the guest runs the command. The robots connect at frame 336. No frame contains Shield, a redaction or the JSONL option.

Watch stays on screen for 372 consecutive frames. The host, guest and host take focus on frames 456, 588 and 714. Prior messages have computed opacity 0.22 on the latter two frames. The terminal returns at 828 and confirms Enter at 930. The end card starts at 984 and changes from Copy at 1097 to Copied at 1098. Episode 2 fits the shared hero's two-second lead-in into 1.9 seconds locally.

The union of SVG text, rectangle, path, circle and use bounds on the 960×540 design grid left at least 54.49% open, excluding background, shadows and glows. The densest frame was 726. No text crossed the stage edge.

## R4 · Render and verification

Ran `NODE_PATH=/tmp/chnl-video/node_modules node video/lib/render.mjs video/episodes/02-guest-mode`. The focus gate found one target in every frame and a maximum of 12 active words.

Inspected all 16 decoded PNGs individually at 1920×1080 and in a montage at 390px per frame. The invitation travels between the seated developers in stills 2–4. In still 5 the single command fits on one line with the tail above the guest. The active dialogue reads clearly in stills 7–10 while previous messages recede. The guest and prompt stay separate in stills 11–12. The hero hands attention from its headline to the install command in stills 13–16.

ffprobe measured 20.000s on both streams and the container, 1,200 H.264 yuv420p frames at 1920×1080 and 60/1 fps, plus stereo AAC at 48 kHz. After a small adjustment to the final chord, both master WAV and decoded AAC measured −2.40 dBTP, −16.54 LUFS and zero clipped samples across 1,920,000 samples each. All 16 PNGs and the 4×4 sheet matched the inspected stills byte for byte after that adjustment.

SHA-256 in ~/Videos, including the unchanged [Episode 1 export](../video-speakers/checks.md)

```text
6bde7ff68307b7fad633c6fb5c88d771e12911eaee34d28edac9d4df8b159fc8  chnl-promo-02-guest-mode-1080p60.mp4
45716abc72f63cdb2e53e616324b075dd5c40d97434b40966eb9238e404d8ef3  chnl-promo-v1-locked-in-1080p60.mp4
```

`pnpm typecheck && pnpm build && pnpm test` passed with 26 protocol, 19 worker and 213 CLI tests. See [PR #28](https://github.com/DanielKillenberger/chnl/pull/28) for Flow review and GitHub Actions.
