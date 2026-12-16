import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import {
  concatBytes,
  fromBase64Url,
  toBase64Url,
  u64BeDecode,
  u64BeEncode,
  utf8Decode,
  utf8Encode,
  zeroBytes,
} from "./encoding.js";
import { ProtocolError } from "./errors.js";
import { isValidPeerId, normalizePeerName } from "./room-wire.js";
import type { SasFingerprint } from "./sas.js";

export const FRAME_DATA = 0x10;
export const DIR_INITIATOR_TO_RESPONDER = 0x01;
export const DIR_RESPONDER_TO_INITIATOR = 0x02;

export const MAX_MESSAGE_BYTES = 128 * 1024;
export const MAX_ENVELOPE_BYTES = 800 * 1024;
export const MAX_DATA_FRAME_BYTES = 1 + 8 + MAX_ENVELOPE_BYTES + 16;

const HEADER_BYTES = 1 + 8; // frame_type + u64_be(seq)
const AEAD_TAG_BYTES = 16;
export const MAX_SEQ = 0xffff_ffff_ffff_ffffn; // exact u64 max to prevent wraparound
export const P2P_CAP_ACK_ID = "__chnl_v3_p2p__";
/** Pairwise capability advertisement: "this endpoint can receive text file artifacts". */
export const ARTIFACT_CAP_ACK_ID = "__chnl_artifact_v1__";
export const MAX_ARTIFACT_BYTES = 65_536;
/** Unpadded base64url length of MAX_ARTIFACT_BYTES. */
export const MAX_ARTIFACT_DATA_CHARS = 87_382;
export const ARTIFACT_EXTENSIONS = ["txt", "log", "json", "csv", "md", "diff", "patch"] as const;
export const ARTIFACT_STATUSES = ["saved", "declined", "failed", "expired"] as const;
export type ArtifactResultStatus = (typeof ARTIFACT_STATUSES)[number];
// 16 bytes as canonical unpadded base64url: 22 chars whose last char carries 2 data bits.
const ARTIFACT_ID_RE = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const ARTIFACT_NAME_RE = /^file-([0-9a-f]{8})\.(?:txt|log|json|csv|md|diff|patch)$/;
const ARTIFACT_SHA256_RE = /^[0-9a-f]{64}$/;
export const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

export function isValidMessageId(value: unknown): value is string {
  return typeof value === "string" && MESSAGE_ID_RE.test(value);
}

/** Capability ids travel as `ack` envelopes and are never valid message ids. */
export function isReservedAckId(value: unknown): boolean {
  return value === P2P_CAP_ACK_ID || value === ARTIFACT_CAP_ACK_ID;
}

export function isValidArtifactId(value: unknown): value is string {
  return typeof value === "string" && ARTIFACT_ID_RE.test(value);
}

/** The only artifact display name that crosses the wire: generated, bound to the content hash. */
export function formatArtifactName(sha256: string, ext: string): string {
  return `file-${sha256.slice(0, 8)}.${ext}`;
}

export function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64) {
    return false;
  }
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  if (match[7] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMin = Number(match[9]);
    if (tzHour > 23 || tzMin > 59) {
      return false;
    }
  }
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  if (day > daysInMonth) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}
export const P2P_ALPN_PREFIX = "chnl-p2p-v1/";
export const MAX_P2P_ADDRS = 16;

const P2P_ENDPOINT_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const P2P_SOCKET_ADDR_RE = /^(?:(\d{1,3}(?:\.\d{1,3}){3})|\[([0-9a-fA-F:]+)\]):(\d{1,5})$/;
const U64_DECIMAL_RE = /^(?:0|[1-9]\d{0,19})$/;

export type PeerRole = "initiator" | "responder";

export interface MsgEnvelope {
  readonly type: "msg";
  readonly id: string;
  readonly text: string;
  readonly sent_at: string;
  readonly to?: string;
}

export interface AckEnvelope {
  readonly type: "ack";
  readonly id: string;
}

export interface CloseEnvelope {
  readonly type: "close";
  readonly reason?: string;
}

export interface LeaveEnvelope {
  readonly type: "leave";
  readonly reason?: string;
}

export interface SenderKeyEnvelope {
  readonly type: "sender_key";
  readonly epoch: number;
  readonly key: string;
  readonly next_seq: string;
  readonly name?: string;
}

