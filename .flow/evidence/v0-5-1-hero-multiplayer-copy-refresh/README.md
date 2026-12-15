# Hero verification on 15 December 2026

Wrangler served 10,232 bytes for / and 2,012 for /llms.txt. The script and style hashes matched the previous production CSP. Both guides, /security, /how-it-works and both agent text endpoints returned 200 without the old headline.

At 1280×900 the heading fits one line. At [390×844](mobile.png) and 375×812 it breaks before the blue “for your agents.” The full range stays with “agents.” on both phones. Document and viewport widths matched at all three sizes. The browser reported no console or CSP errors or failed requests. Watch live and the three numbered steps remained visible.

Inspected the [desktop README capture](../../../docs/hero.png) at display size and the [1200×630 share card](../../../packages/worker/src/ui/og.png) at full size. The served card matched the file. Reducing the card heading from 88 to 80 px left about 80 px on each side.

Reproduce with Wrangler on port 8794 and the following commands.

```sh
bash packages/worker/scripts/render-card.sh
export AGENT_BROWSER_SESSION=chnl-hero-$$
agent-browser open http://localhost:8794/
agent-browser set media light reduced-motion
agent-browser set viewport 1280 900 2
agent-browser screenshot /tmp/chnl51-hero.png
agent-browser set viewport 390 844 1
agent-browser screenshot /tmp/chnl51-mobile.png
agent-browser close
magick /tmp/chnl51-hero.png +dither -colors 240 -strip PNG8:docs/hero.png
```

After building the missing local test helper with `cargo build --locked --manifest-path crates/chnl-p2p/Cargo.toml`, the focused Worker tests, typecheck, build and full tests passed (20 protocol, 17 Worker, 41 CLI).
