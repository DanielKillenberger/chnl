---
id: live-secret-exchange
title: v1.1.0 — live zero-storage secret links (chnl.dev/s) and the zero-context agent bridge
after: v1-0-0-guest-edit-and-file-transfer
---

## Goal

A person hands one secret (a password, a token, a `.env` snippet) to another person through a one-time link, and no server ever holds it.

1. **Live secret link.** `https://chnl.dev/s` encrypts in the sender's browser and shows `https://chnl.dev/s/<id>#<key>`. The secret stays in the sender's tab. It crosses the relay once, encrypted, only after the recipient clicks **Reveal secret** and proves they hold the key. The link then never opens again.
2. **Zero-context agent bridge.** A secret that travels by secret link goes from one person's browser to another's and passes through no agent. When Shield blocks a secret in `packages/cli`, the result points the agent at `https://chnl.dev/s` as the route for handing a secret over. The hint arrives after the agent has already submitted that text, so it does not remove a secret the agent already holds; it gives the human a route that needs no agent from then on. An agent that fetches `/s/<id>` gets instructions to hand the full link to its human, and never consumes it.

The operator approved this design on 16 Dec 2026: live-only, with zero Durable Object storage of secret bytes.

## Threat Model & Invariants

### Adversaries

1. **Link preview, crawler, or agent web-fetch.** Fetches `GET`/`HEAD /s/<id>` with any `Accept`, may run the page's JavaScript, never performs a human click. Sees the path, never the `#fragment`.
2. **Holder of the channel ID only** (the path, without `#key`): the relay, a proxy log, a chat server that strips fragments. Can call `GET /api/channels/<id>` and open `WS /ws/<id>`.
3. **Malicious or compromised relay / network observer after TLS termination** (pre-existing): sees every frame, its size and timing, both IP addresses and the channel ID; can drop, replay, reorder, inject, or record frames, and can lie in status responses.
4. **Prompt-injected local agent** with every `chnl` MCP tool, their results, shell, and loopback HTTP. It may be handed a secret link, may try to move secret bytes through any tool field, and reads every hint and error string.
5. **Second visitor holding the full link** (the bearer case): a person or tool that opens the complete link before or after the intended recipient.
6. **Malicious sender.** Crafts a link and its frames to attack the recipient's browser (script injection, oversized or malformed plaintext).
7. **Malicious recipient / opener.** Holds the link, sends arbitrary frames to the sender's tab.

### Trusted authority

- **The two people**, acting through a real click in their own browser: **Create live secret link**, **Cancel / burn**, **Reveal secret**.
- **The page origin.** The browser runs the script `chnl.dev` serves. A compromised origin controls script and CSP and could read the key. This is the same trust the invite page already documents; the strict hash-pinned CSP is defence in depth, not a remedy.
- **Browser WebCrypto** (`crypto.subtle`, `crypto.getRandomValues`).
- **The local `packages/cli` runtime** for the Shield hint.

### Security invariants

