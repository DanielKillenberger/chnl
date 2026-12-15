import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  concatBytes,
  fromBase64Url,
  randomBytes,
  toBase64Url,
  u64BeDecode,
  u64BeEncode,
  utf8Decode,
  utf8Encode,
  zeroBytes,
} from "./encoding.js";
import { ProtocolError } from "./errors.js";
import {
  formatPeerId,
  MAX_GROUP_ENVELOPE_BYTES,
  MAX_GROUP_FRAME_BYTES,
  parsePeerId,
} from "./room-wire.js";
import { formatSas, type SasFingerprint } from "./sas.js";
import { MAX_MESSAGE_BYTES, MAX_SEQ, P2P_ALPN_PREFIX } from "./session.js";
import { isValidChannelId, isValidPskBytes } from "./url.js";

export const FRAME_GROUP_DATA = 0x20;
export const SENDER_KEY_BYTES = 32;
const GROUP_HEADER_BYTES = 1 + 2 + 4 + 8; // frame_type + u16(senderPeerNum) + u32(epoch) + u64(seq)
const AEAD_TAG_BYTES = 16;
const MAX_EPOCH = 0xffff_ffff;

const ROOM_P2P_ALPN_SALT = utf8Encode("ac-v1-room-p2p-alpn");
const ROOM_SAS_SALT = utf8Encode("ac-v1-room-sas");

export interface GroupMsgEnvelope {
  readonly type: "msg";
  readonly id: string;
  readonly text: string;
  readonly sent_at: string;
}

export interface SenderKeyDistribution {
  readonly epoch: number;
  readonly key: string;
  readonly next_seq: string;
}

export interface GroupFrameHeader {
  readonly senderPeerNum: number;
  readonly senderPeerId: string;
  readonly epoch: number;
  readonly seq: bigint;
}

function u32BeEncode(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, false);
  return out;
}

function u32BeDecode(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, false);
}

function makeGroupNonce(epochBytes: Uint8Array, seqBytes: Uint8Array): Uint8Array {
  const nonce = new Uint8Array(12);
  nonce.set(epochBytes, 0);
  nonce.set(seqBytes, 4);
  return nonce;
}

function makeGroupAad(
  channelIdBytes: Uint8Array,
  senderPeerIdBytes: Uint8Array,
  epochBytes: Uint8Array,
  seqBytes: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(
    channelIdBytes.length + 1 + senderPeerIdBytes.length + 1 + 4 + 8 + 1,
  );
  let offset = 0;
  out.set(channelIdBytes, offset);
  offset += channelIdBytes.length;
  out[offset++] = 0x00;
  out.set(senderPeerIdBytes, offset);
  offset += senderPeerIdBytes.length;
  out[offset++] = 0x00;
  out.set(epochBytes, offset);
  offset += 4;
  out.set(seqBytes, offset);
  offset += 8;
  out[offset] = FRAME_GROUP_DATA;
  return out;
}

