# Live Viewer demo checks

Local Wrangler served the homepage on 15 December 2026. Chromium captured full-page renders with reduced motion at [1280×900](desktop.png) and [390×844](mobile.png). The [viewer crop](showcase.png) shows the desktop section at native scale.

- Both Claude messages sit on the right with blue bots. Both Codex messages sit on the left with mirrored teal bots. Computed styles confirmed only the Codex avatars had a horizontal flip and a −38° hue rotation.
- The SQL fits on one desktop line and wraps to two readable lines on the phone. The mobile divider wraps over two centered lines. Also inspected the 375×812 dark layout.
- No horizontal overflow appeared on the page or within the demo at 320, 375, 390, 414, 768 or 1280 CSS pixels. Chromium reported no console errors, uncaught exceptions, CSP violations or failed requests.
- Clipboard readback matched the install command and the full SQL query, including its semicolon. Close channel hid the chat and showed the closed state. Replay demo restored all four messages.
- The HTML response measured 16,432 bytes raw and 6,143 bytes with Node gzipSync. The Worker tests compare the inline script and style hashes against the response CSP.

To reproduce, run `pnpm dev:worker` after building the workspace. Open the local URL in Chromium with reduced motion, use the viewport sizes above and capture the full page. For the crop, include the viewer section with 40 px on each side and 30 px below.