1. **The key and the plaintext never leave the browser.** The `#fragment` appears in no HTTP request, WebSocket URL, header, or `Referer`. A `/s` page makes exactly these requests: `POST /api/channels`, `GET /api/channels/<id>`, `WS /ws/<id>`, and same-origin `/favicon.svg`.
2. **No ciphertext before proof of key.** The sender tab sends zero WebSocket frames until it has verified a `READY` frame under a key derived from `#key`. Closing the tab, **Cancel / burn**, expiry, or a lost connection before that point means no byte derived from the secret was ever transmitted.
3. **Zero server storage.** The change touches no Durable Object storage call and does not modify `packages/worker/src/channel-room.ts`. The sender never sends before the recipient attaches, so the slot-0 handshake buffer (a WebSocket attachment) is never used. The relay forwards the one `SECRET` frame from RAM.
4. **A fetch never burns.** `GET`/`HEAD /s/<id>` reaches no Durable Object for any `Accept` value. Page script runs only a read-only status `GET` until a person clicks **Reveal secret**; no URL parameter, fragment value, or timer triggers a reveal.
5. **One opener, at most one reveal.** A sender session sends at most one `SECRET` frame. The relay's existing slot accounting gives the channel one opener; every later socket is refused (`4009`/`4010`/`4004`) and the page shows **Already opened or expired**. The link is used up when the opener's socket attaches, which is before decryption: an opener with a wrong key uses the link up and reveals nothing. A used-up link is therefore not proof of delivery; only a verified `ACK` is.
6. **Fail closed, no partial output.** A wrong key, a changed byte in type, nonce, ciphertext or tag, a frame for another channel ID or protocol version, a bad length or padding, invalid UTF-8, an oversized frame, a text frame, or an unexpected frame type renders nothing and ends in a terminal error state. This covers every frame up to and including `SECRET`. A reveal cannot be taken back: once the recipient has decrypted and shown the secret, a missing or invalid `ACK` changes only what the sender sees (**Sent, not confirmed**, R14), and the recipient keeps the revealed secret under invariant 9.
7. **No injection from secret content.** The recipient page writes the secret only through `.value` / `textContent`. Neither page uses `innerHTML`, `eval`, inline event handlers, or external resources. CSP is hash-pinned with `default-src 'none'`.
8. **Hardened responses.** `/s` and `/s/<id>` send the hash-pinned CSP with `frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`; `/s/<id>` adds `X-Robots-Tag: noindex, nofollow`. The text answers of both paths (R16) carry no script, so they send `default-src 'none'; frame-ancestors 'none'` in place of the hash-pinned policy, with the same other headers.
9. **Key and plaintext hygiene.** The recipient page copies the fragment into memory and removes it from the address bar with `history.replaceState` before any network call. Raw key bytes are zeroed after derivation; derived `CryptoKey`s are non-extractable. Every sender state after the wait (delivered, sent unconfirmed, cancelled, expired, lost, opened without the key) and every final recipient error state (missing key, already opened or expired, reveal failed) clears the fields and drops the references. Three recipient states are not final and keep what they need: the gate and **Could not connect** keep the derived keys so the person can click **Reveal secret** or **Try again**, and **revealed** keeps the plaintext so the person can read, hide, and copy it. All three are cleared when the page is hidden for unload (`pagehide`). (JavaScript strings cannot be wiped; this is best effort and the docs say so.)
10. **The bridge adds no channel for secrets and changes no approval.** The Shield hint is one fixed local string with no agent-, peer-, or finding-derived text, returned only in a result that already says `blocked`. No tool gains a parameter, no approval prompt or choice changes, and no blocked send becomes allowed. Text responses for `/s` and `/s/<id>` are constants and reflect nothing from the request. Raw secrets stay blocked exactly as in `v1.0.0`.
11. **Agent channels are unchanged.** `/api/channels`, `/ws/<id>`, `/<id>`, and the `ChannelRoom` class behave as in `v1.0.0` for `v0.4`–`v1.0` clients.

### Protocol `chnl.dev/s v1`

```
K       32 random bytes; the link fragment is base64url(K), 43 characters
id      16-character channel ID from POST /api/channels (96 random bits, default id_format)
k_open  HKDF-SHA256(ikm=K, salt=empty, info="chnl.dev/s v1 open\n"+id) -> AES-256-GCM   recipient -> sender
k_seal  HKDF-SHA256(ikm=K, salt=empty, info="chnl.dev/s v1 seal\n"+id) -> AES-256-GCM   sender -> recipient
frame   type(1) || nonce(12 random) || AES-256-GCM(key, nonce, plaintext, aad="chnl.dev/s v1\n"+id+"\n"+type)

READY   0x01  recipient -> sender   k_open  empty plaintext
SECRET  0x02  sender -> recipient   k_seal  u16be(len) || utf8(secret) || zero padding to a multiple of 1024
ACK     0x03  recipient -> sender   k_open  empty plaintext
```

