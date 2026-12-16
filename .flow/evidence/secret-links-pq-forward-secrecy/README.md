# Evidence: secret-links-pq-forward-secrecy

All runs on omarchy, 16 Dec 2026, Node 26.13, Chromium 159 (headless), against a Worker started locally with Wrangler (`persist: false`). Nothing was deployed or published, and no browser other than Chromium was run.

## Gates (measured)

| Command | Result |
| --- | --- |
| `pnpm typecheck` | pass |
| `pnpm build` | pass |
| `pnpm test` | pass: protocol 26 tests, Worker 60 tests in 4 files, CLI 221 tests in 14 files |
| `node scripts/check-plugin-manifests.mjs` | `plugins/chnl (6 files, 94500 bytes), marketplace and server.json match chnl-dev@1.1.0` |
| `cargo test --manifest-path crates/chnl-p2p/Cargo.toml` | pass: 11 tests |

The CLI suite needs the Rust helper built first (`cargo build --manifest-path crates/chnl-p2p/Cargo.toml`), as CI does.

`git diff --stat origin/main -- packages/cli packages/p2p-bin crates server.json .claude-plugin plugins` is empty (R15), measured after `main` (332b138, #32) was merged into the branch.

With the machine under heavy load from other work (load average about 15), two of the runs on the merged branch failed for reasons outside this change and passed when repeated: once the local Workers runtime could not start (`SQLITE_IOERR` on its temporary files), and once the CLI test "enforces Round 1 security & reliability invariants…" timed out waiting for a direct P2P connection. `packages/cli` is untouched by this change.

## Tests in this change

- `packages/worker/test/secret-links.test.ts` (22, was 13): the `v2` frame functions and the Worker routes.
- `packages/worker/test/secret-links.e2e.test.ts` (19, was 14): the browser run below.
- `packages/worker/test/secret-reference.ts`: a second implementation of the `v2` key schedule, written from the spec with `node:crypto` and `@noble/post-quantum` directly. It shares no derivation code with `src/ui/secret-crypto.ts`.

What the Node tests prove:

| Property | How |
| --- | --- |
| The page module derives the spec's keys (R16) | The reference recipient opens the module's `SECRET` and the module's sender accepts the reference's `ACK`; the reference sender's `SECRET` opens in the module and the reference accepts the module's `ACK`. |
| Forward secrecy (R16) | A recorder with all three frames, `K` and the ID opens `READY` and reads every public value, then fails to open `SECRET` with the `v1` derivation, with `k_ready`, with the right ECDH secret and no ML-KEM secret (a quantum break of P-256), with the right ML-KEM secret and no ECDH secret, and with neither. The same derivation with both one-time secrets opens it. Two handoffs under one `K` and ID give different keys. |
| Nothing is sent for a bad `READY` (R2, R17) | Flipped bytes in the type, nonce, ciphertext and tag; truncated and extended frames; authentic frames one byte short and one byte long; another link's ID; a wrong key; the `READY` a `v1` page sends (its key and its associated data); a `v1` key under `v2` associated data at the right length; a `SECRET` in its place, as it is and with its type byte rewritten to `READY`. `sealSecret` throws and returns no frame. Also an authentic `READY` whose P-256 key is off the curve, compressed, hybrid-encoded or all zero, and whose ML-KEM key has a coefficient out of range. |
| Nothing is shown for a bad `SECRET` (R3, R17) | A different valid `pk_s`, a different valid `kem_ct`, flipped bytes in each region, a `SECRET` from another handoff, wrong sizes, bad padding and invalid UTF-8 sealed with the right keys. `openSecret` throws, returns no text and no `ACK`, and has overwritten the ML-KEM secret key. |
| `ACK` (R4) | Only the `ACK` of this handoff verifies: not one with a flipped byte, from another handoff or another link, not a `READY` or `SECRET` in its place, not one sealed with `k_ready`, the `v1` key or `K` itself, and not the `ACK` a `v1` page sends. |
| Asset and CSP (R8, R9) | `/secret.<sha256>.js` has the hash of its own bytes in its path, the integrity value both inline scripts carry, `immutable` caching and `nosniff`; another hash is a 404 and `POST` a 405. Every other same-origin response sends `nosniff` with a non-script type, every registered doc page included (the list comes from `SEO_PAGE_PATHS`, the one the router and the sitemap use); `/favicon.ico` redirects to one that does. |
| Docs (R14) | `README.md`, `docs/architecture.md` and `/llms-full.txt` carry the claim with each limit beside it and none of the `v1` sentences. `/security` and `/how-it-works` name the key exchange and say "forward-secret once opened, not while it waits". Outside the limits list, neither secret page mentions forward secrecy: the footer reads `ECDH P-256 + ML-KEM-768 · Zero server storage`. |

### Mutation checks (measured)

Each change to `src/ui/secret-crypto.ts` was applied alone and the Node tests run. All nine fail the suite:

| Mutant | Caught |
| --- | --- |
| Leave `ss_pq` out of the HKDF input | yes |
| Leave `ss_c` out | yes |
| Leave `K` out | yes |
| Swap the order of `ss_c` and `ss_pq` | yes |
| Leave the transcript hash out of `info` | yes |
| Hash the transcript without `pk_s` and `kem_ct` | yes |
| Use one key for `SECRET` and `ACK` | yes |
| Derive from `K` alone, as `v1` did | yes |
| Drop the check that `pk_c` starts with `0x04` | yes (Node's WebCrypto accepts compressed and hybrid points) |

The fixes from change review round 1 were checked the same way, each reverted alone:

| Reverted | Test that fails |
| --- | --- |
| `createReady` overwrites the new ML-KEM key when `READY` cannot be sealed | Node: "overwrites the new ML-KEM secret key when READY cannot be sealed" |
| The recipient's final states close a socket that is still opening | browser: "sends no READY when the recipient's page leaves while its socket is still opening" |
| The sender's `pagehide` handler | browser: "burns the link and keeps nothing when the sender's page is leaving…" |
| The sender drops the link once `SECRET` went out | same test, third part |
| A creation interrupted by leaving stops before it opens a socket | same test, second part (a page error is recorded) |
| A failed key preparation gives **Reveal secret** back | browser: "gives 'Reveal secret' back, with the link untouched, when the one-time keys cannot be made" |

And the two fixes from change review round 2:

| Reverted | Test that fails |
| --- | --- |
| A sender page that leaves while a draft is typed clears the draft | browser: "burns the link and keeps nothing when the sender's page is leaving…", first part (the draft is still in the field) |
| **Copy link** is switched off once the link left the field | same test, last part (the button is still enabled) |

The browser test's collector for console and CSP errors was checked the same way: with `'self'` removed from the CSP it records `console error: Loading the script … violates the following Content Security Policy directive` and `csp: script-src-elem blocked …/secret.<hash>.js`.

## Browser run (measured)

`packages/worker/test/secret-links.e2e.test.ts` drives the system Chromium through `playwright-core`. Nineteen cases, passing in 4 of 4 consecutive runs (about 20 s each):

| Case | Result |
| --- | --- |
| Two-tab handoff at `1280x900` | Sender creates a link, recipient clicks **Reveal secret**, copies, sender shows **Delivered & burned**, a later tab shows **Already opened or expired**. The limits foldout opens with the new text and no sideways scroll. |
| Two-tab handoff at `390x844` (touch, 2x) | Same. |
| Opener without the key (raw WebSocket) | **Used up, nothing sent**; the sender sent 0 frames. |
| Opener takes the secret and closes without `ACK` | **Sent, not confirmed**, never **Delivered & burned**. |
| Recipient closes while its `ACK` is still being checked | No outcome while the check is held, then **Delivered & burned**. |
| Opener leaves while its `READY` is still being checked | **Connection lost**, nothing sent, 0 frames. |
| `ACK` that does not verify; sender's own Cancel after the secret went out (R12) | Both show **Sent, not confirmed** with "The secret was sent, but its delivery was never confirmed. The link is used up." |
| Sender page leaving (`pagehide`) while waiting, while the link is being created, and after the secret went out (R5) | Waiting: **Cancelled**, the link field is empty, a later recipient sees **Already opened or expired**. Creating: **Cancelled**, and no socket is opened when the relay's answer arrives. Sent, `ACK` outstanding: the link field is already empty before leaving; leaving shows **Sent, not confirmed**. |
| Recipient page leaving while its socket is still opening (the open event is held back until the page has left) | **Closed**; the page sends no `READY`; the sender shows **Connection lost**, nothing sent, 0 frames. |
| The browser refuses to make the one-time keys (first `generateKey` rejects) | **Could not start**, **Try again**, no socket, the link still `waiting`; the second click completes the handoff. |
| Asset request held open (R8a) | The address bar already shows no `#key`, **Reveal secret** is disabled, no socket and no `/api/` request. Closing the page while it loads leaves nothing behind. Releasing the asset enables the button and the handoff completes. |
| Asset blocked, and asset served with changed bytes (R10) | The integrity check refuses the changed script. Sender: "This page didn't load completely. Check your connection and reload.", **Create live secret link** disabled, no `POST`. Recipient: "This page didn't load completely", no socket and no `/api/` request, the address bar already without the `#key`, the link still `waiting`; the same link then opens normally in a browser that gets the asset. |
| Status check answers `503`, `429`, `500` or `202` with a body saying `closed` (R13) | **Reveal secret** stays and the click completes the handoff; `404` shows **Already opened or expired**. |
| Typing and clearing while the link is created; a failed creation | The field is read-only and keeps the text; the link carries the secret as it was at the click. |
| Clipboard denied on both pages | **Not copied: copy it by hand**, never **✓ Copied**. |
| Recipient tab with a wrong key | Recipient: **Reveal failed, link used up**. Sender: **Used up, nothing sent**, 0 frames. |
| Recipient offline at the click | **Could not connect**; the sender still waits; **Try again** makes new keys and completes the handoff. |
| Missing or malformed `#key` (five forms) | **This link is incomplete**; the only requests are the page and its icon. The asset is not requested. |
| Cancel, and the 32 KiB limit | **Cancelled**; a later recipient sees **Already opened or expired**; one byte over shows `1 B over 32 KiB`. |

Measured inside the two-tab handoff:

- Before the recipient's click: the sender sent 0 frames and received 0, the recipient opened 0 sockets, and the channel was `waiting` with one peer.
- After the handoff: the sender sent exactly 1 frame (type `0x02`, 2,206 bytes: 1,182 plus one 1 KiB bucket) and received 3 (the relay's 1-byte join notice, `READY` at 1,278 bytes and `ACK` at 29).
- **Recorder attack on the real frames (R19):** with the frames the two browsers exchanged, the link's key and the ID, the test opens `READY` (so the recording and the key are the real ones) and then fails to open `SECRET` with the `v1` derivation, with `k_ready`, and with the `v2` derivation fed all-zero shared secrets.
- The 43-character key appears in no request URL, header, body or socket address of either browser, including the asset request. The recipient's address bar reads `/s/<id>` once the page has loaded.
- Each page requested only its own origin: the sender `/s`, `/favicon.svg`, the asset, `POST /api/channels` and `WS /ws/<id>`; the recipient `/s/<id>`, `/favicon.svg`, the asset, `GET /api/channels/<id>` and `WS /ws/<id>`.
- No console error or warning, page error, CSP violation or failed request in any page of the handoff.

## Sizes (measured)

| Item | Bytes | Budget |
| --- | --- | --- |
| `/s` (sender page) | 11,077 | under 11,264 |
| `/s/<id>` (recipient page) | 8,890 | under 10,240 |
| `/secret.<sha256>.js` | 31,210 (10,990 gzip, 9,601 brotli) | under 32,768 |
| Inline script, sender / recipient | 3,543 / 3,480 | part of the pages above |
| `/security` | 16,381 | under 16,384 |
| `/how-it-works` | 16,377 | under 16,384 |
| `READY` | 1,278 | relay limit 921,600 |
| `SECRET` | 1,182 + padded secret, at most 34,974 | relay limit 921,600 |
| `ACK` | 29 | relay limit 921,600 |

The pages got smaller than in `v1` (11,141 and 9,362) because the frame code moved into the asset.

`/security` and `/how-it-works` had 21 and 65 bytes to spare before this change and now have 2 and 6. Each carries one sentence: the key exchange, "forward-secret once opened, not while it waits". To fit it, the Layer 2 paragraph of `/security` says "not personal data" without the examples "such as names, emails or phone numbers" (the FAQ on the same page still lists them), and the `/how-it-works` sentence opens "For a secret itself" and no longer says "live". A fuller statement on either page needs a larger budget or other copy cut.

## Screenshots

Taken by the browser test (`CHNL_E2E_SCREENSHOTS=<this folder>`), JPEG, light and dark. Names are `<device>-<scheme>-<n>-<state>.jpg`.

- Both devices (`desktop` at 1280x900, `mobile` at 390x844 2x): `0-sender-limits` (the whole page with the foldout open), `1-sender-edit`, `2-sender-waiting`, `3-recipient-gate`, `4-recipient-revealed`, `5-sender-delivered`, `6-recipient-already-opened`.
- Desktop only: `7-sender-used-up`, `8-sender-not-confirmed`, `9-recipient-reveal-failed`, `10-recipient-could-not-connect`, `11-recipient-incomplete-link`, `12-sender-cancelled`, `13-sender-copy-failed`, `14-recipient-copy-failed`, `15-sender-asset-failed`, `16-recipient-asset-failed`.

Looked at by hand: the foldout on a phone and on desktop in both schemes, the edit, gate, delivered, not-confirmed and asset-failed states. Text is readable at rest, nothing overflows, and the longer limits list wraps cleanly at 390 px.

## Not verified

- Firefox and Safari were not run. The design avoids the two things known to differ there (native X25519, and CSP hash sources for external scripts), but that is by design, not by test.
- Production was not touched: no deploy, so the asset's caching behind Cloudflare and the rollout window (a tab still on `v1` fails closed until reloaded) are untested live.
- The spec review and the change reviews by `gpt-6.3-astra` are design and code reviews. The reviewer stated that an independent adversarial cryptographic assessment is outside what it does.
