---
id: secret-links-pq-forward-secrecy
title: Post-quantum forward secrecy for live secret links (chnl.dev/s v2)
after: [live-secret-exchange]
---

## Goal

A recording of every frame of a secret-link handoff, plus the used link, plus a future quantum computer, does not decrypt the secret.

`chnl.dev/s v1` derives both AES keys from the link's `#key` alone, so whoever recorded the `SECRET` frame and later gets the link can decrypt it. `v2` adds a one-time hybrid key exchange (ECDH P-256 + ML-KEM-768) to each pickup and mixes its two shared secrets with the 256-bit `#key`. Both browsers discard their one-time private keys after the handoff. It stays browser to browser: no CLI, no extra round trip, no `ChannelRoom` change, no server storage.

The operator asked for this on 16 Dec 2026: stop recorded traffic plus a leaked link from decrypting `chnl.dev/s` payloads, with full post-quantum forward secrecy, and serve the ML-KEM code as a content-hashed immutable asset so the two pages stay small.

The same change closes the three non-blocking nits the PR #31 review left open (C1 to C3, R11 to R13).

## Threat Model & Invariants

This section extends the one in `live-secret-exchange`. Its adversaries 1 to 7, its trusted authorities and its invariants 1 to 11 still hold, except where a line below replaces them.

### Adversaries added or changed

8. **Recorder with the used link, classical or quantum.** Holds every byte that crossed the relay for a handoff (`READY`, `SECRET`, `ACK`, sizes, timing), learns the complete link at any later time, and may own a quantum computer that breaks ECDH P-256. This is the adversary `v1` loses to.
9. **Passive holder of the link during the handoff.** Knows the complete link while it waits and can read the traffic, but neither opens the link nor alters frames.
10. **Tamperer on the path without the key** (the relay, adversary 3). Flips, swaps or injects bytes in any frame, including the public keys and the KEM ciphertext.
11. **Active holder of the link before pickup** (adversary 5, the bearer case, extended). Opens the link first, or sits on the path and answers in the recipient's place. Out of scope, as in `v1`: the link is the only thing that authenticates the two sides, so whoever holds it while it waits can take the secret. Forward secrecy protects a handoff that already happened; it does not turn a leaked waiting link into a safe one.

### Trusted authority (unchanged, restated where it matters)

- **The page origin** serves the page script and now one more script, the crypto asset. A compromised origin could keep the one-time keys. CSP and Subresource Integrity are defence in depth against a stale or poisoned cached asset, not against the origin.
- **Browser WebCrypto** for ECDH P-256, HKDF-SHA256, SHA-256, AES-256-GCM and randomness; **`@noble/post-quantum`** for ML-KEM-768 (FIPS 203).
- **Both browsers discard their one-time keys.** Forward secrecy rests on this. Byte arrays are overwritten; `CryptoKey` objects and JavaScript strings cannot be wiped, only dropped (best effort, as invariant 9 of `v1` already says).

### Cryptographic invariants

12. **Forward secrecy against adversary 8.** Deriving the key that seals `SECRET` needs the ML-KEM shared secret and the ECDH shared secret of that pickup, and the `#key`. The wire frames and the link give none of the two shared secrets. Breaking ECDH P-256 (quantum) gives one; the ML-KEM-768 secret still stands.
13. **Hybrid.** Without the one-time private keys, the `SECRET` key stays secret while at least one of ECDH P-256 and ML-KEM-768 holds, whether or not the attacker knows the `#key`.
14. **A passive link holder learns nothing (adversary 9).** Knowing the link without one of the one-time private keys does not decrypt `SECRET`, during or after the handoff.
15. **No key exchange without proof of the `#key`.** The recipient's two public keys travel inside `READY`, which is AES-256-GCM under a key derived from the `#key`. The sender runs no key exchange and sends zero bytes unless `READY` verifies and both public keys are well formed (`v1` invariant 2 carries over).
16. **Everything is bound to the transcript.** The `SECRET` and `ACK` keys depend on a hash of the protocol version, the channel ID, both recipient public keys, the sender's public key and the KEM ciphertext. Changing any of them on the path (adversary 10) makes the recipient derive a different key: authentication fails, nothing is shown, no `ACK` is sent.
17. **No downgrade.** The pages carry `v2` only. A `v1` frame fails to verify under `v2` labels and the reverse; there is no fallback path and no version negotiation.
18. **One-time keys are used once.** Each `READY` carries fresh ECDH and ML-KEM keys; the sender's ECDH key and the KEM encapsulation are fresh per `SECRET`. A second attempt after **Could not connect** generates new keys.
19. **The crypto asset is public and constant.** It contains no secret, no per-request value and no channel ID, and is the same bytes for every visitor.