```
Sender tab                          Relay (ChannelRoom, 1:1)          Recipient tab
POST /api/channels {ttl 3600}  ->   new id, lifecycle marker only
WS /ws/<id>                    ->   slot 0, waiting
show link, hold plaintext, send nothing
                                                                      GET /s/<id>      static HTML, no DO call
                                                                      read #key, strip it, status GET (read-only)
                                                                      person clicks Reveal secret
                                    slot 1 attaches = burn point  <-  WS /ws/<id>
0x00 join notice (ignored)     <-
verify READY                   <-   forward                       <-  READY
SECRET                         ->   forward from RAM              ->  decrypt, unpad, show
"Delivered & burned"           <-   forward                       <-  ACK, close
                                    teardown, status closed
```

### Complete wire inventory

| Surface | Field | Content | Rule |
| --- | --- | --- | --- |
| `GET /s` | none | static page | No Durable Object call. |
| `GET /s/<id>` | path `id` | 16-char ID | Validated; not reflected into HTML or text; no Durable Object call. `#key` is never sent. |
| `POST /api/channels` | body | the constant `{"ttl_seconds":3600}` | Unchanged endpoint and rate limit. No `sealed_meta`. |
| `GET /api/channels/<id>` | path `id` | 16-char ID | Unchanged read-only status. |
| `WS /ws/<id>` | path `id` | 16-char ID | Unchanged upgrade. |
| WS frame `READY` | 29 bytes | type, nonce, GCM tag | Recipient to sender. Proves the key. |
| WS frame `SECRET` | 29 + padded bytes | type, nonce, ciphertext, tag | Sender to recipient, once, only after a valid `READY`. Size is a multiple of 1024 plus 29, at most 33,821 bytes. |
| WS frame `ACK` | 29 bytes | type, nonce, GCM tag | Recipient to sender. |
| WS close | code, reason | `1000`, empty reason | No free text. |
| Browser headers | `Origin`, `User-Agent`, IP | as any page | `Referrer-Policy: no-referrer`. |
| `packages/cli` tool result | `secret_link_hint` | one fixed string | Local only. No new wire field in `packages/cli`. |
| Clipboard (local) | link (sender), secret (recipient) | on click only | Never automatic. |

### Whole-repo surface inventory

| Entry point | Touches the boundary how | Change |
| --- | --- | --- |
| Worker `GET /s`, `GET /s/<id>` | serve the two pages and their text variants | **new** |
| Worker `POST /api/channels`, `GET /api/channels/<id>`, `WS /ws/<id>` | used by the pages as-is | none |
| Worker `GET /<id>` invite page, doc pages, `llms*.txt`, `sitemap.xml` | docs and navigation | copy and one sitemap entry |
| `ChannelRoom` `/init`, `/status`, `/ws`, slot accounting, teardown, alarm | carries the frames, enforces one opener | none |
| CLI `prepareOutbound` (`channel_send`, `initial_message`), `channel_share`, one-shot CLI send, guest `send` | Shield blocks; result gains the fixed hint | hint only |
| CLI `scanSecrets` | must pass a bare secret link, keep blocking secrets | none (verified) |

## Acceptance Criteria

### Crypto and headers

- **R1:** The sender page mints `K` with `crypto.getRandomValues` (32 bytes, 43 base64url characters) and uses only `crypto.subtle` HKDF-SHA256 and AES-256-GCM as laid out in the protocol above. No external script or bundle dependency.
- **R2:** The recipient page reads `#key`, strips it from the address bar with `history.replaceState` before any network call, and accepts only a 43-character base64url value that decodes to 32 bytes. Anything else shows the missing-key error and makes no network call.
- **R3:** `/s` and `/s/<id>` send the headers of invariant 8. `connect-src` lists `'self'` and the exact WebSocket origin of the request host (`wss://<host>`, or `ws://<host>` on plain HTTP). `/s` carries no `noindex`, has a canonical link and a meta description, and is listed in `sitemap.xml`.
- **R4:** `GET`/`HEAD /s/<id>` never connects and never burns (invariant 4). `/s/<id>` matches only a 16-character ID; any other path under `/s/` is a 404.
- **R5:** Only **Reveal secret** connects. On success the page enters the **revealed** state: the secret with **Copy** and **Hide / Show** and the line "Burned — this link can never be opened again". The secret stays on screen until the page is hidden for unload, then is cleared. A second visitor sees **Already opened or expired**.
- **R6:** Every failure in invariant 6 ends in a clear terminal state with nothing revealed.

