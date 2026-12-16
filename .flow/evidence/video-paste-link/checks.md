# NO INSTALL · Paste one link · 16 December 2026

[Contact sheet](stills.jpg) · [Spec](../../specs/video-paste-link.md)

## R1–R3 · Link handoff

The [invite route](../../../packages/worker/src/index.ts#L618) serves [agent join instructions](../../../packages/worker/src/ui/pages.ts#L172) as text or Markdown. The human asks the agent to join. The film abbreviates the URL and masks the key. It shows no shell setup before the final card. The [playbook](../../../video/PRINCIPLES.md) now carries that rule.

In Chromium, stepped through 1,200 frames of the rendered SVG and checked the active copy, shell command visibility and scene boundaries. The host shares the link at frame 144. At frame 222 the same link appears in the agent prompt over the right developer at full opacity, with the host at 0.25. The Watch turns begin at frames 456, 588 and 714. The last two retain the previous message at 0.22 opacity.

“Just paste the link.” is the only text on frames 828–983. The install command first appears at frame 984 and Copy changes to Copied at frame 1098. The score follows the paste at 3.7 seconds and drops the obsolete Enter cue. Compared with 64da8e7, the SVG markup matched exactly on all 852 frames outside the handoff and payoff. No browser errors or failed requests.

## R4 · Export and inspection

Ran `NODE_PATH=/tmp/chnl-video/node_modules node video/lib/render.mjs video/episodes/02-guest-mode`. A separate pass measured the union of the SVG text, rectangle, circle, path and use bounds on the design grid, excluding full-screen backgrounds, shadows and glows. At least 54.49% of each frame stayed open. No text crossed the canvas edge.

The render gate found one focal group and at most 11 active words per frame against the new limit of 12. ffprobe confirmed 20.000 seconds for both streams and the container, 1,200 H.264 yuv420p frames at 1920×1080 and 60/1 fps, and 48 kHz stereo AAC. The master WAV and decoded AAC each measured −2.40 dBTP and −16.49 LUFS with zero clips in 1,920,000 samples.

Inspected all 16 decoded PNGs at 1920×1080 and at 390px per frame. In stills 2–6 the invite travels from left to right, the guest brightens and the robot and prompt fit on one line. The speech tail points to the guest without touching his head. Stills 7–10 show the connection and the uninterrupted exchange. Stills 11–12 show a smiling guest under the single emerald line. The command and Copy action appear together only in stills 13–16.

SHA-256 in ~/Videos, including the unchanged [Episode 1 export](../video-speakers/checks.md)

```text
c2f8d145f4bf2fa5fdffb99b37f74b28e911314b22036f08a79671ef0c017b37  chnl-promo-02-guest-mode-1080p60.mp4
45716abc72f63cdb2e53e616324b075dd5c40d97434b40966eb9238e404d8ef3  chnl-promo-v1-locked-in-1080p60.mp4
```

`pnpm typecheck && pnpm build && pnpm test` passed with 26 protocol, 19 worker and 213 CLI tests. See [PR #28](https://github.com/DanielKillenberger/chnl/pull/28) for Flow review and GitHub Actions.