Invariant 9 of `v1` changes in one point: the 32 `#key` bytes now stay in memory, as a byte array, from link creation (sender) or page load (recipient) until the pickup's key derivation, because that derivation needs them. They are overwritten right after it and on every final state and `pagehide`. On the sender this exposes nothing new: the waiting page already shows the complete link.

### Protocol `chnl.dev/s v2`

```
K        32 random bytes, the link fragment (unchanged)
id       16-character channel ID (unchanged)
AAD      "chnl.dev/s v2\n" + id + "\n" + type           for every AES-256-GCM operation
k_ready  HKDF-SHA256(ikm = K, salt = empty, info = "chnl.dev/s v2 ready\n" + id)

recipient, on the Reveal click
  (sk_c, pk_c)    ECDH P-256 key pair, private key non-extractable; pk_c is the 65-byte uncompressed point
  (sk_pq, pk_pq)  ML-KEM-768 key pair; pk_pq is 1,184 bytes

sender, after READY verifies
  (sk_s, pk_s)    ECDH P-256 key pair, private key non-extractable
  ss_c            ECDH(sk_s, pk_c), 32 bytes
  (kem_ct, ss_pq) ML-KEM-768 encapsulate(pk_pq): 1,088 and 32 bytes
  th              SHA-256("chnl.dev/s v2 transcript\n" + id + "\n" || pk_c || pk_pq || pk_s || kem_ct)
  ikm             ss_c || ss_pq || K
  k_seal          HKDF-SHA256(ikm, salt = empty, info = "chnl.dev/s v2 seal\n" || th)
  k_ack           HKDF-SHA256(ikm, salt = empty, info = "chnl.dev/s v2 ack\n" || th)

recipient, on SECRET
  ss_c = ECDH(sk_c, pk_s), ss_pq = ML-KEM-768 decapsulate(kem_ct, sk_pq), then th, ikm, k_seal, k_ack as above

READY   0x01  recipient -> sender   0x01 || nonce(12) || AES-256-GCM(k_ready, pk_c || pk_pq)        1,278 bytes
SECRET  0x02  sender -> recipient   0x02 || pk_s(65) || kem_ct(1088) || nonce(12) || AES-256-GCM(k_seal, padded)
                                    padded = u16be(len) || utf8(secret) || zeros to a multiple of 1024 (unchanged)
                                    1,182 + padded bytes, at most 34,974
ACK     0x03  recipient -> sender   0x03 || nonce(12) || AES-256-GCM(k_ack, empty)                  29 bytes
```

Every field has a fixed length, so the transcript encoding is unambiguous. `pk_s` and `kem_ct` travel in the clear and are authenticated through `th`: they feed the key that opens the frame.

```
Sender tab                         Relay (ChannelRoom, unchanged)      Recipient tab
holds K, padded secret; sends nothing
                                                                       Reveal click: new (sk_c, pk_c), (sk_pq, pk_pq)
                                   slot 1 attaches = burn point   <-   WS /ws/<id>
verify READY under k_ready    <-   forward                        <-   READY
  fail: close, zero bytes sent
new (sk_s, pk_s); encapsulate; derive k_seal, k_ack
SECRET                        ->   forward from RAM               ->   decapsulate, ECDH, derive, open, unpad, show
overwrite K, ss_c, ss_pq, ikm, padded; drop sk_s, k_seal               overwrite K, sk_pq, ss_c, ss_pq, ikm; drop sk_c, k_seal
keep k_ack only
verify ACK under k_ack        <-   forward                        <-   ACK, drop k_ack, close
drop k_ack
```

