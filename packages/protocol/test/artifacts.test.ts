import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ARTIFACT_CAP_ACK_ID,
  type ChannelEnvelope,
  formatArtifactName,
  formatPeerId,
  generateChannelId,
  generatePsk,
  InitiatorHandshake,
  isArtifactEnvelope,
  isReservedAckId,
  isValidArtifactId,
  LocalSenderKey,
  MAX_ARTIFACT_BYTES,
  MAX_ARTIFACT_DATA_CHARS,
  P2P_CAP_ACK_ID,
  ProtocolError,
  ResponderHandshake,
  toBase64Url,
} from "../src/index.js";

function sessions() {
  const channelId = generateChannelId();
  const psk = generatePsk();
  const initiator = new InitiatorHandshake({ channelId, psk });
  const responder = new ResponderHandshake({ channelId, psk });
  const serverHello = responder.processClientHello(initiator.createClientHello());
  const { readyFrame, session: a } = initiator.processServerHello(serverHello);
  return { a, b: responder.processReady(readyFrame) };
}

const id = () => toBase64Url(randomBytes(16));
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function offer(bytes: Uint8Array, ext = "txt") {
  const sha256 = sha(bytes);
  return {
    type: "artifact_offer" as const,
    id: id(),
    name: formatArtifactName(sha256, ext),
    size: bytes.length,
    sha256,
  };
}

/** Encrypt uses the same validator as decrypt, so a rejected encrypt proves a rejected receive. */
function rejects(envelope: unknown): void {
  const { a } = sessions();
  expect(() => a.encrypt(envelope as ChannelEnvelope)).toThrow(ProtocolError);
}

describe("artifact envelopes", () => {
  it("round-trips offer, accept, data and result over a pairwise session", () => {
    const { a, b } = sessions();
    const bytes = new TextEncoder().encode("hello, artifact\n");
    const o = offer(bytes, "md");
    expect(b.decrypt(a.encrypt(o))).toEqual(o);
    expect(a.decrypt(b.encrypt({ type: "artifact_accept", id: o.id }))).toEqual({
      type: "artifact_accept",
      id: o.id,
    });
    const data = { type: "artifact_data" as const, id: o.id, data: toBase64Url(bytes) };
    const received = b.decrypt(a.encrypt(data));
    expect(received).toEqual(data);
    expect(isArtifactEnvelope(received)).toBe(true);
    for (const status of ["saved", "declined", "failed", "expired"] as const) {
      const result = { type: "artifact_result" as const, id: o.id, status };
      expect(a.decrypt(b.encrypt(result))).toEqual(result);
    }
    expect(isArtifactEnvelope({ type: "ack", id: "m1" })).toBe(false);
  });

  it("carries a maximum-size artifact inside one envelope", () => {
    const { a, b } = sessions();
    const bytes = new Uint8Array(MAX_ARTIFACT_BYTES).fill(0x61);
    const data = toBase64Url(bytes);
    expect(data.length).toBe(MAX_ARTIFACT_DATA_CHARS);
    const o = offer(bytes);
    expect(b.decrypt(a.encrypt(o))).toEqual(o);
    expect(b.decrypt(a.encrypt({ type: "artifact_data", id: o.id, data }))).toMatchObject({
      type: "artifact_data",
    });
  });

  it("rejects offers that are oversized, empty, renamed, or carry extra fields", () => {
    const bytes = new TextEncoder().encode("x");
    const good = offer(bytes);
    rejects({ ...good, size: 0 });
    rejects({ ...good, size: MAX_ARTIFACT_BYTES + 1 });
    rejects({ ...good, size: 1.5 });
    rejects({ ...good, size: "1" });
    rejects({ ...good, sha256: good.sha256.toUpperCase() });
    rejects({ ...good, sha256: good.sha256.slice(1) });
    rejects({ ...good, id: "short" });
    rejects({ ...good, id: `${good.id.slice(0, 21)}B` });
    rejects({ ...good, path: "/etc/passwd" });
    rejects({ ...good, mime: "text/plain" });
    for (const name of [
      "../../etc/passwd",
      "notes.txt",
      "file-00000000.txt",
      `file-${good.sha256.slice(0, 8)}.exe`,
      `file-${good.sha256.slice(0, 8)}.txt‮`,
      `file-${good.sha256.slice(0, 8)}.txt/`,
      `FILE-${good.sha256.slice(0, 8)}.txt`,
    ]) {
      rejects({ ...good, name });
    }
  });

  it("rejects malformed accept, data and result envelopes", () => {
    const artifactId = id();
    rejects({ type: "artifact_accept", id: artifactId, path: "x" });
    rejects({ type: "artifact_accept", id: 7 });
    rejects({ type: "artifact_accept" });
    rejects({ type: "artifact_data", id: artifactId, data: "" });
    rejects({ type: "artifact_data", id: artifactId, data: "a b" });
    rejects({ type: "artifact_data", id: artifactId, data: "YQ==" });
    rejects({ type: "artifact_data", id: artifactId, data: "YR" });
    rejects({ type: "artifact_data", id: artifactId, data: "A".repeat(MAX_ARTIFACT_DATA_CHARS + 2) });
    rejects({ type: "artifact_data", id: artifactId, data: "YQ", name: "x.txt" });
    rejects({ type: "artifact_result", id: artifactId, status: "ok" });
    rejects({ type: "artifact_result", id: artifactId, status: "saved", path: "/home/u/inbox/a.txt" });
    rejects({ type: "artifact_result", id: artifactId });
    rejects({ type: "artifact_unknown", id: artifactId });
  });

  it("reserves capability ids against message ids on pairwise and group paths", () => {
    expect(isReservedAckId(ARTIFACT_CAP_ACK_ID)).toBe(true);
    expect(isReservedAckId(P2P_CAP_ACK_ID)).toBe(true);
    expect(isReservedAckId("m1")).toBe(false);
    expect(isValidArtifactId(ARTIFACT_CAP_ACK_ID)).toBe(false);
    const sentAt = new Date().toISOString();
    for (const reserved of [ARTIFACT_CAP_ACK_ID, P2P_CAP_ACK_ID]) {
      rejects({ type: "msg", id: reserved, text: "spoof", sent_at: sentAt });
      const key = new LocalSenderKey({ channelId: generateChannelId(), senderPeerId: formatPeerId(1) });
      expect(() =>
        key.encryptBroadcast({ type: "msg", id: reserved, text: "spoof", sent_at: sentAt }),
      ).toThrow(ProtocolError);
      key.close();
    }
    const { a, b } = sessions();
    expect(b.decrypt(a.encrypt({ type: "ack", id: ARTIFACT_CAP_ACK_ID }))).toEqual({
      type: "ack",
      id: ARTIFACT_CAP_ACK_ID,
    });
  });

  it("never accepts an artifact envelope on the Sender Key broadcast path", () => {
    const key = new LocalSenderKey({ channelId: generateChannelId(), senderPeerId: formatPeerId(1) });
    const o = offer(new TextEncoder().encode("x"));
    expect(() => key.encryptBroadcast(o as never)).toThrow(ProtocolError);
    key.close();
  });
});
