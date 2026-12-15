import { describe, expect, it } from "vitest";
import {
  CHANNEL_ADJECTIVES,
  CHANNEL_NOUNS,
  ChannelSession,
  comparePeerIds,
  decodeRoomGroupFrom,
  decodeRoomMulticast,
  decodeRoomPeerEvent,
  decodeRoomPeerFrame,
  decodeRoomWelcome,
  deriveRelayEndpoints,
  deriveRoomP2pAlpn,
  deriveRoomSas,
  encodeRoomBroadcast,
  encodeRoomGroupFrom,
  encodeRoomMulticast,
  encodeRoomPeerEvent,
  encodeRoomPeerFrame,
  encodeRoomWelcome,
  formatInviteUrl,
  formatPeerId,
  FRIENDLY_CHANNEL_ID_RE,
  fromBase64Url,
  generateChannelId,
  generateLegacyChannelId,
  generatePsk,
  InitiatorHandshake,
  isAllZero,
  isRoomFrameTag,
  isValidChannelId,
  isValidGroupMaxPeers,
  isValidIsoTimestamp,
  isValidMaxPeers,
  isValidMessageId,
  isValidPeerId,
  LEGACY_CHANNEL_ID_RE,
  LEGACY_PSK_BYTES,
  LocalSenderKey,
  MAX_GROUP_ENVELOPE_BYTES,
  MAX_GROUP_FRAME_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_P2P_ADDRS,
  MAX_SEQ,
  MIN_GROUP_MAX_PEERS,
  normalizePeerName,
  normalizeRelayOrigin,
  P2P_ALPN_PREFIX,
  P2P_CAP_ACK_ID,
  parseInviteUrl,
  parsePeerId,
  peekGroupFrameHeader,
  ProtocolError,
  PSK_BYTES,
  randomBytes,
  RemoteSenderKey,
  ResponderHandshake,
  ROOM_TAG_DESTROY,
  ROOM_TAG_MULTICAST,
  ROOM_TAG_PEER_JOINED,
  ROOM_TAG_PEER_LEFT,
  ROOM_TAG_WELCOME,
  sealMeta,
  stripFragment,
  toBase64Url,
  unsealMeta,
  utf8Decode,
  utf8Encode,
} from "../src/index.js";

function completeHandshake(channelId: string, psk: Uint8Array) {
  const initiator = new InitiatorHandshake({ channelId, psk });
  const responder = new ResponderHandshake({ channelId, psk });

  const clientHello = initiator.createClientHello();
  const serverHello = responder.processClientHello(clientHello);
  const { readyFrame, session: initSession } = initiator.processServerHello(serverHello);
  const respSession = responder.processReady(readyFrame);

  return { initSession, respSession, clientHello, serverHello, readyFrame };
}