Still three frames, one in each turn, and the same relay.

### Complete wire inventory

Rows that change against `live-secret-exchange`; every other row there is unchanged.

| Surface | Field | Content | Rule |
| --- | --- | --- | --- |
| `GET /secret.<sha256-hex>.js` | path | the asset's own SHA-256 | **New.** Static, same bytes for everyone, no Durable Object call. `Content-Type: text/javascript; charset=utf-8`, `Cache-Control: public, max-age=31536000, immutable`, `X-Content-Type-Options: nosniff`. Any other hash is a 404. |
| `GET /s`, `GET /s/<id>` | response headers | CSP | `script-src` gains `'self'` beside the inline script's hash. The inline script names the asset's path and its `sha256-…` integrity value. |
| Page requests (`v1` invariant 1) | request list | adds `GET /secret.<sha256-hex>.js` | Each page with a usable `#key` (recipient) or on load (sender) requests the asset once, same origin, no credentials beyond what the page itself sends. The `#fragment` is in no part of that request. |
| WS frame `READY` | 1,278 bytes | type, nonce, ciphertext of `pk_c \|\| pk_pq`, tag | Recipient to sender. Proves the `#key` and carries the one-time public keys, encrypted. |
| WS frame `SECRET` | 1,182 + padded bytes | type, `pk_s`, `kem_ct`, nonce, ciphertext, tag | Sender to recipient, once, only after a valid `READY`. A multiple of 1024 plus 1,182; at most 34,974 bytes. `pk_s` and `kem_ct` are public values, fresh per frame. |
| WS frame `ACK` | 29 bytes | type, nonce, tag | Recipient to sender, under `k_ack`. |

No new HTTP parameter, header, cookie, storage key or MCP field. `packages/cli` is not touched.

### Whole-repo surface inventory

| Entry point | Touches the boundary how | Change |
| --- | --- | --- |
| Worker `GET /s`, `GET /s/<id>` | serve the two pages; CSP names the asset's origin | CSP, script tag, copy |
| Worker `GET /secret.<hash>.js` | serves the crypto asset | **new** |
| Worker `POST /api/channels`, `GET /api/channels/<id>`, `WS /ws/<id>` | used as-is | none |
| `ChannelRoom` | forwards three binary frames; 1:1 frame limit is 900 KiB (`MAX_RELAY_FRAME_BYTES`) | none |
| Every other Worker response (`/`, `/<id>`, doc pages, `llms*.txt`, `robots.txt`, `sitemap.xml`, `/favicon.svg`, `/og.png`, `/doc.<hash>.css`, API JSON, 404) | same origin as the pages, so `script-src 'self'` could name them | none; each content-bearing response already sends `nosniff` with a non-script type, and the one redirect (`/favicon.ico`) leads to one that does; verified by a test (R9) |
| `packages/cli` (Shield hint, `scanSecrets`) | points people to `/s` | none |

## Acceptance Criteria

### Protocol

- **R1:** Both pages speak `chnl.dev/s v2` exactly as laid out above, with AAD and labels as written, and contain no `v1` code path.
- **R2:** The sender sends nothing unless `READY` verifies under `k_ready`, is exactly 1,278 bytes, and both public keys are well formed (`pk_c`: 65 bytes, leading `0x04`, a point on P-256; `pk_pq`: accepted by ML-KEM-768 encapsulation). A wrong `#key`, a tampered or truncated `READY`, or a malformed public key ends in **Used up, nothing sent** with zero frames sent.
- **R3:** The recipient shows nothing and sends no `ACK` unless `SECRET` opens under the `k_seal` it derived itself. A changed `pk_s`, `kem_ct`, nonce, ciphertext or tag, a frame from another channel or handoff, a wrong length, bad padding or invalid UTF-8 ends in **Reveal failed, link used up**.
- **R4:** The sender shows **Delivered & burned** only after an `ACK` that verifies under `k_ack`.
- **R5:** Right after `SECRET` is sent (sender) or processed (recipient), the page overwrites `K`, the ML-KEM secret key, both shared secrets, `ikm` and the padded plaintext, and drops its references to the ECDH private key and `k_seal`. The sender keeps exactly one thing, `k_ack`, until the `ACK` is checked or the page reaches a final state; the recipient uses `k_ack` once for the `ACK` and drops it. Every final state and `pagehide` clears whatever is still held, which on the sender page includes a draft that never became a link (change review round 2). Once the link has left the sender's field, **Copy link** is disabled, so it cannot copy an empty string and say **Copied** (change review round 2). A retry after **Could not connect** generates new key pairs.
- **R6 `[inferred]`:** The protocol label is `chnl.dev/s v2`, continuing the `v1` label, where the request wrote `chnl-secret-v2` as an example.
- **R7 `[inferred]`:** The classical half is ECDH P-256 in native WebCrypto, not X25519. See Decision Context for the measurement behind this.

