# Evidence: live-secret-exchange

All runs on omarchy, 16 Dec 2026, Node 26, Chromium 159 (headless), against a Worker started locally with Wrangler. Nothing was deployed or published.

## Gates (measured)

| Command | Result |
| --- | --- |
| `pnpm typecheck` | pass |
| `pnpm build` | pass |
| `pnpm test` | pass: protocol 26 tests, Worker 46 tests in 4 files, CLI 221 tests in 14 files |
| `node scripts/check-plugin-manifests.mjs` | `plugin manifests, .mcp.json and server.json match chnl-dev@1.1.0` |
| `cargo test --manifest-path crates/chnl-p2p/Cargo.toml` | pass: 11 tests |

The CLI suite needs the Rust helper built first (`cargo build --manifest-path crates/chnl-p2p/Cargo.toml`), as CI does; without it three direct-P2P tests fail for a missing binary.

The Worker suite also passes from a checkout with no `packages/worker/.wrangler` state, which is how CI starts: 3 of 3 runs, 46 tests each. The two secret-link test files start their Worker with `persist: false`. Before that, three test files started Workers against one new on-disk SQLite state and one of them failed with `SQLITE_BUSY` in 3 of 3 fresh runs; a checkout that already had the state passed.

New tests in this change:

- `packages/worker/test/secret-links.test.ts` (13): frame round trip and padding buckets; fail-closed on a wrong key, channel, direction, type, and each tampered region; truncated and oversized frames; every non-canonical padding; key parsing; the CSP's WebSocket origin; headers and markup of both pages; `/s/` path matching; the text answers and their headers; the agent hand-off note in the static markup and in `<noscript>` of both pages; 27 fetches of a waiting link that leave it `waiting` with one peer; a full `READY`, `SECRET`, `ACK` exchange over the unchanged relay with the second and later openers refused; the sender leaving before pickup; an opener without the key.
- `packages/worker/test/secret-links.e2e.test.ts` (14): the browser run below.
- `packages/cli/test/secret-links.test.ts` (8): 2,000 random bare links pass `scanSecrets`; a real secret beside a link, or in a link's key position, is still detected; the hint on every blocked send, on `initial_message`, on a one-shot CLI send, and its absence everywhere else.

## Browser run (measured)

`packages/worker/test/secret-links.e2e.test.ts` drives the system Chromium through `playwright-core` against a locally started Worker. Fourteen cases, all passing:

| Case | Result |
| --- | --- |
| Two-tab handoff at `1280x900` | Sender creates a link, recipient clicks **Reveal secret**, copies, sender shows **Delivered & burned**, a later tab shows **Already opened or expired**. |
| Two-tab handoff at `390x844` (touch, 2x) | Same. |
| Opener without the key (raw WebSocket) | Sender shows **Used up, nothing sent**; the sender sent 0 frames. |
| Opener takes the secret and closes without `ACK` | Sender shows **Sent, not confirmed** and never **Delivered & burned**. |
| Recipient closes while its `ACK` is still being checked (the check is held until the page has seen the close) | No outcome while the check is held, then **Delivered & burned**. Fails with the fix reverted (**Sent, not confirmed**). |
| Opener leaves while its `READY` is still being checked (held the same way) | No outcome while the check is held, then **Connection lost**, nothing sent, 0 frames. Fails with the fix reverted. |
| Recipient page closed (`pagehide`) while its keys are still being derived | The page stays **Closed**, keeps no keys, enables nothing and makes no `/api/` request or socket. Fails with the fix reverted. |
| Status check answers `503`, `429` or `500` | **Reveal secret** stays, and the click completes the handoff; an unknown link (`404`) shows **Already opened or expired**. Fails with the fix reverted. |
| Typing, clearing and a scripted change while the link is being created; then a failed creation | The field is read-only and keeps the text; a failed creation says so and hands the same text back; the link carries the secret as it was at the click. |
| Clipboard denied on both pages | The button says **Not copied: copy it by hand**, never **✓ Copied**, and the text stays selected on both pages. |
| Recipient tab with a wrong key | Recipient shows **Reveal failed, link used up**, nothing revealed; sender shows **Used up, nothing sent**. |
| Recipient offline at the click | Recipient shows **Could not connect**; the sender still waits; **Try again** completes the handoff. |
| Missing or malformed `#key` (five forms) | **This link is incomplete**; the only requests are the page and its icon, and no socket. |
| Cancel, and the 32 KiB limit | **Cancelled**; a later recipient sees **Already opened or expired**; one byte over the limit shows `1 B over 32 KiB` and disables **Create live secret link**. |

