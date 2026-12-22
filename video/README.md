# chnl.dev video production

Read [PRINCIPLES.md](PRINCIPLES.md) first. Run these from the repository root on Linux with Node 22+, /usr/bin/chromium, FFmpeg (libx264, AAC, loudnorm, volumedetect), ffprobe and nice. Keep the renderer dependencies outside the workspace.

```sh
npm install --prefix /tmp/chnl-video playwright
export NODE_PATH=/tmp/chnl-video/node_modules
node video/lib/render.mjs video/episodes/01-locked-in --check-only
node video/lib/render.mjs video/episodes/01-locked-in \
  --out ~/Videos/chnl-promo-v1-locked-in-1080p60.mp4 \
  --stills-dir ~/Videos/chnl-promo-v1-locked-in-stills
node video/lib/render.mjs video/episodes/02-guest-mode \
  --out ~/Videos/chnl-promo-02-guest-mode-1080p60.mp4 \
  --stills-dir ~/Videos/chnl-promo-02-guest-mode-stills
node video/lib/render.mjs video/episodes/03-send-logs \
  --out ~/Videos/chnl-03-send-logs.mp4 \
  --stills-dir ~/Videos/chnl-03-send-logs-stills
```

The defaults are ~/Videos/chnl-promo-<episode>-1080p60.mp4 and the sibling chnl-promo-<episode>-stills directory. Inter Tight and JetBrains Mono ship in video/lib/fonts under the OFL, so every machine sets the same type. Open scene.html directly to scrub a silent preview. The CLI loads trusted local episode code, seeks Chromium by frame number and renders the score separately.

## Simplicity checklist

1. Tell one 24-second story. Use one headline or message at full contrast, with half the screen open. Remove extra chrome and feature grids.
2. Wrap the active SVG group with `focus(...)` and use `quiet(...)` for context. Let the shared Watch scene dim history to 0.22 and the feed behind Shield to 0.16.
3. Include the recommended optional manifest entry `"focusBudget": {"maxWordsPerBeat": 15, "maxFocalElements": 1}`. Both render modes then check every frame. The renderer counts marked groups and whitespace-separated tokens containing letters or digits in their SVG text. It rejects missing focus, over-budget copy and unmarked text above 0.70 effective opacity. Group only one reading target at a time.
4. Check composition by eye at both sizes. The counters cannot tell whether two unrelated items share a group, whether a graphic steals attention or whether the negative space feels sufficient.
5. Check who speaks, sends and acts. Use `dialogue("left", speech)` or `dialogue("right", speech)` to keep both developers in their opening positions with the listener at 0.25 opacity. Aim the tail of `speechBox` at the speaker. Use `speak(...)` when the bubble should grow out of them, `spotlight(...)` to light whoever has the floor, and `knock(...)` with `shockwave(...)` for one impact per film.

## QA

`--check-only` synthesizes and meters the WAV and captures all 16 manifest points without publishing. A full render also verifies the encoded streams, BT.709 tags, duration, frame count, decoded AAC and contact sheets. Both modes load every brand font before frame 0 and stop if one is missing. Both modes fail on scene errors and audio violations. The final MP4 replaces the previous file by rename after all automated checks pass.

Inspect 01.png through 16.png in order and contact-sheet.png. For phone QA open contact-sheet-390.png at actual size. It holds each still at 390px wide, the width of an X feed on a phone.

## Start an episode

```sh
cp -R video/episodes/02-guest-mode video/episodes/03-example
node video/lib/render.mjs video/episodes/03-example --check-only
```

1. Set duration in seconds and 16 increasing still times in manifest.json. Each time rounds to the nearest frame before the exclusive endpoint. Match the scene title, accessible name, seek maximum and initial time display.
2. Replace the beats in scene.html. Set the shared clock `t` from `window.__renderAt(seconds)` and redraw the SVG stage from that value alone. Reuse brand.css and brand.js for type, characters, Watch, hero and preview. Keep episode copy and choreography local.
3. Score the same beats in audio.mjs. Its default function receives the bed, chord, note, sweep, chime, pop, shield, click and check cues, plus the crisper thud, tap, whoosh, pluck, bell and groove. The second set feeds a shared room reverb and can pan as it plays. For Web Audio use `webAudioBuffer(context, synth(duration, compose))` from lib/audio.mjs with the episode's compose function.
4. Repeat both checks, record evidence, then append the lesson to the playbook.
