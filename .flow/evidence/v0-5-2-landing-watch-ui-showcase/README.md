# Live viewer preview checks

On 15 December 2026 local Wrangler served 15,991 HTML bytes on / (5,986 with Node gzipSync). The Worker tests verify the hashes of the actual inline script and style against CSP and keep the separate invite, agent and guide budgets. Typecheck, build and all 78 workspace tests passed.

- [Desktop](desktop.png) at 1280×900 and [phone](mobile.png) at 390×844 show the full scrollable page. The [showcase crop](showcase.png) shows the same desktop viewer at native resolution.
- The first desktop draft clipped the channel ID. The final window fits one header row on desktop. The 390 and 375 px phone layouts stack the badges below the ID. Inspected light and dark phone layouts and checked for horizontal overflow from 320 to 1280 px.
- Both Copy buttons showed confirmation. Close channel hid the sample messages and Replay demo restored them. No console errors, CSP violations or failed assets appeared. The preview uses fixed sample content with no real channel connection.
- The [README hero](../../../docs/hero.png) now ends after the three steps so the retired address pill no longer appears. README developer instructions remain unchanged.

Reproduce against the running Worker from this directory.

```sh
export AGENT_BROWSER_SESSION=chnl-viewer-$$
agent-browser open http://localhost:8794/
agent-browser set media light reduced-motion
agent-browser set viewport 1280 900
agent-browser screenshot --full desktop.png
magick desktop.png -crop 1160x782+60+704 +repage showcase.png
agent-browser set viewport 390 844
agent-browser screenshot --full mobile.png
agent-browser set viewport 1280 700 2
agent-browser screenshot /tmp/chnl52-hero.png
agent-browser close
magick /tmp/chnl52-hero.png +dither -colors 240 -strip PNG8:../../../docs/hero.png
```
