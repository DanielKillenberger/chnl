# NO INSTALL · 16 Dec 2026

Rendered with `NODE_PATH=/tmp/chnl-video/node_modules node video/lib/render.mjs video/episodes/02-guest-mode`. The [contact sheet](stills.jpg) comes from the decoded MP4. The automatic checks passed without page errors or failed requests.

- ~/Videos/chnl-promo-02-guest-mode-1080p60.mp4 · 6,045,553 bytes · SHA-256 `d378222a5df174e22bf00ab3961fb01f3228c93bb4d78a101cdddb324390e5dc`
- ~/Videos/chnl-promo-02-guest-mode-stills/ · 01.png through 16.png and contact-sheet.jpg
- ffprobe measured 30.000000 s on both streams and container, H.264 yuv420p 1920×1080 at 60/1, 1,800 frames, stereo AAC 48,000 Hz at 190,622 b/s (192k target).

| Signal | Float samples | volumedetect | Absolute peak | True peak | Integrated | Clipped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Float WAV | 2,880,000 | −2.4 dB | 0.758578 | −2.40 dBTP | −16.89 LUFS | 0 |
| Decoded AAC | 2,880,000 | −2.4 dB | 0.758503 | −2.40 dBTP | −16.89 LUFS | 0 |

Measured with FFmpeg loudnorm input readings and a separate stereo float scan at |sample| ≥ 1. These are measurements only, without a listening test.

## Visual pass

Inspected all 16 decoded PNGs at native 1920×1080 and in a 390px-per-frame montage. The Watch toolbar is small at phone scale. The dialogue, action labels and command carry the story independently.

| PNGs | Seconds | Observation |
| --- | --- | --- |
| 01–03 | 1.4, 3.1, 4.9 | Both role labels clear the developers. Masked link passes to the guest. Command has its own line. |
| 04 | 7 | Relay and cipher fit between the robot labels and caption. |
| 05–07 | 9, 9.35, 10.7 | Host question, guest typing dots and guest response appear in order. |
| 08–09 | 12.7, 14.1 | Guest CLI label clears the previous message. Retry becomes a green confirmation. |
| 10–12 | 15.8, 16.9, 18.1 | Guest CLI confirmation above the feed, 200 OK reply and 34s payoff fit without collisions. |
| 13–14 | 21.8, 24.9 | Customer smiles after Enter. Three summary rows each have one subtitle. |
| 15–16 | 27.8, 29.1 | Install command stays put through Copy and Copied. |

At 60 Hz the SVG stayed identical through each hold at 13.3–14.8, 23.1–26.6 and 28.7–29.6 (exclusive end). Frame 1703 showed Copy and 1704 showed Copied. The 10.8s conversation occupies 36% of the cut and compresses 34 fictional seconds.

## Source and regression checks

- Cross-checked README lines 73–90, guest.ts, watch-ui.ts, artifacts.ts and protocol URL and SAS vocabulary. JSONL sends a hint to the agent after an exchange. The film labels the question as Codex's paraphrase and shows a human choosing the exact install command. The relay retains a retired-ID marker, so the zero-byte claim covers chat.
- Bundled the shipped dlp.ts with the workspace esbuild. Calling redactSecrets on the synthetic fixture `whsec_7Mz4KN92wQ6dX8aJ3Lp5uBVz` returned the displayed masked preview `whsec_...uBVz`, one stripe-secret-key finding and `[REDACTED:stripe-secret-key]`. As in client.ts and mcp-server.ts, redaction status stays on the sender side. No real credentials or live channel traffic were used.
- Episode 1 passed `--check-only` (16 captures, −2.40 dBTP, −16.63 LUFS, zero clips). Compared with a84062a in the same Chromium. All 16 PNGs and the 11,904,000 bytes of interleaved float audio matched byte for byte.
- A deliberately throwing score failed nonzero, kept an existing output sentinel intact and left no staging directory.
- Initial CLI tests lacked the Rust helper. Built it as in CI, then `pnpm typecheck && pnpm build && pnpm test` passed (26 protocol, 19 worker and 213 CLI tests).
- Repeated a one-second test export with existing 01 and 02 stills hard-linked and symlinked respectively to a sentinel MP4. A directory at 03.png forced a publication failure. Both links were replaced separately, the sentinel was unchanged and both staging directories were cleaned.
- Fed the audio gate two one-second stereo signals. It rejected +0.83 dBTP with 28,000 clipped samples and −6.02 dBTP with zero clips.
