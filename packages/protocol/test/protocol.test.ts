import { describe, expect, it } from "vitest";
import {
  ChannelSession,
  deriveRelayEndpoints,
  formatInviteUrl,
  fromBase64Url,
  generateChannelId,
  generatePsk,
  InitiatorHandshake,
  isAllZero,
  MAX_MESSAGE_BYTES,
  parseInviteUrl,
  ProtocolError,
  ResponderHandshake,
  sealMeta,
  stripFragment,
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
  it("formats and parses slick fragment-isolated URLs", () => {
    const channelId = generateChannelId();
    const psk = generatePsk();
    const url = formatInviteUrl("https://chnl.dev", channelId, psk);

    expect(url).toMatch(/^https:\/\/chnl\.dev\/[A-Za-z0-9_-]{16}#[A-Za-z0-9_-]{43}$/);
    expect(stripFragment(url)).toBe(`https://chnl.dev/${channelId}`);

    const parsed = parseInviteUrl(url);
    expect(parsed.origin).toBe("https://chnl.dev");
    expect(parsed.channelId).toBe(channelId);
    expect(parsed.psk).toEqual(psk);
    expect(parsed.publicUrl).toBe(`https://chnl.dev/${channelId}`);

    const endpoints = deriveRelayEndpoints(parsed.origin, parsed.channelId);
    expect(endpoints.apiChannelUrl).toBe(`https://chnl.dev/api/channels/${channelId}`);
    expect(endpoints.wsUrl).toBe(`wss://chnl.dev/ws/${channelId}`);
    expect(endpoints.wsUrl).not.toContain(parsed.pskEncoded);
    expect(endpoints.apiChannelUrl).not.toContain(parsed.pskEncoded);
  });

  it("rejects query parameters, missing fragments, invalid IDs, and malformed PSKs", () => {
    const channelId = generateChannelId();
    const psk = generatePsk();
    const valid = formatInviteUrl("https://chnl.dev", channelId, psk);
    const [base, frag] = valid.split("#");

    expect(() => parseInviteUrl(`${base}?foo=bar#${frag}`)).toThrow(ProtocolError);
    expect(() => parseInviteUrl(`${base}`)).toThrow(ProtocolError);
    expect(() => parseInviteUrl(`https://chnl.dev/short#${frag}`)).toThrow(ProtocolError);
    expect(() => parseInviteUrl(`${base}#not-a-valid-key`)).toThrow(ProtocolError);
    expect(() => parseInviteUrl(`ftp://chnl.dev/${channelId}#${frag}`)).toThrow(ProtocolError);
  });
});

describe("sealed_meta client-side purpose encryption", () => {
  it("roundtrips UTF-8 purpose and rejects wrong PSK or tampering", () => {
    const psk = generatePsk();
    const wrongPsk = generatePsk();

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

  it("is bit-for-bit interoperable with Web Crypto HKDF-SHA256 + AES-256-GCM", async () => {
    const psk = generatePsk();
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
});

describe("hybrid X25519 + ML-KEM-768 handshake and ChaCha20-Poly1305 session", () => {
  it("completes 1.5-RTT handshake with matching SAS and exchanges bidirectional envelopes", () => {
    const channelId = generateChannelId();
    const psk = generatePsk();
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
  });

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
    const sendKey = generatePsk();
    const recvKey = generatePsk();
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
});
