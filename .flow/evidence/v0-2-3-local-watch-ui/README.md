# Local Live Channel Viewer UI Verification (`v0-2-3-local-watch-ui`)

Verified live on 15 December 2026 in MergeFoundry's headless Chromium session browser against a running local `WatchHttpServer` (`packages/cli/dist/index.js`) and local Wrangler dev server (`packages/worker`).

## Captures

- [desktop-light.jpg](desktop-light.jpg) — `1280×900`, light theme, live SSE snapshot + streamed messages, fenced `ts` code block with `Copy` button, literal XSS payload rendering, fixture SAS pill (`stone-acorn 🫐🪁🦚🍄` / `8d42 a71c e629 3b0f` matching Astra 6.3's layout reference; real `formatSas` handshake propagation is verified in `packages/cli/test/watch-http.test.ts`).
- [desktop-dark.jpg](desktop-dark.jpg) — `1280×900`, dark theme toggle verified, `overflowX: false`.
- [mobile-light.jpg](mobile-light.jpg) — `390×844`, light theme, compact SAS emoji pill, `overflowX: false`.
- [mobile-dark.jpg](mobile-dark.jpg) — `390×844`, dark theme, `overflowX: false`.
- [mobile-closed.jpg](mobile-closed.jpg) — `390×844` immediately after clicking **Close channel**, showing disabled `Closed` button, `--:--` TTL, `Ended` stream control, and `Channel closed · Keys zeroed · Nothing saved` banner.

## Live Checks Observed

- **Zero console errors, zero CSP violations, zero failed network requests** across initial load, SSE stream, theme toggle, SAS popover toggle, `POST /close`, and missing-token navigation (`GET /` without `#token` renders `No token` state cleanly).
- **XSS safety:** Untrusted peer message `Untrusted peer XSS probe: <script>alert(1)</script> and <img src=x onerror=alert(2)>` rendered strictly as literal text (`document.querySelectorAll('nav script, nav img').length === 0`).
- **SAS popover:** Clicking `#sas` toggled `.show` with `getComputedStyle(sas, '::after').display === "block"`, `data-words="stone-acorn"`, and `data-hex="8d42 a71c e629 3b0f"` (fixture values matching Astra 6.3's design reference; real `formatSas` handshake SAS derivation and propagation are tested in `packages/cli/test/watch-http.test.ts`).
- **Kill switch & RAM wipe:** Clicking **Close channel** sent `POST /close` (`200 { "closed": true }` in ~1.5 ms, UI transitioned to Closed in 107 ms), invoked `onCloseChannel("amber-lynx-4k9")`, and immediately wiped `WatchHttpServer.getCachedMessageCount("amber-lynx-4k9")` to `0`.
- **Homepage live-watch surfacing (`/`):** Verified at `1280×900` and `390×844` (`overflowX: false`), preserving above-the-fold hero and staying under the 10 KiB HTML cap.
