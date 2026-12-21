import {
  decodeRoomMulticast,
  decodeRoomPeerFrame,
  DEFAULT_MAX_PEERS,
  encodeRoomGroupFrom,
  encodeRoomPeerEvent,
  encodeRoomPeerFrame,
  encodeRoomWelcome,
  isValidMaxPeers,
  MAX_GROUP_FRAME_BYTES,
  MAX_MAX_PEERS,
  MAX_ROOM_LIFETIME_JOINS,
  MIN_MAX_PEERS,
  ROOM_TAG_CLOSED,
  ROOM_TAG_DESTROY,
  ROOM_TAG_GROUP_MSG,
  ROOM_TAG_LEAVE,
  ROOM_TAG_MULTICAST,
  ROOM_TAG_PEER_FRAME,
  ROOM_TAG_PEER_JOINED,
  ROOM_TAG_PEER_LEFT,
} from "@agentchannel/protocol/room-wire";
import { DurableObject } from "cloudflare:workers";
import { recordWsAttach, type WsAttachDetail } from "./telemetry.js";

export interface ChannelRoomEnv {
  ANALYTICS?: AnalyticsEngineDataset;
}

export type ChannelStatus = "uninitialized" | "waiting" | "active" | "closed";

export const DEFAULT_TTL_SECONDS = 1800;
export const MIN_TTL_SECONDS = 60;
export const MAX_TTL_SECONDS = 86400;
export const MAX_SEALED_META_CHARS = 4200;
export const MAX_CREATE_BODY_BYTES = 8 * 1024;
export const MAX_HANDSHAKE_BUFFER_BYTES = 8 * 1024;
export const MAX_RELAY_FRAME_BYTES = 900 * 1024;
export { DEFAULT_MAX_PEERS, MAX_GROUP_FRAME_BYTES, MAX_MAX_PEERS, MIN_MAX_PEERS };

// Anti-amplification guardrails for multi-agent rooms (3..16 peers) on Workers Free tier.
// Each room maintains exactly `max_peers` (<= 16) fixed rate-limit slots whose 10s window usage
// persists across peer departures:
// - Connected peers hold disjoint slots, so one abusive peer cannot starve or disconnect innocent peers.
// - Churning senders inherit the freed slot's remaining window usage, strictly bounding aggregate room
//   egress across all peers and churn to `max_peers * MAX_PEER_EGRESS_*` (<= 4800 frames / 32 MiB)
//   without ever silently dropping frames from an active encrypted stream.
export { MAX_ROOM_LIFETIME_JOINS };
export const ROOM_RATE_WINDOW_MS = 10_000;
export const MAX_PEER_FRAMES_PER_WINDOW = 200;
export const MAX_PEER_INGRESS_BYTES_PER_WINDOW = 2 * 1024 * 1024;
export const MAX_PEER_EGRESS_FRAMES_PER_WINDOW = 300;
export const MAX_PEER_EGRESS_BYTES_PER_WINDOW = 2 * 1024 * 1024;
export const MAX_ROOM_EGRESS_FRAMES_PER_WINDOW = MAX_MAX_PEERS * MAX_PEER_EGRESS_FRAMES_PER_WINDOW;
export const MAX_ROOM_EGRESS_BYTES_PER_WINDOW = MAX_MAX_PEERS * MAX_PEER_EGRESS_BYTES_PER_WINDOW;
const MAX_ROOM_WIRE_FRAME_BYTES = MAX_GROUP_FRAME_BYTES + 64;

export const FRAME_PEER_JOINED = 0x00;

export const WS_CLOSE_BINARY_ONLY = 4003;
export const WS_CLOSE_NOT_FOUND = 4004;
export const WS_CLOSE_TTL_OR_PROTOCOL = 4008;
export const WS_CLOSE_CHANNEL_FULL = 4009;
export const WS_CLOSE_CHANNEL_CLOSED = 4010;
export const WS_CLOSE_RATE_LIMITED = 4029;

const KEY_META = "meta";

interface InitRequestBody {
  ttl_seconds: number;
  sealed_meta?: string;
  max_peers?: number;
}

