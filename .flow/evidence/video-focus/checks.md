# 24-second cuts · 16 December 2026

[LOCKED IN contact sheet](01.jpg) · [NO INSTALL contact sheet](02.jpg) · [Spec](../../specs/video-focus.md)

## R1 · One reading target

Both renders checked all 1,440 frames for one marked focus group, active word count and competing SVG text. LOCKED IN reached 11 words and NO INSTALL reached 15. In a separate Chromium pass, no SVG text extended beyond the stage. Estimated minimum open space was 50.17% at frame 722 and 50.53% at frame 639 respectively. This estimate uses the union of text, rect, circle, path and use bounds on the 960×540 grid, excluding full-frame backgrounds, glows and shadows.

Negative checks used a one-second scene with one marked word and a 3-word, 1-group budget. Changing just frame 1, between stills, to four words, two groups, an extra full-opacity text node or no marker made `--check-only` reject that frame in all four trials.

## R2 and R3 · Decoded still review

Inspected each of the 32 exported PNGs at 1920×1080 and again at 390px wide. The active dialogue reads at about 15px on a phone. Previous messages recede, the three Watch labels stay secondary and the hero hands focus to the install command before Copy. No cut-off text or overlapping lines. The footer is intentionally quiet.

- LOCKED IN frames 1–4 isolate the headline, failure, response and link. Frames 5–11 show the single encrypted attachment, local MCP decision at 12.2s, patch and result. Frame 12 returns to the developers. Frames 13–16 show the headline, command and confirmation.
- NO INSTALL frames 1–5 show the guest join. The base command gains `--jsonl` before the agent runs it so the sender can retry with `"redact": true` as supported by `packages/cli/src/guest.ts`. Frames 6–10 show the webhook exchange and sender-local Shield result at 12s. Widened the retry pill after phone preview. Frames 11–12 paraphrase the close hint and show a deliberate Enter. Frames 13–16 show the hero and Copy at 22.2s.
- Both stories use synthetic dialogue and illustrative elapsed times. The shortened Stripe examples refer to the shipped `stripe-secret-key` rule. Shield is a local cutaway. The host Watch viewer has no approval controls.

## R4 · Exports and checks

Ran the [two full render commands](../../../video/README.md) with external Playwright. Each MP4 and both streams measured 24.000s with ffprobe. Each has 1,440 frames of 1920×1080 H.264 yuv420p at 60/1 fps and stereo AAC at 48 kHz. Each sibling `-stills/` directory contains 16 PNGs and a 4×4 JPEG. The master and decoded AAC each measured 2,304,000 samples per film across both channels.

| Film | WAV / AAC dBTP | WAV / AAC LUFS | Clipped samples | MP4 bytes |
| --- | --- | --- | --- | --- |
| LOCKED IN | −2.40 / −2.40 | −17.10 / −17.10 | 0 / 0 | 2,907,762 |
| NO INSTALL | −2.40 / −2.40 | −16.77 / −16.77 | 0 / 0 | 2,629,261 |

SHA-256 under ~/Videos

```text
587ec2de452e32e7d91e01d80312cc081a3cdbd16eda153d4558c142ad74c303  chnl-promo-v1-locked-in-1080p60.mp4
5eee50722145623cb8340016c88048cc9cf56e4cf3bd93f8619484d6aaef33b8  chnl-promo-02-guest-mode-1080p60.mp4
```

`pnpm typecheck && pnpm build && pnpm test` passed with 26 protocol, 19 worker and 213 CLI tests. Review and GitHub Actions status live on [PR #28](https://github.com/DanielKillenberger/chnl/pull/28).