export interface P2pOfferEnvelope {
  readonly type: "p2p_offer";
  readonly endpoint_id: string;
  readonly addrs: readonly string[];
}

export interface P2pReadyEnvelope {
  readonly type: "p2p_ready";
}

export interface P2pCutoverEnvelope {
  readonly type: "p2p_cutover";
  readonly last_ws_seq: string;
}

export interface P2pCutoverAckEnvelope {
  readonly type: "p2p_cutover_ack";
}

export interface ArtifactOfferEnvelope {
  readonly type: "artifact_offer";
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

export interface ArtifactAcceptEnvelope {
  readonly type: "artifact_accept";
  readonly id: string;
}

export interface ArtifactDataEnvelope {
  readonly type: "artifact_data";
  readonly id: string;
  readonly data: string;
}

export interface ArtifactResultEnvelope {
  readonly type: "artifact_result";
  readonly id: string;
  readonly status: ArtifactResultStatus;
}

export type ArtifactEnvelope =
  | ArtifactOfferEnvelope
  | ArtifactAcceptEnvelope
  | ArtifactDataEnvelope
  | ArtifactResultEnvelope;

export function isArtifactEnvelope(envelope: ChannelEnvelope): envelope is ArtifactEnvelope {
  return envelope.type.startsWith("artifact_");
}

export type ChannelEnvelope =
  | ArtifactEnvelope
  | MsgEnvelope
  | AckEnvelope
  | CloseEnvelope
  | LeaveEnvelope
  | SenderKeyEnvelope
  | P2pOfferEnvelope
  | P2pReadyEnvelope
  | P2pCutoverEnvelope
  | P2pCutoverAckEnvelope;

function isValidSocketAddrString(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) {
    return false;
  }
  const match = P2P_SOCKET_ADDR_RE.exec(value);
  if (!match) {
    return false;
  }
  const port = Number(match[3]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return false;
  }
  if (match[1] !== undefined) {
    const octets = match[1].split(".");
    if (octets.length !== 4) {
      return false;
    }
    for (const part of octets) {
      if (part.length > 1 && part.startsWith("0")) {
        return false;
      }
      const n = Number(part);
      if (!Number.isInteger(n) || n < 0 || n > 255) {
        return false;
      }
    }
  }
  return true;
}

function makeNonce(seqBytes: Uint8Array): Uint8Array {
  const nonce = new Uint8Array(12);
  nonce.set(seqBytes, 4);
  return nonce;
}

function makeAad(channelIdBytes: Uint8Array, dirByte: number, seqBytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(channelIdBytes.length + 1 + 8 + 1);
  out.set(channelIdBytes, 0);
  out[channelIdBytes.length] = dirByte;
  out.set(seqBytes, channelIdBytes.length + 1);
  out[channelIdBytes.length + 9] = FRAME_DATA;
  return out;
}

function hasExactKeys(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(obj);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(obj, key));
}