### Delivery of the crypto code

- **R8:** ML-KEM-768 and the protocol functions ship as one script at `/secret.<sha256-hex>.js`, built from `@noble/post-quantum` and served with the headers in the wire inventory. `GET` and `HEAD` work; a wrong hash is a 404. The inline page script stays the only script in the markup and runs first. It loads the asset itself, by inserting a script element with the asset's path and its `integrity` hash, both compiled into the inline script, so the CSP hash of the inline script also fixes which asset may run.
- **R8a:** The recipient page reads and strips the `#key` in its first statements, before it asks for the asset and whether or not the asset ever arrives. A browser test holds the asset request open and asserts that the address bar already shows no fragment, that **Reveal secret** is still disabled, and that no socket was opened. A missing or malformed `#key` still shows **This link is incomplete** with no request beyond the page and its icon: the asset is not requested for it.
- **R9:** CSP for both pages is `default-src 'none'; script-src 'self' '<inline hash>'; …` with every other directive unchanged. A test fetches every same-origin route the Worker serves, without following redirects. Every response that carries content (any status but a redirect) must send `X-Content-Type-Options: nosniff`, and only the asset may have a JavaScript content type. The one redirect, `/favicon.ico`, must point at a same-origin path that is itself in the list.
- **R10:** The recipient page stays under 10,240 bytes and the sender page under 11,264 bytes. The asset stays under 32 KiB (32,768 bytes) uncompressed. While the asset is loading, **Create live secret link** and **Reveal secret** stay disabled. If it fails to load, the sender page says so and creates no link, and the recipient page opens no socket and says to open the complete link again; neither burns a link. If the recipient's browser cannot make the one-time keys after the click, the page opens no socket, says **Could not start** and gives **Reveal secret** back as **Try again** (added in change review round 1).

### PR #31 nits

- **R11 (C1):** The limits list on `/s` says that an opener without the right key uses the link up and gets nothing.
- **R12 (C2):** **Sent, not confirmed** reads true for every way of getting there: the socket closing with no `ACK`, an `ACK` that fails to verify, and the sender's own Cancel after the frame went out. It no longer says the recipient disconnected.
- **R13 (C3):** The status-check browser test adds a `202` answer whose body says `closed`. **Reveal secret** must stay: only an exact `200` or `404` ends the page.

### Docs

- **R14:** `README.md`, `docs/architecture.md`, the `/s` limits list, `/security`, `/how-it-works` and `/llms-full.txt` describe `v2`: one-time ECDH P-256 + ML-KEM-768 key exchange mixed with the 256-bit `#key`, AES-256-GCM, and what forward secrecy does and does not cover. They replace "no forward secrecy / a used link stays sensitive". Every surface that makes the claim also carries its limits, in the detail its length allows:
  - It covers a handoff that already happened. While a link waits, whoever opens the complete link first gets the secret, and someone who holds the link and controls the path can impersonate the other side.
  - It rests on both browsers discarding their one-time keys, which JavaScript can only do best effort, and on chnl.dev serving the honest script.
  - Burning still does not erase the recipient's screen, clipboard or copies.
- **R15:** No file under `packages/cli`, `packages/p2p-bin`, `crates/`, `.claude-plugin/`, and not `server.json`, changes. The version stays `1.1.0`.

### Verification