### Human experience

- **R7:** `/s` and `/s/<id>` use the existing page style (same tokens, card, brand link, footer, light and dark) and read comfortably at `1280x900` and `390x844`.
- **R8 (sender):** A text area with a live size indicator (UTF-8 bytes of 32 KiB) and a **Hide / Show** mask; **Create live secret link** is disabled while empty or over the limit. After creating: the one-time link with **Copy link**, the status "Waiting for recipient — stays in your browser until opened, zero server storage", and **Cancel / burn**. Leaving the tab while waiting triggers the browser's `beforeunload` warning. The link carries the secret as it was at the click: the field is read-only while the link is being created and editable again, with the same text, if creation fails. Over the limit the indicator shows the excess in bytes. **Copy link** (and the recipient's **Copy**) says **Not copied: copy it by hand** when neither the clipboard API nor the fallback copied, and leaves the text selected. The final states keep three outcomes apart:
  - **Delivered & burned**: only after a verified `ACK`.
  - **Sent, not confirmed**: the `SECRET` frame went out and the socket closed with no `ACK`. The link is used up; the page says delivery was not confirmed.
  - **Used up, nothing sent**: the link was opened without the right key. The page says nothing was sent and that a new link is needed.
  - Plus **Cancelled**, **Expired**, and **Connection lost**, each stating that nothing was sent.
  - A close that arrives while a frame is still being verified waits for that check. A verified `ACK` therefore always gives **Delivered & burned**, and a socket that closed before the `SECRET` frame went out gives **Connection lost**, not **Sent, not confirmed**.
- **R9 (recipient):** A gate that explains the link is a one-time live secret, with a prominent **Reveal secret** button. Before the click the gate says that revealing uses the link up for good, even if it fails, so the person opens it only with the complete link. States:
  - **This link is incomplete**: a missing or malformed `#key`. No network call. Reloading the page lands here too, because the key was stripped from the address bar; pasting the complete link into that tab reloads the page with the key.
  - **Already opened or expired**: the status check says so, or the relay refuses the socket (`4004`, `4009`, `4010`). Only the relay's own answer about the link counts (a `200`, or the `404` of an unknown link); a failed or rate-limited status check leaves **Reveal secret** in place.
  - **Could not connect** (recoverable, not final): the socket failed before it opened (offline, blocked). Nothing was revealed and the page cannot know whether the relay counted the attempt, so it says the link may still work and offers **Try again**, keeping the derived keys in memory. A retry on a link that was counted lands in **Already opened or expired**.
  - **Reveal failed, link used up**: the socket opened and then closed without a valid `SECRET` frame. The unchanged relay closes the opener with the same `1000` / `peer_disconnected` whether the sender rejected a wrong key or left during pickup, so this one state names both causes, says nothing was revealed, and says the link is now used up.
- **R10:** The recipient page stays under 10,240 bytes and the sender page under 11,264 bytes (11 KiB). Every existing byte budget in `worker.test.ts` holds unchanged.
- **R11 `[inferred]`:** A secret link lives 60 minutes; the sender page says so. The sender must keep the tab open for that time.
- **R12 `[inferred]`:** The `SECRET` plaintext (two length bytes plus the secret) is padded to a multiple of 1 KiB, so the relay learns a size bucket and not the length of a password.
- **R13 `[inferred]`:** Secret links use the 96-bit random channel ID, not the friendly three-word ID (2^29 values), so nobody can find and burn a waiting link by guessing IDs.
- **R14 `[inferred]`:** The sender learns the outcome from an encrypted `ACK`. If the socket closes after the `SECRET` frame without one, the page says the secret was sent and the link is burned, but delivery was not confirmed.

### Agent bridge

