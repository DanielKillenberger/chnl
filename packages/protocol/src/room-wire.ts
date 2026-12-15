import { ProtocolError } from "./errors.js";

export const MIN_MAX_PEERS = 2;
export const MIN_GROUP_MAX_PEERS = 3;
export const MAX_MAX_PEERS = 16;
export const DEFAULT_MAX_PEERS = 2;

export const MAX_PEER_NUM = 65535;
export const MAX_PEER_NAME_CHARS = 64;
export const MAX_ROOM_LIFETIME_JOINS = 128;

/** Maximum encrypted group frame payload carried over the DO relay (256 KiB). */
export const MAX_GROUP_FRAME_BYTES = 256 * 1024;
/** Maximum UTF-8 JSON plaintext envelope size inside a group broadcast frame (248 KiB). */
export const MAX_GROUP_ENVELOPE_BYTES = 248 * 1024;

// Compact binary room relay frame tags (disjoint from 1:1 tags 0x00..0x20).
export const ROOM_TAG_WELCOME = 0x80;
export const ROOM_TAG_PEER_JOINED = 0x81;
export const ROOM_TAG_PEER_LEFT = 0x82;
export const ROOM_TAG_PEER_FRAME = 0x83;
export const ROOM_TAG_GROUP_MSG = 0x84;
export const ROOM_TAG_CLOSED = 0x85;
export const ROOM_TAG_MULTICAST = 0x86;
export const ROOM_TAG_LEAVE = 0x87;
export const ROOM_TAG_DESTROY = 0x88;

export const PEER_ID_RE = /^p[1-9]\d{0,4}$/;

export function isValidMaxPeers(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_MAX_PEERS &&
    value <= MAX_MAX_PEERS
  );
}

export function isValidGroupMaxPeers(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_GROUP_MAX_PEERS &&
    value <= MAX_MAX_PEERS
  );
}

export function isRoomFrameTag(tag: number): boolean {
  return tag >= ROOM_TAG_WELCOME && tag <= ROOM_TAG_DESTROY;
}

export function isValidPeerNum(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_PEER_NUM;
}

export function formatPeerId(peerNum: number): string {
  if (!isValidPeerNum(peerNum)) {
    throw new ProtocolError("INVALID_PEER_ID", `Invalid peer number: ${String(peerNum)}`);
  }
  return `p${peerNum}`;
}

export function parsePeerId(peerId: string): number {
  if (typeof peerId !== "string" || !PEER_ID_RE.test(peerId)) {
    throw new ProtocolError("INVALID_PEER_ID", `Invalid peer ID: ${String(peerId)}`);
  }
  const num = Number(peerId.slice(1));
  if (!isValidPeerNum(num)) {
    throw new ProtocolError("INVALID_PEER_ID", `Peer ID out of range: ${peerId}`);
  }
  return num;
}

export function isValidPeerId(peerId: unknown): peerId is string {
  if (typeof peerId !== "string" || !PEER_ID_RE.test(peerId)) {
    return false;
  }
  const num = Number(peerId.slice(1));
  return isValidPeerNum(num);
}

export function comparePeerIds(a: string, b: string): number {
  return parsePeerId(a) - parsePeerId(b);
}

export function normalizePeerName(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new ProtocolError("INVALID_ENVELOPE", "Peer name must be a string");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.length > MAX_PEER_NAME_CHARS) {
    throw new ProtocolError(
      "INVALID_ENVELOPE",
      `Peer name exceeds ${MAX_PEER_NAME_CHARS} characters`,
    );
  }
  if (trimmed.includes("\0")) {
    throw new ProtocolError("INVALID_ENVELOPE", "Peer name must not contain NUL characters");
  }
  return trimmed;
}

function readU16Be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function writeU16Be(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 8) & 0xff;
  bytes[offset + 1] = value & 0xff;
}

export interface RoomWelcomeMessage {
  readonly myPeerNum: number;
  readonly myPeerId: string;
  readonly maxPeers: number;
  readonly ownerPeerNum: number;
  readonly ownerPeerId: string;
  readonly peerNums: readonly number[];
  readonly peerIds: readonly string[];
}

