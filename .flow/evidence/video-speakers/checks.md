# Speaker handoffs · 16 December 2026

[LOCKED IN](01.jpg) · [NO INSTALL](02.jpg) · [Spec](../../specs/video-speakers.md)

## R1–R3 · Continuity

The [playbook](../../../video/PRINCIPLES.md) now keeps the people visible during human dialogue and handoffs. In Chromium at 1920×1080, both desk baselines stayed fixed through the first two scenes in both films. For all 168 LOCKED IN and 192 NO INSTALL handoff frames, the correct developer was in the active group at full opacity and the listener measured 0.25.

Compared the live SVG stage markup with 70ac1c3 at every frame outside the requested scenes. All 1,272 unchanged frames in LOCKED IN and 1,086 in NO INSTALL matched before encoding. The comparison excludes the two handoffs and the guest close, and covers the opening, connection, Watch, heroes and first film's return to the developers.

- LOCKED IN stills 1–3 show the same seated developers. A red laptop glow and speech tail identify the right developer at 2.6s. The blue reply belongs to the left developer at 3.8s. Separated the two bubbles after phone preview.
- NO INSTALL stills 1–5 show the link traveling from host to guest and the guest taking over at 3.7s. Moved the click and chord change to match. The terminal's left text edge stays at x=307px as the agent adds `--jsonl`. Stills 12–13 show the smiling guest next to the close hint and Enter action.

## R4 · Export verification

Ran both full [render commands](../../../video/README.md). The pipeline checked focus at every frame. Independently measured the union of SVG text, rectangle, path, circle and use bounds on the 960×540 design grid, excluding the full-screen background, shadows and glows. The estimated open area stayed above 50% even in the densest Shield frames. No text crossed the stage edge.

| Film | Max active words | Focal groups | Min open area | WAV / AAC dBTP | WAV / AAC LUFS | Clips |
| --- | ---: | ---: | ---: | --- | --- | --- |
| LOCKED IN | 11 | 1 | 50.17% | −2.40 / −2.40 | −17.10 / −17.10 | 0 / 0 |
| NO INSTALL | 15 | 1 | 50.53% | −2.40 / −2.40 | −16.77 / −16.77 | 0 / 0 |

Inspected all 32 decoded PNGs individually at 1920×1080 and at 390px per frame. Speech tails identify the active developer. The earlier red alert recedes, and the terminal and guest have separate space. The Watch messages, isolated Shield panels and hero command remain legible without overlap. Both exports produced a 4×4 contact sheet and 16 PNGs in their sibling `-stills/` directories.

ffprobe measured 24.000 seconds on each stream and container, 1,440 H.264 yuv420p frames at 1920×1080 and 60/1 fps, and stereo AAC at 48 kHz. Master WAV and decoded AAC each yielded 2,304,000 samples across the two channels.

SHA-256 in ~/Videos

```text
45716abc72f63cdb2e53e616324b075dd5c40d97434b40966eb9238e404d8ef3  chnl-promo-v1-locked-in-1080p60.mp4
ae0370e3fd0b5658f0616c34b00fb30bb795eac5a0c8855d489da900a8682e41  chnl-promo-02-guest-mode-1080p60.mp4
```

`pnpm typecheck && pnpm build && pnpm test` passed (26 protocol, 19 worker and 213 CLI tests). See [PR #28](https://github.com/DanielKillenberger/chnl/pull/28) for the review and CI record.
