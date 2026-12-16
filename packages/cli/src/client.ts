import {
  type ChannelEnvelope,
  ChannelSession,
  DEFAULT_MAX_PEERS,
  deriveRelayEndpoints,
  formatInviteUrl,
  generatePsk,
  InitiatorHandshake,
  isRoomFrameTag,
  isValidChannelId,
  isValidIsoTimestamp,
  isValidMaxPeers,
  isValidMessageId,
  MAX_MAX_PEERS,
  MAX_MESSAGE_BYTES,
  MAX_SEALED_META_CHARS,
  MIN_MAX_PEERS,
  normalizePeerName,
  normalizeRelayOrigin,
  ARTIFACT_CAP_ACK_ID,
  type ArtifactEnvelope,
  isArtifactEnvelope,
  P2P_CAP_ACK_ID,
  parseInviteUrl,
  ProtocolError,
  ResponderHandshake,
  sealMeta,
  unsealMeta,
  utf8Encode,
  zeroBytes,
} from "@agentchannel/protocol";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { z } from "zod";
import { type ChannelMode, resolveChannelMode, type TransportKind } from "./config.js";
import { scanSecrets } from "./dlp.js";
import { sanitizeInboundText } from "./hygiene.js";
import { resolveP2pBinary } from "./p2p-binary.js";
import { DEFAULT_P2P_TIMEOUT_MS, P2pHelperProcess } from "./p2p-transport.js";
import { GroupRoomPeer } from "./room-client.js";

export type PeerState = "waiting" | "connected" | "closed";

export const MAX_PRE_JOIN_QUEUE = 32;
export const MAX_UNREAD_MESSAGES = 256;
export const MAX_UNREAD_BYTES = 4 * 1024 * 1024;
export const MAX_RECV_BATCH = 64;
export const MAX_WS_PAYLOAD_BYTES = 1_048_576;
// Bounded cutover buffer sized to hold a full 4 MiB plaintext unread queue even under
// worst-case 6x JSON escaping (~25.2 MiB encrypted) while WS drains through last_ws_seq.
export const MAX_P2P_CUTOVER_BUFFER_BYTES = 32 * 1024 * 1024;
export const MAX_RELAY_JSON_BYTES = 16 * 1024;
export const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
export const DEFAULT_PEER_JOIN_GRACE_MS = 3_000;

const MAX_RELAY_ERROR_BYTES = 1024;

const CreateChannelResponseSchema = z.object({
  channel_id: z.string().refine(isValidChannelId, "Invalid channel_id from relay"),
  expires_at: z.string().refine(isValidIsoTimestamp, "Invalid expires_at from relay"),
  max_peers: z.number().int().min(MIN_MAX_PEERS).max(MAX_MAX_PEERS).optional(),
});

const ChannelStatusResponseSchema = z.object({
  status: z.enum(["waiting", "active", "closed"]),
  expires_at: z
    .string()
    .refine(isValidIsoTimestamp, "Invalid expires_at from relay")
    .optional(),
  max_peers: z.number().int().min(MIN_MAX_PEERS).max(MAX_MAX_PEERS).optional(),
  peer_count: z.number().int().min(0).max(MAX_MAX_PEERS).optional(),
  sealed_meta: z
    .string()
    .min(1)
    .max(MAX_SEALED_META_CHARS)
    .regex(/^[A-Za-z0-9_-]+$/, "Invalid sealed_meta encoding from relay")
    .optional(),
});

export interface PeerInfo {
  readonly peer_id: string;
  readonly name?: string;
  readonly transport?: "p2p" | "relay";
}

export interface RoomRosterEvent {
  readonly type: "peer_joined" | "peer_left";
  readonly peer_id: string;
  readonly name?: string;
  readonly at: string;
}

export interface ReceivedMessage {
  readonly id: string;
  readonly text: string;
  readonly sent_at: string;
  readonly from?: PeerInfo;
  readonly to?: PeerInfo;
  /** Local-only flag on outgoing events indicating the message was redacted before encryption. */
  readonly redacted?: boolean;
  /** Local-only flag on outgoing events: the human replaced the text, or overrode a DLP finding. */
  readonly mark?: OutboundMark;
}

export type OutboundMark = "edited" | "override";

/** Local-only metadata carried onto the local "outgoing" event (never serialized on wire). */
export interface OutboundFlags {
  readonly redacted?: boolean;
  readonly mark?: OutboundMark;
}

export interface SendOptions extends OutboundFlags {
  readonly to?: string;
  readonly ackTimeoutMs?: number;
  /**
   * Peer ids a human approved for this room broadcast. The send throws `AudienceChangedError`
   * instead of encrypting when it would reach nobody or anyone outside this list.
   */
  readonly audience?: readonly string[];
}

/** A reviewed room broadcast would have reached someone the human did not approve. */
export class AudienceChangedError extends Error {
  constructor() {
    super("The room's audience changed since the message was approved");
    this.name = "AudienceChangedError";
  }
}

/** Offers kept for a runtime that has not attached its file-transfer listener yet. */
const MAX_EARLY_ARTIFACT_OFFERS = 4;

export function pickOutboundFlags(flags: OutboundFlags | undefined): OutboundFlags {
  return {
    ...(flags?.redacted === true ? { redacted: true } : {}),
    ...(flags?.mark !== undefined ? { mark: flags.mark } : {}),
  };
}

/** An authenticated pairwise artifact envelope and the peer it arrived from. */
export interface ArtifactEvent {
  readonly from: PeerInfo;
  readonly envelope: ArtifactEnvelope;
}

export interface SendResult {
  readonly message_id: string;
  readonly delivered: boolean;
  readonly status: "sent" | "queued_until_peer_joins";
  readonly queued_count?: number;
  readonly transport: TransportKind;
  readonly to?: PeerInfo;
  readonly recipient_count?: number;
}

export interface RecvOptions {
  readonly returnOnPeerJoin?: boolean;
}

export interface RecvResult {
  readonly status: PeerState;
  readonly event?: "peer_joined" | "peer_left";
  readonly events?: RoomRosterEvent[];
  readonly peer_joined: boolean;
  readonly peer_connected: boolean;
  readonly mode: ChannelMode;
  readonly transport: TransportKind;
  readonly max_peers?: number;
  readonly peer_id?: string;
  readonly peers?: PeerInfo[];
  readonly fingerprint?: string;
  readonly fingerprint_hex?: string;
  readonly messages: ReceivedMessage[];
  readonly closed_reason?: string;
  readonly timed_out: boolean;
}

export interface OpenChannelOptions {
  relayUrl: string;
  purpose?: string;
  initialMessage?: string;
  initialMessageRedacted?: boolean;
  initialMessageMark?: OutboundMark;
  /** Advertise that this endpoint can receive files (an inbox and human approval exist). */
  artifactReceive?: boolean;
  ttlMinutes?: number;
  maxPeers?: number;
  name?: string;
  timeoutMs?: number;
  mode?: ChannelMode;
  /** Explicit test-only binary override (`null` forces missing-binary fallback). */
  p2pBinaryPath?: string | null;
  p2pTimeoutMs?: number;
  p2pStun?: boolean;
}

export interface JoinChannelOptions {
  url: string;
  name?: string;
  /**
   * Optional participant limit (`2..16`) approved during a prior channel preview.
   * Rejects any mismatch from `GET /api/channels/<id>` before opening a WebSocket.
   */
  expectedMaxPeers?: number;
  /** Advertise that this endpoint can receive files (an inbox and human approval exist). */
  artifactReceive?: boolean;
  handshakeTimeoutMs?: number;
  timeoutMs?: number;
  mode?: ChannelMode;
  /** Explicit test-only binary override (`null` forces missing-binary fallback). */
  p2pBinaryPath?: string | null;
  p2pTimeoutMs?: number;
  p2pStun?: boolean;
}

interface BufferedInboundMessage {
  readonly message: ReceivedMessage;
  readonly bytes: number;
}

function validateMessageText(text: string): void {
  if (utf8Encode(text).length > MAX_MESSAGE_BYTES) {
    throw new ProtocolError(
      "MESSAGE_TOO_LARGE",
      `Message exceeds maximum size of ${MAX_MESSAGE_BYTES} bytes`,
    );
  }
}