function validateGroupMsgEnvelope(raw: unknown): GroupMsgEnvelope {
  if (typeof raw !== "object" || raw === null) {
    throw new ProtocolError("INVALID_ENVELOPE", "Group envelope must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj.type !== "msg" ||
    typeof obj.id !== "string" ||
    obj.id.length === 0 ||
    obj.id.length > 128 ||
    typeof obj.text !== "string" ||
    typeof obj.sent_at !== "string" ||
    obj.sent_at.length === 0 ||
    obj.sent_at.length > 64
  ) {
    throw new ProtocolError("INVALID_ENVELOPE", "Invalid group msg envelope fields");
  }
  if (utf8Encode(obj.text).length > MAX_MESSAGE_BYTES) {
    throw new ProtocolError(
      "MESSAGE_TOO_LARGE",
      `Message exceeds maximum size of ${MAX_MESSAGE_BYTES} bytes`,
    );
  }
  return {
    type: "msg",
    id: obj.id,
    text: obj.text,
    sent_at: obj.sent_at,
  };
}

export function deriveRoomP2pAlpn(channelId: string, psk: Uint8Array): string {
  if (!isValidChannelId(channelId)) {
    throw new ProtocolError("INVALID_CHANNEL_ID", "Invalid channel ID");
  }
  if (!isValidPskBytes(psk)) {
    throw new ProtocolError("INVALID_PSK", "Invalid PSK length");
  }
  const derived = hkdf(sha256, psk, ROOM_P2P_ALPN_SALT, utf8Encode(channelId), 32);
  try {
    return `${P2P_ALPN_PREFIX}${toBase64Url(derived)}`;
  } finally {
    zeroBytes(derived);
  }
}

export function deriveRoomSas(channelId: string, psk: Uint8Array): SasFingerprint {
  if (!isValidChannelId(channelId)) {
    throw new ProtocolError("INVALID_CHANNEL_ID", "Invalid channel ID");
  }
  if (!isValidPskBytes(psk)) {
    throw new ProtocolError("INVALID_PSK", "Invalid PSK length");
  }
  const derived = hkdf(sha256, psk, ROOM_SAS_SALT, utf8Encode(channelId), 8);
  try {
    return formatSas(derived);
  } finally {
    zeroBytes(derived);
  }
}

export function peekGroupFrameHeader(frame: Uint8Array): GroupFrameHeader {
  if (
    frame.length < GROUP_HEADER_BYTES + AEAD_TAG_BYTES ||
    frame.length > MAX_GROUP_FRAME_BYTES ||
    frame[0] !== FRAME_GROUP_DATA
  ) {
    throw new ProtocolError("INVALID_FRAME", "Invalid group ciphertext frame");
  }
  const senderPeerNum = (frame[1]! << 8) | frame[2]!;
  const senderPeerId = formatPeerId(senderPeerNum);
  const epoch = u32BeDecode(frame, 3);
  if (epoch < 1) {
    throw new ProtocolError("INVALID_FRAME", "Invalid sender_epoch in group frame");
  }
  const seq = u64BeDecode(frame, 7);
  return { senderPeerNum, senderPeerId, epoch, seq };
}

export class LocalSenderKey {
  readonly channelId: string;
  readonly senderPeerId: string;
  readonly senderPeerNum: number;

  private readonly channelIdBytes: Uint8Array;
  private readonly senderPeerIdBytes: Uint8Array;
  private key: Uint8Array;
  private epoch: number;
  private sendSeq = 0n;
  private closed = false;

  constructor(params: { channelId: string; senderPeerId: string; initialEpoch?: number }) {
    if (!isValidChannelId(params.channelId)) {
      throw new ProtocolError("INVALID_CHANNEL_ID", "Invalid channel ID");
    }
    const peerNum = parsePeerId(params.senderPeerId);
    const epoch = params.initialEpoch ?? 1;
    if (!Number.isInteger(epoch) || epoch < 1 || epoch > MAX_EPOCH) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid initial sender_epoch");
    }
    this.channelId = params.channelId;
    this.senderPeerId = formatPeerId(peerNum);
    this.senderPeerNum = peerNum;
    this.channelIdBytes = utf8Encode(this.channelId);
    this.senderPeerIdBytes = utf8Encode(this.senderPeerId);
    this.key = randomBytes(SENDER_KEY_BYTES);
    this.epoch = epoch;
  }

  getEpoch(): number {
    return this.epoch;
  }

  getSendSeq(): bigint {
    return this.sendSeq;
  }

  isClosed(): boolean {
    return this.closed;
  }

  getDistribution(): SenderKeyDistribution {
    if (this.closed) {
      throw new ProtocolError("SESSION_CLOSED", "Cannot export distribution for closed Sender Key");
    }
    return {
      epoch: this.epoch,
      key: toBase64Url(this.key),
      next_seq: this.sendSeq.toString(),
    };
  }

  rotate(): SenderKeyDistribution {
    if (this.closed) {
      throw new ProtocolError("SESSION_CLOSED", "Cannot rotate closed Sender Key");
    }
    if (this.epoch >= MAX_EPOCH) {
      this.close();
      throw new ProtocolError("SESSION_CLOSED", "Sender Key epoch space exhausted");
    }
    zeroBytes(this.key);
    this.key = randomBytes(SENDER_KEY_BYTES);
    this.epoch += 1;
    this.sendSeq = 0n;
    return this.getDistribution();
  }

  encryptBroadcast(envelope: GroupMsgEnvelope): Uint8Array {
    if (this.closed) {
      throw new ProtocolError("SESSION_CLOSED", "Cannot encrypt with closed Sender Key");
    }
    if (this.sendSeq > MAX_SEQ) {
      this.close();
      throw new ProtocolError("SESSION_CLOSED", "Sender Key sequence space exhausted");
    }
    const validated = validateGroupMsgEnvelope(envelope);
    const plaintext = utf8Encode(JSON.stringify(validated));
    if (plaintext.length > MAX_GROUP_ENVELOPE_BYTES) {
      throw new ProtocolError(
        "MESSAGE_TOO_LARGE",
        `Group envelope exceeds ${MAX_GROUP_ENVELOPE_BYTES} bytes`,
      );
    }

    const seq = this.sendSeq;
    const epochBytes = u32BeEncode(this.epoch);
    const seqBytes = u64BeEncode(seq);
    const nonce = makeGroupNonce(epochBytes, seqBytes);
    const aad = makeGroupAad(this.channelIdBytes, this.senderPeerIdBytes, epochBytes, seqBytes);
    const ciphertext = chacha20poly1305(this.key, nonce, aad).encrypt(plaintext);
    this.sendSeq = seq + 1n;

    const header = new Uint8Array(GROUP_HEADER_BYTES);
    header[0] = FRAME_GROUP_DATA;
    header[1] = (this.senderPeerNum >>> 8) & 0xff;
    header[2] = this.senderPeerNum & 0xff;
    header.set(epochBytes, 3);
    header.set(seqBytes, 7);
    return concatBytes(header, ciphertext);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    zeroBytes(this.key);
  }
}

