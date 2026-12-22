# SEND LOGS · 22 December 2026

[Contact sheet](contact-sheet.png) · [390px sheet](contact-sheet-390.png) · [Thumbnail](thumbnail.png) · [Episodes 01 and 02 on the new library](episodes-01-02-compat.jpg) · [Spec](../../specs/video-03-send-logs.md)

## R1–R3 · Story and claims

`copper` and `heron` are in the word lists of [url.ts](../../../packages/protocol/src/url.ts) and `5v8` uses its Crockford alphabet. The key stays masked. Blind Relay is the guest default. The pill says “Zero logs sent.” beside a plain check. An earlier cut used the shield icon there and implied that Shield keeps logs on the machine, which it does not claim to do. The shared hero no longer prints a version.

“No.” captured at 3.20, 3.70 and 4.38s from Chromium at 1920×1080 has the same SHA-256. Two separate browser runs over every twelfth frame gave identical markup and pixels.

## R4 · Look

The render gate counted at most 9 active words against the limit of 12 and one focal group on all 1,320 frames. A separate pass measured the union of text, shape and path bounds on a 4px grid, leaving out backdrops and glows. At least 50.06% of every frame stays open. The low point is frame 102, where the first bubble is still shrinking. The only focal text that crosses the canvas edge is `10,412` while it flies in from 13.60 to 13.88s.

What changed after looking at stills:

1. History bubbles collided with the new speaker at 390px. They now shrink to about half size over their owner.
2. The impact shake showed the light page along the top edge. The backdrop now overhangs the frame.
3. Sparks and rings crossed the headline, the labels and a face. They now stay in the gap they come from.
4. The bot in the paste bubble touched “Join”, and tight tracking closed up “Stuck”. Both have room now.
5. The gloss washed the red bubble toward pink and film grain lifted the blacks. Both were cut by about half.
6. The masked key was hard to read on the blue bubble. It is a paler cyan now.

All 16 decoded stills were inspected large and at 390px each. At 390px wide the smallest dialogue is the invite link in the paste bubble at 13.8px, and the Copy label on the end card is 11.4px.

## R5–R6 · Export

`NODE_PATH=/tmp/chnl-video/node_modules node video/lib/render.mjs video/episodes/03-send-logs --out ~/Videos/chnl-03-send-logs.mp4 --stills-dir ~/Videos/chnl-03-send-logs-stills`

| Check | Master WAV | Decoded AAC |
| --- | --- | --- |
| True peak | −2.40 dBTP | −2.50 dBTP |
| Integrated loudness | −18.14 LUFS | −18.15 LUFS |
| Samples at or over 1 | 0 of 2,112,000 | 0 of 2,112,000 |
| Peak from 4.0 to 4.4s | −179.8 dBFS | −80.7 dBFS |

ffprobe reports H.264 yuv420p, bt709, tv range, 1920×1080, 60/1 fps, 1,320 frames and stereo AAC at 48 kHz. Video, audio and container each last 22.000s. The `moov` atom leads the file. The mix was judged by meters and a spectrogram. Nobody has listened to it yet.

```text
94dae49936182118c9df94b32fae447a513ea0d68e0bf8805708e4903cd80e20  chnl-03-send-logs.mp4
```

## R7 · Episodes 01 and 02

Both rendered in full to a temporary folder with the shared changes and passed every gate. LOCKED IN gave 1,440 frames, at most 11 active words, −2.40 dBTP and −17.10 LUFS. NO INSTALL gave 1,200 frames, at most 11 active words, −2.40 dBTP and −16.49 LUFS, the same loudness as its published cut. The layouts match the published stills. The exports in ~/Videos were not replaced.

The published NO INSTALL file has no color tags. Decoded as BT.709 its link bubble reads `#0058ae`. Decoded as BT.601 it reads `#055eab`, close to the authored `#075eac`.

## R8 · Workspace

`pnpm typecheck` and `pnpm test` pass with 26 protocol, 86 worker and 240 CLI tests. See the PR for the Astra 6.3 review.
