# chnl.dev — Security audit of v0.2.0

**Executive summary.** The cryptographic protocol is well constructed. I found no evidence of a practical break in its hybrid key exchange, message authentication, directional encryption, or replay protection. The deployed architecture has a credible blind-relay design. The most important remaining risks are in the surrounding client software, particularly local channel isolation, resource consumption, executable resolution, and plaintext handling. I recommend a focused security release before promoting `chnl.dev` for sensitive or unattended agent communication.

| Severity | Findings |
|---|---:|
| Critical | 0 |
| High | 2 |
| Medium | 7 |
| Low | 6 |
| Informational / Design Trade-offs | 8 |

## 1. Scope and verification

| Item | Result |
|---|---|
| Repository | `DanielKillenberger/chnl` |
| Branch | `main` |
| Commit | `368debf6bb986fea2ebb467ba17c1d401859331b` |
| Published package | `chnl-dev@0.2.0` |
| Protocol tests | **14/14 passed** |
| Additional in-memory cryptographic checks | **Passed** |
| Generated CSP hashes | **5/5 matched** |
| Published npm package contents | **All 26 entries matched local files** |
| npm advisory database | No advisories returned for the 294 locked package versions |
| Working tree | Clean before and after review |

I inspected the protocol, Worker, Durable Object, browser client, CLI, MCP runtime, installer, watch bus, build scripts, workflows, manifests, lockfile, relevant tests, architecture documentation, and previous protocol revision.

The protocol tests ran using the existing dependencies and an in-memory TypeScript resolution hook because the ordinary Vitest runner requires temporary filesystem writes. Additional checks covered both PSK lengths, bidirectional encryption, reflection rejection, wrong-key rejection, replay, reordering, ciphertext integrity, metadata decryption, and session closure.

I also downloaded the public npm tarball into memory, checked its SHA-512 digest against registry metadata, compared every packaged file with the corresponding local file, and inspected its published provenance.

**Limitations.** This was a read-only source audit. I did not run active attacks against the production service, perform load testing, inspect private Cloudflare or GitHub account settings, or independently verify the Sigstore certificate chain. The complete Wrangler and CLI integration suites require writable temporary storage and were not rerun. Findings below distinguish observed code behavior from inferred operational consequences.

---

# 2. Critical

**None identified.**

I found no demonstrated mechanism in the reviewed protocol allowing a relay without the invitation secret to recover message plaintext, forge authenticated application messages, or silently negotiate away ML-KEM.

This conclusion assumes authentic client software, uncompromised endpoints, and confidential distribution of the full invitation URL.

---

# 3. High

## H1. MCP channel identity is insufficiently isolated across relay origins

**Affected source**

- `packages/cli/src/mcp-server.ts:28–36,230–237,290–294,346–355,387–399,431–437`
- `packages/cli/src/client.ts:272–275,327–336`
- `packages/protocol/src/url.ts:148–207`

**Finding**

The MCP runtime stores every `ChannelPeer` in a single map indexed exclusively by `channelId`.

The runtime accepts invitations from arbitrary relay origins. Two independent relays can legitimately issue the same channel ID, yet the local runtime treats that ID as a globally unique communication handle.

Registration uses unconditional `Map.set()` calls. There is no duplicate rejection, origin binding, or check that an existing entry belongs to the same session.

Consequently, a subsequent successful registration can replace the peer associated with an existing channel handle. Subsequent MCP sends, receives, and closes resolve through the replacement entry.

Each individual cryptographic session can be completely valid while the application delivers a message to a different peer from the one intended.

**Impact**

- Cross-session message misdelivery.
- Loss of control over the displaced connection.
- Incorrect association of watch events and fingerprints.
- Potential disclosure of messages intended for another active peer.

This is an application-layer confidentiality issue. It does not require breaking the underlying cryptography.

**Recommendation**

Reject registration whenever an active local channel ID already exists. Reserve IDs during asynchronous registration and release them on failure.

For a longer-term solution, return a locally generated opaque session handle and keep the relay origin and public channel ID as descriptive metadata. Make cleanup conditional on the exact registered peer instance.

---

## H2. Persistent MCP registration relies on project-dependent executable resolution

**Affected source**

- `packages/cli/src/install.ts:87–115`
- `packages/cli/src/install.ts:118–145`
- `packages/worker/src/ui/invite-client.ts:70–78`
- `packages/worker/src/ui/pages.ts:83–100,129–149`
- `README.md:16–40`

**Finding**

An installation performed through `npx` records the following persistent MCP invocation:

```json
{
  "command": "npx",
  "args": ["-y", "chnl-dev", "mcp"]
}
```

This leaves both package version and executable resolution dependent on the environment in which the harness subsequently starts the server.

npm documents that an unversioned package request can match a locally installed package. Local executable directories also participate in command resolution. I confirmed the local executable lookup in the installed `libnpmexec` implementation.