function validateArtifactEnvelope(obj: Record<string, unknown>): ArtifactEnvelope | null {
  if (obj.type === "artifact_offer") {
    const nameMatch = typeof obj.name === "string" ? ARTIFACT_NAME_RE.exec(obj.name) : null;
    if (
      !hasExactKeys(obj, ["type", "id", "name", "size", "sha256"]) ||
      !isValidArtifactId(obj.id) ||
      nameMatch === null ||
      typeof obj.size !== "number" ||
      !Number.isInteger(obj.size) ||
      obj.size < 1 ||
      obj.size > MAX_ARTIFACT_BYTES ||
      typeof obj.sha256 !== "string" ||
      !ARTIFACT_SHA256_RE.test(obj.sha256) ||
      nameMatch[1] !== obj.sha256.slice(0, 8)
    ) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid artifact_offer envelope fields");
    }
    return {
      type: "artifact_offer",
      id: obj.id,
      name: obj.name as string,
      size: obj.size,
      sha256: obj.sha256,
    };
  }
  if (obj.type === "artifact_accept") {
    if (!hasExactKeys(obj, ["type", "id"]) || !isValidArtifactId(obj.id)) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid artifact_accept envelope fields");
    }
    return { type: "artifact_accept", id: obj.id };
  }
  if (obj.type === "artifact_data") {
    if (
      !hasExactKeys(obj, ["type", "id", "data"]) ||
      !isValidArtifactId(obj.id) ||
      typeof obj.data !== "string" ||
      obj.data.length === 0 ||
      obj.data.length > MAX_ARTIFACT_DATA_CHARS
    ) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid artifact_data envelope fields");
    }
    let decodedLength: number;
    try {
      // fromBase64Url rejects padding, foreign characters, and non-canonical trailing bits.
      const decoded = fromBase64Url(obj.data);
      decodedLength = decoded.length;
      zeroBytes(decoded);
    } catch {
      throw new ProtocolError("INVALID_ENVELOPE", "artifact_data is not canonical base64url");
    }
    if (decodedLength < 1 || decodedLength > MAX_ARTIFACT_BYTES) {
      throw new ProtocolError("INVALID_ENVELOPE", "artifact_data has invalid decoded length");
    }
    return { type: "artifact_data", id: obj.id, data: obj.data };
  }
  if (obj.type === "artifact_result") {
    if (
      !hasExactKeys(obj, ["type", "id", "status"]) ||
      !isValidArtifactId(obj.id) ||
      typeof obj.status !== "string" ||
      !(ARTIFACT_STATUSES as readonly string[]).includes(obj.status)
    ) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid artifact_result envelope fields");
    }
    return { type: "artifact_result", id: obj.id, status: obj.status as ArtifactResultStatus };
  }
  return null;
}

function validateEnvelope(raw: unknown): ChannelEnvelope {
  if (typeof raw !== "object" || raw === null || !("type" in raw)) {
    throw new ProtocolError("INVALID_ENVELOPE", "Envelope must be an object with a type");
  }
  const obj = raw as Record<string, unknown>;
  const artifact = validateArtifactEnvelope(obj);
  if (artifact !== null) {
    return artifact;
  }
  if (obj.type === "msg") {
    if (
      !isValidMessageId(obj.id) ||
      isReservedAckId(obj.id) ||
      typeof obj.text !== "string" ||
      !isValidIsoTimestamp(obj.sent_at)
    ) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid msg envelope fields");
    }
    if (utf8Encode(obj.text).length > MAX_MESSAGE_BYTES) {
      throw new ProtocolError(
        "MESSAGE_TOO_LARGE",
        `Message exceeds maximum size of ${MAX_MESSAGE_BYTES} bytes`,
      );
    }
    let to: string | undefined;
    if (obj.to !== undefined) {
      if (!isValidPeerId(obj.to)) {
        throw new ProtocolError("INVALID_ENVELOPE", "Invalid msg envelope target peer_id");
      }
      to = obj.to;
    }
    return {
      type: "msg",
      id: obj.id,
      text: obj.text,
      sent_at: obj.sent_at,
      ...(to !== undefined ? { to } : {}),
    };
  }
  if (obj.type === "ack") {
    if (!isValidMessageId(obj.id)) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid ack envelope fields");
    }
    return { type: "ack", id: obj.id };
  }
  if (obj.type === "close") {
    if (
      obj.reason !== undefined &&
      (typeof obj.reason !== "string" || utf8Encode(obj.reason).length > 1024)
    ) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid close envelope reason");
    }
    return obj.reason === undefined
      ? { type: "close" }
      : { type: "close", reason: obj.reason };
  }
  if (obj.type === "leave") {
    if (
      obj.reason !== undefined &&
      (typeof obj.reason !== "string" || utf8Encode(obj.reason).length > 1024)
    ) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid leave envelope reason");
    }
    return obj.reason === undefined
      ? { type: "leave" }
      : { type: "leave", reason: obj.reason };
  }
  if (obj.type === "sender_key") {
    if (
      typeof obj.epoch !== "number" ||
      !Number.isInteger(obj.epoch) ||
      obj.epoch < 1 ||
      obj.epoch > 0xffff_ffff ||
      typeof obj.key !== "string" ||
      obj.key.length !== 43 ||
      typeof obj.next_seq !== "string" ||
      !U64_DECIMAL_RE.test(obj.next_seq)
    ) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid sender_key envelope fields");
    }
    if (BigInt(obj.next_seq) > MAX_SEQ) {
      throw new ProtocolError("INVALID_ENVELOPE", "sender_key next_seq exceeds u64 max");
    }
    let decodedKey: Uint8Array;
    try {
      decodedKey = fromBase64Url(obj.key);
    } catch {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid sender_key base64url key");
    }
    if (decodedKey.length !== 32) {
      zeroBytes(decodedKey);
      throw new ProtocolError("INVALID_ENVELOPE", "sender_key must decode to 32 bytes");
    }
    zeroBytes(decodedKey);
    const name = obj.name === undefined ? undefined : normalizePeerName(obj.name);
    return {
      type: "sender_key",
      epoch: obj.epoch,
      key: obj.key,
      next_seq: obj.next_seq,
      ...(name !== undefined ? { name } : {}),
    };
  }
  if (obj.type === "p2p_offer") {
    if (
      typeof obj.endpoint_id !== "string" ||
      !P2P_ENDPOINT_ID_RE.test(obj.endpoint_id) ||
      !Array.isArray(obj.addrs) ||
      obj.addrs.length === 0 ||
      obj.addrs.length > MAX_P2P_ADDRS
    ) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid p2p_offer envelope fields");
    }
    const cleanAddrs: string[] = [];
    for (const addr of obj.addrs) {
      if (!isValidSocketAddrString(addr)) {
        throw new ProtocolError("INVALID_ENVELOPE", "Invalid socket address in p2p_offer");
      }
      cleanAddrs.push(addr);
    }
    return {
      type: "p2p_offer",
      endpoint_id: obj.endpoint_id,
      addrs: cleanAddrs,
    };
  }
  if (obj.type === "p2p_ready") {
    return { type: "p2p_ready" };
  }
  if (obj.type === "p2p_cutover") {
    if (typeof obj.last_ws_seq !== "string" || !U64_DECIMAL_RE.test(obj.last_ws_seq)) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid p2p_cutover last_ws_seq");
    }
    if (BigInt(obj.last_ws_seq) > MAX_SEQ) {
      throw new ProtocolError("INVALID_ENVELOPE", "p2p_cutover last_ws_seq exceeds u64 max");
    }
    return { type: "p2p_cutover", last_ws_seq: obj.last_ws_seq };
  }
  if (obj.type === "p2p_cutover_ack") {
    return { type: "p2p_cutover_ack" };
  }
  throw new ProtocolError("INVALID_ENVELOPE", `Unknown envelope type: ${String(obj.type)}`);
}

