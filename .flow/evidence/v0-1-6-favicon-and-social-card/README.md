# chnl.dev preview verification

On 14 December 2026, production served an empty icon link on the home page, a synthetic 16-character invite and the 404. The SVG and PNG returned 404 and the ICO returned 204. New Worker tests on base reported `4 failed | 7 passed (11)`.

- Inspected the [card](../../../packages/worker/src/ui/og.png) at 1200×630 and the [400 px preview and icons](preview.png) in headless Chromium. Both 16 and 32 px badges show the white link on light and dark. All card text fits with clear margins. Two runs of `bash packages/worker/scripts/render-card.sh` produced the same 49,663-byte file with SHA-256 `4b5b4a3703833bcec930d0c7fa81d584fcdf75e4150a7454ce4a72debb39b7e4`.
- Local Wrangler served 8,869 bytes of home HTML and 10,231 bytes of invite HTML. Checked both pages at 1280×900, 390×844 and 375×812. The two wires and copy controls fit, with no console or network errors. Browser resources were the same-origin icon and invite status endpoint. The Worker logged no fragment.
- `pnpm typecheck`, `pnpm build` and `pnpm test` passed. Wrangler dry run measured 97.62 KiB total and 62.70 KiB gzipped. Protocol, Worker and CLI suites passed 8, 11 and 8 tests. Live and nonexistent channel metadata matched.