- **R16 (forward secrecy, in Node):** The test file carries its own implementation of the `v2` key schedule, written from this spec with `node:crypto` and `@noble/post-quantum` directly and sharing no derivation code with the page module. It plays each side against the module: as recipient it builds `READY`, takes the module's `SECRET` and opens it with keys it derived itself; as sender it seals a `SECRET` the module's recipient opens. Both exchanges run through the `ACK`: the test's own `k_ack` verifies the module's `ACK`, and the module's sender verifies an `ACK` the test sealed. That is the expected result computed independently, for `k_seal` and `k_ack` alike, and it fails if the module leaves out or reorders any input of the key schedule. With the one-time secrets of such an exchange in hand, the test then plays the recorder: given all three frames, `K` and `id` it opens `READY` and reads every public value, and each key it can derive fails to open `SECRET`: the `v1` derivation, `k_ready`, and the `v2` derivation with the ECDH secret right and the ML-KEM secret unknown (a quantum break of P-256), with the ML-KEM secret right and the ECDH secret unknown, and with neither. The same derivation with both secrets opens it, which proves the failures come from the missing secrets. Two exchanges under the same `K` and `id` yield different `SECRET` keys.
- **R17 (tampering):** Tests flip bytes in each region of `READY` (the sender sends nothing), swap in a different valid `pk_s` and a different valid `kem_ct`, flip bytes in each region of `SECRET`, replay a `SECRET` from another handoff, and feed malformed public keys (wrong length, off-curve point, compressed point, ML-KEM key with a coefficient out of range). Each fails with no plaintext returned and, for `READY`, no frame produced.
- **R18:** Existing coverage holds on `v2`: wrong `#key`, second opener refused, plain `GET`/`HEAD` and text fetches leave a link waiting, headers of both pages, byte budgets. Asset tests cover R8 and R9.
- **R19:** The headless browser test (`secret-links.e2e.test.ts`, Worker started with `persist: false`) passes locally and in CI on `v2`: the two-tab handoff at `1280x900` and `390x844` with the new frame sizes, the recorder's attack against the frames the two browsers actually exchanged (with the frames, `K` and `id` it opens `READY`, which proves the recording and the key are the real ones, and then fails to open `SECRET` with the `v1` derivation, with `k_ready`, and with the `v2` derivation fed all-zero shared secrets; the control with the real one-time secrets exists only in R16, because the browsers never expose them), the held-asset case of R8a, the `202` case of R13, and no console error, page error, CSP violation or failed request in any page of the handoff. Desktop and mobile screenshots, light and dark, land in `.flow/evidence/secret-links-pq-forward-secrecy/`.
- **R20:** `pnpm typecheck && pnpm build && pnpm test`, `node scripts/check-plugin-manifests.mjs` and `cargo test --manifest-path crates/chnl-p2p/Cargo.toml` pass.

## Boundaries

- No change to `ChannelRoom`, the room wire format, the agent protocol, any MCP tool, or anything stored on a server.
- No `v1` compatibility path. A link from a tab that still runs the `v1` page fails closed against a `v2` page until that tab is reloaded (see Decision Context, rollout).
- No extra round trip, no key confirmation message before `SECRET`, no passphrase, no long-term keys, no change to the 60-minute lifetime, padding, size limit or page states.
- No npm version bump, publish, deploy or merge.

## Decision Context

### Checks run before writing this spec