export class ChannelSession {
  readonly channelId: string;
  readonly role: PeerRole;
  readonly sas: SasFingerprint;

  private readonly channelIdBytes: Uint8Array;
  private readonly sendKey: Uint8Array;
  private readonly recvKey: Uint8Array;
  private readonly p2pKey: Uint8Array | null;
  private readonly sendDirByte: number;
  private readonly recvDirByte: number;
  private sendSeq = 0n;
  private recvExpectedSeq = 0n;
  private closed = false;

  constructor(params: {
    channelId: string;
    aadContext?: string;
    role: PeerRole;
    sendKey: Uint8Array;
    recvKey: Uint8Array;
    p2pKey?: Uint8Array;
    sas: SasFingerprint;
  }) {
    if (params.sendKey.length !== 32 || params.recvKey.length !== 32) {
      throw new ProtocolError("INVALID_PSK", "Session keys must be 32 bytes");
    }
    if (params.p2pKey !== undefined && params.p2pKey.length !== 32) {
      throw new ProtocolError("INVALID_PSK", "P2P key must be 32 bytes");
    }
    this.channelId = params.channelId;
    this.channelIdBytes = utf8Encode(params.aadContext ?? params.channelId);
    this.role = params.role;
    this.sendKey = params.sendKey;
    this.recvKey = params.recvKey;
    this.p2pKey = params.p2pKey ?? null;
    this.sas = params.sas;
    this.sendDirByte =
      params.role === "initiator" ? DIR_INITIATOR_TO_RESPONDER : DIR_RESPONDER_TO_INITIATOR;
    this.recvDirByte =
      params.role === "initiator" ? DIR_RESPONDER_TO_INITIATOR : DIR_INITIATOR_TO_RESPONDER;
  }