- **R15:** A **blocked** result caused by a secret finding in outbound content carries one fixed string pointing to `https://chnl.dev/s`:
  - MCP `channel_send` and `channel_open.initial_message`: every `blocked: true` result of the outbound pipeline for a draft with an unredacted finding (`secret_detected`, a declined or cancelled review, `review_too_large`, an unsupported client) gains the field `secret_link_hint`. A send the human approves is not blocked and carries no hint.
  - MCP `channel_share`: the `secret_detected` result gains `secret_link_hint`; its existing file `hint` stays as it is.
  - One-shot CLI send: the `secret_detected` payload gains `secret_link_hint`; the interactive CLI and the guest append the same sentence to their existing blocked message.
  - The human review prompt, its choices, and every non-blocked result are unchanged. Metadata blocks (`purpose`, `name`, `reason`, relay and invite URL) are unchanged. Raw secrets are still blocked.
- **R16:** `GET /s/<id>` and `GET /s` with `Accept: text/plain` or `text/markdown` return constant human-only instructions: show the full link including `#…` to your human, to open in their browser. The HTML pages carry the same instruction in static markup and `<noscript>`, for fetchers that convert HTML without running script. Every surface words this as an instruction (do not create or open a link yourself) and never as a claim that an agent cannot: the link is a bearer capability, so an agent with a browser tool and the complete link could open it.
- **R17:** A bare `https://chnl.dev/s/<id>#<43-char-key>` passes `scanSecrets` with no finding.
- **R18:** `skills/chnl/SKILL.md`, `README.md`, `llms.txt`, `llms-full.txt`, `/security`, `/how-it-works`, the home footer, and `docs/architecture.md` describe the feature and its limits. The detailed list is on `/s` and in `llms-full.txt`, `README.md`, and `docs/architecture.md`; the shorter surfaces link to it. The limits:
  - Live only: the sender's tab must stay open, and nothing is stored on a server. While the link waits the tab holds the secret as typed; it is encrypted at pickup, after the recipient proves the key. No surface says the waiting secret is encrypted. "Nothing stored" means the secret, encrypted or not: the relay keeps the lifecycle record it keeps for any channel (ID, expiry, state), and the detailed surfaces say so. "Never sent to a server" means chnl.dev: whatever carries the link sees the whole link.
  - The link is a bearer capability until it is opened: whoever opens the complete link first gets the secret. A link is used up when any client's socket attaches (the page after the Reveal click, or a script), with or without the right key; only a client that proves the right key gets the secret. Loading the page, or opening it with the key missing, does not attach.
  - Burning ends the relay's willingness to connect anyone to that link. It does not erase the recipient's screen, clipboard, or copies.
  - A used link stays sensitive. There is no forward secrecy: someone who recorded the encrypted frame in transit and later obtains the link can decrypt it.
  - The page origin is trusted to serve the script.
  - The relay sees IP addresses, timing, the channel ID, and a size bucket: the secret's UTF-8 length plus two bytes, rounded up to a multiple of 1 KiB.

### Release