function toUint8Array(data: WebSocket.RawData): Uint8Array {
  if (Buffer.isBuffer(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  const buf = Buffer.concat(data);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function safeTerminateSocket(ws: WebSocket): void {
  // Keep an error listener attached through terminate() so ws@8.x cannot emit an
  // unhandled asynchronous EventEmitter error and crash the host process.
  ws.on("error", () => {});
  try {
    ws.terminate();
  } catch {
    // Ignore terminate errors
  }
}

export interface OpenedSocket {
  readonly earlyMessages: Array<{ data: WebSocket.RawData; isBinary: boolean }>;
  readonly detachEarly: () => void;
}

function waitForSocketOpen(
  ws: WebSocket,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
): Promise<OpenedSocket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const earlyMessages: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];
    const onEarlyMessage = (data: WebSocket.RawData, isBinary: boolean) => {
      earlyMessages.push({ data, isBinary });
    };
    const detachEarly = () => {
      ws.off("message", onEarlyMessage);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      detachEarly();
      safeTerminateSocket(ws);
      reject(new Error("Timed out connecting to relay WebSocket"));
    }, timeoutMs);
    timer.unref();

    const onOpen = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ earlyMessages, detachEarly });
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      detachEarly();
      safeTerminateSocket(ws);
      reject(err);
    };
    const onClose = (code: number) => {
      if (settled) return;
      settled = true;
      cleanup();
      detachEarly();
      safeTerminateSocket(ws);
      reject(new Error(`Relay closed connection before open (code ${code})`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("open", onOpen);
      ws.off("error", onError);
      ws.off("close", onClose);
    };

    ws.on("message", onEarlyMessage);
    ws.once("open", onOpen);
    ws.once("error", onError);
    ws.once("close", onClose);
  });
}