export function encodeRoomWelcome(params: {
  myPeerNum: number;
  maxPeers: number;
  ownerPeerNum: number;
  peerNums: readonly number[];
}): Uint8Array {
  if (!isValidPeerNum(params.myPeerNum) || !isValidPeerNum(params.ownerPeerNum)) {
    throw new ProtocolError("INVALID_PEER_ID", "Invalid peer number in ROOM_WELCOME");
  }
  if (!isValidGroupMaxPeers(params.maxPeers)) {
    throw new ProtocolError("INVALID_FRAME", "Invalid maxPeers in ROOM_WELCOME");
  }
  if (params.peerNums.length > params.maxPeers - 1) {
    throw new ProtocolError("INVALID_FRAME", "Too many peers in ROOM_WELCOME");
  }
  const out = new Uint8Array(7 + params.peerNums.length * 2);
  out[0] = ROOM_TAG_WELCOME;
  writeU16Be(out, 1, params.myPeerNum);
  out[3] = params.maxPeers;
  writeU16Be(out, 4, params.ownerPeerNum);
  out[6] = params.peerNums.length;
  const seen = new Set<number>([params.myPeerNum]);
  for (let i = 0; i < params.peerNums.length; i++) {
    const peerNum = params.peerNums[i]!;
    if (!isValidPeerNum(peerNum) || seen.has(peerNum)) {
      throw new ProtocolError(
        "INVALID_PEER_ID",
        "Duplicate or invalid existing peer number in ROOM_WELCOME",
      );
    }
    seen.add(peerNum);
    writeU16Be(out, 7 + i * 2, peerNum);
  }
  return out;
}

export function decodeRoomWelcome(frame: Uint8Array): RoomWelcomeMessage {
  if (frame.length < 7 || frame[0] !== ROOM_TAG_WELCOME) {
    throw new ProtocolError("INVALID_FRAME", "Invalid ROOM_WELCOME frame");
  }
  const myPeerNum = readU16Be(frame, 1);
  const maxPeers = frame[3]!;
  const ownerPeerNum = readU16Be(frame, 4);
  const count = frame[6]!;
  if (
    !isValidPeerNum(myPeerNum) ||
    !isValidGroupMaxPeers(maxPeers) ||
    !isValidPeerNum(ownerPeerNum) ||
    count > maxPeers - 1 ||
    frame.length !== 7 + count * 2
  ) {
    throw new ProtocolError("INVALID_FRAME", "Malformed ROOM_WELCOME payload");
  }
  const peerNums: number[] = [];
  const peerIds: string[] = [];
  const seen = new Set<number>([myPeerNum]);
  for (let i = 0; i < count; i++) {
    const pNum = readU16Be(frame, 7 + i * 2);
    if (!isValidPeerNum(pNum) || seen.has(pNum)) {
      throw new ProtocolError("INVALID_FRAME", "Duplicate or invalid peer number in ROOM_WELCOME");
    }
    seen.add(pNum);
    peerNums.push(pNum);
    peerIds.push(formatPeerId(pNum));
  }
  return {
    myPeerNum,
    myPeerId: formatPeerId(myPeerNum),
    maxPeers,
    ownerPeerNum,
    ownerPeerId: formatPeerId(ownerPeerNum),
    peerNums,
    peerIds,
  };
}

export function encodeRoomPeerEvent(
  tag: typeof ROOM_TAG_PEER_JOINED | typeof ROOM_TAG_PEER_LEFT,
  peerNum: number,
): Uint8Array {
  if (!isValidPeerNum(peerNum)) {
    throw new ProtocolError("INVALID_PEER_ID", "Invalid peer number in room event");
  }
  const out = new Uint8Array(3);
  out[0] = tag;
  writeU16Be(out, 1, peerNum);
  return out;
}

export function decodeRoomPeerEvent(frame: Uint8Array): {
  tag: typeof ROOM_TAG_PEER_JOINED | typeof ROOM_TAG_PEER_LEFT;
  peerNum: number;
  peerId: string;
} {
  if (
    frame.length !== 3 ||
    (frame[0] !== ROOM_TAG_PEER_JOINED && frame[0] !== ROOM_TAG_PEER_LEFT)
  ) {
    throw new ProtocolError("INVALID_FRAME", "Invalid room peer event frame");
  }
  const peerNum = readU16Be(frame, 1);
  if (!isValidPeerNum(peerNum)) {
    throw new ProtocolError("INVALID_PEER_ID", "Invalid peer number in room peer event");
  }
  return { tag: frame[0], peerNum, peerId: formatPeerId(peerNum) };
}