- **R19:** Version `1.1.0` in `packages/cli/package.json` (and its five optional dependencies), `packages/cli/src/config.ts`, `packages/p2p-bin/*/package.json`, `server.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `.mcp.json`, and `skills/chnl/SKILL.md`. `node scripts/check-plugin-manifests.mjs` passes.

### Verification

- **R20:** Worker tests cover: headers on both pages; a plain, `text/plain`, `text/markdown`, and `HEAD` fetch of `/s/<id>` leaves the channel `waiting` with one peer; a second opener is refused; the sender closing before pickup leaves the channel closed with zero frames forwarded; byte budgets.
- **R21:** Crypto tests cover a round trip and fail-closed behaviour for a wrong key, each tampered frame region, a wrong channel ID, a wrong frame type, a truncated frame, a bad length field, non-zero padding, and an oversized secret.
- **R22:** CLI tests cover R15 and R17, including that a real secret is still blocked.
- **R23:** A headless-browser test against a locally started Worker performs a real two-tab handoff: create, reveal, copy, burn, and a third tab sees **Already opened or expired**. It asserts the sender sent zero frames before the recipient clicked, and that the fragment appears in no request. Further cases with a scripted opener on a raw WebSocket: an opener with a wrong key leaves the sender at **Used up, nothing sent** with zero frames sent; an opener that takes the `SECRET` frame and closes without `ACK` leaves the sender at **Sent, not confirmed** and never at **Delivered & burned**; a recipient tab with a wrong key ends in **Reveal failed, link used up** with nothing revealed. A recipient tab whose socket cannot connect shows **Could not connect**, the sender stays at waiting, and **Try again** then completes the handoff. Desktop and mobile screenshots land in `.flow/evidence/live-secret-exchange/` (JPEG, light and dark, written when `CHNL_E2E_SCREENSHOTS` names a folder).
- **R24:** `pnpm typecheck && pnpm build && pnpm test`, `node scripts/check-plugin-manifests.mjs`, and `cargo test --manifest-path crates/chnl-p2p/Cargo.toml` pass.

## Boundaries

- No change to `ChannelRoom`, the room wire format, the PQ agent protocol, or any MCP tool schema.
- No stored or asynchronous secrets: if the sender's tab is gone, the link is dead.
- No files, no multiple recipients, no passphrase on top of the link, no sender-chosen lifetime.
- No MCP tool that creates or opens a secret link. An agent never handles the secret.
- No npm publish, no Worker deploy, no merge.

## Decision Context

### Phase 0 verification

| Question | Result | Basis |
| --- | --- | --- |
| Can the sender hold the plaintext until the recipient connects, with no `ChannelRoom` change? | Yes. Slot 0 may stay silent; when slot 1 attaches the relay sends slot 0 a one-byte `0x00` notice and forwards every later binary frame directly (`channel-room.ts` `handleWebSocket`, `webSocketMessage`). The CLI opener already works this way (`client.ts` holds `ClientHello` until `0x00`). | read |
| Does the WebSocket attachment size limit apply? | No. Attachments hold only the slot number here. The eager-send buffer (8 KiB, attachment-backed) is never used because the sender sends nothing first. Cloudflare's docs currently give 16,384 bytes for `serializeAttachment`, not 2,048. | read; web search of developers.cloudflare.com |
| Is `connect-src 'self'` enough for the WebSocket? | Not portably. CSP3 lets `'self'` match `wss:` on the same host and Chromium and Firefox implement it, but MDN still warns it is not uniform and a WebKit report describes Safari refusing it. The pages list the exact `wss://<host>` next to `'self'`. Not tested in Safari or Firefox here. | web search |
| Does Shield pass a bare secret link? | Yes. 8,000 randomly generated links in four phrasings produced zero findings; an Anthropic-style key, a credentialed database URL and a high-entropy `API_TOKEN=` assignment were still detected. | measured |
| Does an idle browser WebSocket survive the wait in production? | Not verified. The CLI opener idles on the same socket with no keepalive for up to its TTL, so the browser has parity. No deploy is allowed in this change, so this was not measured against Cloudflare. | inferred |

### Decisions

