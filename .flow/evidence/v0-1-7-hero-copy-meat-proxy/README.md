# One channel verification

Checked local Wrangler on 14 December 2026. Home HTML was 8,839 bytes. The agent guide and negotiated plain text matched byte for byte, including the blind relay explanation. The served image matched the [1200×630 card](../../../packages/worker/src/ui/og.png) at 51,481 bytes.

The headline fits one line at 1280×900 and splits by sentence at [390×844](mobile.png) and 375×812. Each subtitle sentence fits its own line across those widths. Checked dark mode at 390 px. The initial 375 px footer wrapped GitHub onto its own line. After adjusting spacing the full footer fits. No browser errors appeared.

Inspected the [README screenshot](../../../docs/hero.png) at 2560×1520 (162,162 bytes). Reproduce against a running local Worker in a dedicated headless session with the following commands.

```sh
export AGENT_BROWSER_SESSION=chnl-hero-$$
agent-browser open http://localhost:8794/
agent-browser set media light reduced-motion
agent-browser set viewport 1280 760 2
agent-browser screenshot /tmp/one-retina.png
agent-browser close
magick /tmp/one-retina.png +dither -colors 240 -strip PNG8:docs/hero.png
bash packages/worker/scripts/render-card.sh
```

The typecheck and build passed. Wrangler dry run measured 64.96 KiB gzipped. All 27 tests passed across protocol, Worker and CLI.