Measured inside the two-tab handoff:

- Before the recipient's click: the sender sent 0 frames and received 0, the recipient opened 0 sockets, and the channel status was `waiting` with one peer.
- After the handoff: the sender sent exactly 1 frame (type `0x02`, 1,053 bytes) and received 3 (the relay's 1-byte join notice, `READY` and `ACK` at 29 bytes each).
- The 43-character key appears in no request URL, header, body or socket address of either browser. The recipient's address bar reads `/s/<id>` with no fragment once the page has loaded.
- Each page requested only its own origin: the sender `/s`, `/favicon.svg`, `POST /api/channels` and `WS /ws/<id>`; the recipient `/s/<id>`, `/favicon.svg`, `GET /api/channels/<id>` and `WS /ws/<id>`.

## Page sizes (measured)

| Page | Bytes | Budget |
| --- | --- | --- |
| `/s` (sender) | 11,141 | under 11,264 |
| `/s/<id>` (recipient) | 9,362 | under 10,240 |
| `/` | 17,407 | at most 17,408 |
| `/llms.txt` | 2,043 | under 2,048 |
| `/security` | 16,365 | under 16,384 |
| `/how-it-works` | 16,318 | under 16,384 |

## Screenshots

Written by the browser run with `CHNL_E2E_SCREENSHOTS=.flow/evidence/live-secret-exchange`. Each state exists in light and dark (`<size>-<scheme>-<n>-<state>.jpg`). The secret shown is a made-up example.

| State | Desktop `1280x900` | Mobile `390x844` |
| --- | --- | --- |
| Sender, secret pasted | [light](desktop-light-1-sender-edit.jpg) · [dark](desktop-dark-1-sender-edit.jpg) | [light](mobile-light-1-sender-edit.jpg) · [dark](mobile-dark-1-sender-edit.jpg) |
| Sender, waiting for recipient | [light](desktop-light-2-sender-waiting.jpg) · [dark](desktop-dark-2-sender-waiting.jpg) | [light](mobile-light-2-sender-waiting.jpg) · [dark](mobile-dark-2-sender-waiting.jpg) |
| Recipient, before the click | [light](desktop-light-3-recipient-gate.jpg) · [dark](desktop-dark-3-recipient-gate.jpg) | [light](mobile-light-3-recipient-gate.jpg) · [dark](mobile-dark-3-recipient-gate.jpg) |
| Recipient, revealed | [light](desktop-light-4-recipient-revealed.jpg) · [dark](desktop-dark-4-recipient-revealed.jpg) | [light](mobile-light-4-recipient-revealed.jpg) · [dark](mobile-dark-4-recipient-revealed.jpg) |
| Sender, delivered and burned | [light](desktop-light-5-sender-delivered.jpg) · [dark](desktop-dark-5-sender-delivered.jpg) | [light](mobile-light-5-sender-delivered.jpg) · [dark](mobile-dark-5-sender-delivered.jpg) |
| Later visitor, already opened | [light](desktop-light-6-recipient-already-opened.jpg) · [dark](desktop-dark-6-recipient-already-opened.jpg) | [light](mobile-light-6-recipient-already-opened.jpg) · [dark](mobile-dark-6-recipient-already-opened.jpg) |

Desktop only: [used up, nothing sent](desktop-light-7-sender-used-up.jpg), [sent, not confirmed](desktop-light-8-sender-not-confirmed.jpg), [reveal failed](desktop-light-9-recipient-reveal-failed.jpg), [could not connect](desktop-light-10-recipient-could-not-connect.jpg), [incomplete link](desktop-light-11-recipient-incomplete-link.jpg), [cancelled](desktop-light-12-sender-cancelled.jpg), [sender copy failed](desktop-light-13-sender-copy-failed.jpg), [recipient copy failed](desktop-light-14-recipient-copy-failed.jpg) (each also in dark).

## Not verified

- **Production behaviour.** Nothing was deployed. An idle browser WebSocket has to survive up to 60 minutes on Cloudflare for a link to live that long; this was not measured. The CLI's opener waits on the same relay with no keepalive, which suggests it holds, but a browser tab in the background may be throttled or dropped sooner.
- **Safari and Firefox.** The run used Chromium only. The CSP names the WebSocket origin explicitly because `'self'` does not cover WebSockets in every browser; that was read from documentation, not tested there.
- **Local runtime detail.** Wrangler's local server rewrites the request host to the configured route, so the local CSP reads `connect-src 'self' ws://chnl.dev` and Chromium allows the local socket through `'self'`. The production value (`wss://chnl.dev`) is covered by a unit test of the CSP builder, not by a browser.
