# Shield and support demo QA

On 15 December 2026, local Wrangler served the Worker to headless Chromium with reduced motion. These are full-page captures at the listed viewport sizes.

| Page | Desktop 1280×900 | Phone 390×844 |
| --- | --- | --- |
| / | [Light](home-desktop-light.png) · [Dark](home-desktop-dark.png) | [Light](home-phone-light.png) · [Dark](home-phone-dark.png) |
| /security | [Light](security-desktop-light.png) · [Dark](security-desktop-dark.png) | [Light](security-phone-light.png) · [Dark](security-phone-dark.png) |

The Watch header fits on one desktop row. On phones, Shield sits beside Direct P2P and the SQL wraps to two lines. The provenance and redaction examples stay intact on small screens. Also checked 375×812 and /how-it-works.

## Reproduce

1. Build the workspace, run `pnpm dev:worker` and open the local URL. Test each viewport with light and dark color preferences. Inspect full-page captures and the browser console.
2. Compare document scroll width to client width, then repeat for the demo, badges, chat and SQL block. All returned `overflowX: false`. No console errors, CSP violations, uncaught exceptions or failed requests appeared.
3. Copy the install command and SQL. Clipboard readback matched both strings including the SQL semicolon. Close channel hid the chat and showed the closed state. Replay demo restored four messages. Shield: Standard opened /security#local-guard.
4. Measure response bodies before and after Node gzipSync. Home measured 16,775 / 6,305 bytes, security 15,934 / 5,936 and how-it-works 16,206 / 5,316.

## Instruction comparison design

No paid model comparison ran. To evaluate the parity rule separately, provide the same model with either the base or updated AGENTS.md and ask for a PR plan for (a) a new scanner rule and (b) a new product positioning and hero. Blind the output labels and score whether both plans cover README and the site, only (b) escalates placement, and both require security review.
