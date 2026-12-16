# One-time secret link QA

[Spec](../../specs/secret-links-design-and-copy.md) · 16 Dec 2026 · local Wrangler Worker

| Measured UTF-8 HTML | Before | After | Required |
| --- | ---: | ---: | ---: |
| /s | 11,077 | 11,234 | < 11,264 |
| `/s/<id>` | 8,890 | 8,999 | < 10,240 |

Compared with 4130761, both inline scripts, the crypto asset and the home, invite and 404 HTML were byte-identical. Only the style hash changed in the secret pages’ CSP.

## Browser checks

Inspected headless Chromium screenshots in light and dark at 1280×900, 390×844 and 375×812 against home and security. Each run used two tabs and sample text. Checked edit, expanded details, waiting, delivered, ready, revealed and reopening a burned link. No horizontal overflow, console errors, page errors or failed requests in the final six runs. The placeholder now uses the site's secondary text color and the phone burn notice wraps onto two balanced lines. After restoring the disclosure’s 40.5 px tap target, a tap 10 px below the divider opened it on all six configurations. Both collapsed and expanded screenshots were pixel-identical to those before the tap fix.

Selected JPEGs show [desktop sender](1280-light-edit.jpg), [desktop recipient](1280-dark-ready.jpg) and phone [edit](390-dark-edit.jpg), [details](390-dark-details.jpg), [waiting](390-light-waiting.jpg), [ready](390-light-ready.jpg), [revealed](390-dark-revealed.jpg) and [delivered](390-light-ended.jpg).

## Automated checks

Protocol build, Worker UI build and pnpm typecheck passed. The Worker suite passed all 60 tests including 19 browser tests, the unchanged R14 documentation checks and the existing CSP, SRI and size checks.