| Question | Result | Basis |
| --- | --- | --- |
| Do the `v2` frames fit the relay? | Yes. A 1:1 channel forwards any binary frame up to `MAX_RELAY_FRAME_BYTES` = 921,600 bytes (`channel-room.ts:33`, checked at `:189`). The 8 KiB `MAX_HANDSHAKE_BUFFER_BYTES` applies only to slot 0 sending before slot 1 attaches, which a sender tab never does. Largest `v2` frame: 34,974 bytes. | read |
| ML-KEM-768 sizes and behaviour in `@noble/post-quantum` 0.8.0 | Public key 1,184, secret key 2,400, ciphertext 1,088, shared secret 32 bytes. Encapsulation rejects a key of the wrong length and one with a coefficient out of range (`wrong publicKey modulus`). A tampered ciphertext decapsulates to a different secret (implicit rejection); a short one throws. Key generation 12 ms, encapsulate 4 ms, decapsulate 3 ms on first call in Node 26. | measured |
| What does each classical option cost in the asset? | ML-KEM-768 alone: 26,843 bytes minified, 9,156 gzip. ML-KEM-768 plus `x25519` from `@noble/curves/ed25519.js`: 52,092 bytes, 18,625 gzip. X25519 from the workspace library adds 25,249 bytes (9,469 gzip), not about 2 KB: the module pulls in the Edwards curve, field and hash-to-curve code. | measured with esbuild `--bundle --minify` |
| Which browsers have each classical option natively? | WebCrypto ECDH P-256: every browser that has the AES-GCM and HKDF `v1` already needs. WebCrypto X25519: Firefox 130 and later, iOS Safari 17 and later, Edge 133 and later per caniuse (Chrome 133 inferred from Edge and the Blink intent to ship). | web search (caniuse, MDN) |
| Does WebCrypto validate a P-256 public key on import? | Node 26 rejects an off-curve point, the all-zero encoding and `0x04` followed by zeros with `DataError`. It accepts a 33-byte compressed point, so the frame layout fixes 65 bytes and the code requires the leading `0x04`. Browsers not measured before the build; the browser test covers Chromium. | measured |
| Can CSP pin an external script by hash alone? | Not portably. CSP3 lets a hash in `script-src` match an external script through its `integrity` attribute and Chromium 79 and later implement it; Firefox and Safari support could not be confirmed. | web search (caniuse, MDN, Chrome blog) |

### Decisions

- **ECDH P-256 through WebCrypto, not X25519.** The request allowed either and asked which is smaller and cleaner. P-256 adds zero bytes, runs in the browser's native implementation, keeps its private key in a non-extractable `CryptoKey` that page script never sees, and works in every supported browser. X25519 from the workspace library would double the asset and do the scalar multiplication in JavaScript big integers; native X25519 would lock out browsers older than the versions above, and a recipient's device is not ours to choose. The cost is that secret links do not use the same classical curve as agent channels (X25519). Both are standard, and the post-quantum half is the same ML-KEM-768 from the same library. The docs name what is implemented: ECDH P-256 + ML-KEM-768.
- **`script-src 'self'` plus Subresource Integrity.** `'self'` is the form every browser enforces. It is safe here because the page has no markup injection point (`v1` invariant 7) and every other same-origin response is `nosniff` with a non-script type, which R9 pins with a test. The `integrity` attribute comes from the `no-store` page, so a stale or poisoned copy of the year-cached asset does not run.
- **The asset holds the crypto, the page keeps its logic inline and runs first.** A script tag for the asset ahead of the inline script would make the browser wait for the asset before running anything, and the `#key` would sit in the address bar for as long as a slow asset takes (design review, S1). The inline script therefore strips the `#key` first and then inserts the script element for the asset. It carries the asset's path and integrity value, so the CSP hash of the inline script pins the asset too. One asset serves both pages.
- **The transcript hash goes in HKDF `info`, with an empty salt.** The transcript contains values an attacker on the path chooses. `info` is the input HKDF defines for context; the salt stays the fixed default so the extract step never takes attacker-chosen input. The input key material is `ss_c || ss_pq || K`, the same order as agent channels (`ss_x || ss_pq || psk`).
- **`READY` is encrypted, not only authenticated.** One AEAD call both proves the `#key` and carries the public keys, with the same frame code as `ACK`. Someone without the link cannot see the public keys either; nothing relies on that.
- **`pk_s` and `kem_ct` are authenticated through the key, not through AAD.** Both feed `th` and the shared secrets, so any change yields a different `k_seal` and the tag fails. AAD stays the uniform version, channel and type string.
- **No key confirmation before `SECRET`.** The sender cannot know the recipient kept its private keys; it knows the public keys came from a holder of the `#key`. A fourth frame would buy nothing the `ACK` does not already report.
- **A holder of the `#key` can send weak public keys.** For example an ML-KEM key of all zeros passes the range check. That party weakens only a handoff it is itself the recipient of, and already holds the link.
- **`K` stays in memory until pickup.** The alternative, mixing a `K`-derived value instead, keeps an equally sensitive byte array for the same time and adds a step.
- **Rollout.** A sender tab that loaded the `v1` page before a deploy keeps speaking `v1` for as long as it stays open: a link already waiting at deploy time, and any link that tab creates later, even hours later, because the 60 minutes start when a link is created. Opened on the `v2` page, such a link fails closed as **Used up, nothing sent**, and nothing is sent. The reverse (a recipient tab left at the gate from before the deploy, opening a `v2` link) fails the same way. The remedy is to reload `/s` and create a new link. No compatibility path is built for it (design review, S4); the PR says so.
- **Short pages carry a scoped claim (change review round 1).** `/security` and `/how-it-works` were 21 and 65 bytes under their 16 KiB budget before this change. Each names the key exchange and says "forward-secret once opened, not while it waits"; `/security` already lists a compromised origin on the secret-link page as out of scope. The full limits of R14 are on `/s`, in `README.md`, `docs/architecture.md` and `/llms-full.txt`. The footer of both secret pages names the key exchange (`ECDH P-256 + ML-KEM-768 · Zero server storage`) and makes no claim, because the recipient page has no limits list. To make room on `/security`, its Layer 2 paragraph says "not personal data" without the examples that the FAQ on the same page still lists.
- **The lockfile changes, and the npm workflow starts and skips (owner decision, 16 Dec 2026, through the parent chat).** The Worker imports `@noble/post-quantum`, so it declares it as a devDependency, which adds three lines to `pnpm-lock.yaml`. `publish-npm.yml` lists that file in its path filter, so a merge starts "Publish CLI to npm": its `check_version` job finds `chnl-dev@1.1.0` already published and skips every build and publish job. The request's "keep version at `1.1.0` so only `Deploy Worker` runs on merge" is read as its intent, no version bump and no npm publish. Borrowing the module from `packages/protocol/node_modules` through build, test and tsconfig aliases would have left the lockfile alone; the owner ruled that out: "Never hack undeclared cross-package `node_modules` aliases."

