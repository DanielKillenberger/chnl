import { describe, expect, it } from "vitest";
import {
  CHANNEL_ADJECTIVES,
  CHANNEL_NOUNS,
  ChannelSession,
  deriveRelayEndpoints,
  formatInviteUrl,
  FRIENDLY_CHANNEL_ID_RE,
  fromBase64Url,
  generateChannelId,
  generateLegacyChannelId,
  generatePsk,
  InitiatorHandshake,
  isAllZero,
  isValidChannelId,
  LEGACY_CHANNEL_ID_RE,
  LEGACY_PSK_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_P2P_ADDRS,
  MAX_SEQ,
  normalizeRelayOrigin,
  P2P_ALPN_PREFIX,
  P2P_CAP_ACK_ID,
  parseInviteUrl,
  ProtocolError,
  PSK_BYTES,
  randomBytes,
  ResponderHandshake,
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