/** Encodes `[0x83][peer_num: u16_be][payload]` (client→DO target or DO→client sender). */
export function encodeRoomPeerFrame(peerNum: number, payload: Uint8Array): Uint8Array {
  if (!isValidPeerNum(peerNum)) {
    throw new ProtocolError("INVALID_PEER_ID", "Invalid peer number in ROOM_PEER_FRAME");
  }
  if (payload.byteLength === 0 || payload.byteLength > MAX_GROUP_FRAME_BYTES) {
    throw new ProtocolError("MESSAGE_TOO_LARGE", "Room peer frame payload out of bounds");
  }
  const out = new Uint8Array(3 + payload.byteLength);
  out[0] = ROOM_TAG_PEER_FRAME;
  writeU16Be(out, 1, peerNum);
  out.set(payload, 3);
  return out;
}

export function decodeRoomPeerFrame(frame: Uint8Array): {
  peerNum: number;
  peerId: string;
  payload: Uint8Array;
} {
  if (
    frame.length < 4 ||
    frame.length > 3 + MAX_GROUP_FRAME_BYTES ||
    frame[0] !== ROOM_TAG_PEER_FRAME
  ) {
    throw new ProtocolError("INVALID_FRAME", "Invalid ROOM_PEER_FRAME");
  }
  const peerNum = readU16Be(frame, 1);
  if (!isValidPeerNum(peerNum)) {
    throw new ProtocolError("INVALID_PEER_ID", "Invalid peer number in ROOM_PEER_FRAME");
  }
  return {
    peerNum,
    peerId: formatPeerId(peerNum),
    payload: frame.subarray(3),
  };
}

/** Client → DO: `[0x84][payload]` broadcast to all other peers in room. */
export function encodeRoomBroadcast(payload: Uint8Array): Uint8Array {
  if (payload.byteLength === 0 || payload.byteLength > MAX_GROUP_FRAME_BYTES) {
    throw new ProtocolError("MESSAGE_TOO_LARGE", "Room broadcast payload out of bounds");
  }
  const out = new Uint8Array(1 + payload.byteLength);
  out[0] = ROOM_TAG_GROUP_MSG;
  out.set(payload, 1);
  return out;
}

/** DO → Client: `[0x84][from_peer_num: u16_be][payload]`. */
export function encodeRoomGroupFrom(fromPeerNum: number, payload: Uint8Array): Uint8Array {
  if (!isValidPeerNum(fromPeerNum)) {
    throw new ProtocolError("INVALID_PEER_ID", "Invalid sender peer number");
  }
  if (payload.byteLength === 0 || payload.byteLength > MAX_GROUP_FRAME_BYTES) {
    throw new ProtocolError("MESSAGE_TOO_LARGE", "Room group payload out of bounds");
  }
  const out = new Uint8Array(3 + payload.byteLength);
  out[0] = ROOM_TAG_GROUP_MSG;
  writeU16Be(out, 1, fromPeerNum);
  out.set(payload, 3);
  return out;
}

export function decodeRoomGroupFrom(frame: Uint8Array): {
  fromPeerNum: number;
  fromPeerId: string;
  payload: Uint8Array;
} {
  if (
    frame.length < 4 ||
    frame.length > 3 + MAX_GROUP_FRAME_BYTES ||
    frame[0] !== ROOM_TAG_GROUP_MSG
  ) {
    throw new ProtocolError("INVALID_FRAME", "Invalid ROOM_GROUP_MSG frame");
  }
  const fromPeerNum = readU16Be(frame, 1);
  if (!isValidPeerNum(fromPeerNum)) {
    throw new ProtocolError("INVALID_PEER_ID", "Invalid sender peer number in ROOM_GROUP_MSG");
  }
  return {
    fromPeerNum,
    fromPeerId: formatPeerId(fromPeerNum),
    payload: frame.subarray(3),
  };
}