interface ChannelMetaRecord {
  status: Exclude<ChannelStatus, "uninitialized">;
  expiresAt: number;
  everAttached: [boolean, boolean];
  maxPeers?: number;
  nextPeerNum?: number;
  ownerPeerNum?: number;
  totalJoins?: number;
}

interface SocketAttachment1to1 {
  slot: 0 | 1;
  sm?: string;
  hello?: Uint8Array;
}

interface SocketAttachmentRoom {
  peerNum: number;
  isOwner: boolean;
  rateSlot: number;
  sm?: string;
}

type SocketAttachment = SocketAttachment1to1 | SocketAttachmentRoom;

interface PeerInboundRateBucket {
  resetAt: number;
  frames: number;
  bytes: number;
}

interface SlotEgressRateBucket {
  resetAt: number;
  egressFrames: number;
  egressBytes: number;
}

function isRoomAttachment(att: SocketAttachment | null): att is SocketAttachmentRoom {
  return att !== null && "peerNum" in att && typeof att.peerNum === "number";
}

function isOneToOneAttachment(att: SocketAttachment | null): att is SocketAttachment1to1 {
  return att !== null && "slot" in att && (att.slot === 0 || att.slot === 1);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function safeCloseSocket(ws: WebSocket | null, code: number, reason: string): void {
  if (!ws) {
    return;
  }
  try {
    ws.close(code, reason);
  } catch {
    // Socket may already be closing or closed.
  }
}

export class ChannelRoom extends DurableObject<ChannelRoomEnv> {
  // Pure relay-generated lifecycle metadata (status, expiresAt, slot/peer counters, maxPeers)
  // is stored in KEY_META so hibernation and retired-ID checks survive wakeups.
  // ZERO peer-supplied bytes (messages, handshakes, names, or sealed_meta) are ever written to SQLite:
  // - Chat/handshake frames are forwarded directly between hibernatable WebSockets.
  // - sealedMeta lives strictly in V8 RAM and on connected WebSocket attachments so it survives
  //   hibernation and vanishes on teardown.
  private meta: ChannelMetaRecord | null | undefined = undefined;
  private sealedMeta: string | null = null;
  private readonly peerInboundRates = new Map<number, PeerInboundRateBucket>();
  private readonly slotEgressRates = new Map<number, SlotEgressRateBucket>();

  constructor(ctx: DurableObjectState, env: ChannelRoomEnv) {
    super(ctx, env);
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/init") {
      return this.handleInit(request);
    }
    if (request.method === "GET" && url.pathname === "/status") {
      return this.handleStatus();
    }
    if (request.method === "GET" && url.pathname === "/ws") {
      return this.handleWebSocket(request);
    }
    return jsonResponse({ error: "Not found" }, 404);
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const meta = await this.loadMeta();
    if (!meta || meta.status === "closed") {
      return;
    }
    if (Date.now() >= meta.expiresAt) {
      await this.teardown(WS_CLOSE_TTL_OR_PROTOCOL, "ttl_expired");
      return;
    }

    if ((meta.maxPeers ?? DEFAULT_MAX_PEERS) > 2) {
      await this.handleRoomMessage(ws, meta, message);
      return;
    }

    if (typeof message === "string") {
      await this.teardown(WS_CLOSE_BINARY_ONLY, "binary_frames_only");
      return;
    }

    const bytes = new Uint8Array(message);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_RELAY_FRAME_BYTES) {
      await this.teardown(1009, "frame_too_large");
      return;
    }

    const attachment = ws.deserializeAttachment() as SocketAttachment | null;
    if (!isOneToOneAttachment(attachment)) {
      await this.teardown(1011, "invalid_slot");
      return;
    }

    const otherSlot: 0 | 1 = attachment.slot === 0 ? 1 : 0;
    const peer = this.ctx.getWebSockets(`slot:${otherSlot}`)[0] ?? null;

    if (peer) {
      try {
        peer.send(bytes);
      } catch {
        await this.teardown(1011, "peer_send_failed");
      }
      return;
    }

    // Ephemeral connection-scoped one-shot handshake buffer if Slot 0 sends ClientHello
    // eagerly before Slot 1 attaches (stored on Slot 0's WebSocket attachment so it survives
    // hibernation and vanishes when Slot 0 closes; never written to SQLite).
    if (attachment.slot === 0 && !meta.everAttached[1]) {
      if (attachment.hello !== undefined) {
        await this.teardown(WS_CLOSE_TTL_OR_PROTOCOL, "handshake_buffer_full");
        return;
      }
      if (bytes.byteLength > MAX_HANDSHAKE_BUFFER_BYTES) {
        await this.teardown(1009, "handshake_frame_too_large");
        return;
      }
      ws.serializeAttachment({
        ...attachment,
        hello: new Uint8Array(bytes),
      } satisfies SocketAttachment1to1);
      return;
    }

    await this.teardown(1000, "peer_disconnected");
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const meta = await this.loadMeta();
    if (meta && (meta.maxPeers ?? DEFAULT_MAX_PEERS) > 2) {
      await this.handleRoomPeerDisconnect(ws, meta, code || 1000, reason || "peer_disconnected", true);
      return;
    }
    await this.teardown(1000, "peer_disconnected");
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    const meta = await this.loadMeta();
    if (meta && (meta.maxPeers ?? DEFAULT_MAX_PEERS) > 2) {
      await this.handleRoomPeerDisconnect(ws, meta, 1011, "peer_error", true);
      return;
    }
    await this.teardown(1011, "peer_error");
  }

  override async alarm(): Promise<void> {
    await this.teardown(WS_CLOSE_TTL_OR_PROTOCOL, "ttl_expired");
  }

  private async loadMeta(): Promise<ChannelMetaRecord | null> {
    if (this.meta !== undefined) {
      return this.meta;
    }
    const stored = await this.ctx.storage.get<ChannelMetaRecord>(KEY_META);
    this.meta = stored ?? null;
    return this.meta;
  }

  private getEphemeralSealedMeta(): string | null {
    if (this.sealedMeta) {
      return this.sealedMeta;
    }
    const slot0 = this.ctx.getWebSockets("slot:0")[0];
    if (slot0) {
      const att = slot0.deserializeAttachment() as SocketAttachment | null;
      if (isOneToOneAttachment(att) && typeof att.sm === "string" && att.sm.length > 0) {
        return att.sm;
      }
    }
    for (const ws of this.ctx.getWebSockets("room")) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (isRoomAttachment(att) && typeof att.sm === "string" && att.sm.length > 0) {
        return att.sm;
      }
    }
    return null;
  }

  private getActiveRoomPeers(): Array<{
    ws: WebSocket;
    peerNum: number;
    isOwner: boolean;
    rateSlot: number;
  }> {
    const peers: Array<{ ws: WebSocket; peerNum: number; isOwner: boolean; rateSlot: number }> = [];
    const seen = new Set<number>();
    for (const ws of this.ctx.getWebSockets("room")) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (!isRoomAttachment(att) || seen.has(att.peerNum)) {
        continue;
      }
      seen.add(att.peerNum);
      peers.push({
        ws,
        peerNum: att.peerNum,
        isOwner: att.isOwner,
        rateSlot: att.rateSlot ?? (att.peerNum - 1) % MAX_MAX_PEERS,
      });
    }
    peers.sort((a, b) => a.peerNum - b.peerNum);
    return peers;
  }

  private pickFreeRateSlot(
    activePeers: ReadonlyArray<{ rateSlot: number }>,
    maxPeers: number,
    now = Date.now(),
  ): number {
    const used = new Set<number>(activePeers.map((p) => p.rateSlot));
    let bestSlot = 0;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let slot = 0; slot < maxPeers; slot++) {
      if (used.has(slot)) {
        continue;
      }
      const bucket = this.slotEgressRates.get(slot);
      if (!bucket || now >= bucket.resetAt) {
        return slot;
      }
      const score = bucket.egressBytes + bucket.egressFrames * 1024;
      if (score < bestScore) {
        bestScore = score;
        bestSlot = slot;
      }
    }
    return bestSlot;
  }

  private getActiveRoomPeer(peerNum: number): WebSocket | null {
    for (const ws of this.ctx.getWebSockets(`peer:${peerNum}`)) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (isRoomAttachment(att) && att.peerNum === peerNum) {
        return ws;
      }
    }
    return null;
  }

  private checkAndChargeRoomRates(
    peerNum: number,
    rateSlot: number,
    inboundBytes: number,
    egressFrames: number,
    egressBytes: number,
    now = Date.now(),
  ): boolean {
    let inboundBucket = this.peerInboundRates.get(peerNum);
    if (!inboundBucket || now >= inboundBucket.resetAt) {
      inboundBucket = { resetAt: now + ROOM_RATE_WINDOW_MS, frames: 0, bytes: 0 };
      this.peerInboundRates.set(peerNum, inboundBucket);
    }
    if (
      inboundBucket.frames + 1 > MAX_PEER_FRAMES_PER_WINDOW ||
      inboundBucket.bytes + inboundBytes > MAX_PEER_INGRESS_BYTES_PER_WINDOW
    ) {
      return false;
    }

    let slotBucket = this.slotEgressRates.get(rateSlot);
    if (!slotBucket || now >= slotBucket.resetAt) {
      slotBucket = {
        resetAt: now + ROOM_RATE_WINDOW_MS,
        egressFrames: 0,
        egressBytes: 0,
      };
      this.slotEgressRates.set(rateSlot, slotBucket);
    }
    if (
      slotBucket.egressFrames + egressFrames > MAX_PEER_EGRESS_FRAMES_PER_WINDOW ||
      slotBucket.egressBytes + egressBytes > MAX_PEER_EGRESS_BYTES_PER_WINDOW
    ) {
      return false;
    }

    inboundBucket.frames += 1;
    inboundBucket.bytes += inboundBytes;
    slotBucket.egressFrames += egressFrames;
    slotBucket.egressBytes += egressBytes;
    return true;
  }

  private async handleRoomMessage(
    ws: WebSocket,
    meta: ChannelMetaRecord,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (!isRoomAttachment(att)) {
      safeCloseSocket(ws, 1011, "invalid_peer");
      return;
    }

    if (typeof message === "string") {
      await this.handleRoomPeerDisconnect(ws, meta, WS_CLOSE_BINARY_ONLY, "binary_frames_only", true);
      return;
    }

    const bytes = new Uint8Array(message);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_ROOM_WIRE_FRAME_BYTES) {
      await this.handleRoomPeerDisconnect(ws, meta, 1009, "frame_too_large", true);
      return;
    }

    const tag = bytes[0]!;

    if (tag === ROOM_TAG_LEAVE) {
      if (bytes.byteLength !== 1) {
        await this.handleRoomPeerDisconnect(ws, meta, WS_CLOSE_TTL_OR_PROTOCOL, "invalid_leave_frame", true);
        return;
      }
      await this.handleRoomPeerDisconnect(ws, meta, 1000, "peer_left", true);
      return;
    }

    if (tag === ROOM_TAG_DESTROY) {
      if (bytes.byteLength !== 1) {
        await this.handleRoomPeerDisconnect(ws, meta, WS_CLOSE_TTL_OR_PROTOCOL, "invalid_destroy_frame", true);
        return;
      }
      if (!att.isOwner || att.peerNum !== meta.ownerPeerNum) {
        await this.handleRoomPeerDisconnect(ws, meta, WS_CLOSE_TTL_OR_PROTOCOL, "owner_only", true);
        return;
      }
      const closedNotice = new Uint8Array([ROOM_TAG_CLOSED]);
      for (const peer of this.getActiveRoomPeers()) {
        if (peer.peerNum !== att.peerNum) {
          try {
            peer.ws.send(closedNotice);
          } catch {
            // Best-effort room closed notice before teardown.
          }
        }
      }
      await this.teardown(WS_CLOSE_CHANNEL_CLOSED, "closed_by_owner", ws);
      return;
    }

    if (tag === ROOM_TAG_PEER_FRAME) {
      let decoded: ReturnType<typeof decodeRoomPeerFrame>;
      try {
        decoded = decodeRoomPeerFrame(bytes);
      } catch {
        await this.handleRoomPeerDisconnect(ws, meta, 1009, "invalid_peer_frame", true);
        return;
      }
      const targetWs =
        decoded.peerNum === att.peerNum ? null : this.getActiveRoomPeer(decoded.peerNum);
      const outFrame = targetWs ? encodeRoomPeerFrame(att.peerNum, decoded.payload) : null;
      if (
        !this.checkAndChargeRoomRates(
          att.peerNum,
          att.rateSlot,
          bytes.byteLength,
          outFrame ? 1 : 0,
          outFrame ? outFrame.byteLength : 0,
        )
      ) {
        await this.handleRoomPeerDisconnect(ws, meta, WS_CLOSE_RATE_LIMITED, "rate_limit_exceeded", true);
        return;
      }
      if (targetWs && outFrame) {
        try {
          targetWs.send(outFrame);
        } catch {
          // Target may have closed concurrently; do not tear down sender.
        }
      }
      return;
    }

    if (tag === ROOM_TAG_GROUP_MSG) {
      const payload = bytes.subarray(1);
      if (payload.byteLength === 0 || payload.byteLength > MAX_GROUP_FRAME_BYTES) {
        await this.handleRoomPeerDisconnect(ws, meta, 1009, "frame_too_large", true);
        return;
      }
      const recipients = this.getActiveRoomPeers().filter((p) => p.peerNum !== att.peerNum);
      const outFrame = encodeRoomGroupFrom(att.peerNum, payload);
      if (
        !this.checkAndChargeRoomRates(
          att.peerNum,
          att.rateSlot,
          bytes.byteLength,
          recipients.length,
          outFrame.byteLength * recipients.length,
        )
      ) {
        await this.handleRoomPeerDisconnect(ws, meta, WS_CLOSE_RATE_LIMITED, "rate_limit_exceeded", true);
        return;
      }
      for (const peer of recipients) {
        try {
          peer.ws.send(outFrame);
        } catch {
          // Ignore individual dead peer send failure; its close handler will clean it up.
        }
      }
      return;
    }

    if (tag === ROOM_TAG_MULTICAST) {
      let decoded: ReturnType<typeof decodeRoomMulticast>;
      try {
        decoded = decodeRoomMulticast(bytes, {
          maxPeers: meta.maxPeers ?? MAX_MAX_PEERS,
          senderPeerNum: att.peerNum,
        });
      } catch {
        await this.handleRoomPeerDisconnect(ws, meta, 1009, "invalid_multicast_frame", true);
        return;
      }
      const targets: WebSocket[] = [];
      for (const targetNum of decoded.targetPeerNums) {
        if (targetNum === att.peerNum) continue;
        const targetWs = this.getActiveRoomPeer(targetNum);
        if (targetWs) {
          targets.push(targetWs);
        }
      }
      const outFrame = encodeRoomGroupFrom(att.peerNum, decoded.payload);
      if (
        !this.checkAndChargeRoomRates(
          att.peerNum,
          att.rateSlot,
          bytes.byteLength,
          targets.length,
          outFrame.byteLength * targets.length,
        )
      ) {
        await this.handleRoomPeerDisconnect(ws, meta, WS_CLOSE_RATE_LIMITED, "rate_limit_exceeded", true);
        return;
      }
      for (const targetWs of targets) {
        try {
          targetWs.send(outFrame);
        } catch {
          // Ignore individual dead peer send failure.
        }
      }
      return;
    }

    await this.handleRoomPeerDisconnect(ws, meta, WS_CLOSE_TTL_OR_PROTOCOL, "invalid_room_frame", true);
  }

  private async handleRoomPeerDisconnect(
    ws: WebSocket,
    meta: ChannelMetaRecord,
    code: number,
    reason: string,
    closeSocket: boolean,
  ): Promise<void> {
    if (meta.status === "closed") {
      if (closeSocket) {
        safeCloseSocket(ws, code, reason);
      }
      return;
    }
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (!isRoomAttachment(att)) {
      if (closeSocket) {
        safeCloseSocket(ws, code, reason);
      }
      return;
    }
    const leavingPeerNum = att.peerNum;
    const carriedSm = att.sm ?? this.sealedMeta;
    try {
      ws.serializeAttachment(null);
    } catch {
      // Best-effort clear before close.
    }
    if (closeSocket) {
      safeCloseSocket(ws, code, reason);
    }
    this.peerInboundRates.delete(leavingPeerNum);
    // Retain `this.slotEgressRates.get(att.rateSlot)` until its 10s window resets so churning
    // senders cannot farm fresh egress quotas past the fixed `max_peers` slot ceiling.

    const remaining = this.getActiveRoomPeers().filter((p) => p.peerNum !== leavingPeerNum);
    if (remaining.length === 0) {
      await this.teardown(1000, "room_empty");
      return;
    }

    // Keep ephemeral sealedMeta alive across hibernation on one remaining connected peer's attachment.
    if (carriedSm) {
      const holder = remaining[0]!;
      const holderAtt = holder.ws.deserializeAttachment() as SocketAttachmentRoom | null;
      if (holderAtt && !holderAtt.sm) {
        try {
          holder.ws.serializeAttachment({ ...holderAtt, sm: carriedSm } satisfies SocketAttachmentRoom);
        } catch {
          // Best-effort carry-over
        }
      }
    }

    const leftFrame = encodeRoomPeerEvent(ROOM_TAG_PEER_LEFT, leavingPeerNum);
    for (const peer of remaining) {
      try {
        peer.ws.send(leftFrame);
      } catch {
        // Ignore dead socket during fan-out
      }
    }

    const nextStatus: "waiting" | "active" = remaining.length >= 2 ? "active" : "waiting";
    if (meta.status !== nextStatus) {
      await this.saveMeta({
        ...meta,
        status: nextStatus,
      });
    }
  }

  private async saveMeta(record: ChannelMetaRecord): Promise<void> {
    this.meta = record;
    await this.ctx.storage.put(KEY_META, record);
  }

  private async checkExpiry(): Promise<ChannelMetaRecord | null> {
    const meta = await this.loadMeta();
    if (
      meta &&
      (meta.status === "waiting" || meta.status === "active") &&
      Date.now() >= meta.expiresAt
    ) {
      await this.teardown(WS_CLOSE_TTL_OR_PROTOCOL, "ttl_expired");
      return this.meta ?? null;
    }
    return meta;
  }

  private async handleInit(request: Request): Promise<Response> {
    const existing = await this.checkExpiry();
    if (existing !== null) {
      return jsonResponse({ error: "Channel ID already used" }, 409);
    }

    let body: InitRequestBody;
    try {
      body = (await request.json()) as InitRequestBody;
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }

    const ttlSeconds = body.ttl_seconds;
    if (
      typeof ttlSeconds !== "number" ||
      !Number.isFinite(ttlSeconds) ||
      ttlSeconds < MIN_TTL_SECONDS ||
      ttlSeconds > MAX_TTL_SECONDS
    ) {
      return jsonResponse(
        { error: `ttl_seconds must be between ${MIN_TTL_SECONDS} and ${MAX_TTL_SECONDS}` },
        400,
      );
    }

    const maxPeers = body.max_peers === undefined ? DEFAULT_MAX_PEERS : body.max_peers;
    if (!isValidMaxPeers(maxPeers)) {
      return jsonResponse(
        { error: `max_peers must be an integer between ${MIN_MAX_PEERS} and ${MAX_MAX_PEERS}` },
        400,
      );
    }

    let sealedMeta: string | null = null;
    if (body.sealed_meta !== undefined) {
      if (
        typeof body.sealed_meta !== "string" ||
        body.sealed_meta.length === 0 ||
        body.sealed_meta.length > MAX_SEALED_META_CHARS ||
        !/^[A-Za-z0-9_-]+$/.test(body.sealed_meta)
      ) {
        return jsonResponse({ error: "Invalid sealed_meta format" }, 400);
      }
      sealedMeta = body.sealed_meta;
    }

    const expiresAt = Date.now() + Math.floor(ttlSeconds * 1000);
    const record: ChannelMetaRecord =
      maxPeers > 2
        ? {
            status: "waiting",
            expiresAt,
            everAttached: [false, false],
            maxPeers,
            nextPeerNum: 1,
            totalJoins: 0,
          }
        : {
            status: "waiting",
            expiresAt,
            everAttached: [false, false],
          };

    // Only relay-generated lifecycle metadata touches DO storage (zero peer bytes).
    await this.saveMeta(record);
    this.sealedMeta = sealedMeta;
    await this.ctx.storage.setAlarm(expiresAt);

    return jsonResponse(
      {
        status: record.status,
        expires_at: new Date(expiresAt).toISOString(),
        max_peers: maxPeers,
      },
      201,
    );
  }

  private async handleStatus(): Promise<Response> {
    const meta = await this.checkExpiry();
    if (!meta) {
      return jsonResponse({ status: "closed", error: "Channel not found or expired" }, 404);
    }
    const maxPeers = meta.maxPeers ?? DEFAULT_MAX_PEERS;
    if (meta.status === "closed") {
      return jsonResponse({
        status: "closed",
        expires_at: new Date(meta.expiresAt).toISOString(),
        max_peers: maxPeers,
        peer_count: 0,
      });
    }
    const peerCount =
      maxPeers > 2
        ? this.getActiveRoomPeers().length
        : (this.ctx.getWebSockets("slot:0").length > 0 ? 1 : 0) +
          (this.ctx.getWebSockets("slot:1").length > 0 ? 1 : 0);
    const sealedMeta = this.getEphemeralSealedMeta();
    return jsonResponse({
      status: meta.status,
      expires_at: new Date(meta.expiresAt).toISOString(),
      max_peers: maxPeers,
      peer_count: peerCount,
      ...(sealedMeta ? { sealed_meta: sealedMeta } : {}),
    });
  }

  private async handleWebSocket(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return jsonResponse({ error: "Expected Upgrade: websocket" }, 426);
    }

    const meta = await this.checkExpiry();
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    if (!meta) {
      server.accept();
      safeCloseSocket(server, WS_CLOSE_NOT_FOUND, "channel_not_found");
      return new Response(null, { status: 101, webSocket: client });
    }

    if (meta.status === "closed") {
      server.accept();
      safeCloseSocket(server, WS_CLOSE_CHANNEL_CLOSED, "channel_closed");
      return new Response(null, { status: 101, webSocket: client });
    }

    const maxPeers = meta.maxPeers ?? DEFAULT_MAX_PEERS;
    if (maxPeers > 2) {
      return this.handleRoomWebSocket(request, meta, maxPeers, client, server);
    }

    let slot: 0 | 1;
    if (!meta.everAttached[0]) {
      slot = 0;
      await this.saveMeta({
        ...meta,
        everAttached: [true, meta.everAttached[1]],
      });
    } else if (!meta.everAttached[1]) {
      slot = 1;
      await this.saveMeta({
        ...meta,
        status: "active",
        everAttached: [meta.everAttached[0], true],
      });
    } else {
      server.accept();
      safeCloseSocket(server, WS_CLOSE_CHANNEL_FULL, "channel_full");
      return new Response(null, { status: 101, webSocket: client });
    }

    this.ctx.acceptWebSocket(server, [`slot:${slot}`]);
    const attachment: SocketAttachment1to1 =
      slot === 0 && this.sealedMeta ? { slot, sm: this.sealedMeta } : { slot };
    server.serializeAttachment(attachment);

    if (slot === 1) {
      const slot0 = this.ctx.getWebSockets("slot:0")[0];
      const slot0Att = slot0 ? (slot0.deserializeAttachment() as SocketAttachment | null) : null;
      const bufferedHello = isOneToOneAttachment(slot0Att) ? slot0Att.hello : undefined;

      if (bufferedHello !== undefined) {
        const helloCopy = new Uint8Array(bufferedHello);
        // Immediately clear buffered hello from Slot 0's attachment
        slot0!.serializeAttachment({
          slot: 0,
          ...(isOneToOneAttachment(slot0Att) && slot0Att.sm ? { sm: slot0Att.sm } : {}),
        } satisfies SocketAttachment1to1);
        try {
          server.send(helloCopy);
        } catch {
          helloCopy.fill(0);
          await this.teardown(1011, "forward_failed");
          return new Response(null, { status: 101, webSocket: client });
        }
        helloCopy.fill(0);
      } else if (slot0) {
        // Notify Slot 0 that Slot 1 is attached so initiator can send ClientHello now
        // (supports hibernation while waiting with zero handshake bytes stored on Cloudflare).
        try {
          slot0.send(new Uint8Array([FRAME_PEER_JOINED]));
        } catch {
          await this.teardown(1011, "notify_failed");
          return new Response(null, { status: 101, webSocket: client });
        }
      }
    }

    const activePeerCount =
      (this.ctx.getWebSockets("slot:0").length > 0 ? 1 : 0) +
      (this.ctx.getWebSockets("slot:1").length > 0 ? 1 : 0);
    recordWsAttach(
      this.env?.ANALYTICS,
      request,
      slot === 0 ? "1to1_peer1" : "1to1_peer2",
      activePeerCount,
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleRoomWebSocket(
    request: Request,
    meta: ChannelMetaRecord,
    maxPeers: number,
    client: WebSocket,
    server: WebSocket,
  ): Promise<Response> {
    const activePeers = this.getActiveRoomPeers();
    const totalJoins = meta.totalJoins ?? 0;

    if (activePeers.length >= maxPeers || totalJoins >= MAX_ROOM_LIFETIME_JOINS) {
      server.accept();
      safeCloseSocket(server, WS_CLOSE_CHANNEL_FULL, "channel_full");
      return new Response(null, { status: 101, webSocket: client });
    }

    const peerNum = meta.nextPeerNum ?? 1;
    const isOwner = meta.ownerPeerNum === undefined;
    const ownerPeerNum = meta.ownerPeerNum ?? peerNum;
    const nextStatus: "waiting" | "active" = activePeers.length + 1 >= 2 ? "active" : "waiting";

    await this.saveMeta({
      ...meta,
      status: nextStatus,
      nextPeerNum: peerNum + 1,
      ownerPeerNum,
      totalJoins: totalJoins + 1,
    });

    const rateSlot = this.pickFreeRateSlot(activePeers, maxPeers);
    const tags = ["room", `peer:${peerNum}`, ...(isOwner ? ["owner"] : [])];
    this.ctx.acceptWebSocket(server, tags);
    const ephemeralSm = this.getEphemeralSealedMeta();
    const attachment: SocketAttachmentRoom = {
      peerNum,
      isOwner,
      rateSlot,
      ...(isOwner && ephemeralSm ? { sm: ephemeralSm } : {}),
    };
    server.serializeAttachment(attachment);

    const welcomeFrame = encodeRoomWelcome({
      myPeerNum: peerNum,
      maxPeers,
      ownerPeerNum,
      peerNums: activePeers.map((p) => p.peerNum),
    });
    try {
      server.send(welcomeFrame);
    } catch {
      await this.handleRoomPeerDisconnect(server, this.meta ?? meta, 1011, "welcome_failed", true);
      return new Response(null, { status: 101, webSocket: client });
    }

    const joinedFrame = encodeRoomPeerEvent(ROOM_TAG_PEER_JOINED, peerNum);
    for (const existing of activePeers) {
      try {
        existing.ws.send(joinedFrame);
      } catch {
        // Ignore dead peer; its close handler will clean it up.
      }
    }

    const activePeerCount = activePeers.length + 1;
    const detail: WsAttachDetail =
      activePeerCount === 1
        ? "room_peer1"
        : activePeerCount === 2
          ? "room_peer2"
          : "room_peer3plus";
    recordWsAttach(this.env?.ANALYTICS, request, detail, activePeerCount);

    return new Response(null, { status: 101, webSocket: client });
  }

  private async teardown(code: number, reason: string, initiatorWs?: WebSocket): Promise<void> {
    const meta = await this.loadMeta();

    this.sealedMeta = null;
    this.peerInboundRates.clear();
    this.slotEgressRates.clear();

    if (meta && meta.status !== "closed") {
      // Retain ONLY the minimal retired-ID status marker so a closed or expired channel ID
      // can never be re-initialized. Zero peer-supplied data exists in storage.
      await this.saveMeta({
        ...meta,
        status: "closed",
      });
    }

    try {
      await this.ctx.storage.deleteAlarm();
    } catch {
      // Ignore if no alarm was scheduled.
    }

    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      if (initiatorWs && ws === initiatorWs) {
        continue;
      }
      try {
        ws.serializeAttachment(null);
      } catch {
        // Best-effort clear before close
      }
      safeCloseSocket(ws, code, reason);
    }
    if (initiatorWs) {
      try {
        initiatorWs.serializeAttachment(null);
      } catch {
        // Best-effort clear before close
      }
      safeCloseSocket(initiatorWs, code, reason);
    }
  }
}