- **Proof before ciphertext.** The recipient proves the key with `READY` before the sender releases anything. Without it, anyone with only the channel ID could pull the ciphertext. They can still burn a link (they take the one opener slot); the sender then sees "opened without the key — nothing was sent".
- **Two derived keys plus typed AAD.** One key per direction rules out reflection regardless of parsing, and the AAD binds protocol version, channel ID and frame type against replay across channels and frame kinds.
- **Recipient shows the secret after Reveal.** The person just asked to see it; **Hide** is one click away.
- **The sender clears on every final state.** After a lost connection the sender pastes again. The page does not keep a secret in an unattended tab. The recipient's revealed state is the exception (invariant 9).
- **A wrong key uses the link up.** With zero storage there is nothing on the server to check a key against before the opener takes the one slot, so the check happens in the sender's tab after the slot is taken. The gate warns about this before the click, and the sender's status names the outcome (S2 of the design review).
- **The hint is honest about timing.** It follows a block, so the agent has already seen the text it tried to send. The docs describe the link as the route for a handoff that needs no agent, not as a way to take a secret back out of a model's context (S1 of the design review).
- **Docs fit the existing budgets.** `/security` has 84 bytes and `/how-it-works` 191 bytes of headroom, `llms.txt` 8 bytes, the home page 29. The detailed explanation lives on `/s` itself; the other pages get short entries, trimmed to fit, with no budget raised.
- **The sender page gets 11 KiB, not 10.** It measures 11,141 bytes after sharing the base stylesheet, dropping the Open Graph title and description, and tightening copy and script. The last 900 bytes would have to come out of the list of limits (R18), the agent note (R16) or the brand footer. An honest list of limits is worth more than 1 KiB on a page that is not the invite path, so the sender budget is 11,264 bytes. The recipient page, the one a person waits on, stays under 10,240.
- **`llms.txt` loses its link descriptions.** It had 8 bytes of headroom. The secret-link sentence took the place of the five link descriptions and four words of the summary; every link and every instruction stays.
- **The agent note leaves the recipient page once the link is used.** It tells an agent to show the link to its human, which is wrong advice after a reveal or a failure. It stays in the static markup that a fetcher sees (R16).
- **Claims say what is enforced (change review, round 1).** Two sentences promised more than the code does: that the waiting secret is encrypted, and that agents cannot create or open links. Both are now worded as what happens: the secret waits as typed and is encrypted at pickup, and agents are instructed, not prevented. No machinery was added to make the old wording true. Encrypting at rest in the tab with a key held in the same tab would protect nothing, and no page can tell a person's click from a browser tool's.
- **A closed recipient page keeps nothing, even mid-start (conformance audit).** Key derivation is asynchronous, so the page checks that it is still at the gate before it keeps the derived keys, enables **Reveal secret** or asks the relay for the link's status.
- **`playwright-core` as a Worker dev dependency.** The browser test drives a system Chrome or Chromium (preinstalled on GitHub's `ubuntu-latest`), so nothing is downloaded at install. It is required in CI and skipped with a notice on a machine with no Chrome.

### Rejected

- **Storing ciphertext in the Durable Object** (classic burn-after-read): breaks the zero-storage claim.
- **Buffering the `SECRET` frame at the relay before pickup**: puts ciphertext on Cloudflare before anyone asked for it, and caps the size at the attachment limit.
- **Forward secrecy through an ephemeral ECDH exchange**: not part of the approved primitive set (HKDF-SHA256 + AES-256-GCM). Consequence, stated in the docs: someone who recorded the encrypted frame in transit and later obtains the link can decrypt it, so a used link stays sensitive. Recommended as a follow-up.
- **A friendly three-word ID** for secret links: guessable (R13).

## Evidence

[`.flow/evidence/live-secret-exchange/README.md`](../evidence/live-secret-exchange/README.md): gate results, the browser run, and screenshots of every state at `1280x900` and `390x844`.

## Open Questions

None blocking. The forward-secrecy follow-up above is a recommendation for the operator, listed in the PR.

## Digest

- **`[inferred]`:** 60-minute lifetime (R11); 1 KiB padding (R12); 96-bit IDs only (R13); encrypted `ACK` drives "Delivered" (R14); `READY` key proof before any ciphertext (invariant 2); the hint appears only on blocked results for message, file, guest and one-shot sends, not in review prompts and not for metadata fields (R15); the revealed secret is cleared on `pagehide` (R5).
- **Thesis:** the secret stays in the sender's tab and crosses the unchanged relay once, encrypted, only after a human click and a key proof.
- **Criteria at a glance:** crypto and headers R1–R6; human flow R7–R14; agent bridge R15–R18; version R19; tests and live proof R20–R24.
- **In:** two Worker pages and their text variants, the Shield hint, docs, version bump. **Out:** `ChannelRoom` changes, storage, files, MCP secret tools, publish, deploy, merge.
- **Open questions:** none blocking; forward secrecy is a follow-up for the operator.