### Rejected

- **X25519 from `@noble/curves`** and **native WebCrypto X25519**: see the first decision.
- **Pinning the asset by hash in `script-src` without `'self'`**: breaks the page outright in a browser that does not match external scripts by hash.
- **Putting ML-KEM inline in both pages**: about 27 KB in each uncacheable page.
- **Loading the asset with `fetch` and evaluating it after a hash check**: needs `'unsafe-eval'`.
- **A `v1` fallback for links created before the deploy**: a second code path and a downgrade surface for a one-hour window.

## Evidence

[`.flow/evidence/secret-links-pq-forward-secrecy/README.md`](../evidence/secret-links-pq-forward-secrecy/README.md): gate results, the browser run, measured frame and page sizes, and screenshots.

## Open Questions

None blocking. Two choices are the operator's to overrule, both recorded above: ECDH P-256 in place of X25519 (R7), and failing closed, with no fallback, for tabs that still run the `v1` page after the deploy.

## Digest

- **`[inferred]`:** the label `chnl.dev/s v2` (R6); ECDH P-256 through WebCrypto as the classical half, because X25519 from the workspace library measured 25 KB, not 2 KB (R7); `script-src 'self'` with Subresource Integrity instead of a hash-only pin (R9); the asset path `/secret.<sha256-hex>.js` and its 32 KiB budget (R8, R10); the page behaviour when the asset fails to load (R10); `K` held as bytes until pickup; no `v1` fallback for tabs left open across the deploy.
- **Thesis:** each pickup runs a one-time ECDH P-256 + ML-KEM-768 exchange inside the existing three frames and mixes it with the `#key`, so the used link alone no longer decrypts anything.
- **Criteria at a glance:** protocol R1 to R7; asset and CSP R8 to R10; PR #31 nits R11 to R13; docs and untouched packages R14, R15; attack tests, browser run and gates R16 to R20.
- **In:** the two page scripts, the crypto module, one new static asset route, CSP, copy, docs, tests. **Out:** `ChannelRoom`, storage, `packages/cli`, versions, a `v1` fallback, publish, deploy, merge.
- **Open questions:** none blocking; P-256 versus X25519 and the rollout window are flagged for the operator.