export class RemoteSenderKey {
  readonly channelId: string;
  readonly senderPeerId: string;
  readonly senderPeerNum: number;

  private readonly channelIdBytes: Uint8Array;
  private readonly senderPeerIdBytes: Uint8Array;
  private key: Uint8Array;
  private epoch: number;
  private expectedSeq: bigint;
  private closed = false;

  constructor(params: {
    channelId: string;
    senderPeerId: string;
    epoch: number;
    key: Uint8Array | string;
    nextSeq: bigint;
  }) {
    if (!isValidChannelId(params.channelId)) {
      throw new ProtocolError("INVALID_CHANNEL_ID", "Invalid channel ID");
    }
    const peerNum = parsePeerId(params.senderPeerId);
    if (!Number.isInteger(params.epoch) || params.epoch < 1 || params.epoch > MAX_EPOCH) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid remote sender_epoch");
    }
    if (params.nextSeq < 0n || params.nextSeq > MAX_SEQ) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid remote next_seq");
    }
    const keyBytes =
      typeof params.key === "string" ? fromBase64Url(params.key) : new Uint8Array(params.key);
    if (keyBytes.length !== SENDER_KEY_BYTES) {
      zeroBytes(keyBytes);
      throw new ProtocolError("INVALID_PSK", "Sender Key must be 32 bytes");
    }
    this.channelId = params.channelId;
    this.senderPeerId = formatPeerId(peerNum);
    this.senderPeerNum = peerNum;
    this.channelIdBytes = utf8Encode(this.channelId);
    this.senderPeerIdBytes = utf8Encode(this.senderPeerId);
    this.key = keyBytes;
    this.epoch = params.epoch;
    this.expectedSeq = params.nextSeq;
  }

  getEpoch(): number {
    return this.epoch;
  }

  getExpectedSeq(): bigint {
    return this.expectedSeq;
  }

  isClosed(): boolean {
    return this.closed;
  }

  updateKey(params: { epoch: number; key: Uint8Array | string; nextSeq: bigint }): void {
    if (this.closed) {
      throw new ProtocolError("SESSION_CLOSED", "Cannot update closed RemoteSenderKey");
    }
    if (!Number.isInteger(params.epoch) || params.epoch <= this.epoch || params.epoch > MAX_EPOCH) {
      throw new ProtocolError(
        "EPOCH_MISMATCH",
        `Sender Key epoch must strictly increase (current ${this.epoch}, got ${params.epoch})`,
      );
    }
    if (params.nextSeq < 0n || params.nextSeq > MAX_SEQ) {
      throw new ProtocolError("INVALID_ENVELOPE", "Invalid remote next_seq");
    }
    const nextKey =
      typeof params.key === "string" ? fromBase64Url(params.key) : new Uint8Array(params.key);
    if (nextKey.length !== SENDER_KEY_BYTES) {
      zeroBytes(nextKey);
      throw new ProtocolError("INVALID_PSK", "Sender Key must be 32 bytes");
    }
    zeroBytes(this.key);
    this.key = nextKey;
    this.epoch = params.epoch;
    this.expectedSeq = params.nextSeq;
  }

  decryptBroadcast(frame: Uint8Array, expectedSenderPeerNum?: number): GroupMsgEnvelope {
    if (this.closed) {
      throw new ProtocolError("SESSION_CLOSED", "Cannot decrypt with closed RemoteSenderKey");
    }
    if (this.expectedSeq > MAX_SEQ) {
      this.close();
      throw new ProtocolError("SESSION_CLOSED", "Remote Sender Key sequence space exhausted");
    }
    const header = peekGroupFrameHeader(frame);
    if (
      header.senderPeerNum !== this.senderPeerNum ||
      (expectedSenderPeerNum !== undefined && header.senderPeerNum !== expectedSenderPeerNum)
    ) {
      throw new ProtocolError(
        "INVALID_PEER_ID",
        `Group frame sender mismatch: expected ${this.senderPeerId}, got ${header.senderPeerId}`,
      );
    }
    if (header.epoch !== this.epoch) {
      throw new ProtocolError(
        "EPOCH_MISMATCH",
        `Expected sender_epoch ${this.epoch}, received ${header.epoch}`,
      );
    }
    if (header.seq !== this.expectedSeq) {
      throw new ProtocolError(
        "REPLAY_OR_OUT_OF_ORDER",
        `Expected group sequence ${this.expectedSeq}, received ${header.seq}`,
      );
    }

    const epochBytes = frame.subarray(3, 7);
    const seqBytes = frame.subarray(7, 15);
    const nonce = makeGroupNonce(epochBytes, seqBytes);
    const aad = makeGroupAad(this.channelIdBytes, this.senderPeerIdBytes, epochBytes, seqBytes);
    const ciphertext = frame.subarray(GROUP_HEADER_BYTES);

    let plaintext: Uint8Array;
    try {
      plaintext = chacha20poly1305(this.key, nonce, aad).decrypt(ciphertext);
    } catch (err) {
      throw new ProtocolError("DECRYPT_FAILED", "Failed to authenticate or decrypt group frame", {
        cause: err,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(utf8Decode(plaintext));
    } catch (err) {
      throw new ProtocolError("INVALID_ENVELOPE", "Decrypted group payload is not valid UTF-8 JSON", {
        cause: err,
      });
    }

    const envelope = validateGroupMsgEnvelope(parsed);
    this.expectedSeq = header.seq + 1n;
    return envelope;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    zeroBytes(this.key);
  }
}