See [npm exec resolution rules](https://docs.npmjs.com/cli/v11/commands/npm-exec/).

A globally registered MCP server is particularly sensitive to this behavior because agent harnesses often run in multiple project working directories, including repositories whose dependencies have different trust levels.

**Impact**

The implementation executed under the MCP server's identity may differ from the reviewed and installed `chnl-dev` release. That process receives invitation secrets, decrypted messages, and whatever local access its harness grants.

This is conditional on the harness working directory and executable environment. It is not a claim that the published npm artifact is compromised.

**Recommendation**

Prefer registration of a stable, absolute executable in a user-controlled installation directory.

If retaining `npx`:

- Pin an exact reviewed package version.
- Use a controlled working directory and executable environment.
- Avoid silently resolving the server from arbitrary project dependencies.
- Make upgrades deliberate and visible.

The existing global-binary detection in `install.ts:42–85` is useful, but it does not protect subsequent `npx` registrations.

---

# 4. Medium

## M1. Unbounded inbound plaintext queues and missing backpressure

**Affected source**

- `packages/cli/src/client.ts:142–145,438–459,664–685`
- `packages/cli/src/cli.ts:154–161`
- `packages/cli/src/watch-bus.ts:110–116,147–163`
- `packages/cli/src/mcp-server.ts:151–174`

**Finding**

The pre-join outbound queue has a sensible 32-message cap. The inbound queue has no equivalent limit.

Every authenticated message is appended to `unread`, acknowledged, and emitted to listeners. Interactive CLI mode prints subsequent messages without removing them from this queue.

The watch bus also writes to connected clients without acting on stream backpressure, and its incoming control-message buffer has no maximum length.

**Impact**

A busy channel, slow observer, or unresponsive consumer can cause memory consumption to grow throughout the session. One exhausted MCP process affects all channels it manages.

The 128 KiB message limit restricts individual messages, not cumulative memory.

**Recommendation**

- Bound unread messages by count and total bytes.
- Introduce a bounded receive batch size.
- Let interactive mode consume each message exactly once.
- Disconnect slow watch clients when their buffered output exceeds a limit.
- Bound watch control lines.
- Close overloaded channels explicitly instead of silently discarding acknowledged messages.

---

## M2. Connection and handshake timeout handling can leave resources alive or terminate the MCP process

**Affected source**

- `packages/cli/src/client.ts:86–117,314–341,364–385`
- `packages/cli/src/client.ts:733–774`
- `pnpm-lock.yaml:26–28,1498–1500`

**Finding**

Two separate timeout paths have incomplete cleanup.

The WebSocket connection timer removes its error listener before calling `terminate()`. The installed `ws@8.23.2` implementation can subsequently emit an asynchronous error during connection termination.

Relevant installed dependency code is in `packages/cli/node_modules/ws/lib/websocket.js:513–518,1097–1105,1146–1165`.

Node treats an unhandled EventEmitter error as a process-terminating exception. See [Node.js EventEmitter error semantics](https://nodejs.org/api/events.html#error-events).

Separately, `ChannelPeer.join()` waits for the cryptographic handshake, but a timeout rejection does not close the newly constructed peer. Its socket and handshake material can remain reachable through event listeners.

**Impact**

Ordinary network failures or stalled connection establishment can affect unrelated channels in the same MCP process. Failed joins can also retain resources beyond the expected timeout.

**Recommendation**

Keep an error handler installed until socket termination completes. On any unsuccessful join, explicitly finalize and terminate the peer before propagating the error.

Apply a single ownership rule to every asynchronous connection stage so that a failed operation cannot leave an unregistered live socket.

---

## M3. Relay origins, HTTP redirects, and response sizes are insufficiently constrained

**Affected source**

- `packages/cli/src/config.ts:7–10`
- `packages/cli/src/client.ts:201–239,272–315`
- `packages/cli/src/install.ts:118–145,274–325`
- `packages/protocol/src/url.ts:108–127,148–175,215–225`

**Finding**

The invitation parser accepts arbitrary HTTP and HTTPS origins. The MCP join operation therefore initiates network requests to an origin selected through its input.

The opener additionally constructs its initial HTTP request before applying the stricter relay-origin normalization used by `deriveRelayEndpoints()`.

HTTP requests have no explicit application timeout, redirect policy, or response size limit. Relay-provided JSON is accepted through TypeScript assertions instead of runtime schema validation.

**Impact**

- Network access from the agent's execution environment may extend beyond the intended relay.
- An intermediary can redirect HTTP requests away from the configured origin.
- Unbounded or malformed responses can consume resources.
- Unexpected response fields can propagate into local tool results.

The invitation fragment is correctly excluded from the normal HTTP and WebSocket endpoints. I did not find evidence that ordinary HTTP redirect handling automatically exposes the fragment.

**Recommendation**

Normalize relay origins before the first request and before persisting installer configuration.

Default to HTTPS, provide explicit development exceptions for local HTTP, reject redirects, enforce deadlines and response size limits, and validate response schemas.

For MCP installations with restricted network requirements, support a configured relay allowlist while preserving self-hosting.

---

## M4. Public room admission provides availability protection weaker than cryptographic authentication

**Affected source**

- `packages/worker/src/channel-room.ts:281–328,348–360,363–393`
- `packages/worker/src/index.ts:413–440`
- `packages/cli/src/client.ts:612–650`
- `packages/protocol/src/url.ts:90–102`

**Finding**

The Durable Object allocates its two connection slots before the endpoints authenticate one another cryptographically.

The Worker receives the public channel ID only. It has no independent admission credential and permanently records whether each slot has been occupied.

The architecture correctly prevents an unauthenticated participant from completing the hybrid handshake. It cannot distinguish an intended joiner from another connection before consuming the room's limited connection capacity.

**Impact**

Disclosure of the public URL can permit premature channel disruption. A failed authentication can consume a single-use room and require a replacement invitation.

This is an availability problem. The source does not establish unauthorized plaintext access.

**Recommendation**

Separate transport admission from the message-encryption secret.

A minimal design would use a dedicated, cryptographically independent admission capability, with bounded pending connection time and explicit handling for failed admission. Do not send the raw `#key` to the relay.

If preserving the exact current URL and relay architecture takes priority, document single-use availability as an accepted limitation.

---

## M5. Plaintext messages are emitted through the MCP logging channel

**Affected source**

- `packages/cli/src/mcp-server.ts:38–47,151–174`
- `packages/cli/src/mcp-server.ts:186–193`
- `packages/cli/src/client.ts:664–684`

**Finding**

The MCP runtime sends an informational logging notification containing:

```ts
preview: msg.text.slice(0, 120)
```

The installed MCP SDK permits these messages by default when no stricter logging threshold is configured.

This creates an additional plaintext delivery path outside the explicit `channel_recv` result. Depending on the harness, logging notifications may be persisted, forwarded to telemetry, or retained separately from conversation data.

**Impact**

The relay remains blind, but the endpoint's ephemeral-message guarantees are weaker than users may expect. A short message may be duplicated in its entirety.

**Recommendation**

Remove plaintext previews from default logging notifications. Emit only event type, local session identifier, and optionally message length.

If previews remain available, require explicit opt-in and document the logging boundary.

---

## M6. Terminal output renders untrusted control characters

**Affected source**

- `packages/cli/src/cli.ts:154–167,258–262,333–359,486–488`
- `packages/cli/src/client.ts:229–232,602–609,658–660,697–699`
- `packages/protocol/src/session.ts:61–108`

**Finding**

The interactive CLI and watch viewer interpolate peer text, purpose, close reasons, and selected errors directly into terminal output.

The envelope validator checks types and lengths. It does not restrict terminal control characters, which is reasonable for a general text protocol. The terminal presentation layer needs a separate safety boundary.

**Impact**

Terminal control sequences can change the appearance or behavior of supported terminals, obscure previous output, or make remote data appear to be trusted local status information.

This is independent of general LLM prompt injection. I found no direct shell execution of received message text.

**Recommendation**

Escape terminal control characters and visibly distinguish embedded line breaks when rendering untrusted fields.

Preserve the original message bytes in the authenticated protocol and structured MCP results. Apply sanitization at the terminal output boundary.

---

## M7. Worker resource limits are applied after some expensive operations

**Affected source**

- `packages/worker/src/index.ts:233–245,260–285,325–357,413–440`
- `packages/worker/src/rate-limit.ts:6–45`
- `packages/worker/src/channel-room.ts:90–148`
- `packages/worker/wrangler.jsonc:30–33`
- `packages/cli/src/client.ts:239,314`

**Finding**

The Worker reads the complete channel creation request with `request.text()` before validating the individual field sizes.

Creation requests pass through a bounded, isolate-local rate limiter. Status and WebSocket routes have no equivalent application-level limits.

WebSocket forwarding enforces a 900 KiB application frame maximum, but only after the complete message reaches the handler. The Node client similarly uses the default `ws` payload limit instead of the smaller protocol maximum.

Cloudflare's documented Durable Object WebSocket receive limit is larger than the application's frame limit. Its Free plan also has finite daily storage and request allowances. See [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/) and [pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).

**Impact**

Disproportionate resource consumption, avoidable memory pressure, and exhaustion of free-tier availability are possible without compromising encryption.

**Recommendation**

- Reject oversized creation bodies before fully buffering them.
- Enforce bounded streaming reads when content length is unavailable.
- Configure the client WebSocket maximum payload near the protocol maximum.
- Disable unnecessary WebSocket compression for encrypted data.
- Add bounded per-connection traffic budgets and appropriate edge controls for admission and status requests.

The existing 30-per-minute creation limiter remains useful as a first layer.

---

# 5. Low

## L1. Watch socket directory ownership and cleanup checks are incomplete

**Affected source**

- `packages/cli/src/config.ts:12–26`
- `packages/cli/src/watch-bus.ts:44–107,119–158`
- `packages/cli/src/cli.ts:291–330`
- `packages/cli/src/mcp-server.ts:50–73,125–137`

The intended `0700` directory and `0600` socket permissions are appropriate.

However, the implementation accepts an existing directory without verifying ownership or whether it is a symbolic link. Permission failures are ignored. A failed liveness probe permits unlinking a path without confirming that it is an owned stale socket.

Explicit socket-path overrides also cause the server to attempt to change the permissions of the supplied parent directory.

The watch protocol grants every connected client access to plaintext events and channel closure commands.

**Impact:** Local security depends on the filesystem environment being trustworthy. The normal private runtime directory substantially limits this risk. I found no basis for claiming that arbitrary remote users can access the watch bus.

**Recommendation:** Verify directory ownership, file type, and permissions using `lstat`. Fail closed on unsafe paths. Restrict stale cleanup to owned socket files and avoid changing arbitrary existing parent-directory permissions.

Document same-user processes as part of the trusted endpoint boundary.

---

## L2. Installer temporary files and TOML updates need stronger safeguards

**Affected source**

- `packages/cli/src/install.ts:132–145,192–209,212–271`

New files default to `0600`, and same-directory rename provides atomic replacement.

The temporary file is created without exclusive-open semantics, existing permissions are preserved even if overly broad, and existing configuration paths are followed through ordinary filesystem calls.

The TOML updater recognizes sections using line-based regular expressions. It does not parse TOML structure.

**Impact:** Unusual configuration layouts, concurrent writers, or unsafe configuration directories can result in overwritten settings or unintended permission behavior.

I found no straightforward JSON or TOML string injection through ordinary quoted `--relay` values. Both serializers use `JSON.stringify()`.

**Recommendation:** Create temporary files exclusively with restrictive permissions, validate ownership and file types, handle symbolic links deliberately, and validate the resulting TOML before replacement.

---

## L3. Closed peers and invitation strings remain reachable longer than necessary

**Affected source**

- `packages/cli/src/client.ts:120–145,165–175,733–774`
- `packages/cli/src/mcp-server.ts:115–123,186–193,305–309,395–400`
- `packages/cli/src/cli.ts:137,166`
- `docs/architecture.md:91`

The implementation explicitly clears important mutable secret buffers on close.

However, `ChannelPeer.url` retains the complete invitation, including its PSK, as an immutable JavaScript string. Closed peers may remain in the MCP map until subsequent receive or close operations. The unread queue can also remain populated after closure.

Claims that all keys are shredded from RAM exceed what JavaScript can guarantee.

**Recommendation:** Release full invitation strings after their last necessary use, promptly remove closed peers from active registries, and use bounded, short-lived final-message retention where needed.

Describe memory erasure as best-effort zeroization of owned mutable buffers.

---

## L4. The displayed fingerprint contains 32 bits, while documentation describes 64 bits

**Affected source**

- `packages/protocol/src/sas.ts:37–64`
- `packages/cli/src/client.ts:348–354`
- `docs/architecture.md:76`

HKDF derives eight fingerprint bytes. The hexadecimal representation uses all eight.

The human-readable representation uses:

- Two word indices of six bits each.
- Four emoji indices of five bits each.

The display therefore contains **32 bits**.

The displayed value is supplementary verification, so this discrepancy does not reduce the underlying PSK authentication strength.

**Recommendation:** Correct the documentation and expose the full hexadecimal fingerprint through MCP for users who require stronger out-of-band comparison.

---

## L5. Sequence exhaustion constant loses integer precision

**Affected source**

- `packages/protocol/src/session.ts:21–23,159–182`
- `packages/protocol/src/encoding.ts:93–101`

`MAX_SEQ` is declared as a JavaScript number before conversion to `BigInt`.

The intended upper bound is not exactly representable as a number. The independent `u64BeEncode()` range check still prevents out-of-range nonce encoding.

**Impact:** The intended exhaustion guard is inaccurate. This is not a demonstrated nonce-reuse vulnerability, and the sequence space is unreachable under the current channel lifetimes.

**Recommendation:** Use an explicit bigint literal for the limit and ensure exhaustion finalizes the session consistently.

---

## L6. Release workflows allow manual dispatch without an explicit main-branch guard

**Affected source**

- `.github/workflows/deploy-worker.yml:3–15,21–27,65–109`
- `.github/workflows/publish-npm.yml:3–16,23–43,223–253`

Automatic releases target `main`. Both workflows also support `workflow_dispatch` without an explicit branch restriction in their job conditions.

GitHub supports dispatch against a selected branch or tag, subject to the actor's permissions and repository settings. See [GitHub workflow dispatch documentation](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch).

**Impact:** Release integrity depends on repository permissions and external protection settings that the checkout cannot establish. This finding does not imply that an unauthenticated contributor can publish a release.

**Recommendation:** Restrict deployment and publishing to protected refs and use protected GitHub environments with appropriate deployment-branch restrictions.

---

# 6. Informational / Design Trade-offs

## I1. The hybrid cryptographic protocol is structurally sound

**Affected source**

- `packages/protocol/src/handshake.ts:19–105,123–239,259–387`
- `packages/protocol/src/session.ts:46–59,159–237`

The design combines established primitives in a coherent authenticated handshake.

| Property | Assessment |
|---|---|
| Fresh X25519 keys | Pass |
| Fresh ML-KEM-768 key generation | Pass |
| CSPRNG handshake nonces | Pass |
| Initiator PSK authentication | Pass |
| Transcript binding | Pass |
| Explicit responder key confirmation | Pass |
| Explicit initiator key confirmation | Pass |
| Directional traffic key separation | Pass |
| Separate confirmation keys | Pass |
| Separate fingerprint derivation | Pass |
| Replay and reordering rejection | Pass |
| Message authentication | Pass |
| Classical-only downgrade path | None found |

The initiator authenticates the channel ID, both ephemeral public keys, and its nonce using HMAC-SHA256.

The transcript commits to the channel ID, complete ClientHello, responder public key, ML-KEM ciphertext, and responder nonce.

The key schedule combines:

```text
X25519 shared secret
ML-KEM-768 shared secret
Invitation PSK
```

HKDF uses the transcript hash as salt and distinct context labels for each derived key.

The responder authenticates the initiator's invitation proof before performing the expensive hybrid operation. It waits for Ready confirmation before exposing a connected session.

The initiator verifies the responder's confirmation before establishing its session.

The design uses standardized ML-KEM through Noble. See [NIST FIPS 203](https://csrc.nist.gov/pubs/fips/203/final).

**Residual limitation:** This is a custom protocol composition built from established primitives. Passing tests and source inspection provide meaningful assurance, but they do not constitute a formal security proof or independent cryptographic certification.

---

## I2. Nonce construction and message ordering are correct

**Affected source**

- `packages/protocol/src/session.ts:46–59,138–145,175–182,185–229`

ChaCha20-Poly1305 uses a 12-byte nonce consisting of four zero bytes followed by the 64-bit big-endian sequence number.

Each traffic direction uses a different derived key. Starting both counters at zero is therefore appropriate.

Authenticated additional data includes:

- Channel ID.
- Traffic direction.
- Sequence number.
- Frame type.

The receiver requires the exact next sequence number and advances only after successful authentication, parsing, and validation.

These properties satisfy the important nonce-uniqueness requirement described in [RFC 8439](https://www.rfc-editor.org/rfc/rfc8439.html#section-4).

The protocol provides strict ordering. A relay can still interrupt or delay communication, which is unavoidable for a relay that controls message delivery.

---

## I3. The 128-bit invitation secret is reasonable, but security claims should be more precise

**Affected source**

- `packages/protocol/src/url.ts:4–18,104–106`
- `packages/protocol/src/handshake.ts:53–59,64–72,86–105`
- `README.md:12–13`
- `docs/architecture.md:18–21`

The generated PSK contains 128 independent random bits. Legacy 256-bit PSKs remain supported.

The reduction to 128 bits does not remove either ephemeral key-exchange component. Recorded message confidentiality continues to benefit from the hybrid key exchange.

However:

- PSK authentication is limited by the PSK's entropy.
- Recorded handshake authentication material permits offline verification of candidate PSKs.
- Metadata confidentiality depends directly on the PSK.
- Channel expiry does not erase previously recorded ciphertext.
- A 256-bit derived key does not automatically establish 256-bit post-quantum security.

The wording “full 256-bit post-quantum confidentiality” and “unbreakable offline protection” is stronger than the evidence supports.

**Recommendation:** Describe the actual guarantees precisely.

> Messages use an ephemeral hybrid X25519 + ML-KEM-768 key exchange authenticated by a random 128-bit invitation secret. Legacy invitations use 256-bit secrets. Optional metadata is encrypted separately using the invitation secret.

I would retain the current compact invitation format unless stronger long-term metadata protection becomes a product requirement.

---

## I4. Metadata encryption is authenticated but has no independent channel binding or forward secrecy

**Affected source**

- `packages/protocol/src/sealed-meta.ts:16–60,63–115`
- `packages/worker/src/ui/invite-client.ts:156–183`
- `packages/cli/src/client.ts:201–216,279–308`

Metadata uses HKDF-SHA256, a dedicated `ac-v1-meta` context, AES-256-GCM, and a random 96-bit nonce.

The browser and Node implementations agree on derivation and authenticated additional data.

The AAD is a fixed label. It does not include the channel ID, origin, or expiry.

In the normal implementation, each channel receives a fresh independent PSK. That substantially limits the practical importance of missing channel-specific metadata AAD. A metadata blob from an independently keyed channel will fail authentication.

The relay can nevertheless omit metadata, and subsequent disclosure of the invitation PSK permits decryption of recorded metadata.

**Recommendation:** Keep purpose optional and advisory. Avoid placing credentials or sensitive information in it. Consider explicit channel binding in a future protocol revision if the creation flow changes.

I would not redesign the current creation process solely to add this binding.

---

## I5. Friendly slugs provide public identifiers, with a finite lifetime namespace

**Affected source**

- `packages/protocol/src/url.ts:20–65,82–106`
- `packages/worker/src/index.ts:317–357`
- `packages/worker/src/channel-room.ts:202–206,387–392`

I verified that both wordlists contain 128 unique entries.

The generation space is exactly:

\[
128 \times 128 \times 32^3 = 536{,}870{,}912 = 2^{29}
\]

Sampling uses power-of-two masks over CSPRNG bytes, avoiding modulo bias.

The 29-bit ID is suitable as a human-friendly public locator. It should never be treated as an authentication secret.

The system permanently retires IDs through persistent lifecycle records. Consequently, the namespace is shared across the lifetime of the deployment, despite documentation occasionally describing it per TTL window.

| Retired friendly IDs | Approximate collision probability on one draw |
|---:|---:|
| 10,000 | 0.0019% |
| 100,000 | 0.0186% |
| 1 million | 0.186% |
| 10 million | 1.86% |

The Worker makes up to three attempts, and the client retries collision responses. This is more than adequate for expected early usage.

**Recommendation:** Document the namespace correctly and monitor cumulative storage and collision rates. Keep ID retirement unless a carefully designed alternative preserves single-use semantics.

---

## I6. Mixed-version interoperability is backward-compatible in one direction

**Affected source**

- `packages/protocol/src/url.ts:13–23,82–88,148–207`
- `packages/protocol/src/encoding.ts:28–49`
- `packages/worker/src/index.ts:317–327`
- `packages/worker/src/ui/invite-client.ts:20–25,58–71`
- Previous revision `02ea6b7`, `packages/protocol/src/url.ts:5–9,100–113`

The current implementation accepts both legacy and friendly IDs and both PSK lengths.

Base64url decoding verifies canonical trailing bits through re-encoding. The browser performs an equivalent check. Credentials and nonempty query parameters are rejected in invitation parsing.

The Worker defaults to legacy ID generation when the creation request omits `id_format`, allowing old clients to continue opening channels.

The previous client, however, requires a 16-character ID and a 43-character secret.

| Opener | Joiner | Expected result |
|---|---|---|
| v0.1.x | v0.1.x | Supported |
| v0.1.x | v0.2.0 | Supported |
| v0.2.0 | v0.2.0 | Supported |
| v0.2.0 | v0.1.x | New invitations rejected |

There is no automatic cryptographic fallback in the handshake. This is a compatibility limitation, not a demonstrated downgrade vulnerability.

**Recommendation:** Replace ambiguous claims of full bidirectional compatibility with explicit legacy-invite support.

---

## I7. The relay and web UI preserve the intended confidentiality boundary in the reviewed implementation

**Affected source**

- `packages/worker/src/index.ts:42–65,223–231,325–353,413–459`
- `packages/worker/src/channel-room.ts:60–69,129–145,172–187,248–278,363–393`
- `packages/worker/src/ui/invite-client.ts:16–26,58–125,137–183`
- `packages/worker/src/ui/pages.ts:22–52,158–168`
- `packages/worker/scripts/build-ui.mjs:23–53`
- `packages/worker/wrangler.jsonc:16–29`

### Confidentiality

I found no application logging statement in the Worker that records invitation secrets, chat messages, or decrypted purposes.

The server-side HTTP and WebSocket endpoints are constructed without the fragment. The browser fetches only the validated channel ID.

Optional metadata is stored as ciphertext in memory and a connection-scoped attachment. SQLite storage receives the lifecycle record:

```text
status
expiresAt
everAttached
```

Normal teardown retains this record to prevent reuse.

The relay uses fixed transport close reasons. The client sends the caller's reason inside the encrypted close envelope and uses a generic WebSocket close reason.

### Browser security

| Control | Assessment |
|---|---|
| Strict script CSP | Pass |
| Strict style CSP | Pass |
| No `unsafe-inline` | Pass |
| No external JavaScript | Pass |
| Fragment canonicalization | Pass |
| Purpose rendered with `textContent` | Pass |
| Clickjacking protection | Pass |
| Referrer suppression | Pass |
| Invite cache prevention | Pass |
| Static, non-sensitive OG metadata | Pass |
| Copied prompt excludes free-form purpose | Pass |

I independently recomputed all five CSP hashes and verified that a fresh in-memory build of the invitation script matched the generated bundle.

The absence of permissive CORS headers prevents ordinary cross-origin browser reads. WebSocket admission does not enforce Origin restrictions. Because the service does not rely on cookies or browser ambient credentials, conventional cookie-based cross-site WebSocket hijacking is not the primary threat here.

### Important trust distinction

A malicious network relay and a malicious web application publisher are different threat models.

The reviewed invite page keeps the fragment client-side. An operator who controls the delivered HTML, JavaScript, and CSP headers also controls the code that reads the fragment.

Users requiring confidentiality against a compromised web deployment should pass invitations directly to an independently trusted CLI or MCP installation.

The relay also necessarily observes connection metadata, channel identifiers, timing, traffic volume, and ciphertext lengths. “Zero-knowledge” should be understood as an informal description of content blindness.

---

## I8. CI and npm supply-chain foundations are strong, with opportunities to reduce privileges

**Affected source**

- `.github/workflows/ci.yml:3–47,49–104`
- `.github/workflows/deploy-worker.yml:14–19,65–109`
- `.github/workflows/publish-npm.yml:14–21,29–43,45–130,132–253`
- `packages/cli/package.json:23–62`
- `packages/cli/scripts/build.mjs:9–38`
- `pnpm-workspace.yaml:1–7`
- `pnpm-lock.yaml:21–80,488–512,1498–1526`

### Positive controls

- All referenced GitHub Actions are pinned to full commit SHAs.
- Checkout credential persistence is disabled.
- CI uses read-only repository permissions.
- Pull-request code runs through `pull_request`, without a privileged `pull_request_target` workflow.
- Installation uses a frozen lockfile.
- Cloudflare credentials are assigned to the deployment step.
- The npm publication workflow requests OIDC permission.
- npm publication requests provenance.
- Registry version checks use structured subprocess arguments.
- The packed CLI is checked for required files and forbidden workspace runtime dependencies.

I found no direct workflow expression-to-shell injection involving untrusted pull-request titles, branch names, or invitation content.

### Dependency inventory

| Dependency | Locked version | Delivery |
|---|---:|---|
| `@noble/ciphers` | 2.5.0 | Bundled |
| `@noble/curves` | 2.5.0 | Bundled |
| `@noble/hashes` | 2.5.0 | Bundled |
| `@noble/post-quantum` | 0.8.0 | Bundled |
| `@modelcontextprotocol/sdk` | 1.32.2 | External runtime |
| `ws` | 8.23.2 | External runtime |
| `zod` | 4.6.7 | External runtime |

All 294 package records in the lockfile contain SHA-512 integrity metadata. The npm advisory database returned no advisories for the submitted locked versions at review time.

This is a point-in-time dependency check. It does not guarantee that every dependency is free of undisclosed defects.

### Published package verification

The [npm registry metadata for chnl-dev 0.2.0](https://registry.npmjs.org/chnl-dev/0.2.0) reports the exact audited Git commit.

The published tarball contains the package manifest, README, license, bundled JavaScript, declarations, and source maps. I found no packaged environment files or credentials.

Both [published npm attestations](https://registry.npmjs.org/-/npm/v1/attestations/chnl-dev@0.2.0) identify the downloaded artifact digest. The SLSA statement identifies the expected repository, `main` branch, and publishing workflow.

I verified digest consistency and metadata, without independently validating the full attestation trust chain.

### Recommended follow-up

1. Move publishing into a dedicated job with `id-token: write` scoped only to that job.
2. Remove the long-lived `NPM_TOKEN` fallback once Trusted Publishing is confirmed operational.
3. Publish the exact previously verified tarball.

The third improvement matters because the current workflow checks an `npm pack` artifact, then runs `npm publish` against the directory. The package's `prepack` hook rebuilds during publication. See [npm lifecycle scripts](https://docs.npmjs.com/cli/v11/using-npm/scripts/).

4. Pin the release toolchain more precisely than floating Node, pnpm, and npm major versions.
5. Keep Cloudflare deployment credentials restricted to the required account, Worker, and routes.
6. Continue recurring dependency advisory checks.

npm's current [Trusted Publishing documentation](https://docs.npmjs.com/trusted-publishers/) supports the OIDC-based direction already used here.

---

# 7. Additional reviewed controls

## Clipboard and CLI execution

**Source:** `packages/cli/src/clipboard.ts:8–77`, `packages/cli/src/cli.ts:38–115,203–255,264–280`

The clipboard implementation uses `spawn()` with fixed command names and separate arguments. Clipboard contents are written through standard input.

I found:

- No shell interpolation of invitation URLs.
- No `exec()` call involving message contents.
- No clipboard temporary file.
- An explicit clipboard opt-out.
- A reasonable non-TTY guard for interactive joins.

The clipboard is inherently an endpoint secret-sharing surface. Clipboard managers, synchronization services, terminal history, process arguments, and harness transcripts may retain invitation URLs independently of `chnl`.

For high-sensitivity workflows, add an invitation input mode that avoids command-line arguments and document clipboard implications.

## Room lifecycle and teardown

**Source:** `packages/worker/src/channel-room.ts:90–160,189–205,241–258,281–393`

The implementation has:

- A default 30-minute TTL.
- A maximum 24-hour TTL.
- Explicit expiration checks on status, connection, and message handling.
- A Durable Object alarm.
- Permanent two-slot occupancy tracking.
- Best-effort attachment clearing.
- No server-side chat history or reconnect mechanism.

The one-frame eager handshake buffer is bounded. Current Cloudflare documentation permits 16,384 bytes per serialized WebSocket attachment, which accommodates the declared combined handshake and metadata limits under normal serialization. See [Cloudflare WebSocket attachments](https://developers.cloudflare.com/durable-objects/best-practices/websockets/#websocketserializeattachment).

One operational edge remains. The sealed purpose exists only in ordinary object memory between channel initialization and initial WebSocket attachment. An object restart during that interval can lose optional metadata. The encryption handshake remains independent of it.

I would accept that trade-off for this project's ephemeral design.

## Key erasure

**Source:** `packages/protocol/src/encoding.ts:85–91`, `packages/protocol/src/handshake.ts:102–104,226–239,334–387`, `packages/protocol/src/session.ts:232–242`

The protocol explicitly clears:

- Ephemeral X25519 private keys.
- ML-KEM decapsulation private keys.
- Intermediate shared secrets.
- Combined HKDF input.
- Confirmation keys.
- Owned session traffic keys.

This is good defensive practice for JavaScript cryptographic code.

The remaining qualifications concern immutable strings, garbage-collected copies, dependency internals, and exceptional connection lifecycles as described in L3 and M2.

---

# 8. Recommended remediation order

## Immediate security release

I recommend treating these as the scope of a focused `v0.2.1` security release.

| Priority | Finding | Required outcome |
|---|---|---|
| P0 | H1 | An active session cannot be replaced through duplicate channel registration. |
| P0 | H2 | Persistent MCP execution resolves to a trusted installation. |
| P0 | M1 | Inbound plaintext and watch buffers have explicit limits. |
| P0 | M2 | Every failed connection and handshake reliably releases resources. |
| P0 | M5 | Ordinary MCP logging contains no message plaintext. |
| P0 | M6 | Peer-controlled terminal output is safely rendered. |
| P1 | M3 | Relay configuration and network requests are validated and bounded. |
| P1 | M7 | Request bodies and WebSocket resource consumption are constrained. |

These changes can preserve the existing wire protocol and compact invitation format.

## Follow-up hardening PR

- Improve watch socket ownership verification and cleanup.
- Harden installer filesystem operations.
- Reduce retained invitation and terminal-state data.
- Correct fingerprint and post-quantum security documentation.
- Fix the sequence-limit bigint literal.
- Restrict manual release workflows.
- Separate publish permissions from build permissions.
- Publish verified immutable package artifacts.

## Design decisions for a later protocol revision

- Authenticated relay admission.
- Stronger metadata context binding.
- Optional higher-entropy invitation keys for specialized use.
- Explicit protocol-version signaling if future suites are introduced.

I would avoid adding an account system, persistent message storage, custom approval rules, or a complicated reconnection system. None is necessary to address the principal findings.

---

# 9. Executive verdict

| Area | Verdict |
|---|---|
| Hybrid cryptographic handshake | **Strong** |
| Message encryption and authentication | **Strong** |
| Replay and reflection resistance | **Strong** |
| Invitation secret handling over the network | **Strong in the reviewed implementation** |
| Metadata confidentiality | **Good, with documented limitations** |
| Worker content blindness | **Strong** |
| Browser CSP and injection resistance | **Strong** |
| Room admission and public availability | **Needs hardening** |
| CLI and MCP session isolation | **Patch before sensitive deployment** |
| Local plaintext and resource handling | **Patch before sensitive deployment** |
| npm artifact integrity | **Verified against the checkout** |
| CI/CD release controls | **Good foundations, further isolation recommended** |

**Is v0.2.0 safe for public launch?**

For an openly available early-stage communication tool used by consenting peers with trusted installations and non-sensitive data, the cryptographic and relay foundations are credible.

For a broadly promoted security product intended to carry confidential agent context across untrusted projects, **I would ship the focused security release first**.

The most important conclusion is that `chnl.dev` does not need a cryptographic rewrite. The principal weaknesses are in the application boundaries surrounding a sound cryptographic core. Fixing those boundaries should be achievable without sacrificing the short URLs, ephemeral design, small web client, or simple MCP experience.

**No repository files were modified.**