  getP2pAlpn(): string {
    if (this.closed) {
      throw new ProtocolError("SESSION_CLOSED", "Cannot derive P2P ALPN on a closed session");
    }
    if (!this.p2pKey) {
      throw new ProtocolError("HANDSHAKE_STATE", "Session has no derived P2P binding key");
    }
    return `${P2P_ALPN_PREFIX}${toBase64Url(this.p2pKey)}`;
  }

  getP2pAuthToken(): string {
    if (this.closed) {
      throw new ProtocolError("SESSION_CLOSED", "Cannot derive P2P auth token on a closed session");
    }
    if (!this.p2pKey) {
      throw new ProtocolError("HANDSHAKE_STATE", "Session has no derived P2P binding key");
    }
    return toBase64Url(this.p2pKey);
  }

  isClosed(): boolean {
    return this.closed;
  }

  getSendSeq(): bigint {
    return this.sendSeq;
  }

  getRecvExpectedSeq(): bigint {
    return this.recvExpectedSeq;
  }

  encrypt(envelope: ChannelEnvelope): Uint8Array {
    if (this.closed) {
      throw new ProtocolError("SESSION_CLOSED", "Cannot encrypt on a closed session");
    }
    if (this.sendSeq > MAX_SEQ) {
      this.close();
      throw new ProtocolError("SESSION_CLOSED", "Sequence space exhausted");
    }
    const validated = validateEnvelope(envelope);
    const plaintext = utf8Encode(JSON.stringify(validated));
    if (plaintext.length > MAX_ENVELOPE_BYTES) {
      throw new ProtocolError(
        "MESSAGE_TOO_LARGE",
        `Encoded envelope exceeds ${MAX_ENVELOPE_BYTES} bytes`,
      );
    }

    const seq = this.sendSeq;
    const seqBytes = u64BeEncode(seq);
    const nonce = makeNonce(seqBytes);
    const aad = makeAad(this.channelIdBytes, this.sendDirByte, seqBytes);
    const ciphertext = chacha20poly1305(this.sendKey, nonce, aad).encrypt(plaintext);
    this.sendSeq = seq + 1n;

    return concatBytes(new Uint8Array([FRAME_DATA]), seqBytes, ciphertext);
  }

  decrypt(frame: Uint8Array): ChannelEnvelope {
    if (this.closed) {
      throw new ProtocolError("SESSION_CLOSED", "Cannot decrypt on a closed session");
    }
    if (this.recvExpectedSeq > MAX_SEQ) {
      this.close();
      throw new ProtocolError("SESSION_CLOSED", "Sequence space exhausted");
    }
    if (frame.length < HEADER_BYTES + AEAD_TAG_BYTES || frame.length > MAX_DATA_FRAME_BYTES) {
      throw new ProtocolError("INVALID_FRAME", "Encrypted frame has invalid length");
    }
    if (frame[0] !== FRAME_DATA) {
      throw new ProtocolError("INVALID_FRAME", `Unexpected frame type: 0x${frame[0]!.toString(16)}`);
    }

    const seqBytes = frame.subarray(1, HEADER_BYTES);
    const seq = u64BeDecode(seqBytes, 0);
    if (seq !== this.recvExpectedSeq) {
      throw new ProtocolError(
        "REPLAY_OR_OUT_OF_ORDER",
        `Expected sequence ${this.recvExpectedSeq}, received ${seq}`,
      );
    }

    const nonce = makeNonce(seqBytes);
    const aad = makeAad(this.channelIdBytes, this.recvDirByte, seqBytes);
    const ciphertext = frame.subarray(HEADER_BYTES);

    let plaintext: Uint8Array;
    try {
      plaintext = chacha20poly1305(this.recvKey, nonce, aad).decrypt(ciphertext);
    } catch (err) {
      throw new ProtocolError("DECRYPT_FAILED", "Failed to authenticate or decrypt frame", {
        cause: err,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(utf8Decode(plaintext));
    } catch (err) {
      throw new ProtocolError("INVALID_ENVELOPE", "Decrypted payload is not valid UTF-8 JSON", {
        cause: err,
      });
    }

    const envelope = validateEnvelope(parsed);
    this.recvExpectedSeq = seq + 1n;
    return envelope;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    zeroBytes(this.sendKey, this.recvKey, this.p2pKey);
  }

  destroy(): void {
    this.close();
  }
}