export interface RoomMulticastOptions {
  readonly maxPeers?: number;
  readonly senderPeerNum?: number;
}

function resolveMulticastLimits(options?: RoomMulticastOptions): {
  maxTargets: number;
  senderPeerNum?: number;
} {
  if (options?.maxPeers !== undefined && !isValidGroupMaxPeers(options.maxPeers)) {
    throw new ProtocolError("INVALID_FRAME", "Invalid maxPeers for ROOM_MULTICAST");
  }
  if (options?.senderPeerNum !== undefined && !isValidPeerNum(options.senderPeerNum)) {
    throw new ProtocolError("INVALID_PEER_ID", "Invalid sender peer number for ROOM_MULTICAST");
  }
  return {
    maxTargets: (options?.maxPeers ?? MAX_MAX_PEERS) - 1,
    ...(options?.senderPeerNum !== undefined ? { senderPeerNum: options.senderPeerNum } : {}),
  };
}

/** Client → DO: `[0x86][count: u8][to_1: u16_be]...[to_count: u16_be][payload]` */
export function encodeRoomMulticast(
  targetPeerNums: readonly number[],
  payload: Uint8Array,
  options?: RoomMulticastOptions,
): Uint8Array {
  const { maxTargets, senderPeerNum } = resolveMulticastLimits(options);
  if (targetPeerNums.length === 0 || targetPeerNums.length > maxTargets) {
    throw new ProtocolError("INVALID_FRAME", "Invalid recipient count for ROOM_MULTICAST");
  }
  if (payload.byteLength === 0 || payload.byteLength > MAX_GROUP_FRAME_BYTES) {
    throw new ProtocolError("MESSAGE_TOO_LARGE", "Room multicast payload out of bounds");
  }
  const headerLen = 2 + targetPeerNums.length * 2;
  const out = new Uint8Array(headerLen + payload.byteLength);
  out[0] = ROOM_TAG_MULTICAST;
  out[1] = targetPeerNums.length;
  const seen = new Set<number>();
  for (let i = 0; i < targetPeerNums.length; i++) {
    const target = targetPeerNums[i]!;
    if (!isValidPeerNum(target) || seen.has(target) || (senderPeerNum !== undefined && target === senderPeerNum)) {
      throw new ProtocolError(
        "INVALID_PEER_ID",
        "Duplicate, self, or invalid target peer number in ROOM_MULTICAST",
      );
    }
    seen.add(target);
    writeU16Be(out, 2 + i * 2, target);
  }
  out.set(payload, headerLen);
  return out;
}

export function decodeRoomMulticast(
  frame: Uint8Array,
  options?: RoomMulticastOptions,
): {
  targetPeerNums: number[];
  payload: Uint8Array;
} {
  const { maxTargets, senderPeerNum } = resolveMulticastLimits(options);
  if (frame.length < 5 || frame[0] !== ROOM_TAG_MULTICAST) {
    throw new ProtocolError("INVALID_FRAME", "Invalid ROOM_MULTICAST frame");
  }
  const count = frame[1]!;
  if (count === 0 || count > maxTargets) {
    throw new ProtocolError("INVALID_FRAME", "Invalid recipient count in ROOM_MULTICAST");
  }
  const headerLen = 2 + count * 2;
  const payloadLen = frame.length - headerLen;
  if (payloadLen <= 0 || payloadLen > MAX_GROUP_FRAME_BYTES) {
    throw new ProtocolError("INVALID_FRAME", "Invalid ROOM_MULTICAST payload length");
  }
  const targetPeerNums: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < count; i++) {
    const pNum = readU16Be(frame, 2 + i * 2);
    if (!isValidPeerNum(pNum) || seen.has(pNum) || (senderPeerNum !== undefined && pNum === senderPeerNum)) {
      throw new ProtocolError(
        "INVALID_PEER_ID",
        "Duplicate, self, or invalid target peer number in ROOM_MULTICAST",
      );
    }
    seen.add(pNum);
    targetPeerNums.push(pNum);
  }
  return {
    targetPeerNums,
    payload: frame.subarray(headerLen),
  };
}