describe("invite URL codec", () => {
  it("uses curated, unique, power-of-two wordlists for zero-bias friendly IDs", () => {
    expect(CHANNEL_ADJECTIVES).toHaveLength(128);
    expect(CHANNEL_NOUNS).toHaveLength(128);
    expect(new Set(CHANNEL_ADJECTIVES).size).toBe(128);
    expect(new Set(CHANNEL_NOUNS).size).toBe(128);
    for (const w of [...CHANNEL_ADJECTIVES, ...CHANNEL_NOUNS]) {
      expect(w).toMatch(/^[a-z]{3,12}$/);
    }
  });

  it("formats and parses friendly slug + 128-bit (22-char) fragment-isolated URLs", () => {
    const channelId = generateChannelId();
    const psk = generatePsk();
    expect(psk.length).toBe(PSK_BYTES);
    expect(psk.length).toBe(16);
    expect(channelId).toMatch(FRIENDLY_CHANNEL_ID_RE);

    const url = formatInviteUrl("https://chnl.dev", channelId, psk);
    expect(url).toMatch(
      /^https:\/\/chnl\.dev\/[a-z]{3,12}-[a-z]{3,12}-[0-9a-hjkmnp-tv-z]{3}#[A-Za-z0-9_-]{22}$/,
    );
    expect(stripFragment(url)).toBe(`https://chnl.dev/${channelId}`);

    const parsed = parseInviteUrl(url);
    expect(parsed.origin).toBe("https://chnl.dev");
    expect(parsed.channelId).toBe(channelId);
    expect(parsed.psk).toEqual(psk);
    expect(parsed.pskEncoded.length).toBe(22);

    // Verify canonical documented sample URL parses cleanly and legacy generator stays 16-char
    const docSample = parseInviteUrl("https://chnl.dev/amber-lynx-4k9#8fKq2mNp7xR3vT9wL4yB6Q");
    expect(docSample.channelId).toBe("amber-lynx-4k9");
    expect(docSample.psk.length).toBe(16);
    expect(generateLegacyChannelId()).toMatch(LEGACY_CHANNEL_ID_RE);
    expect(parsed.publicUrl).toBe(`https://chnl.dev/${channelId}`);

    const endpoints = deriveRelayEndpoints(parsed.origin, parsed.channelId);
    expect(endpoints.apiChannelUrl).toBe(`https://chnl.dev/api/channels/${channelId}`);
    expect(endpoints.wsUrl).toBe(`wss://chnl.dev/ws/${channelId}`);
    expect(endpoints.wsUrl).not.toContain(parsed.pskEncoded);
    expect(endpoints.apiChannelUrl).not.toContain(parsed.pskEncoded);
  });

  it("stays 100% backward-compatible with legacy 16-char IDs and 32-byte (43-char) PSKs", () => {
    const legacyId = "IBrFaKXiZR4wMzPD";
    const legacyPsk = randomBytes(LEGACY_PSK_BYTES);
    const legacyUrl = formatInviteUrl("https://chnl.dev", legacyId, legacyPsk);

    expect(isValidChannelId(legacyId)).toBe(true);
    expect(legacyUrl).toMatch(/^https:\/\/chnl\.dev\/[A-Za-z0-9_-]{16}#[A-Za-z0-9_-]{43}$/);

    const parsed = parseInviteUrl(legacyUrl);
    expect(parsed.channelId).toBe(legacyId);
    expect(parsed.psk).toEqual(legacyPsk);
    expect(parsed.pskEncoded.length).toBe(43);

    // Mixed combinations also work cleanly
    const friendlyId = "amber-lynx-4k9";
    const mixedUrl = formatInviteUrl("https://chnl.dev", friendlyId, legacyPsk);
    expect(parseInviteUrl(mixedUrl).psk).toEqual(legacyPsk);
  });

  it("rejects query parameters, missing fragments, invalid IDs, and malformed PSKs", () => {
    const channelId = generateChannelId();
    const psk = generatePsk();
    const valid = formatInviteUrl("https://chnl.dev", channelId, psk);
    const [base, frag] = valid.split("#");

    expect(() => parseInviteUrl(`${base}?foo=bar#${frag}`)).toThrow(ProtocolError);
    expect(() => parseInviteUrl(`${base}`)).toThrow(ProtocolError);
    expect(() => parseInviteUrl(`https://chnl.dev/short#${frag}`)).toThrow(ProtocolError);
    expect(() => parseInviteUrl(`https://chnl.dev/does-not-exist#${frag}`)).toThrow(ProtocolError);
    // Excluded Crockford chars i, l, o, u in 3-char suffix
    expect(() => parseInviteUrl(`https://chnl.dev/amber-lynx-ilo#${frag}`)).toThrow(ProtocolError);
    expect(() => parseInviteUrl(`https://chnl.dev/amber-lynx-4u9#${frag}`)).toThrow(ProtocolError);
    expect(() => parseInviteUrl(`https://chnl.dev/llms.txt#${frag}`)).toThrow(ProtocolError);
    expect(() => parseInviteUrl(`https://chnl.dev/api/channels#${frag}`)).toThrow(ProtocolError);
    expect(() => parseInviteUrl(`${base}#not-a-valid-key`)).toThrow(ProtocolError);
    expect(() => parseInviteUrl(`${base}#${toBase64Url(randomBytes(15))}`)).toThrow(ProtocolError);
    expect(() => parseInviteUrl(`${base}#${toBase64Url(randomBytes(24))}`)).toThrow(ProtocolError);
    expect(() => parseInviteUrl(`ftp://chnl.dev/${channelId}#${frag}`)).toThrow(ProtocolError);
    expect(() => formatInviteUrl("https://chnl.dev", channelId, randomBytes(15))).toThrow(ProtocolError);
    expect(() => formatInviteUrl("https://chnl.dev", "bad-id", psk)).toThrow(ProtocolError);
  });

  it("enforces https:// by default and permits http:// only for explicit loopback hosts (M3)", () => {
    const channelId = generateChannelId();
    const psk = generatePsk();
    const frag = toBase64Url(psk);

    expect(normalizeRelayOrigin("https://chnl.dev/")).toBe("https://chnl.dev");
    expect(normalizeRelayOrigin("http://localhost:8787")).toBe("http://localhost:8787");
    expect(normalizeRelayOrigin("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
    expect(normalizeRelayOrigin("http://[::1]:8787")).toBe("http://[::1]:8787");

    expect(parseInviteUrl(`http://localhost:8787/${channelId}#${frag}`).origin).toBe(
      "http://localhost:8787",
    );
    expect(parseInviteUrl(`http://127.0.0.1:8787/${channelId}#${frag}`).origin).toBe(
      "http://127.0.0.1:8787",
    );
    expect(parseInviteUrl(`http://[::1]:8787/${channelId}#${frag}`).origin).toBe(
      "http://[::1]:8787",
    );

    for (const badOrigin of [
      "http://chnl.dev",
      "http://relay.example.com:8787",
      "http://127.0.0.2:8787",
      "http://0.0.0.0:8787",
      "http://sub.localhost:8787",
    ]) {
      expect(() => normalizeRelayOrigin(badOrigin)).toThrow(ProtocolError);
      expect(() => parseInviteUrl(`${badOrigin}/${channelId}#${frag}`)).toThrow(ProtocolError);
    }
  });
});

describe("sealed_meta client-side purpose encryption", () => {
  it.each([
    ["128-bit (16-byte) v0.2 PSK", () => generatePsk()],
    ["legacy 256-bit (32-byte) v0.1 PSK", () => randomBytes(LEGACY_PSK_BYTES)],
  ])("roundtrips UTF-8 purpose and rejects wrong PSK or tampering (%s)", (_label, makePsk) => {
    const psk = makePsk();
    const wrongPsk = makePsk();

    const sealed = sealMeta(psk, "Debug Stripe webhook 401 🔐");
    expect(sealed).not.toContain("Stripe");
    expect(unsealMeta(psk, sealed)).toBe("Debug Stripe webhook 401 🔐");

    // Worst-case 512-byte JSON-escaped purpose fits within MAX_SEALED_META_CHARS (4200)
    const escapedPurpose = `${"\u0000".repeat(510)}ab`;
    const sealedMax = sealMeta(psk, escapedPurpose);
    expect(unsealMeta(psk, sealedMax)).toBe(escapedPurpose);

    expect(() => unsealMeta(wrongPsk, sealed)).toThrow(ProtocolError);

    const bytes = fromBase64Url(sealed);
    bytes[bytes.length - 1]! ^= 0x01;
    const tampered = Buffer.from(bytes).toString("base64url");
    expect(() => unsealMeta(psk, tampered)).toThrow(ProtocolError);
  });

  it.each([
    ["128-bit (16-byte) v0.2 PSK", () => generatePsk()],
    ["legacy 256-bit (32-byte) v0.1 PSK", () => randomBytes(LEGACY_PSK_BYTES)],
  ])("is bit-for-bit interoperable with Web Crypto HKDF-SHA256 + AES-256-GCM (%s)", async (_label, makePsk) => {
    const psk = makePsk();
    const sealed = sealMeta(psk, "Pair on auth middleware");

    const raw = fromBase64Url(sealed);
    const iv = raw.subarray(0, 12);
    const ct = raw.subarray(12);

    const baseKey = await crypto.subtle.importKey("raw", psk, "HKDF", false, ["deriveKey"]);
    const aesKey = await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(0),
        info: utf8Encode("ac-v1-meta"),
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    const ptBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: utf8Encode("ac-v1-meta") },
      aesKey,
      ct,
    );
    const parsed = JSON.parse(utf8Decode(new Uint8Array(ptBuf))) as { p: string };
    expect(parsed.p).toBe("Pair on auth middleware");
  });

  it("rejects invalid PSK lengths for sealMeta and unsealMeta", () => {
    expect(() => sealMeta(randomBytes(8), "test")).toThrow(ProtocolError);
    expect(() => unsealMeta(randomBytes(24), "aaaa")).toThrow(ProtocolError);
  });
});

describe("hybrid X25519 + ML-KEM-768 handshake and ChaCha20-Poly1305 session", () => {
  it.each([
    ["friendly slug + 16-byte PSK", () => generateChannelId(), () => generatePsk()],
    ["legacy 16-char ID + 32-byte PSK", () => "IBrFaKXiZR4wMzPD", () => randomBytes(LEGACY_PSK_BYTES)],
  ])(
    "completes 1.5-RTT handshake with matching SAS and exchanges bidirectional envelopes (%s)",
    (_label, makeId, makePsk) => {
      const channelId = makeId();
      const psk = makePsk();
      const { initSession, respSession } = completeHandshake(channelId, psk);

      expect(initSession.sas).toEqual(respSession.sas);
      expect(initSession.sas.words).toMatch(/^[a-z]+-[a-z]+$/);
      expect(initSession.sas.hex).toMatch(/^[0-9a-f]{16}$/);

      const f1 = initSession.encrypt({
        type: "msg",
        id: "m1",
        text: "Hello from Agent A",
        sent_at: "2026-12-14T16:00:00.000Z",
      });
      expect(respSession.decrypt(f1)).toEqual({
        type: "msg",
        id: "m1",
        text: "Hello from Agent A",
        sent_at: "2026-12-14T16:00:00.000Z",
      });

      const f2 = respSession.encrypt({ type: "ack", id: "m1" });
      expect(initSession.decrypt(f2)).toEqual({ type: "ack", id: "m1" });

      const f3 = respSession.encrypt({
        type: "msg",
        id: "m2",
        text: "Hello back from Agent B",
        sent_at: "2026-12-14T16:00:01.000Z",
      });
      expect(initSession.decrypt(f3)).toEqual({
        type: "msg",
        id: "m2",
        text: "Hello back from Agent B",
        sent_at: "2026-12-14T16:00:01.000Z",
      });

      const f4 = initSession.encrypt({ type: "close", reason: "done" });
      expect(respSession.decrypt(f4)).toEqual({ type: "close", reason: "done" });
    },
  );

  it("rejects wrong PSK and active MITM tampering during handshake", () => {
    const channelId = generateChannelId();
    const pskA = generatePsk();
    const pskB = generatePsk();

    // Wrong PSK
    const initWrong = new InitiatorHandshake({ channelId, psk: pskA });
    const respWrong = new ResponderHandshake({ channelId, psk: pskB });
    const chWrong = initWrong.createClientHello();
    expect(() => respWrong.processClientHello(chWrong)).toThrow(ProtocolError);

    // MITM tampers with ClientHello
    const initMitm1 = new InitiatorHandshake({ channelId, psk: pskA });
    const respMitm1 = new ResponderHandshake({ channelId, psk: pskA });
    const chTampered = initMitm1.createClientHello();
    chTampered[10]! ^= 0xff;
    expect(() => respMitm1.processClientHello(chTampered)).toThrow(ProtocolError);

    // MITM tampers with ServerHello
    const initMitm2 = new InitiatorHandshake({ channelId, psk: pskA });
    const respMitm2 = new ResponderHandshake({ channelId, psk: pskA });
    const shTampered = respMitm2.processClientHello(initMitm2.createClientHello());
    shTampered[50]! ^= 0x01;
    expect(() => initMitm2.processServerHello(shTampered)).toThrow(ProtocolError);

    // MITM tampers with Ready
    const initMitm3 = new InitiatorHandshake({ channelId, psk: pskA });
    const respMitm3 = new ResponderHandshake({ channelId, psk: pskA });
    const sh3 = respMitm3.processClientHello(initMitm3.createClientHello());
    const { readyFrame } = initMitm3.processServerHello(sh3);
    readyFrame[5]! ^= 0x80;
    expect(() => respMitm3.processReady(readyFrame)).toThrow(ProtocolError);
  });

  it("rejects tampered ciphertext, replay, out-of-order frames, and oversized messages", () => {
    const channelId = generateChannelId();
    const psk = generatePsk();
    const { initSession, respSession } = completeHandshake(channelId, psk);

    const frame0 = initSession.encrypt({
      type: "msg",
      id: "m0",
      text: "first",
      sent_at: "2026-12-14T16:00:00.000Z",
    });
    const frame1 = initSession.encrypt({
      type: "msg",
      id: "m1",
      text: "second",
      sent_at: "2026-12-14T16:00:01.000Z",
    });

    // Out-of-order rejected
    expect(() => respSession.decrypt(frame1)).toThrow(ProtocolError);

    // Tampered frame0 rejected without advancing expected seq
    const tampered = new Uint8Array(frame0);
    tampered[tampered.length - 1]! ^= 0x01;
    expect(() => respSession.decrypt(tampered)).toThrow(ProtocolError);
    expect(respSession.getRecvExpectedSeq()).toBe(0n);

    // Genuine frame0 still succeeds
    expect(respSession.decrypt(frame0)).toMatchObject({ type: "msg", id: "m0", text: "first" });

    // Replay of frame0 rejected
    expect(() => respSession.decrypt(frame0)).toThrow(ProtocolError);

    // Genuine frame1 succeeds
    expect(respSession.decrypt(frame1)).toMatchObject({ type: "msg", id: "m1", text: "second" });

    // Worst-case JSON escaping (128 KiB of NUL bytes -> 6x expansion) roundtrips cleanly
    const nulText = "\u0000".repeat(MAX_MESSAGE_BYTES);
    const frameNuls = initSession.encrypt({
      type: "msg",
      id: "nuls",
      text: nulText,
      sent_at: "2026-12-14T16:00:01.500Z",
    });
    expect(respSession.decrypt(frameNuls)).toMatchObject({
      type: "msg",
      id: "nuls",
      text: nulText,
    });

    // Oversized message rejected
    expect(() =>
      initSession.encrypt({
        type: "msg",
        id: "big",
        text: "a".repeat(MAX_MESSAGE_BYTES + 1),
        sent_at: "2026-12-14T16:00:02.000Z",
      }),
    ).toThrow(ProtocolError);
  });

  it("zeroes session key material on close and refuses further use", () => {
    const sendKey = randomBytes(32);
    const recvKey = randomBytes(32);
    const session = new ChannelSession({
      channelId: generateChannelId(),
      role: "initiator",
      sendKey,
      recvKey,
      sas: { words: "amber-fox", emoji: "🦊🌿🔥🌊", display: "amber-fox 🦊🌿🔥🌊", hex: "0123456789abcdef" },
    });

    expect(isAllZero(sendKey)).toBe(false);
    expect(isAllZero(recvKey)).toBe(false);

    session.close();

    expect(session.isClosed()).toBe(true);
    expect(isAllZero(sendKey)).toBe(true);
    expect(isAllZero(recvKey)).toBe(true);

    expect(() => session.encrypt({ type: "ack", id: "x" })).toThrow(ProtocolError);
  });

  it("uses exact bigint MAX_SEQ and cleanly closes the session on sequence exhaustion (L5)", () => {
    expect(MAX_SEQ).toBe(0xffff_ffff_ffff_ffffn);

    const sendKey = randomBytes(32);
    const recvKey = randomBytes(32);
    const sas = { words: "amber-fox", emoji: "🦊🌿🔥🌊", display: "amber-fox 🦊🌿🔥🌊", hex: "0123456789abcdef" };
    const channelId = generateChannelId();

    const init = new ChannelSession({
      channelId,
      role: "initiator",
      sendKey: new Uint8Array(sendKey),
      recvKey: new Uint8Array(recvKey),
      sas,
    });
    const resp = new ChannelSession({
      channelId,
      role: "responder",
      sendKey: new Uint8Array(recvKey),
      recvKey: new Uint8Array(sendKey),
      sas,
    });

    // Advance both counters to the exact maximum valid 64-bit sequence number.
    (init as unknown as { sendSeq: bigint }).sendSeq = MAX_SEQ;
    (resp as unknown as { recvExpectedSeq: bigint }).recvExpectedSeq = MAX_SEQ;

    const finalFrame = init.encrypt({ type: "ack", id: "last-valid" });
    expect(init.getSendSeq()).toBe(MAX_SEQ + 1n);
    expect(resp.decrypt(finalFrame)).toEqual({ type: "ack", id: "last-valid" });
    expect(resp.getRecvExpectedSeq()).toBe(MAX_SEQ + 1n);

    // Exhausting send sequence closes the session and zeroes its keys.
    expect(() => init.encrypt({ type: "ack", id: "overflow" })).toThrow(ProtocolError);
    expect(init.isClosed()).toBe(true);

    // Exhausting receive sequence closes the session as well.
    expect(() => resp.decrypt(finalFrame)).toThrow(ProtocolError);
    expect(resp.isClosed()).toBe(true);
  });

  it("derives matching per-channel HKDF P2P ALPNs, validates P2P envelopes, and zeroes P2P key on close", () => {
    const channelId = generateChannelId();
    const psk = generatePsk();
    const { initSession, respSession } = completeHandshake(channelId, psk);
    const { initSession: otherSession } = completeHandshake(generateChannelId(), generatePsk());

    const initAlpn = initSession.getP2pAlpn();
    const respAlpn = respSession.getP2pAlpn();
    expect(initAlpn).toBe(respAlpn);
    expect(initAlpn.startsWith(P2P_ALPN_PREFIX)).toBe(true);
    expect(initAlpn.length).toBe(P2P_ALPN_PREFIX.length + 43);
    expect(initAlpn).not.toBe(otherSession.getP2pAlpn());

    // Backward-compatible capability probe uses a valid ack envelope
    const capFrame = initSession.encrypt({ type: "ack", id: P2P_CAP_ACK_ID });
    expect(respSession.decrypt(capFrame)).toEqual({ type: "ack", id: P2P_CAP_ACK_ID });

    // Valid P2P control envelopes roundtrip cleanly
    const offerFrame = initSession.encrypt({
      type: "p2p_offer",
      endpoint_id: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      addrs: ["127.0.0.1:4433", "[::1]:4433", "203.0.113.5:51820"],
    });
    expect(respSession.decrypt(offerFrame)).toEqual({
      type: "p2p_offer",
      endpoint_id: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      addrs: ["127.0.0.1:4433", "[::1]:4433", "203.0.113.5:51820"],
    });

    const readyFrame = initSession.encrypt({ type: "p2p_ready" });
    expect(respSession.decrypt(readyFrame)).toEqual({ type: "p2p_ready" });

    const cutoverFrame = initSession.encrypt({
      type: "p2p_cutover",
      last_ws_seq: String(initSession.getSendSeq()),
    });
    expect(respSession.decrypt(cutoverFrame)).toEqual({
      type: "p2p_cutover",
      last_ws_seq: "3",
    });

    const ackFrame = respSession.encrypt({ type: "p2p_cutover_ack" });
    expect(initSession.decrypt(ackFrame)).toEqual({ type: "p2p_cutover_ack" });

    // Reject malformed P2P control envelopes
    expect(() =>
      initSession.encrypt({
        type: "p2p_offer",
        endpoint_id: "bad id!",
        addrs: ["127.0.0.1:4433"],
      }),
    ).toThrow(ProtocolError);
    expect(() =>
      initSession.encrypt({
        type: "p2p_offer",
        endpoint_id: "0123456789abcdef0123456789abcdef",
        addrs: [],
      }),
    ).toThrow(ProtocolError);
    expect(() =>
      initSession.encrypt({
        type: "p2p_offer",
        endpoint_id: "0123456789abcdef0123456789abcdef",
        addrs: Array.from({ length: MAX_P2P_ADDRS + 1 }, (_, i) => `127.0.0.1:${4000 + i}`),
      }),
    ).toThrow(ProtocolError);
    expect(() =>
      initSession.encrypt({
        type: "p2p_offer",
        endpoint_id: "0123456789abcdef0123456789abcdef",
        addrs: ["999.0.0.1:4433"],
      }),
    ).toThrow(ProtocolError);
    expect(() =>
      initSession.encrypt({
        type: "p2p_cutover",
        last_ws_seq: "-1",
      }),
    ).toThrow(ProtocolError);
    expect(() =>
      initSession.encrypt({
        type: "p2p_cutover",
        last_ws_seq: "18446744073709551616",
      }),
    ).toThrow(ProtocolError);

    // Closing session refuses further getP2pAlpn() calls
    initSession.close();
    expect(() => initSession.getP2pAlpn()).toThrow(ProtocolError);
  });
});

describe("multiplayer pairwise PQ binding, Sender Keys, and room wire codecs", () => {
  it("binds pairwise handshakes to channel_id || min(peer_a, peer_b) || max(peer_a, peer_b) and rejects cross-wiring", () => {
    const channelId = generateChannelId();
    const psk = generatePsk();

    // Matching pairContext (regardless of argument order) succeeds and agrees on SAS & auth token
    const init = new InitiatorHandshake({
      channelId,
      psk,
      pairContext: { peerA: "p1", peerB: "p10" },
    });
    const resp = new ResponderHandshake({
      channelId,
      psk,
      pairContext: { peerA: "p10", peerB: "p1" },
    });
    const ch = init.createClientHello();
    const sh = resp.processClientHello(ch);
    const { readyFrame, session: sInit } = init.processServerHello(sh);
    const sResp = resp.processReady(readyFrame);

    expect(sInit.sas).toEqual(sResp.sas);
    expect(sInit.getP2pAuthToken()).toBe(sResp.getP2pAuthToken());
    expect(sInit.getP2pAuthToken().length).toBe(43);

    // Cross-wired pairContext (p1<->p2 ClientHello fed to p1<->p3 Responder) MUST fail PSK auth
    const init12 = new InitiatorHandshake({
      channelId,
      psk,
      pairContext: { peerA: "p1", peerB: "p2" },
    });
    const resp13 = new ResponderHandshake({
      channelId,
      psk,
      pairContext: { peerA: "p1", peerB: "p3" },
    });
    expect(() => resp13.processClientHello(init12.createClientHello())).toThrow(ProtocolError);

    // Pairwise session carries sender_key, leave, and directed msg envelopes
    const skFrame = sInit.encrypt({
      type: "sender_key",
      epoch: 1,
      key: toBase64Url(randomBytes(32)),
      next_seq: "0",
      name: "claude-api",
    });
    expect(sResp.decrypt(skFrame)).toMatchObject({
      type: "sender_key",
      epoch: 1,
      next_seq: "0",
      name: "claude-api",
    });

    const dmFrame = sInit.encrypt({
      type: "msg",
      id: "dm-1",
      text: "private ping",
      sent_at: "2026-12-15T00:00:00.000Z",
      to: "p10",
    });
    expect(sResp.decrypt(dmFrame)).toMatchObject({
      type: "msg",
      id: "dm-1",
      text: "private ping",
      to: "p10",
    });

    const leaveFrame = sResp.encrypt({ type: "leave", reason: "done" });
    expect(sInit.decrypt(leaveFrame)).toEqual({ type: "leave", reason: "done" });

    sInit.close();
    sResp.close();
  });

  it("encrypts broadcasts once with Sender Keys, enforces strict seq/sender/AAD, and isolates departed peers on rotation", () => {
    const channelId = generateChannelId();
    const sender = new LocalSenderKey({ channelId, senderPeerId: "p1" });
    const dist1 = sender.getDistribution();

    const receiverStay = new RemoteSenderKey({
      channelId,
      senderPeerId: "p1",
      epoch: dist1.epoch,
      key: dist1.key,
      nextSeq: BigInt(dist1.next_seq),
    });
    const receiverDeparted = new RemoteSenderKey({
      channelId,
      senderPeerId: "p1",
      epoch: dist1.epoch,
      key: dist1.key,
      nextSeq: BigInt(dist1.next_seq),
    });

    // O(1) single encrypt decrypted by both peers
    const frame0 = sender.encryptBroadcast({
      type: "msg",
      id: "g0",
      text: "hello room",
      sent_at: "2026-12-15T00:00:00.000Z",
    });
    expect(peekGroupFrameHeader(frame0)).toEqual({
      senderPeerNum: 1,
      senderPeerId: "p1",
      epoch: 1,
      seq: 0n,
    });
    expect(receiverStay.decryptBroadcast(frame0, 1)).toMatchObject({ id: "g0", text: "hello room" });
    expect(receiverDeparted.decryptBroadcast(frame0, 1)).toMatchObject({ id: "g0", text: "hello room" });

    // Replay rejected
    expect(() => receiverStay.decryptBroadcast(frame0, 1)).toThrow(ProtocolError);

    // Spoofed outer sender peer number rejected
    const frame1 = sender.encryptBroadcast({
      type: "msg",
      id: "g1",
      text: "second",
      sent_at: "2026-12-15T00:00:01.000Z",
    });
    expect(() => receiverStay.decryptBroadcast(frame1, 2)).toThrow(ProtocolError);

    // Out-of-order rejected without advancing expectedSeq
    const frame2 = sender.encryptBroadcast({
      type: "msg",
      id: "g2",
      text: "third",
      sent_at: "2026-12-15T00:00:02.000Z",
    });
    expect(() => receiverStay.decryptBroadcast(frame2, 1)).toThrow(ProtocolError);
    expect(receiverStay.getExpectedSeq()).toBe(1n);
    expect(receiverStay.decryptBroadcast(frame1, 1)).toMatchObject({ id: "g1" });
    expect(receiverStay.decryptBroadcast(frame2, 1)).toMatchObject({ id: "g2" });

    // Tampered ciphertext rejected
    const frame3 = sender.encryptBroadcast({
      type: "msg",
      id: "g3",
      text: "fourth",
      sent_at: "2026-12-15T00:00:03.000Z",
    });
    const tampered = new Uint8Array(frame3);
    tampered[tampered.length - 1]! ^= 0x42;
    expect(() => receiverStay.decryptBroadcast(tampered, 1)).toThrow(ProtocolError);
    expect(receiverStay.decryptBroadcast(frame3, 1)).toMatchObject({ id: "g3" });

    // Peer leaves -> sender rotates Sender Key (epoch 2), distributing ONLY to remaining peer
    const dist2 = sender.rotate();
    expect(dist2.epoch).toBe(2);
    expect(dist2.next_seq).toBe("0");
    expect(dist2.key).not.toBe(dist1.key);

    // Epoch downgrade rejected
    receiverStay.updateKey({
      epoch: dist2.epoch,
      key: dist2.key,
      nextSeq: BigInt(dist2.next_seq),
    });
    expect(() =>
      receiverStay.updateKey({ epoch: 1, key: dist1.key, nextSeq: 0n }),
    ).toThrow(ProtocolError);

    const postLeaveFrame = sender.encryptBroadcast({
      type: "msg",
      id: "post-leave",
      text: "secret after departure",
      sent_at: "2026-12-15T00:01:00.000Z",
    });
    expect(receiverStay.decryptBroadcast(postLeaveFrame, 1)).toMatchObject({
      id: "post-leave",
      text: "secret after departure",
    });

    // Departed peer (still on epoch 1) CANNOT decrypt post-leave frame, even if header epoch were forged
    expect(() => receiverDeparted.decryptBroadcast(postLeaveFrame, 1)).toThrow(ProtocolError);
    const forgedEpoch = new Uint8Array(postLeaveFrame);
    forgedEpoch[3] = 0;
    forgedEpoch[4] = 0;
    forgedEpoch[5] = 0;
    forgedEpoch[6] = 1;
    expect(() => receiverDeparted.decryptBroadcast(forgedEpoch, 1)).toThrow(ProtocolError);

    // Oversized group envelope rejected
    expect(() =>
      sender.encryptBroadcast({
        type: "msg",
        id: "huge",
        text: "x".repeat(MAX_GROUP_ENVELOPE_BYTES),
        sent_at: "2026-12-15T00:01:01.000Z",
      }),
    ).toThrow(ProtocolError);

    // B5: Strict validation on message id & canonical ISO-8601 sent_at
    expect(isValidMessageId("550e8400-e29b-41d4-a716-446655440000")).toBe(true);
    expect(isValidMessageId(P2P_CAP_ACK_ID)).toBe(true);
    expect(isValidMessageId("a".repeat(65))).toBe(false);
    expect(isValidMessageId("bad id with spaces")).toBe(false);
    expect(isValidIsoTimestamp("2026-12-15T00:01:01.000Z")).toBe(true);
    expect(isValidIsoTimestamp("2026-12-15T00:01:01+01:00")).toBe(true);
    expect(isValidIsoTimestamp("2024-02-29T12:00:00Z")).toBe(true);
    expect(isValidIsoTimestamp("not-a-timestamp")).toBe(false);
    expect(isValidIsoTimestamp("2026-12-15T99:99:99.000Z")).toBe(false);
    // S10: Impossible calendar dates and out-of-range offsets must be rejected (no Date.parse rollover)
    expect(isValidIsoTimestamp("2026-02-31T12:00:00Z")).toBe(false);
    expect(isValidIsoTimestamp("2026-02-29T12:00:00Z")).toBe(false);
    expect(isValidIsoTimestamp("2026-04-31T00:00:00Z")).toBe(false);
    expect(isValidIsoTimestamp("2026-05-10T24:00:00Z")).toBe(false);
    expect(isValidIsoTimestamp("2026-05-10T12:00:00+25:00")).toBe(false);
    expect(isValidIsoTimestamp("2026-05-10T12:00:00+02:60")).toBe(false);

    expect(() =>
      sender.encryptBroadcast({
        type: "msg",
        id: "a".repeat(65),
        text: "bad id",
        sent_at: "2026-12-15T00:01:01.000Z",
      }),
    ).toThrow(ProtocolError);
    expect(() =>
      sender.encryptBroadcast({
        type: "msg",
        id: "ok-id",
        text: "bad ts",
        sent_at: "sk-proj-fake-timestamp",
      }),
    ).toThrow(ProtocolError);

    sender.close();
    receiverStay.close();
    receiverDeparted.close();
    expect(() => sender.rotate()).toThrow(ProtocolError);
    expect(() => receiverStay.decryptBroadcast(postLeaveFrame, 1)).toThrow(ProtocolError);
  });

  it("roundtrips room wire frames and derives deterministic room P2P ALPN and SAS", () => {
    expect(isValidMaxPeers(2)).toBe(true);
    expect(isValidMaxPeers(16)).toBe(true);
    expect(isValidMaxPeers(1)).toBe(false);
    expect(isValidMaxPeers(17)).toBe(false);
    expect(isValidMaxPeers(2.5)).toBe(false);

    expect(MIN_GROUP_MAX_PEERS).toBe(3);
    expect(isValidGroupMaxPeers(2)).toBe(false);
    expect(isValidGroupMaxPeers(3)).toBe(true);
    expect(isValidGroupMaxPeers(16)).toBe(true);
    expect(isValidGroupMaxPeers(17)).toBe(false);
    expect(isValidGroupMaxPeers(3.5)).toBe(false);

    expect(isRoomFrameTag(ROOM_TAG_WELCOME)).toBe(true);
    expect(isRoomFrameTag(ROOM_TAG_DESTROY)).toBe(true);
    expect(isRoomFrameTag(0x00)).toBe(false);
    expect(isRoomFrameTag(0x10)).toBe(false);
    expect(isRoomFrameTag(0x7f)).toBe(false);
    expect(isRoomFrameTag(0x89)).toBe(false);

    expect(formatPeerId(1)).toBe("p1");
    expect(parsePeerId("p16")).toBe(16);
    expect(isValidPeerId("p0")).toBe(false);
    expect(isValidPeerId("p65536")).toBe(false);
    expect(comparePeerIds("p2", "p10")).toBeLessThan(0);
    expect(normalizePeerName("  claude-api  ")).toBe("claude-api");
    expect(normalizePeerName("   ")).toBeUndefined();
    expect(() => normalizePeerName("a".repeat(65))).toThrow(ProtocolError);

    const welcome = encodeRoomWelcome({
      myPeerNum: 3,
      maxPeers: 8,
      ownerPeerNum: 1,
      peerNums: [1, 2],
    });
    expect(decodeRoomWelcome(welcome)).toEqual({
      myPeerNum: 3,
      myPeerId: "p3",
      maxPeers: 8,
      ownerPeerNum: 1,
      ownerPeerId: "p1",
      peerNums: [1, 2],
      peerIds: ["p1", "p2"],
    });

    const joined = encodeRoomPeerEvent(ROOM_TAG_PEER_JOINED, 4);
    expect(decodeRoomPeerEvent(joined)).toEqual({
      tag: ROOM_TAG_PEER_JOINED,
      peerNum: 4,
      peerId: "p4",
    });
    const left = encodeRoomPeerEvent(ROOM_TAG_PEER_LEFT, 2);
    expect(decodeRoomPeerEvent(left)).toEqual({
      tag: ROOM_TAG_PEER_LEFT,
      peerNum: 2,
      peerId: "p2",
    });

    const payload = new Uint8Array([1, 2, 3, 4]);
    expect(decodeRoomPeerFrame(encodeRoomPeerFrame(5, payload))).toEqual({
      peerNum: 5,
      peerId: "p5",
      payload,
    });
    expect(encodeRoomBroadcast(payload).subarray(1)).toEqual(payload);
    expect(decodeRoomGroupFrom(encodeRoomGroupFrom(2, payload))).toEqual({
      fromPeerNum: 2,
      fromPeerId: "p2",
      payload,
    });
    expect(decodeRoomMulticast(encodeRoomMulticast([2, 4], payload))).toEqual({
      targetPeerNums: [2, 4],
      payload,
    });
    expect(
      decodeRoomMulticast(
        encodeRoomMulticast([2, 4], payload, { maxPeers: 3, senderPeerNum: 1 }),
        { maxPeers: 3, senderPeerNum: 1 },
      ),
    ).toEqual({
      targetPeerNums: [2, 4],
      payload,
    });

    // Reject ROOM_WELCOME with maxPeers === 2 or peerNums.length > maxPeers - 1 or self/duplicate peers
    expect(() =>
      encodeRoomWelcome({ myPeerNum: 1, maxPeers: 2, ownerPeerNum: 1, peerNums: [] }),
    ).toThrow(ProtocolError);
    expect(() =>
      encodeRoomWelcome({ myPeerNum: 4, maxPeers: 3, ownerPeerNum: 1, peerNums: [1, 2, 3] }),
    ).toThrow(ProtocolError);
    expect(() =>
      encodeRoomWelcome({ myPeerNum: 2, maxPeers: 4, ownerPeerNum: 1, peerNums: [1, 2] }),
    ).toThrow(ProtocolError);
    expect(() =>
      encodeRoomWelcome({ myPeerNum: 3, maxPeers: 4, ownerPeerNum: 1, peerNums: [1, 1] }),
    ).toThrow(ProtocolError);
    // Boundary: maxPeers: 3 allows exactly 2 other peers (3 total)
    expect(
      decodeRoomWelcome(
        encodeRoomWelcome({ myPeerNum: 3, maxPeers: 3, ownerPeerNum: 1, peerNums: [1, 2] }),
      ).peerNums,
    ).toEqual([1, 2]);

    // Raw wire ROOM_WELCOME with maxPeers = 2 rejected by decodeRoomWelcome
    const rawWelcomeMax2 = new Uint8Array([ROOM_TAG_WELCOME, 0, 1, 2, 0, 1, 0]);
    expect(() => decodeRoomWelcome(rawWelcomeMax2)).toThrow(ProtocolError);

    // Raw wire ROOM_WELCOME with maxPeers = 3 and 3 other peers (4 total > 3) rejected by decodeRoomWelcome
    const rawWelcomeOverflow = new Uint8Array([
      ROOM_TAG_WELCOME,
      0, 4, // myPeerNum = 4
      3,    // maxPeers = 3 (max 2 other peers!)
      0, 1, // ownerPeerNum = 1
      3,    // count = 3 (> maxPeers - 1)
      0, 1, 0, 2, 0, 3,
    ]);
    expect(() => decodeRoomWelcome(rawWelcomeOverflow)).toThrow(ProtocolError);

    // Raw wire ROOM_WELCOME with duplicate or self-referencing peers within valid capacity rejected by decodeRoomWelcome
    const rawWelcomeDuplicate = new Uint8Array([
      ROOM_TAG_WELCOME,
      0, 3, // myPeerNum = 3
      4,    // maxPeers = 4 (valid capacity for 2 peers)
      0, 1, // ownerPeerNum = 1
      2,    // count = 2
      0, 1, 0, 1, // duplicate peer 1
    ]);
    expect(() => decodeRoomWelcome(rawWelcomeDuplicate)).toThrow(ProtocolError);

    const rawWelcomeSelf = new Uint8Array([
      ROOM_TAG_WELCOME,
      0, 2, // myPeerNum = 2
      4,    // maxPeers = 4 (valid capacity for 2 peers)
      0, 1, // ownerPeerNum = 1
      2,    // count = 2
      0, 1, 0, 2, // includes self peer 2
    ]);
    expect(() => decodeRoomWelcome(rawWelcomeSelf)).toThrow(ProtocolError);

    // Reject duplicate, self, or over-capacity ROOM_MULTICAST targets on both encode and decode
    expect(() => encodeRoomMulticast([2, 4, 4], payload)).toThrow(ProtocolError);
    expect(() =>
      encodeRoomMulticast([1, 2], payload, { maxPeers: 4, senderPeerNum: 1 }),
    ).toThrow(ProtocolError);
    expect(() =>
      encodeRoomMulticast([2, 3, 4], payload, { maxPeers: 3, senderPeerNum: 1 }),
    ).toThrow(ProtocolError);
    expect(() =>
      encodeRoomMulticast([2], payload, { maxPeers: 2 }),
    ).toThrow(ProtocolError);

    const rawMulticastDup = new Uint8Array([ROOM_TAG_MULTICAST, 2, 0, 2, 0, 2, ...payload]);
    expect(() => decodeRoomMulticast(rawMulticastDup)).toThrow(ProtocolError);
    const rawMulticastSelf = new Uint8Array([ROOM_TAG_MULTICAST, 2, 0, 1, 0, 2, ...payload]);
    expect(() =>
      decodeRoomMulticast(rawMulticastSelf, { maxPeers: 4, senderPeerNum: 1 }),
    ).toThrow(ProtocolError);
    const rawMulticastOverflow = new Uint8Array([
      ROOM_TAG_MULTICAST, 3, 0, 2, 0, 3, 0, 4, ...payload,
    ]);
    expect(() =>
      decodeRoomMulticast(rawMulticastOverflow, { maxPeers: 3, senderPeerNum: 1 }),
    ).toThrow(ProtocolError);

    // Oversized room frame rejected
    expect(() => encodeRoomBroadcast(new Uint8Array(MAX_GROUP_FRAME_BYTES + 1))).toThrow(
      ProtocolError,
    );

    const channelId = generateChannelId();
    const psk = generatePsk();
    const alpn1 = deriveRoomP2pAlpn(channelId, psk);
    const alpn2 = deriveRoomP2pAlpn(channelId, psk);
    expect(alpn1).toBe(alpn2);
    expect(alpn1.startsWith(P2P_ALPN_PREFIX)).toBe(true);
    expect(alpn1).not.toBe(deriveRoomP2pAlpn(generateChannelId(), psk));
    expect(deriveRoomSas(channelId, psk)).toEqual(deriveRoomSas(channelId, psk));
  });
});