async function readResponseTextBounded(res: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Relay response exceeded ${maxBytes} byte limit`);
    }
  }

  if (!res.body) {
    return "";
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Relay response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(combined);
}

async function fetchBoundedResponse(
  url: string,
  init: RequestInit,
  options: { timeoutMs: number; maxBytes: number; maxErrorBytes?: number },
): Promise<{ status: number; ok: boolean; text: string }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);
  timer.unref();

  try {
    const res = await fetch(url, {
      ...init,
      redirect: "error",
      signal: controller.signal,
    });
    const limit = res.ok ? options.maxBytes : (options.maxErrorBytes ?? MAX_RELAY_ERROR_BYTES);
    let text = "";
    try {
      text = await readResponseTextBounded(res, limit);
    } catch (err) {
      if (res.ok) {
        throw err;
      }
      // For error responses, truncate cleanly rather than masking the HTTP status code.
      text = "(error body omitted or exceeded size limit)";
    }
    return { status: res.status, ok: res.ok, text };
  } catch (err) {
    if (timedOut) {
      throw new Error(`Timed out waiting for relay HTTP response (${options.timeoutMs}ms)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export class ChannelPeer extends EventEmitter {
  readonly channelId: string;
  readonly role: "initiator" | "responder";
  readonly maxPeers: number;
  readonly name?: string;
  readonly mode: ChannelMode;
  readonly publicUrl: string;
  readonly expiresAt: string;
  readonly purpose?: string;

  private readonly group: GroupRoomPeer | null;
  private inviteUrl: string | null;
  private ws: WebSocket;
  private psk: Uint8Array | null;
  private initiatorHs: InitiatorHandshake | null = null;
  private pendingClientHello: Uint8Array | null = null;
  private responderHs: ResponderHandshake | null = null;
  private responderStage: "await_hello" | "await_ready" | "done" = "await_hello";
  private session: ChannelSession | null = null;
  private state: PeerState = "waiting";
  private closedReason?: string;
  private unexpectedRoomFrameError: string | null = null;
  private connectedAt: number | null = null;
  private hasSentOutbound = false;
  private hasReceivedInbound = false;
  private peerJoinedEventReturned = false;

  // Direct P2P QUIC promotion state
  private readonly p2pBinaryPath: string | null;
  private readonly p2pTimeoutMs: number;
  private readonly p2pStun: boolean;
  private currentTransport: TransportKind = "relay";
  private outboundTransport: TransportKind = "relay";
  private p2pState: "idle" | "spawning" | "offered" | "connecting" | "cutover" | "active" | "failed" = "idle";
  private remoteP2pCapReceived = false;
  private readonly artifactReceive: boolean;
  private readonly earlyArtifactOffers: ArtifactEvent[] = [];
  private remoteArtifactCap = false;
  private remoteArtifactSpoken = false;
  private p2pHelper: P2pHelperProcess | null = null;
  private remoteP2pOffer: { endpoint_id: string; addrs: readonly string[] } | null = null;
  private localQuicReady = false;
  private remoteQuicReady = false;
  private outboundCutoverSent = false;
  private inboundCutoverDone = false;
  private sentCutoverAck = false;
  private peerCutoverAcked = false;
  private wsRetired = false;
  private readonly pendingP2pInboundFrames: Uint8Array[] = [];
  private pendingP2pInboundBytes = 0;
  private p2pUpgradeTimer: NodeJS.Timeout | null = null;
  private ttlTimer: NodeJS.Timeout | null = null;
  private p2pUpgradeStartedAt: number | null = null;
  private upgradeLatencyMs?: number;

  private readonly preJoinQueue: ReceivedMessage[] = [];
  private readonly unread: BufferedInboundMessage[] = [];
  private unreadBytes = 0;
  private externalUnreadStats: (() => { count: number; bytes: number }) | null = null;
  private readonly recvWaiters = new Set<() => void>();
  private readonly pendingAcks = new Map<string, (delivered: boolean) => void>();
  private readonly connectedPromise: Promise<void>;
  private resolveConnected!: () => void;
  private rejectConnected!: (err: Error) => void;
  private connectedSettled = false;

  private constructor(params: {
    channelId: string;
    role: "initiator" | "responder";
    maxPeers: number;
    name?: string;
    mode: ChannelMode;
    p2pBinaryPath: string | null;
    p2pTimeoutMs: number;
    p2pStun: boolean;
    inviteUrl: string | null;
    publicUrl: string;
    expiresAt: string;
    purpose?: string;
    ws: WebSocket;
    openedSocket?: OpenedSocket;
    psk: Uint8Array;
    initiatorHs?: InitiatorHandshake;
    pendingClientHello?: Uint8Array;
    responderHs?: ResponderHandshake;
    group?: GroupRoomPeer;
    artifactReceive?: boolean;
  }) {
    super();
    this.channelId = params.channelId;
    this.role = params.role;
    this.maxPeers = params.maxPeers;
    this.name = normalizePeerName(params.name);
    this.mode = params.mode;
    this.group = params.group ?? null;
    this.p2pBinaryPath = params.p2pBinaryPath;
    this.p2pTimeoutMs = params.p2pTimeoutMs;
    this.p2pStun = params.p2pStun;
    this.artifactReceive = params.artifactReceive === true;
    if (this.artifactReceive) {
      // An early offer is only as alive as the session it arrived on.
      const dropFrom = ({ peer_id }: { peer_id: string }): void => {
        const kept = this.earlyArtifactOffers.filter((offer) => offer.from.peer_id !== peer_id);
        this.earlyArtifactOffers.splice(0, this.earlyArtifactOffers.length, ...kept);
      };
      this.on("peer_left", dropFrom);
      this.on("artifact_peer_reset", dropFrom);
      this.on("closed", () => {
        this.earlyArtifactOffers.length = 0;
      });
    }
    this.inviteUrl = params.inviteUrl;
    this.publicUrl = params.publicUrl;
    this.expiresAt = params.expiresAt;
    this.purpose = params.purpose;
    this.ws = params.ws;
    this.psk = this.group ? null : params.psk;
    this.initiatorHs = params.initiatorHs ?? null;
    this.pendingClientHello = params.pendingClientHello ?? null;
    this.responderHs = params.responderHs ?? null;

    this.connectedPromise = new Promise<void>((resolve, reject) => {
      this.resolveConnected = resolve;
      this.rejectConnected = reject;
    });
    // Prevent unhandled rejections if initiator closes before anyone awaits connectedPromise.
    this.connectedPromise.catch(() => {});

    if (this.group) {
      for (const evName of [
        "connected",
        "transport",
        "message",
        "outgoing",
        "closed",
        "peer_joined",
        "peer_left",
        "artifact",
        "artifact_peer_reset",
      ] as const) {
        this.group.on(evName, (payload: unknown) => {
          if (evName === "artifact") {
            this.emitArtifact(payload as ArtifactEvent);
          } else {
            this.emit(evName, payload);
          }
        });
      }
      return;
    }

    this.scheduleLocalExpiryTimer();
    this.attachSocketListeners(params.openedSocket!);
  }

  private scheduleLocalExpiryTimer(): void {
    const expiresAtMs = Date.parse(this.expiresAt);
    if (!Number.isFinite(expiresAtMs)) {
      return;
    }
    const remainingMs = Math.max(0, expiresAtMs - Date.now());
    this.ttlTimer = setTimeout(() => {
      this.ttlTimer = null;
      if (this.state !== "closed") {
        if (this.state === "connected" && this.session) {
          try {
            const frame = this.session.encrypt({ type: "close", reason: "ttl_expired" });
            this.sendEncryptedFrame(frame);
          } catch {
            // Best-effort encrypted close notification
          }
        }
        // Preserve unread delivered messages through the bounded drain window,
        // matching remote Durable Object TTL expiry behavior.
        this.finalizeClose("ttl_expired", true, false);
      }
    }, remainingMs);
    this.ttlTimer.unref();
  }

  static async open(options: OpenChannelOptions): Promise<ChannelPeer> {
    const cleanOrigin = normalizeRelayOrigin(options.relayUrl);
    const mode = resolveChannelMode(options.mode);
    // Privacy invariant: in "relay" mode, never even probe/resolve the P2P helper binary.
    const p2pBinaryPath =
      mode === "p2p"
        ? resolveP2pBinary(
            options.p2pBinaryPath !== undefined
              ? { explicitOverridePath: options.p2pBinaryPath }
              : {},
          )
        : null;
    const p2pTimeoutMs = options.p2pTimeoutMs ?? DEFAULT_P2P_TIMEOUT_MS;
    const p2pStun = options.p2pStun ?? true;
    const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    const ttlMinutes = options.ttlMinutes ?? 30;
    const ttlSeconds = Math.round(ttlMinutes * 60);
    if (!Number.isFinite(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 86400) {
      throw new Error("ttl_minutes must be between 1 and 1440");
    }

    const maxPeers = options.maxPeers ?? DEFAULT_MAX_PEERS;
    if (!isValidMaxPeers(maxPeers)) {
      throw new Error(`max_peers must be an integer between ${MIN_MAX_PEERS} and ${MAX_MAX_PEERS}`);
    }
    const localName = normalizePeerName(options.name);

    if (options.initialMessage !== undefined) {
      if (options.initialMessage.length === 0) {
        throw new Error("initial_message must not be empty");
      }
      validateMessageText(options.initialMessage);
    }

    const psk = generatePsk();
    const trimmedPurpose = options.purpose?.trim() || undefined;
    const sealedMeta = trimmedPurpose ? sealMeta(psk, trimmedPurpose) : undefined;

    let createRes: { status: number; ok: boolean; text: string } | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        createRes = await fetchBoundedResponse(
          `${cleanOrigin}/api/channels`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ttl_seconds: ttlSeconds,
              id_format: "friendly",
              ...(maxPeers > 2 ? { max_peers: maxPeers } : {}),
              ...(sealedMeta ? { sealed_meta: sealedMeta } : {}),
            }),
          },
          { timeoutMs, maxBytes: MAX_RELAY_JSON_BYTES },
        );
      } catch (err) {
        zeroBytes(psk);
        const msg = err instanceof Error ? err.message : "";
        if (/Timed out|byte limit/i.test(msg)) {
          throw new Error(msg);
        }
        throw new Error("Failed to reach relay");
      }
      if (createRes.status !== 409) {
        break;
      }
    }

    if (!createRes || !createRes.ok) {
      zeroBytes(psk);
      throw new Error(`Relay refused channel creation (HTTP ${createRes?.status ?? "unknown"})`);
    }

    let created: z.infer<typeof CreateChannelResponseSchema>;
    try {
      const parsedJson = JSON.parse(createRes.text) as unknown;
      created = CreateChannelResponseSchema.parse(parsedJson);
    } catch {
      zeroBytes(psk);
      throw new Error("Relay returned invalid channel creation response");
    }

    if (created.max_peers !== undefined && created.max_peers !== maxPeers) {
      zeroBytes(psk);
      throw new Error(
        `Relay returned mismatched max_peers (${created.max_peers}; expected ${maxPeers})`,
      );
    }

    const canonicalExpiresAt = new Date(Date.parse(created.expires_at)).toISOString();
    const endpoints = deriveRelayEndpoints(cleanOrigin, created.channel_id);
    const inviteUrl = formatInviteUrl(endpoints.origin, created.channel_id, psk);

    const ws = new WebSocket(endpoints.wsUrl, {
      maxPayload: MAX_WS_PAYLOAD_BYTES,
      perMessageDeflate: false,
    });
    let openedSocket: OpenedSocket;
    try {
      openedSocket = await waitForSocketOpen(ws, timeoutMs);
    } catch (err) {
      zeroBytes(psk);
      throw err;
    }

    const effectiveMaxPeers = maxPeers;
    let peer: ChannelPeer | undefined;
    try {
      if (effectiveMaxPeers > 2) {
        const group = new GroupRoomPeer({
          channelId: created.channel_id,
          role: "initiator",
          maxPeers: effectiveMaxPeers,
          ...(localName ? { name: localName } : {}),
          mode,
          p2pBinaryPath,
          p2pTimeoutMs,
          p2pStun,
          artifactReceive: options.artifactReceive === true,
          inviteUrl,
          publicUrl: endpoints.publicUrl,
          expiresAt: canonicalExpiresAt,
          purpose: trimmedPurpose,
          ws,
          openedSocket,
          psk,
        });
        zeroBytes(psk);
        peer = new ChannelPeer({
          channelId: created.channel_id,
          role: "initiator",
          maxPeers: effectiveMaxPeers,
          ...(localName ? { name: localName } : {}),
          mode,
          p2pBinaryPath,
          p2pTimeoutMs,
          p2pStun,
          artifactReceive: options.artifactReceive === true,
          inviteUrl,
          publicUrl: endpoints.publicUrl,
          expiresAt: canonicalExpiresAt,
          purpose: trimmedPurpose,
          ws,
          psk,
          group,
        });
        await group.waitForWelcome(timeoutMs);
        if (peer.status === "closed") {
          throw new Error(
            peer.closeReason
              ? `Room closed during open: ${peer.closeReason}`
              : "Room closed during open",
          );
        }
        if (options.initialMessage !== undefined) {
          group.enqueueInitialMessage(options.initialMessage, {
            redacted: options.initialMessageRedacted === true,
            mark: options.initialMessageMark,
          });
        }
        return peer;
      }

      const initiatorHs = new InitiatorHandshake({ channelId: created.channel_id, psk });
      const clientHello = initiatorHs.createClientHello();

      peer = new ChannelPeer({
        channelId: created.channel_id,
        role: "initiator",
        maxPeers: DEFAULT_MAX_PEERS,
        ...(localName ? { name: localName } : {}),
        mode,
        p2pBinaryPath,
        p2pTimeoutMs,
        p2pStun,
        artifactReceive: options.artifactReceive === true,
        inviteUrl,
        publicUrl: endpoints.publicUrl,
        expiresAt: canonicalExpiresAt,
        purpose: trimmedPurpose,
        ws,
        openedSocket,
        psk,
        initiatorHs,
        pendingClientHello: clientHello,
      });

      if (peer.status === "closed") {
        throw new Error(
          peer.closeReason
            ? `Channel closed during open: ${peer.closeReason}`
            : "Channel closed during open",
        );
      }

      if (options.initialMessage !== undefined) {
        peer.enqueuePreJoinMessage(options.initialMessage, {
          redacted: options.initialMessageRedacted === true,
          mark: options.initialMessageMark,
        });
      }
    } catch (err) {
      openedSocket.detachEarly();
      if (peer) {
        await peer.close("open_failed").catch(() => {});
      } else {
        safeTerminateSocket(ws);
        zeroBytes(psk);
      }
      throw err;
    }

    // Hold ClientHello locally until the relay signals that Slot 1 has attached (0x00),
    // allowing the Durable Object to hibernate with zero handshake bytes stored on Cloudflare.
    return peer;
  }

  static async join(options: JoinChannelOptions): Promise<ChannelPeer> {
    const expectedMaxPeers = options.expectedMaxPeers;
    if (expectedMaxPeers !== undefined && !isValidMaxPeers(expectedMaxPeers)) {
      throw new Error(
        `expected_max_peers must be an integer between ${MIN_MAX_PEERS} and ${MAX_MAX_PEERS}`,
      );
    }
    const mode = resolveChannelMode(options.mode);
    const p2pBinaryPath =
      mode === "p2p"
        ? resolveP2pBinary(
            options.p2pBinaryPath !== undefined
              ? { explicitOverridePath: options.p2pBinaryPath }
              : {},
          )
        : null;
    const p2pTimeoutMs = options.p2pTimeoutMs ?? DEFAULT_P2P_TIMEOUT_MS;
    const p2pStun = options.p2pStun ?? true;
    const parsed = parseInviteUrl(options.url);

    let localName: string | undefined;
    let endpoints: ReturnType<typeof deriveRelayEndpoints>;
    let timeoutMs = DEFAULT_HTTP_TIMEOUT_MS;
    let purpose: string | undefined;
    let expiresAt = new Date(Date.now() + 1800_000).toISOString();
    let maxPeers = DEFAULT_MAX_PEERS;

    // Fetch channel metadata strictly without the #fragment
    try {
      localName = normalizePeerName(options.name);
      endpoints = deriveRelayEndpoints(parsed.origin, parsed.channelId);
      timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
      const statusRes = await fetchBoundedResponse(
        endpoints.apiChannelUrl,
        {
          headers: { "cache-control": "no-store" },
        },
        { timeoutMs, maxBytes: MAX_RELAY_JSON_BYTES },
      );
      if (statusRes.status === 404) {
        zeroBytes(parsed.psk);
        throw new Error("Channel not found or already expired");
      }
      if (!statusRes.ok) {
        zeroBytes(parsed.psk);
        throw new Error(`Relay status check failed (HTTP ${statusRes.status})`);
      }

      let meta: z.infer<typeof ChannelStatusResponseSchema>;
      try {
        meta = ChannelStatusResponseSchema.parse(JSON.parse(statusRes.text) as unknown);
      } catch {
        zeroBytes(parsed.psk);
        throw new Error("Relay returned invalid channel status response");
      }

      maxPeers = meta.max_peers ?? DEFAULT_MAX_PEERS;
      if (!isValidMaxPeers(maxPeers)) {
        zeroBytes(parsed.psk);
        throw new Error("Relay returned invalid max_peers");
      }
      if (expectedMaxPeers !== undefined && maxPeers !== expectedMaxPeers) {
        zeroBytes(parsed.psk);
        throw new Error(
          `Channel max_peers mismatch (relay reported ${maxPeers}, expected ${expectedMaxPeers})`,
        );
      }
      if (meta.status === "closed") {
        zeroBytes(parsed.psk);
        throw new Error("Channel is already closed");
      }
      if (meta.peer_count !== undefined && meta.peer_count > maxPeers) {
        zeroBytes(parsed.psk);
        throw new Error(
          `Relay returned inconsistent peer_count (${meta.peer_count}) exceeding max_peers (${maxPeers})`,
        );
      }
      if (maxPeers === 2 && (meta.status === "active" || (meta.peer_count !== undefined && meta.peer_count >= 2))) {
        zeroBytes(parsed.psk);
        throw new Error("Channel already has two peers connected");
      }
      if (maxPeers > 2 && meta.peer_count !== undefined && meta.peer_count >= maxPeers) {
        zeroBytes(parsed.psk);
        throw new Error(`Room is full (${meta.peer_count}/${maxPeers} peers connected)`);
      }
      if (meta.expires_at) {
        expiresAt = new Date(Date.parse(meta.expires_at)).toISOString();
      }
      if (meta.sealed_meta) {
        const rawPurpose = unsealMeta(parsed.psk, meta.sealed_meta);
        purpose = sanitizeInboundText(rawPurpose).text.trim() || undefined;
      }
    } catch (err) {
      zeroBytes(parsed.psk);
      throw err;
    }

    const ws = new WebSocket(endpoints.wsUrl, {
      maxPayload: MAX_WS_PAYLOAD_BYTES,
      perMessageDeflate: false,
    });
    let openedSocket: OpenedSocket;
    try {
      openedSocket = await waitForSocketOpen(ws, timeoutMs);
    } catch (err) {
      zeroBytes(parsed.psk);
      throw err;
    }

    let peer: ChannelPeer | undefined;
    try {
      const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
      if (maxPeers > 2) {
        const group = new GroupRoomPeer({
          channelId: parsed.channelId,
          role: "responder",
          maxPeers,
          ...(localName ? { name: localName } : {}),
          mode,
          p2pBinaryPath,
          p2pTimeoutMs,
          p2pStun,
          artifactReceive: options.artifactReceive === true,
          inviteUrl: null,
          publicUrl: endpoints.publicUrl,
          expiresAt,
          purpose,
          ws,
          openedSocket,
          psk: parsed.psk,
        });
        zeroBytes(parsed.psk);
        peer = new ChannelPeer({
          channelId: parsed.channelId,
          role: "responder",
          maxPeers,
          ...(localName ? { name: localName } : {}),
          mode,
          p2pBinaryPath,
          p2pTimeoutMs,
          p2pStun,
          artifactReceive: options.artifactReceive === true,
          inviteUrl: null,
          publicUrl: endpoints.publicUrl,
          expiresAt,
          purpose,
          ws,
          psk: parsed.psk,
          group,
        });
        await peer.waitUntilConnected(handshakeTimeoutMs);
        return peer;
      }

      const responderHs = new ResponderHandshake({
        channelId: parsed.channelId,
        psk: parsed.psk,
      });

      peer = new ChannelPeer({
        channelId: parsed.channelId,
        role: "responder",
        maxPeers: DEFAULT_MAX_PEERS,
        ...(localName ? { name: localName } : {}),
        mode,
        p2pBinaryPath,
        p2pTimeoutMs,
        p2pStun,
        artifactReceive: options.artifactReceive === true,
        // Responder never needs to retain the full #key invite URL string after parsing.
        inviteUrl: null,
        publicUrl: endpoints.publicUrl,
        expiresAt,
        purpose,
        ws,
        openedSocket,
        psk: parsed.psk,
        responderHs,
      });

      await peer.waitUntilConnected(handshakeTimeoutMs);
      return peer;
    } catch (err) {
      openedSocket.detachEarly();
      if (peer) {
        await peer.close("handshake_failed").catch(() => {});
      } else {
        safeTerminateSocket(ws);
        zeroBytes(parsed.psk);
      }
      throw err;
    }
  }

  get url(): string {
    return this.group ? this.group.url : (this.inviteUrl ?? this.publicUrl);
  }

  releaseInviteUrl(): void {
    this.inviteUrl = null;
    this.group?.releaseInviteUrl();
  }

  get peerId(): string {
    return this.group ? this.group.peerId : this.role === "initiator" ? "p1" : "p2";
  }

  private get remotePeerId(): string {
    return this.role === "initiator" ? "p2" : "p1";
  }

  /** Peers that advertised file-receive capability on their current pairwise session. */
  get artifactCapablePeerIds(): string[] {
    if (this.group) {
      return this.group.artifactCapablePeerIds;
    }
    return this.state === "connected" && this.remoteArtifactCap ? [this.remotePeerId] : [];
  }

  /**
   * Send one artifact envelope over the pairwise session with `peerId`. Offers and data need the
   * peer's capability advertisement; accepts and results only answer a peer that already spoke
   * the artifact protocol on this session. Returns false (sending nothing) otherwise.
   */
  sendArtifact(peerId: string, envelope: ArtifactEnvelope): boolean {
    if (this.group) {
      return this.group.sendArtifact(peerId, envelope);
    }
    if (this.state !== "connected" || !this.session || peerId !== this.remotePeerId) {
      return false;
    }
    const initiates = envelope.type === "artifact_offer" || envelope.type === "artifact_data";
    if (!(this.remoteArtifactCap || (!initiates && this.remoteArtifactSpoken))) {
      return false;
    }
    return this.sendEncryptedFrame(this.session.encrypt(envelope));
  }

  get isOwner(): boolean {
    return this.group ? this.group.isOwner : this.role === "initiator";
  }

  get peers(): PeerInfo[] {
    if (this.group) {
      return this.group.peers;
    }
    if (this.state === "connected") {
      return [
        {
          peer_id: this.role === "initiator" ? "p2" : "p1",
          transport: this.currentTransport === "p2p" ? "p2p" : "relay",
        },
      ];
    }
    return [];
  }

  get peerCount(): number {
    if (this.group) {
      return this.group.peerCount;
    }
    if (this.state === "closed") return 0;
    return this.state === "connected" ? 2 : 1;
  }

  get status(): PeerState {
    return this.group ? this.group.status : this.state;
  }

  get transport(): TransportKind {
    return this.group ? this.group.transport : this.currentTransport;
  }

  get p2pUpgradeLatencyMs(): number | undefined {
    return this.group ? this.group.p2pUpgradeLatencyMs : this.upgradeLatencyMs;
  }

  get p2pHelperSpawned(): boolean {
    return this.group ? this.group.p2pHelperSpawned : this.p2pState !== "idle";
  }

  get isRelaySocketOpen(): boolean {
    return this.group ? this.group.isRelaySocketOpen : this.ws.readyState === WebSocket.OPEN;
  }

  get fingerprint(): string | undefined {
    return this.group ? this.group.fingerprint : this.session?.sas.display;
  }

  get sasWords(): string | undefined {
    return this.group ? this.group.sasWords : this.session?.sas.words;
  }

  get sasEmoji(): string | undefined {
    return this.group ? this.group.sasEmoji : this.session?.sas.emoji;
  }

  get sasHex(): string | undefined {
    return this.group ? this.group.sasHex : this.session?.sas.hex;
  }

  peekUnread(): ReceivedMessage[] {
    return this.group ? this.group.peekUnread() : this.unread.map((entry) => entry.message);
  }

  get closeReason(): string | undefined {
    return this.group ? this.group.closeReason : this.closedReason;
  }

  get queuedOutboundCount(): number {
    return this.group ? this.group.queuedOutboundCount : this.preJoinQueue.length;
  }

  get unreadCount(): number {
    return this.group ? this.group.unreadCount : this.unread.length;
  }

  get unreadByteLength(): number {
    return this.group ? this.group.unreadByteLength : this.unreadBytes;
  }

  setExternalUnreadStats(fn: (() => { count: number; bytes: number }) | null): void {
    if (this.group) {
      this.group.setExternalUnreadStats(fn);
      return;
    }
    this.externalUnreadStats = fn;
  }

  clearUnread(): void {
    if (this.group) {
      this.group.clearUnread();
      return;
    }
    this.unread.length = 0;
    this.unreadBytes = 0;
  }

  async waitUntilConnected(timeoutMs = DEFAULT_HTTP_TIMEOUT_MS): Promise<void> {
    if (this.group) {
      return this.group.waitUntilConnected(timeoutMs);
    }
    if (this.state === "connected") {
      return;
    }
    if (this.state === "closed") {
      throw new Error(this.closedReason ? `Channel closed: ${this.closedReason}` : "Channel closed");
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.connectedPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error("Timed out waiting for post-quantum handshake to complete"));
          }, timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (this.status === "closed" && this.unexpectedRoomFrameError) {
      throw new Error(`Channel closed before connected: ${this.unexpectedRoomFrameError}`);
    }
  }

  async send(text: string, ackTimeoutOrOptions?: number | SendOptions): Promise<SendResult> {
    if (this.group) {
      return this.group.send(text, ackTimeoutOrOptions);
    }
    const ackTimeoutMs =
      typeof ackTimeoutOrOptions === "number"
        ? ackTimeoutOrOptions
        : (ackTimeoutOrOptions?.ackTimeoutMs ?? 5_000);
    const flags = pickOutboundFlags(
      typeof ackTimeoutOrOptions === "object" ? ackTimeoutOrOptions : undefined,
    );
    validateMessageText(text);

    if (this.state === "waiting") {
      if (this.role === "initiator") {
        const queued = this.enqueuePreJoinMessage(text, flags);
        return {
          message_id: queued.id,
          delivered: false,
          status: "queued_until_peer_joins",
          queued_count: this.preJoinQueue.length,
          transport: this.currentTransport,
        };
      }
      throw new Error("Post-quantum handshake has not completed yet.");
    }

    if (this.state !== "connected" || !this.session) {
      throw new Error("Channel is closed");
    }

    this.hasSentOutbound = true;
    const messageId = randomUUID();
    const sentAt = new Date().toISOString();
    const frame = this.session.encrypt({
      type: "msg",
      id: messageId,
      text,
      sent_at: sentAt,
    });

    const ackPromise = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(messageId);
        resolve(false);
      }, ackTimeoutMs);
      timer.unref();

      this.pendingAcks.set(messageId, (delivered) => {
        clearTimeout(timer);
        resolve(delivered);
      });
    });

    const sentTransport = this.outboundTransport;
    if (!this.sendEncryptedFrame(frame)) {
      const resolver = this.pendingAcks.get(messageId);
      if (resolver) {
        this.pendingAcks.delete(messageId);
        resolver(false);
      }
      throw new Error("Active channel transport is not open");
    }
    this.emit("outgoing", {
      id: messageId,
      text,
      sent_at: sentAt,
      ...flags,
    } satisfies ReceivedMessage);

    const delivered = await ackPromise;
    return { message_id: messageId, delivered, status: "sent", transport: sentTransport };
  }

  drainUnread(): ReceivedMessage[] {
    if (this.group) {
      return this.group.drainUnread();
    }
    const items = this.unread.splice(0, this.unread.length);
    this.unreadBytes = 0;
    return items.map((entry) => entry.message);
  }

  private takeUnread(maxCount = MAX_RECV_BATCH): ReceivedMessage[] {
    const count = Math.min(maxCount, this.unread.length);
    if (count <= 0) {
      return [];
    }
    const taken = this.unread.splice(0, count);
    let removedBytes = 0;
    for (const item of taken) {
      removedBytes += item.bytes;
    }
    this.unreadBytes = Math.max(0, this.unreadBytes - removedBytes);
    return taken.map((entry) => entry.message);
  }

  async recv(timeoutSeconds = 60, options: RecvOptions = {}): Promise<RecvResult> {
    if (this.group) {
      return this.group.recv(timeoutSeconds, options);
    }
    const buildResult = (
      messages: ReceivedMessage[],
      timedOut: boolean,
      event?: "peer_joined",
    ): RecvResult => ({
      status: this.state,
      ...(event ? { event } : {}),
      peer_joined: this.connectedAt !== null,
      peer_connected: this.state === "connected",
      mode: this.mode,
      transport: this.currentTransport,
      ...(this.fingerprint ? { fingerprint: this.fingerprint } : {}),
      ...(this.sasHex ? { fingerprint_hex: this.sasHex } : {}),
      messages,
      ...(this.closedReason ? { closed_reason: this.closedReason } : {}),
      timed_out: timedOut,
    });

    if (this.unread.length > 0) {
      return buildResult(this.takeUnread(), false);
    }

    if (this.state === "closed") {
      return buildResult([], false);
    }

    const wantImmediatePeerJoin = options.returnOnPeerJoin === true;
    const peerJoinGraceMs = wantImmediatePeerJoin ? 0 : DEFAULT_PEER_JOIN_GRACE_MS;

    const canEmitPeerJoined = (): boolean =>
      this.state === "connected" &&
      this.connectedAt !== null &&
      !this.peerJoinedEventReturned &&
      this.role === "initiator" &&
      !this.hasSentOutbound &&
      !this.hasReceivedInbound;

    if (canEmitPeerJoined() && Date.now() >= this.connectedAt! + peerJoinGraceMs) {
      this.peerJoinedEventReturned = true;
      return buildResult([], false, "peer_joined");
    }

    const timeoutMs = Math.max(0, Math.round(timeoutSeconds * 1000));
    if (timeoutMs === 0) {
      return buildResult([], true);
    }

    const deadline = Date.now() + timeoutMs;
    while (this.unread.length === 0 && this.status !== "closed") {
      const now = Date.now();
      const remaining = deadline - now;
      if (remaining <= 0) {
        break;
      }

      let waitMs = remaining;
      if (canEmitPeerJoined()) {
        const graceRemaining = this.connectedAt! + peerJoinGraceMs - now;
        if (graceRemaining <= 0) {
          this.peerJoinedEventReturned = true;
          return buildResult([], false, "peer_joined");
        }
        waitMs = Math.min(remaining, graceRemaining);
      }

      await new Promise<void>((resolve) => {
        const onWake = () => {
          clearTimeout(timer);
          this.recvWaiters.delete(onWake);
          resolve();
        };
        const timer = setTimeout(() => {
          this.recvWaiters.delete(onWake);
          resolve();
        }, waitMs);
        timer.unref();
        this.recvWaiters.add(onWake);
      });
    }

    if (this.unread.length > 0) {
      return buildResult(this.takeUnread(), false);
    }

    if (this.status === "closed") {
      return buildResult([], false);
    }

    if (canEmitPeerJoined() && Date.now() >= this.connectedAt! + peerJoinGraceMs) {
      this.peerJoinedEventReturned = true;
      return buildResult([], false, "peer_joined");
    }

    return buildResult([], true);
  }

  async leave(reason?: string): Promise<void> {
    if (this.group) {
      return this.group.leave(reason);
    }
    return this.close(reason ?? "left_channel");
  }

  async close(reason?: string): Promise<void> {
    if (this.group) {
      return this.group.close(reason);
    }
    if (this.state === "closed") {
      this.clearUnread();
      return;
    }

    if (this.state === "connected" && this.session) {
      try {
        const frame = this.session.encrypt(
          reason ? { type: "close", reason } : { type: "close" },
        );
        this.sendEncryptedFrame(frame);
      } catch {
        // Ignore send failures during shutdown.
      }
    }

    const finalReason = reason ?? "closed_by_local";
    this.finalizeClose(finalReason, true, true);
  }

  private enqueuePreJoinMessage(text: string, flags: OutboundFlags = {}): ReceivedMessage {
    if (this.preJoinQueue.length >= MAX_PRE_JOIN_QUEUE) {
      throw new Error(
        `Pre-join outbound queue is full (max ${MAX_PRE_JOIN_QUEUE} messages). Wait for the peer to join before sending more.`,
      );
    }
    const item: ReceivedMessage = {
      id: randomUUID(),
      text,
      sent_at: new Date().toISOString(),
      ...pickOutboundFlags(flags),
    };
    this.preJoinQueue.push(item);
    this.hasSentOutbound = true;
    return item;
  }

  private flushPreJoinQueue(): void {
    if (this.preJoinQueue.length === 0 || !this.session || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const queued = this.preJoinQueue.splice(0, this.preJoinQueue.length);
    for (const item of queued) {
      const frame = this.session.encrypt({
        type: "msg",
        id: item.id,
        text: item.text,
        sent_at: item.sent_at,
      });
      this.ws.send(frame, { binary: true });
      this.emit("outgoing", item);
    }
  }

  private attachSocketListeners(openedSocket: OpenedSocket): void {
    const onMessage = (data: WebSocket.RawData, isBinary: boolean) => {
      if (this.state === "closed") {
        return;
      }
      if (!isBinary) {
        this.finalizeClose("protocol_error: non-binary frame", true);
        return;
      }
      const frame = toUint8Array(data);
      this.handleIncomingFrame(frame);
    };

    openedSocket.detachEarly();
    this.ws.on("message", onMessage);

    this.ws.on("close", (code) => {
      if (this.wsRetired || (this.inboundCutoverDone && this.outboundCutoverSent)) {
        return;
      }
      // Never copy untrusted relay WebSocket close reasons into local error/close state.
      this.finalizeClose(this.closedReason ?? `ws_close_${code}`, false);
    });

    this.ws.on("error", () => {
      if (this.wsRetired || (this.inboundCutoverDone && this.outboundCutoverSent)) {
        return;
      }
      this.finalizeClose(this.closedReason ?? "ws_error", false);
    });

    // Replay any frames that arrived between WebSocket 'open' and listener attachment.
    for (const early of openedSocket.earlyMessages) {
      onMessage(early.data, early.isBinary);
    }
    openedSocket.earlyMessages.length = 0;
  }

  private handleIncomingFrame(frame: Uint8Array): void {
    try {
      if (frame.length === 0) {
        throw new ProtocolError("INVALID_FRAME", "Empty frame on 2-agent channel");
      }
      if (isRoomFrameTag(frame[0]!)) {
        const msg = `Unexpected group room frame (0x${frame[0]!.toString(16)}) on 2-agent channel`;
        this.unexpectedRoomFrameError = `protocol_error: ${msg}`;
        throw new ProtocolError("INVALID_FRAME", msg);
      }
      if (this.state === "waiting") {
        if (this.role === "initiator" && this.initiatorHs) {
          if (frame.length === 1 && frame[0] === 0x00 && this.pendingClientHello) {
            const hello = this.pendingClientHello;
            this.pendingClientHello = null;
            this.ws.send(hello, { binary: true });
            return;
          }
          const { readyFrame, session } = this.initiatorHs.processServerHello(frame);
          this.initiatorHs = null;
          this.pendingClientHello = null;
          this.session = session;
          zeroBytes(this.psk);
          this.psk = null;
          this.ws.send(readyFrame, { binary: true });
          this.enterConnected();
          return;
        }

        if (this.role === "responder" && this.responderHs) {
          if (this.responderStage === "await_hello") {
            const serverHello = this.responderHs.processClientHello(frame);
            this.responderStage = "await_ready";
            this.ws.send(serverHello, { binary: true });
            return;
          }
          if (this.responderStage === "await_ready") {
            const session = this.responderHs.processReady(frame);
            this.responderHs = null;
            this.responderStage = "done";
            this.session = session;
            zeroBytes(this.psk);
            this.psk = null;
            this.enterConnected();
            return;
          }
        }
        return;
      }

      if (this.state === "connected" && this.session) {
        if (this.inboundCutoverDone) {
          throw new ProtocolError("INVALID_FRAME", "Unexpected WebSocket frame after P2P cutover");
        }
        this.decryptAndHandleFrame(frame, "relay");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "protocol_error";
      this.finalizeClose(`protocol_error: ${msg}`, true);
    }
  }

  private decryptAndHandleFrame(frame: Uint8Array, source: TransportKind): void {
    if (this.state !== "connected" || !this.session) {
      return;
    }
    const frameSeq = this.session.getRecvExpectedSeq();
    const envelope = this.session.decrypt(frame);
    this.handleEnvelope(envelope, source, frameSeq);
  }

  private sendEncryptedFrame(frame: Uint8Array): boolean {
    if (this.outboundTransport === "p2p") {
      return this.p2pHelper?.sendFrame(frame) ?? false;
    }
    if (this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this.ws.send(frame, { binary: true });
      return true;
    } catch {
      return false;
    }
  }

  private handleEnvelope(
    envelope: ChannelEnvelope,
    source: TransportKind,
    frameSeq: bigint,
  ): void {
    if (envelope.type === "msg") {
      if (
        !isValidMessageId(envelope.id) ||
        !isValidIsoTimestamp(envelope.sent_at) ||
        scanSecrets(envelope.id).detected
      ) {
        this.finalizeClose("protocol_error: invalid message metadata", true);
        return;
      }
      const msgBytes = utf8Encode(envelope.text).length;
      const ext = this.externalUnreadStats?.() ?? { count: 0, bytes: 0 };
      if (
        this.unread.length + ext.count + 1 > MAX_UNREAD_MESSAGES ||
        this.unreadBytes + ext.bytes + msgBytes > MAX_UNREAD_BYTES
      ) {
        // Close cleanly without acknowledging the message we cannot buffer.
        if (this.session) {
          try {
            const closeFrame = this.session.encrypt({
              type: "close",
              reason: "inbound_queue_overflow",
            });
            this.sendEncryptedFrame(closeFrame);
          } catch {
            // Best-effort close notification
          }
        }
        this.finalizeClose("inbound_queue_overflow", true);
        return;
      }

      // Send encrypted delivery ack only once accepted into the bounded queue
      if (this.session) {
        try {
          const ackFrame = this.session.encrypt({ type: "ack", id: envelope.id });
          this.sendEncryptedFrame(ackFrame);
        } catch {
          // Best-effort ack
        }
      }

      const received: ReceivedMessage = {
        id: envelope.id,
        text: envelope.text,
        sent_at: envelope.sent_at,
      };
      this.hasReceivedInbound = true;
      this.unread.push({ message: received, bytes: msgBytes });
      this.unreadBytes += msgBytes;
      this.emit("message", received);
      this.wakeOneRecvWaiter();
      return;
    }

    if (envelope.type === "ack") {
      if (envelope.id === P2P_CAP_ACK_ID) {
        // Privacy & fallback rule: only upgrade if BOTH peers opted into p2p and have a helper binary.
        if (this.mode === "p2p" && this.p2pBinaryPath !== null && !this.remoteP2pCapReceived) {
          this.remoteP2pCapReceived = true;
          this.startP2pUpgrade();
        }
        return;
      }
      if (envelope.id === ARTIFACT_CAP_ACK_ID) {
        this.remoteArtifactCap = true;
        return;
      }
      const resolve = this.pendingAcks.get(envelope.id);
      if (resolve) {
        this.pendingAcks.delete(envelope.id);
        resolve(true);
      }
      return;
    }

    if (isArtifactEnvelope(envelope)) {
      this.remoteArtifactSpoken = true;
      this.emitArtifact({ from: { peer_id: this.remotePeerId }, envelope });
      return;
    }

    if (envelope.type === "p2p_offer") {
      if (
        source !== "relay" ||
        this.mode !== "p2p" ||
        !this.remoteP2pCapReceived ||
        this.p2pState === "failed" ||
        this.remoteP2pOffer !== null
      ) {
        return;
      }
      this.remoteP2pOffer = {
        endpoint_id: envelope.endpoint_id,
        addrs: envelope.addrs,
      };
      if (this.p2pState === "offered" && this.p2pHelper) {
        this.connectP2pHelper();
      }
      return;
    }

    if (envelope.type === "p2p_ready") {
      if (
        source !== "relay" ||
        this.mode !== "p2p" ||
        !this.remoteP2pCapReceived ||
        this.p2pState === "failed" ||
        this.remoteQuicReady
      ) {
        return;
      }
      this.remoteQuicReady = true;
      this.maybeBeginOutboundCutover();
      return;
    }

    if (envelope.type === "p2p_cutover") {
      if (
        source !== "relay" ||
        this.mode !== "p2p" ||
        !this.remoteP2pCapReceived ||
        !this.remoteQuicReady ||
        this.inboundCutoverDone ||
        BigInt(envelope.last_ws_seq) !== frameSeq
      ) {
        throw new ProtocolError("INVALID_ENVELOPE", "Invalid or unexpected p2p_cutover barrier");
      }
      this.inboundCutoverDone = true;

      // Drain any early QUIC frames buffered while WS was catching up to last_ws_seq.
      const queued = this.pendingP2pInboundFrames.splice(0, this.pendingP2pInboundFrames.length);
      this.pendingP2pInboundBytes = 0;
      for (const frame of queued) {
        if (this.state !== "connected") {
          return;
        }
        this.decryptAndHandleFrame(frame, "p2p");
      }

      if (this.state !== "connected") {
        return;
      }
      this.maybeSendCutoverAck();
      this.maybeCompleteCutover();
      return;
    }

    if (envelope.type === "p2p_cutover_ack") {
      if (source !== "p2p" || !this.outboundCutoverSent || this.peerCutoverAcked) {
        return;
      }
      this.peerCutoverAcked = true;
      this.maybeCompleteCutover();
      return;
    }

    if (envelope.type === "close") {
      const safeReason =
        envelope.reason !== undefined
          ? sanitizeInboundText(envelope.reason).text.trim() || undefined
          : undefined;
      this.finalizeClose(safeReason ?? "closed_by_peer", true);
    }
  }

  private advertiseArtifactCapability(): void {
    if (!this.artifactReceive || !this.session) {
      return;
    }
    this.sendEncryptedFrame(this.session.encrypt({ type: "ack", id: ARTIFACT_CAP_ACK_ID }));
  }

  /**
   * The capability is advertised during the handshake, before the caller of `join` holds this peer
   * and can listen. An offer that arrives in that gap is kept (bounded) instead of being lost.
   */
  private emitArtifact(event: ArtifactEvent): void {
    if (this.listenerCount("artifact") > 0) {
      this.emit("artifact", event);
    } else if (
      this.artifactReceive &&
      event.envelope.type === "artifact_offer" &&
      this.earlyArtifactOffers.length < MAX_EARLY_ARTIFACT_OFFERS
    ) {
      this.earlyArtifactOffers.push(event);
    }
  }

  /** Offers received before any `artifact` listener was attached. Call once, after attaching. */
  takeEarlyArtifactOffers(): ArtifactEvent[] {
    return this.earlyArtifactOffers.splice(0);
  }

  private advertiseP2pCapabilityIfEligible(): void {
    if (
      this.mode !== "p2p" ||
      this.p2pBinaryPath === null ||
      !this.session ||
      this.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    const capFrame = this.session.encrypt({ type: "ack", id: P2P_CAP_ACK_ID });
    this.sendEncryptedFrame(capFrame);
  }

  private startP2pUpgrade(): void {
    if (
      this.state !== "connected" ||
      !this.session ||
      this.mode !== "p2p" ||
      !this.p2pBinaryPath ||
      this.p2pState !== "idle"
    ) {
      return;
    }

    let alpn: string;
    try {
      alpn = this.session.getP2pAlpn();
    } catch {
      this.p2pState = "failed";
      return;
    }

    this.p2pState = "spawning";
    this.p2pUpgradeStartedAt = Date.now();
    this.p2pUpgradeTimer = setTimeout(() => {
      // Never unilaterally abort once localQuicReady has been advertised over WS,
      // because the peer may already have committed to p2p_cutover on delayed WS traffic.
      if (!this.localQuicReady && !this.outboundCutoverSent && !this.inboundCutoverDone) {
        this.abortP2pUpgrade("p2p_upgrade_timeout");
      }
    }, this.p2pTimeoutMs + 1_500);
    this.p2pUpgradeTimer.unref();

    void P2pHelperProcess.spawn({
      binaryPath: this.p2pBinaryPath,
      role: this.role,
      alpn,
      stun: this.p2pStun,
      timeoutMs: this.p2pTimeoutMs,
    }).then(
      ({ helper, endpointId, addrs }) => {
        if (this.state !== "connected" || !this.session || this.p2pState !== "spawning") {
          helper.close();
          return;
        }
        if (addrs.length === 0) {
          helper.close();
          this.abortP2pUpgrade("no_direct_addrs");
          return;
        }

        this.p2pHelper = helper;
        helper.on("frame", (frame: Uint8Array) => this.handleIncomingP2pFrame(frame));
        helper.on("closed", ({ reason }: { reason: string }) => this.handleP2pHelperClosed(reason));

        try {
          const offerFrame = this.session.encrypt({
            type: "p2p_offer",
            endpoint_id: endpointId,
            addrs: addrs.slice(0, 16),
          });
          if (!this.sendEncryptedFrame(offerFrame)) {
            this.abortP2pUpgrade("relay_send_failed");
            return;
          }
        } catch {
          this.abortP2pUpgrade("offer_encrypt_failed");
          return;
        }

        this.p2pState = "offered";
        if (this.remoteP2pOffer) {
          this.connectP2pHelper();
        }
      },
      () => {
        this.abortP2pUpgrade("p2p_spawn_failed");
      },
    );
  }

  private connectP2pHelper(): void {
    if (
      this.state !== "connected" ||
      !this.p2pHelper ||
      !this.remoteP2pOffer ||
      this.p2pState !== "offered"
    ) {
      return;
    }

    this.p2pState = "connecting";
    const helper = this.p2pHelper;
    const offer = this.remoteP2pOffer;

    void helper
      .connect({
        peerEndpointId: offer.endpoint_id,
        peerAddrs: offer.addrs,
        timeoutMs: this.p2pTimeoutMs,
      })
      .then(
        () => {
          if (this.state !== "connected" || this.p2pHelper !== helper || this.p2pState !== "connecting") {
            return;
          }
          // Announce local QUIC readiness over WS first; only commit to the irreversible
          // p2p_cutover barrier once BOTH peers confirm QUIC liveness, preventing asymmetric
          // timeouts from tearing down the working relay channel.
          if (this.p2pUpgradeTimer) {
            clearTimeout(this.p2pUpgradeTimer);
            this.p2pUpgradeTimer = null;
          }
          this.localQuicReady = true;
          if (this.session && this.ws.readyState === WebSocket.OPEN) {
            try {
              const readyFrame = this.session.encrypt({ type: "p2p_ready" });
              this.ws.send(readyFrame, { binary: true });
            } catch {
              this.abortP2pUpgrade("p2p_ready_send_failed");
              return;
            }
          } else {
            this.abortP2pUpgrade("ws_not_open_for_ready");
            return;
          }
          this.maybeBeginOutboundCutover();
        },
        () => {
          if (this.p2pHelper === helper && !this.outboundCutoverSent && !this.inboundCutoverDone) {
            this.abortP2pUpgrade("p2p_connect_failed");
          }
        },
      );
  }

  private maybeBeginOutboundCutover(): void {
    if (!this.localQuicReady || !this.remoteQuicReady) {
      return;
    }
    this.beginOutboundCutover();
  }

  private beginOutboundCutover(): void {
    if (
      this.state !== "connected" ||
      !this.session ||
      !this.p2pHelper ||
      this.p2pHelper.isClosed() ||
      this.outboundCutoverSent ||
      this.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }

    try {
      const lastWsSeq = this.session.getSendSeq();
      const cutoverFrame = this.session.encrypt({
        type: "p2p_cutover",
        last_ws_seq: lastWsSeq.toString(),
      });
      // Synchronously send final WS barrier frame and flip outbound transport to QUIC so no
      // subsequent frame can ever race onto WS with a higher sequence number.
      this.ws.send(cutoverFrame, { binary: true });
      this.outboundCutoverSent = true;
      this.outboundTransport = "p2p";
      this.p2pState = "cutover";
    } catch {
      this.abortP2pUpgrade("p2p_cutover_send_failed");
      return;
    }

    this.maybeSendCutoverAck();
    this.maybeCompleteCutover();
  }

  private maybeSendCutoverAck(): void {
    if (
      !this.inboundCutoverDone ||
      !this.outboundCutoverSent ||
      this.sentCutoverAck ||
      this.state !== "connected" ||
      !this.session
    ) {
      return;
    }
    this.sentCutoverAck = true;
    try {
      const ackFrame = this.session.encrypt({ type: "p2p_cutover_ack" });
      this.sendEncryptedFrame(ackFrame);
    } catch {
      // If QUIC already closed, helper close handler will tear down cleanly.
    }
  }

  private maybeCompleteCutover(): void {
    if (
      !this.inboundCutoverDone ||
      !this.outboundCutoverSent ||
      !this.peerCutoverAcked ||
      this.wsRetired ||
      this.state !== "connected"
    ) {
      return;
    }

    this.wsRetired = true;
    this.p2pState = "active";
    this.currentTransport = "p2p";
    if (this.p2pUpgradeTimer) {
      clearTimeout(this.p2pUpgradeTimer);
      this.p2pUpgradeTimer = null;
    }
    if (this.p2pUpgradeStartedAt !== null) {
      this.upgradeLatencyMs = Date.now() - this.p2pUpgradeStartedAt;
    }

    try {
      if (this.ws.readyState === WebSocket.OPEN) {
        this.ws.close(1000, "p2p_upgraded");
      }
    } catch {
      // Ignore WS close errors during retirement
    }

    this.emit("transport", {
      transport: "p2p" as TransportKind,
      mode: this.mode,
      ...(this.upgradeLatencyMs !== undefined ? { latency_ms: this.upgradeLatencyMs } : {}),
    });
  }

  private handleIncomingP2pFrame(frame: Uint8Array): void {
    if (this.state !== "connected" || !this.session) {
      return;
    }
    if (!this.inboundCutoverDone) {
      if (
        this.pendingP2pInboundFrames.length + 1 > MAX_UNREAD_MESSAGES + 64 ||
        this.pendingP2pInboundBytes + frame.byteLength > MAX_P2P_CUTOVER_BUFFER_BYTES
      ) {
        this.finalizeClose("p2p_cutover_buffer_overflow", true);
        return;
      }
      this.pendingP2pInboundFrames.push(frame);
      this.pendingP2pInboundBytes += frame.byteLength;
      return;
    }
    try {
      this.decryptAndHandleFrame(frame, "p2p");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "protocol_error";
      this.finalizeClose(`protocol_error: ${msg}`, true);
    }
  }

  private handleP2pHelperClosed(reason: string): void {
    if (this.state === "closed") {
      return;
    }
    if (!this.outboundCutoverSent && !this.inboundCutoverDone) {
      this.abortP2pUpgrade(reason);
      return;
    }
    this.finalizeClose(this.closedReason ?? `p2p_closed: ${reason}`, true);
  }

  private abortP2pUpgrade(_reason: string): void {
    if (this.p2pUpgradeTimer) {
      clearTimeout(this.p2pUpgradeTimer);
      this.p2pUpgradeTimer = null;
    }
    this.localQuicReady = false;
    this.pendingP2pInboundFrames.length = 0;
    this.pendingP2pInboundBytes = 0;
    if (this.p2pHelper) {
      const helper = this.p2pHelper;
      this.p2pHelper = null;
      helper.close();
    }
    if (this.p2pState !== "active") {
      this.p2pState = "failed";
    }
  }

  private enterConnected(): void {
    this.state = "connected";
    this.connectedAt = Date.now();
    // One-time invite URL is no longer needed once the peer has joined.
    this.inviteUrl = null;
    try {
      this.flushPreJoinQueue();
      this.advertiseP2pCapabilityIfEligible();
      this.advertiseArtifactCapability();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "flush_failed";
      this.finalizeClose(`flush_error: ${msg}`, true);
      return;
    }
    if (!this.connectedSettled) {
      this.connectedSettled = true;
      this.resolveConnected();
    }
    this.emit("connected", {
      fingerprint: this.fingerprint,
      fingerprint_hex: this.sasHex,
      mode: this.mode,
      transport: this.currentTransport,
    });
    this.wakeAllRecvWaiters();
  }

  private wakeOneRecvWaiter(): void {
    const first = this.recvWaiters.values().next().value;
    if (first) {
      first();
    }
  }

  private wakeAllRecvWaiters(): void {
    for (const wake of [...this.recvWaiters]) {
      wake();
    }
  }

  private finalizeClose(reason: string, closeSocket: boolean, clearUnread = false): void {
    if (this.state === "closed") {
      if (clearUnread) {
        this.clearUnread();
      }
      return;
    }
    this.state = "closed";
    this.closedReason = reason;
    this.inviteUrl = null;

    if (clearUnread) {
      this.clearUnread();
    }

    if (this.ttlTimer) {
      clearTimeout(this.ttlTimer);
      this.ttlTimer = null;
    }
    if (this.p2pUpgradeTimer) {
      clearTimeout(this.p2pUpgradeTimer);
      this.p2pUpgradeTimer = null;
    }
    this.pendingP2pInboundFrames.length = 0;
    this.pendingP2pInboundBytes = 0;
    if (this.p2pHelper) {
      const helper = this.p2pHelper;
      this.p2pHelper = null;
      helper.close();
    }

    this.preJoinQueue.length = 0;
    this.initiatorHs?.destroy();
    this.initiatorHs = null;
    zeroBytes(this.pendingClientHello);
    this.pendingClientHello = null;
    this.responderHs?.destroy();
    this.responderHs = null;
    this.session?.close();
    zeroBytes(this.psk);
    this.psk = null;

    if (!this.connectedSettled) {
      this.connectedSettled = true;
      this.rejectConnected(
        new Error(
          this.unexpectedRoomFrameError
            ? `Channel closed before connected: ${this.unexpectedRoomFrameError}`
            : "Channel closed before connected",
        ),
      );
    }

    for (const [, resolve] of this.pendingAcks) {
      resolve(false);
    }
    this.pendingAcks.clear();

    if (closeSocket) {
      try {
        if (this.ws.readyState === WebSocket.CONNECTING) {
          safeTerminateSocket(this.ws);
        } else if (this.ws.readyState === WebSocket.OPEN) {
          // Never echo caller-supplied close reasons to the relay in plaintext.
          this.ws.close(1000, "closed");
        }
      } catch {
        // Ignore close error.
      }
    }

    this.wakeAllRecvWaiters();
    this.emit("closed", { reason });
  }
}
