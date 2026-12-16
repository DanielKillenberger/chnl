import {
  type ChannelEnvelope,
  ChannelSession,
  decodeRoomGroupFrom,
  decodeRoomPeerEvent,
  decodeRoomPeerFrame,
  decodeRoomWelcome,
  deriveRoomP2pAlpn,
  deriveRoomSas,
  encodeRoomMulticast,
  encodeRoomPeerFrame,
  formatPeerId,
  FRAME_CLIENT_HELLO,
  FRAME_DATA,
  FRAME_GROUP_DATA,
  InitiatorHandshake,
  isValidGroupMaxPeers,
  isValidIsoTimestamp,
  isValidMessageId,
  LocalSenderKey,
  MAX_GROUP_ENVELOPE_BYTES,
  MAX_GROUP_FRAME_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_ROOM_LIFETIME_JOINS,
  normalizePeerName,
  ARTIFACT_CAP_ACK_ID,
  type ArtifactEnvelope,
  isArtifactEnvelope,
  P2P_CAP_ACK_ID,
  ProtocolError,
  RemoteSenderKey,
  ResponderHandshake,
  ROOM_TAG_CLOSED,
  ROOM_TAG_DESTROY,
  ROOM_TAG_GROUP_MSG,
  ROOM_TAG_LEAVE,
  ROOM_TAG_PEER_FRAME,
  ROOM_TAG_PEER_JOINED,
  ROOM_TAG_PEER_LEFT,
  ROOM_TAG_WELCOME,
  type SasFingerprint,
  utf8Encode,
  zeroBytes,
} from "@agentchannel/protocol";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import {
  AudienceChangedError,
  MAX_P2P_CUTOVER_BUFFER_BYTES,
  MAX_PRE_JOIN_QUEUE,
  MAX_RECV_BATCH,
  MAX_UNREAD_BYTES,
  MAX_UNREAD_MESSAGES,
  type OpenedSocket,
  type PeerInfo,
  type PeerState,
  type ReceivedMessage,
  type RecvOptions,
  type RecvResult,
  type RoomRosterEvent,
  type ArtifactEvent,
  type OutboundFlags,
  pickOutboundFlags,
  type SendOptions,
  type SendResult,
} from "./client.js";
import { type ChannelMode, type TransportKind } from "./config.js";
import { scanSecrets } from "./dlp.js";
import { sanitizeInboundText } from "./hygiene.js";
import {
  DEFAULT_P2P_TIMEOUT_MS,
  P2pMeshHelperProcess,
} from "./p2p-transport.js";

const MAX_ROSTER_EVENTS = 128;
const SILENT_WELCOME_PEER_GRACE_MS = 1_500;
const PAIRWISE_FRAME_OVERHEAD_BYTES = 1 + 8 + 16; // FRAME_DATA + u64 seq + Poly1305 tag
const GROUP_FRAME_OVERHEAD_BYTES = 1 + 4 + 8 + 16; // FRAME_GROUP_DATA + u32 epoch + u64 seq + Poly1305 tag
const PEER_ID_SYNTAX_RE = /^p[1-9]\d*$/;
const FRAME_REKEY_TRIGGER = 0x04; // 1-byte WS signal from post-cutover responder asking initiator to re-handshake on relay
const PAIR_RECOVERY_WAIT_MS = 5_000;

interface BufferedInboundMessage {
  readonly message: ReceivedMessage;
  readonly bytes: number;
}

interface RemotePeerEntry {
  readonly peerNum: number;
  readonly peerId: string;
  readonly pairRole: "initiator" | "responder";
  stage: "handshaking" | "connected" | "failed";
  initiatorHs: InitiatorHandshake | null;
  responderHs: ResponderHandshake | null;
  responderStage: "await_hello" | "await_ready" | "done";
  session: ChannelSession | null;
  remoteSenderKey: RemoteSenderKey | null;
  senderKeySent: boolean;
  authenticated: boolean;
  name?: string;
  /** File-transfer capability, valid only for the current pairwise session. */
  remoteArtifactCap: boolean;
  remoteArtifactSpoken: boolean;

  // Per-pair direct P2P QUIC promotion state
  remoteP2pCapReceived: boolean;
  localOfferSent: boolean;
  remoteP2pOffer: { endpoint_id: string; addrs: readonly string[] } | null;
  p2pConnecting: boolean;
  p2pFailed: boolean;
  localQuicReady: boolean;
  remoteQuicReady: boolean;
  outboundCutoverSent: boolean;
  inboundCutoverDone: boolean;
  sentCutoverAck: boolean;
  peerCutoverAcked: boolean;
  outboundTransport: "relay" | "p2p";
  activeTransport: "relay" | "p2p";
  p2pRecoveryStarted: boolean;
  recovering: boolean;
  recoveryPromise: Promise<void> | null;
  resolveRecovery: (() => void) | null;
  readonly pendingP2pInboundFrames: Uint8Array[];
  pendingP2pInboundBytes: number;
}

export interface GroupRoomPeerParams {
  readonly channelId: string;
  readonly role: "initiator" | "responder";
  readonly maxPeers: number;
  readonly name?: string;
  readonly mode: ChannelMode;
  readonly p2pBinaryPath: string | null;
  readonly p2pTimeoutMs: number;
  readonly p2pStun: boolean;
  readonly artifactReceive?: boolean;
  readonly inviteUrl: string | null;
  readonly publicUrl: string;
  readonly expiresAt: string;
  readonly purpose?: string;
  readonly ws: WebSocket;
  readonly openedSocket: OpenedSocket;
  readonly psk: Uint8Array;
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
  ws.on("error", () => {});
  try {
    ws.terminate();
  } catch {
    // Ignore terminate errors
  }
}

export class GroupRoomPeer extends EventEmitter {
  readonly channelId: string;
  readonly role: "initiator" | "responder";
  readonly maxPeers: number;
  readonly mode: ChannelMode;
  readonly publicUrl: string;
  readonly expiresAt: string;
  readonly purpose?: string;
  readonly name?: string;

  private inviteUrl: string | null;
  private readonly ws: WebSocket;
  private psk: Uint8Array | null;
  private readonly roomSas: SasFingerprint;
  private readonly roomP2pAlpn: string;
  private myPeerNum = 0;
  private myPeerId = "p1";
  private ownerPeerNum = 1;
  private welcomeReceived = false;
  private localSenderKey: LocalSenderKey | null = null;
  private initialWelcomePeers = new Set<number>();
  private initialWelcomeCount = 0;
  private initialFailedCount = 0;
  private initialAuthFailureMessage: string | null = null;
  private welcomeGraceTimer: NodeJS.Timeout | null = null;
  private readonly failedPeerNums = new Set<number>();
  private readonly retiredPeerNums = new Set<number>();

  private state: PeerState = "waiting";
  private closedReason?: string;
  private localProtocolError: string | null = null;
  private connectedAt: number | null = null;
  private hasSentOutbound = false;
  private hasReceivedInbound = false;

  // Per-room single iroh Endpoint mesh helper
  private readonly p2pBinaryPath: string | null;
  private readonly artifactReceive: boolean;
  private readonly p2pTimeoutMs: number;
  private readonly p2pStun: boolean;
  private currentTransport: TransportKind = "relay";
  private meshHelperState: "idle" | "spawning" | "ready" | "failed" = "idle";
  private meshHelper: P2pMeshHelperProcess | null = null;
  private localMeshEndpointId: string | null = null;
  private localMeshAddrs: string[] | null = null;
  private p2pUpgradeStartedAt: number | null = null;
  private upgradeLatencyMs?: number;
  private ttlTimer: NodeJS.Timeout | null = null;

  private readonly remotePeers = new Map<number, RemotePeerEntry>();
  private readonly preJoinQueue: ReceivedMessage[] = [];
  private readonly unread: BufferedInboundMessage[] = [];
  private unreadBytes = 0;
  private externalUnreadStats: (() => { count: number; bytes: number }) | null = null;
  private readonly pendingRosterEvents: RoomRosterEvent[] = [];
  private readonly recvWaiters = new Set<() => void>();
  private readonly pendingAcks = new Map<string, (delivered: boolean) => void>();

  private readonly welcomePromise: Promise<void>;
  private resolveWelcome!: () => void;
  private rejectWelcome!: (err: Error) => void;
  private welcomeSettled = false;

  private readonly connectedPromise: Promise<void>;
  private resolveConnected!: () => void;
  private rejectConnected!: (err: Error) => void;
  private connectedSettled = false;

  constructor(params: GroupRoomPeerParams) {
    super();
    if (!isValidGroupMaxPeers(params.maxPeers)) {
      throw new ProtocolError(
        "INVALID_FRAME",
        `Invalid group room max_peers: ${String(params.maxPeers)}`,
      );
    }
    this.channelId = params.channelId;
    this.role = params.role;
    this.maxPeers = params.maxPeers;
    this.name = normalizePeerName(params.name);
    this.mode = params.mode;
    this.p2pBinaryPath = params.p2pBinaryPath;
    this.p2pTimeoutMs = params.p2pTimeoutMs || DEFAULT_P2P_TIMEOUT_MS;
    this.p2pStun = params.p2pStun;
    this.artifactReceive = params.artifactReceive === true;
    this.inviteUrl = params.inviteUrl;
    this.publicUrl = params.publicUrl;
    this.expiresAt = params.expiresAt;
    this.purpose = params.purpose;
    this.ws = params.ws;
    this.psk = new Uint8Array(params.psk);
    this.roomSas = deriveRoomSas(params.channelId, params.psk);
    this.roomP2pAlpn = deriveRoomP2pAlpn(params.channelId, params.psk);

    this.welcomePromise = new Promise<void>((resolve, reject) => {
      this.resolveWelcome = resolve;
      this.rejectWelcome = reject;
    });
    this.welcomePromise.catch(() => {});

    this.connectedPromise = new Promise<void>((resolve, reject) => {
      this.resolveConnected = resolve;
      this.rejectConnected = reject;
    });
    this.connectedPromise.catch(() => {});

    this.scheduleLocalExpiryTimer();
    this.attachSocketListeners(params.openedSocket);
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
        this.finalizeClose("ttl_expired", true, false);
      }
    }, remainingMs);
    this.ttlTimer.unref();
  }

  get url(): string {
    return this.inviteUrl ?? this.publicUrl;
  }

  releaseInviteUrl(): void {
    this.inviteUrl = null;
  }

  get peerId(): string {
    return this.myPeerId;
  }

  get isOwner(): boolean {
    return this.myPeerNum > 0 && this.myPeerNum === this.ownerPeerNum;
  }

  get status(): PeerState {
    return this.state;
  }

  get transport(): TransportKind {
    return this.currentTransport;
  }

  get p2pUpgradeLatencyMs(): number | undefined {
    return this.upgradeLatencyMs;
  }

  get p2pHelperSpawned(): boolean {
    return this.meshHelperState !== "idle";
  }

  get isRelaySocketOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  get fingerprint(): string | undefined {
    return this.roomSas.display;
  }

  get sasWords(): string | undefined {
    return this.roomSas.words;
  }

  get sasEmoji(): string | undefined {
    return this.roomSas.emoji;
  }

  get sasHex(): string | undefined {
    return this.roomSas.hex;
  }

  get closeReason(): string | undefined {
    return this.closedReason;
  }

  get queuedOutboundCount(): number {
    return this.preJoinQueue.length;
  }

  get unreadCount(): number {
    return this.unread.length;
  }

  get unreadByteLength(): number {
    return this.unreadBytes;
  }

  get peers(): PeerInfo[] {
    const out: PeerInfo[] = [];
    const sorted = [...this.remotePeers.values()].sort((a, b) => a.peerNum - b.peerNum);
    for (const entry of sorted) {
      if (entry.authenticated) {
        out.push({
          peer_id: entry.peerId,
          ...(entry.name ? { name: entry.name } : {}),
          transport: entry.activeTransport,
        });
      }
    }
    return out;
  }

  get peerCount(): number {
    if (this.state === "closed") {
      return 0;
    }
    return 1 + this.peers.length;
  }

  getSelfInfo(): PeerInfo {
    return {
      peer_id: this.myPeerId,
      ...(this.name ? { name: this.name } : {}),
    };
  }

  peekUnread(): ReceivedMessage[] {
    return this.unread.map((e) => e.message);
  }

  setExternalUnreadStats(fn: (() => { count: number; bytes: number }) | null): void {
    this.externalUnreadStats = fn;
  }

  clearUnread(): void {
    this.unread.length = 0;
    this.unreadBytes = 0;
  }

  drainUnread(): ReceivedMessage[] {
    const items = this.unread.splice(0, this.unread.length);
    this.unreadBytes = 0;
    return items.map((e) => e.message);
  }

  enqueueInitialMessage(text: string, flags: OutboundFlags = {}): ReceivedMessage {
    return this.enqueuePreJoinMessage(text, flags);
  }

  private formatClosedBeforeError(prefix: string): Error {
    return new Error(this.localProtocolError ? `${prefix}: ${this.localProtocolError}` : prefix);
  }

  async waitForWelcome(timeoutMs = 15_000): Promise<void> {
    if (this.state === "closed") {
      throw this.formatClosedBeforeError("Room closed before welcome");
    }
    if (this.welcomeReceived) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.welcomePromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Timed out waiting for room welcome")), timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (this.status === "closed") {
      throw this.formatClosedBeforeError("Room closed before welcome");
    }
  }

  async waitUntilConnected(timeoutMs = 15_000): Promise<void> {
    await this.waitForWelcome(timeoutMs);
    if (this.state === "closed") {
      throw this.formatClosedBeforeError("Room closed before connected");
    }
    if (this.connectedSettled) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.connectedPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Timed out waiting for room PQ handshakes to complete")),
            timeoutMs,
          );
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (this.status === "closed" && this.localProtocolError) {
      throw this.formatClosedBeforeError("Room closed before connected");
    }
  }

  private resolveTargetPeer(to: string): RemotePeerEntry {
    const trimmed = to.trim();
    if (!trimmed) {
      throw new Error("Target recipient `to` must not be empty");
    }
    const authenticated = [...this.remotePeers.values()].filter((p) => p.authenticated);
    // Reserve valid peer-ID syntax (`p1`, `p2`, ...) exclusively for ID lookup so a departed
    // peer_id can never silently resolve to another peer's display name.
    if (PEER_ID_SYNTAX_RE.test(trimmed)) {
      const byId = authenticated.find((p) => p.peerId === trimmed);
      if (!byId) {
        throw new Error("Unknown or disconnected recipient");
      }
      return byId;
    }
    const byName = authenticated.filter((p) => p.name === trimmed);
    if (byName.length === 1) {
      return byName[0]!;
    }
    if (byName.length > 1) {
      const ids = byName.map((p) => p.peerId).join(", ");
      throw new Error(
        `Multiple peers share that display name (${ids}). Specify the target peer_id instead.`,
      );
    }
    throw new Error("Unknown or disconnected recipient");
  }

  private assertEnvelopeFitsGroupFrame(
    envelope: object,
    overheadBytes: number,
    maxJsonBytes: number,
  ): void {
    const encodedJsonBytes = utf8Encode(JSON.stringify(envelope)).length;
    if (encodedJsonBytes > maxJsonBytes || encodedJsonBytes + overheadBytes > MAX_GROUP_FRAME_BYTES) {
      throw new ProtocolError(
        "MESSAGE_TOO_LARGE",
        `Encoded message exceeds ${MAX_GROUP_FRAME_BYTES} byte group frame limit`,
      );
    }
  }

  private async awaitPeerRecovery(entry: RemotePeerEntry, timeoutMs = PAIR_RECOVERY_WAIT_MS): Promise<void> {
    const pending = entry.recoveryPromise;
    if (!pending) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private getBroadcastRecipients(): RemotePeerEntry[] {
    return [...this.remotePeers.values()].filter(
      (p) => p.stage === "connected" && p.senderKeySent && !p.recovering,
    );
  }

  async send(text: string, ackTimeoutOrOptions?: number | SendOptions): Promise<SendResult> {
    if (utf8Encode(text).length > MAX_MESSAGE_BYTES) {
      throw new ProtocolError(
        "MESSAGE_TOO_LARGE",
        `Message exceeds maximum size of ${MAX_MESSAGE_BYTES} bytes`,
      );
    }

    const opts: SendOptions =
      typeof ackTimeoutOrOptions === "number"
        ? { ackTimeoutMs: ackTimeoutOrOptions }
        : (ackTimeoutOrOptions ?? {});
    const ackTimeoutMs = opts.ackTimeoutMs ?? 5_000;
    const flags = pickOutboundFlags(opts);

    if (this.state === "closed") {
      throw new Error("Channel is closed");
    }

    if (opts.to !== undefined) {
      const target = this.resolveTargetPeer(opts.to);
      if (target.recoveryPromise) {
        await this.awaitPeerRecovery(target);
      }
      if (this.status === "closed") {
        throw new Error("Channel is closed");
      }
      if (target.stage !== "connected" || !target.session) {
        throw new Error(`No encrypted session with peer ${target.peerId}`);
      }
      const messageId = randomUUID();
      const sentAt = new Date().toISOString();
      const dmEnvelope = {
        type: "msg" as const,
        id: messageId,
        text,
        sent_at: sentAt,
        to: target.peerId,
      };
      // Preflight encoded JSON + AEAD overhead against pairwise wire cap BEFORE advancing sequence!
      this.assertEnvelopeFitsGroupFrame(
        dmEnvelope,
        PAIRWISE_FRAME_OVERHEAD_BYTES,
        MAX_GROUP_FRAME_BYTES - PAIRWISE_FRAME_OVERHEAD_BYTES,
      );
      this.hasSentOutbound = true;
      const frame = target.session.encrypt(dmEnvelope);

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

      const sentTransport = target.outboundTransport;
      if (!this.sendPairFrame(target, frame)) {
        const resolver = this.pendingAcks.get(messageId);
        if (resolver) {
          this.pendingAcks.delete(messageId);
          resolver(false);
        }
        throw new Error(`Failed to send directed message to ${target.peerId}`);
      }

      const targetInfo: PeerInfo = {
        peer_id: target.peerId,
        ...(target.name ? { name: target.name } : {}),
      };
      this.emit("outgoing", {
        id: messageId,
        text,
        sent_at: sentAt,
        from: this.getSelfInfo(),
        to: targetInfo,
        ...flags,
      } satisfies ReceivedMessage);

      const delivered = await ackPromise;
      return {
        message_id: messageId,
        delivered,
        status: "sent",
        transport: sentTransport,
        to: targetInfo,
        recipient_count: 1,
      };
    }

    // If any connected peers are mid-PQ recovery back to relay, wait briefly so our next broadcast
    // encrypts under the resynchronized epoch and reaches them cleanly.
    const recoveringPeers = [...this.remotePeers.values()].filter(
      (p) => p.stage === "connected" && p.recoveryPromise !== null,
    );
    if (recoveringPeers.length > 0) {
      await Promise.all(recoveringPeers.map((p) => this.awaitPeerRecovery(p)));
      if (this.status === "closed") {
        throw new Error("Channel is closed");
      }
    }

    // Broadcast message: fan out to every connected peer that has received our active Sender Key
    // so distributed `next_seq` stays strictly in lockstep with actual fan-out.
    const broadcastRecipients = this.getBroadcastRecipients();
    if (opts.audience !== undefined) {
      // Checked against the peers this frame is about to be fanned out to, after every wait above:
      // a peer that connected since the approval (even one not yet listed in `peers`) stops the send.
      const approved = new Set(opts.audience);
      if (
        broadcastRecipients.length === 0 ||
        broadcastRecipients.some((p) => !approved.has(p.peerId))
      ) {
        throw new AudienceChangedError();
      }
    }
    if (broadcastRecipients.length === 0) {
      if (this.isOwner && this.state === "waiting") {
        const queued = this.enqueuePreJoinMessage(text, flags);
        return {
          message_id: queued.id,
          delivered: false,
          status: "queued_until_peer_joins",
          queued_count: this.preJoinQueue.length,
          transport: this.currentTransport,
          recipient_count: 0,
        };
      }
      throw new Error("No other authenticated peers are currently in the room.");
    }

    if (!this.localSenderKey) {
      throw new Error("Room Sender Key is not initialized yet");
    }

    const messageId = randomUUID();
    const sentAt = new Date().toISOString();
    const broadcastEnvelope = {
      type: "msg" as const,
      id: messageId,
      text,
      sent_at: sentAt,
    };
    this.assertEnvelopeFitsGroupFrame(
      broadcastEnvelope,
      GROUP_FRAME_OVERHEAD_BYTES,
      Math.min(MAX_GROUP_ENVELOPE_BYTES, MAX_GROUP_FRAME_BYTES - GROUP_FRAME_OVERHEAD_BYTES),
    );
    // Verify required transports are available before flushing or advancing Sender Key sequence.
    const needsRelay = broadcastRecipients.some(
      (p) => p.outboundTransport !== "p2p" || !this.meshHelper || this.meshHelper.isClosed(),
    );
    if (needsRelay && this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Room relay WebSocket is not open; broadcast could not be sent");
    }

    // Preserve strict FIFO ordering: flush any queued pre-join opening messages BEFORE sending newer broadcasts!
    if (this.preJoinQueue.length > 0) {
      this.flushPreJoinQueue();
    }

    this.hasSentOutbound = true;
    const groupFrame = this.localSenderKey.encryptBroadcast(broadcastEnvelope);
    this.fanOutGroupFrame(groupFrame, broadcastRecipients);

    this.emit("outgoing", {
      id: messageId,
      text,
      sent_at: sentAt,
      from: this.getSelfInfo(),
      ...flags,
    } satisfies ReceivedMessage);

    return {
      message_id: messageId,
      delivered: true,
      status: "sent",
      transport: this.currentTransport,
      recipient_count: broadcastRecipients.length,
    };
  }

  private fanOutGroupFrame(groupFrame: Uint8Array, recipients: readonly RemotePeerEntry[]): void {
    if (recipients.length > this.maxPeers - 1) {
      throw new ProtocolError(
        "INVALID_FRAME",
        `Group broadcast recipient count (${recipients.length}) exceeds room capacity (${this.maxPeers - 1})`,
      );
    }
    const p2pPeers: RemotePeerEntry[] = [];
    const relayTargets: number[] = [];
    for (const peer of recipients) {
      if (peer.outboundTransport === "p2p" && this.meshHelper && !this.meshHelper.isClosed()) {
        p2pPeers.push(peer);
      } else {
        relayTargets.push(peer.peerNum);
      }
    }

    if (p2pPeers.length > 0) {
      const p2pTargets = p2pPeers.map((p) => p.peerNum);
      const sentMesh =
        this.meshHelper && !this.meshHelper.isClosed()
          ? this.meshHelper.sendBroadcastFrame(p2pTargets, groupFrame)
          : false;
      if (!sentMesh) {
        // Mesh write failed; trigger authenticated PQ recovery on WS for affected peers and fail this send cleanly.
        for (const peer of p2pPeers) {
          this.recoverPairOnRelay(peer);
        }
        throw new Error("Failed to transmit group broadcast over P2P mesh; initiating relay recovery");
      }
    }

    if (relayTargets.length > 0) {
      if (this.ws.readyState !== WebSocket.OPEN) {
        throw new Error("Room relay WebSocket is not open; broadcast could not be sent");
      }
      this.ws.send(
        encodeRoomMulticast(relayTargets, groupFrame, {
          maxPeers: this.maxPeers,
          senderPeerNum: this.myPeerNum,
        }),
        { binary: true },
      );
    }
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
    return taken.map((e) => e.message);
  }

  private takeRosterEvents(): RoomRosterEvent[] {
    if (this.pendingRosterEvents.length === 0) {
      return [];
    }
    return this.pendingRosterEvents.splice(0, this.pendingRosterEvents.length);
  }

  async recv(timeoutSeconds = 60, _options: RecvOptions = {}): Promise<RecvResult> {
    const buildResult = (
      messages: ReceivedMessage[],
      timedOut: boolean,
      events: RoomRosterEvent[],
    ): RecvResult => {
      const topEvent = events[events.length - 1]?.type;
      return {
        status: this.state,
        ...(topEvent ? { event: topEvent } : {}),
        ...(events.length > 0 ? { events } : {}),
        peer_joined: this.connectedAt !== null,
        peer_connected: this.state === "connected" && this.peers.length > 0,
        mode: this.mode,
        transport: this.currentTransport,
        max_peers: this.maxPeers,
        peer_id: this.myPeerId,
        peers: this.peers,
        fingerprint: this.roomSas.display,
        fingerprint_hex: this.roomSas.hex,
        messages,
        ...(this.closedReason ? { closed_reason: this.closedReason } : {}),
        timed_out: timedOut,
      };
    };

    if (this.unread.length > 0 || this.pendingRosterEvents.length > 0) {
      return buildResult(this.takeUnread(), false, this.takeRosterEvents());
    }

    if (this.state === "closed") {
      return buildResult([], false, []);
    }

    const timeoutMs = Math.max(0, Math.round(timeoutSeconds * 1000));
    if (timeoutMs === 0) {
      return buildResult([], true, []);
    }

    const deadline = Date.now() + timeoutMs;
    while (
      this.unread.length === 0 &&
      this.pendingRosterEvents.length === 0 &&
      this.status !== "closed"
    ) {
      const now = Date.now();
      const remaining = deadline - now;
      if (remaining <= 0) {
        break;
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
        }, remaining);
        timer.unref();
        this.recvWaiters.add(onWake);
      });
    }

    if (this.unread.length > 0 || this.pendingRosterEvents.length > 0) {
      return buildResult(this.takeUnread(), false, this.takeRosterEvents());
    }

    if (this.status === "closed") {
      return buildResult([], false, []);
    }

    return buildResult([], true, []);
  }

  /** Gracefully leaves the room without destroying it for remaining peers. */
  async leave(reason?: string): Promise<void> {
    if (this.state === "closed") {
      this.clearUnread();
      return;
    }

    for (const entry of this.remotePeers.values()) {
      if (entry.stage === "connected" && entry.session) {
        try {
          const frame = entry.session.encrypt(
            reason ? { type: "leave", reason } : { type: "leave" },
          );
          this.sendPairFrame(entry, frame);
        } catch {
          // Best-effort encrypted leave notice
        }
      }
    }

    if (this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(new Uint8Array([ROOM_TAG_LEAVE]), { binary: true });
      } catch {
        // Best-effort leave signal to DO
      }
    }

    this.finalizeClose(reason ?? "left_room", true, true);
  }

  /**
   * Opener burns the entire room immediately (and retires the channel ID).
   * Non-openers cannot burn a multi-agent room; calling close() performs a safe local leave.
   */
  async close(reason?: string): Promise<void> {
    if (this.state === "closed") {
      this.clearUnread();
      return;
    }

    if (!this.isOwner) {
      await this.leave(reason ?? "closed_by_local");
      return;
    }

    for (const entry of this.remotePeers.values()) {
      if (entry.stage === "connected" && entry.session) {
        try {
          const frame = entry.session.encrypt(
            reason ? { type: "close", reason } : { type: "close" },
          );
          this.sendPairFrame(entry, frame);
        } catch {
          // Best-effort encrypted close notice
        }
      }
    }

    if (this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(new Uint8Array([ROOM_TAG_DESTROY]), { binary: true });
      } catch {
        // Best-effort room destroy to DO
      }
    }

    this.finalizeClose(reason ?? "closed_by_local", true, true);
  }

  private enqueuePreJoinMessage(text: string, flags: OutboundFlags = {}): ReceivedMessage {
    if (this.state === "closed") {
      throw new Error("Channel is closed");
    }
    if (this.preJoinQueue.length >= MAX_PRE_JOIN_QUEUE) {
      throw new Error(
        `Pre-join outbound queue is full (max ${MAX_PRE_JOIN_QUEUE} messages). Wait for a peer to join before sending more.`,
      );
    }
    const item: ReceivedMessage = {
      id: randomUUID(),
      text,
      sent_at: new Date().toISOString(),
      from: this.getSelfInfo(),
      ...pickOutboundFlags(flags),
    };
    // Preflight encoded JSON + AEAD overhead BEFORE accepting into the pre-join queue!
    this.assertEnvelopeFitsGroupFrame(
      { type: "msg", id: item.id, text: item.text, sent_at: item.sent_at },
      GROUP_FRAME_OVERHEAD_BYTES,
      Math.min(MAX_GROUP_ENVELOPE_BYTES, MAX_GROUP_FRAME_BYTES - GROUP_FRAME_OVERHEAD_BYTES),
    );
    this.preJoinQueue.push(item);
    this.hasSentOutbound = true;
    return item;
  }

  private flushPreJoinQueue(): void {
    if (this.preJoinQueue.length === 0 || !this.localSenderKey) {
      return;
    }
    const ready = this.getBroadcastRecipients();
    if (ready.length === 0) {
      return;
    }
    const queued = this.preJoinQueue.splice(0, this.preJoinQueue.length);
    for (const item of queued) {
      const groupFrame = this.localSenderKey.encryptBroadcast({
        type: "msg",
        id: item.id,
        text: item.text,
        sent_at: item.sent_at,
      });
      this.fanOutGroupFrame(groupFrame, ready);
      this.emit("outgoing", {
        ...item,
        from: this.getSelfInfo(),
      } satisfies ReceivedMessage);
    }
  }

  private attachSocketListeners(openedSocket: OpenedSocket): void {
    const onMessage = (data: WebSocket.RawData, isBinary: boolean) => {
      if (this.state === "closed") {
        return;
      }
      if (!isBinary) {
        this.finalizeClose("protocol_error: non-binary frame", true, false, true);
        return;
      }
      this.handleWsFrame(toUint8Array(data));
    };

    openedSocket.detachEarly();
    this.ws.on("message", onMessage);

    this.ws.on("close", (code) => {
      // Never copy untrusted relay WebSocket close reasons into local error/close state.
      this.finalizeClose(this.closedReason ?? `ws_close_${code}`, false);
    });

    this.ws.on("error", () => {
      this.finalizeClose(this.closedReason ?? "ws_error", false);
    });

    for (const early of openedSocket.earlyMessages) {
      onMessage(early.data, early.isBinary);
    }
    openedSocket.earlyMessages.length = 0;
  }

  private handleWsFrame(frame: Uint8Array): void {
    if (frame.length === 0) {
      this.finalizeClose("protocol_error: empty frame", true, false, true);
      return;
    }

    const tag = frame[0]!;
    try {
      if (!this.welcomeReceived) {
        if (tag !== ROOM_TAG_WELCOME) {
          throw new ProtocolError("INVALID_FRAME", "Expected ROOM_WELCOME as first room frame");
        }
        const welcome = decodeRoomWelcome(frame);
        if (welcome.maxPeers !== this.maxPeers) {
          throw new ProtocolError(
            "INVALID_FRAME",
            `ROOM_WELCOME max_peers mismatch (got ${welcome.maxPeers}, expected ${this.maxPeers})`,
          );
        }
        if (welcome.peerNums.length > this.maxPeers - 1) {
          throw new ProtocolError(
            "INVALID_FRAME",
            `ROOM_WELCOME peer count (${welcome.peerNums.length}) exceeds room capacity (${this.maxPeers - 1})`,
          );
        }
        this.myPeerNum = welcome.myPeerNum;
        this.myPeerId = welcome.myPeerId;
        this.ownerPeerNum = welcome.ownerPeerNum;
        this.welcomeReceived = true;
        this.localSenderKey = new LocalSenderKey({
          channelId: this.channelId,
          senderPeerId: this.myPeerId,
        });
        this.initialWelcomePeers = new Set(welcome.peerNums);
        this.initialWelcomeCount = welcome.peerNums.length;

        if (!this.welcomeSettled) {
          this.welcomeSettled = true;
          this.resolveWelcome();
        }

        if (welcome.peerNums.length === 0) {
          // Opener (or lone peer) waits for others; if responder joined an empty room, unblock join().
          if (this.role === "responder") {
            this.markConnectedIfReady();
          }
          return;
        }

        for (const peerNum of welcome.peerNums) {
          this.startPeerHandshake(peerNum);
        }
        return;
      }

      if (tag === ROOM_TAG_PEER_JOINED) {
        const ev = decodeRoomPeerEvent(frame);
        if (ev.peerNum !== this.myPeerNum && !this.remotePeers.has(ev.peerNum)) {
          if (this.retiredPeerNums.has(ev.peerNum)) {
            throw new ProtocolError(
              "INVALID_FRAME",
              `ROOM_PEER_JOINED reused retired peer number ${ev.peerNum}`,
            );
          }
          if (this.remotePeers.size >= this.maxPeers - 1) {
            throw new ProtocolError(
              "INVALID_FRAME",
              `ROOM_PEER_JOINED exceeds room capacity (${this.maxPeers} max_peers)`,
            );
          }
          this.startPeerHandshake(ev.peerNum);
        }
        return;
      }

      if (tag === ROOM_TAG_PEER_LEFT) {
        const ev = decodeRoomPeerEvent(frame);
        this.handleRemotePeerLeft(ev.peerNum);
        return;
      }

      if (tag === ROOM_TAG_CLOSED) {
        this.finalizeClose("closed_by_owner", true);
        return;
      }

      if (tag === ROOM_TAG_PEER_FRAME) {
        const { peerNum, payload } = decodeRoomPeerFrame(frame);
        this.handlePairRelayPayload(peerNum, payload);
        return;
      }

      if (tag === ROOM_TAG_GROUP_MSG) {
        const { fromPeerNum, payload } = decodeRoomGroupFrom(frame);
        this.handleIncomingGroupPayload(fromPeerNum, payload, "relay");
        return;
      }

      throw new ProtocolError("INVALID_FRAME", `Unknown room frame tag: 0x${tag.toString(16)}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "protocol_error";
      this.finalizeClose(`protocol_error: ${msg}`, true, false, true);
    }
  }

  private startPeerHandshake(peerNum: number): void {
    if (
      !this.psk ||
      peerNum === this.myPeerNum ||
      this.remotePeers.has(peerNum) ||
      this.failedPeerNums.has(peerNum) ||
      this.retiredPeerNums.has(peerNum)
    ) {
      return;
    }
    if (this.remotePeers.size >= this.maxPeers - 1) {
      throw new ProtocolError(
        "INVALID_FRAME",
        `Room peer count exceeds capacity (${this.maxPeers} max_peers)`,
      );
    }
    if (1 + this.remotePeers.size + this.retiredPeerNums.size >= MAX_ROOM_LIFETIME_JOINS) {
      throw new ProtocolError(
        "INVALID_FRAME",
        `Room lifetime peer admission budget (${MAX_ROOM_LIFETIME_JOINS}) exceeded`,
      );
    }
    const peerId = formatPeerId(peerNum);
    const pairRole: "initiator" | "responder" = this.myPeerNum < peerNum ? "initiator" : "responder";
    const pairContext = { peerA: this.myPeerId, peerB: peerId };

    const entry: RemotePeerEntry = {
      peerNum,
      peerId,
      pairRole,
      stage: "handshaking",
      initiatorHs: null,
      responderHs: null,
      responderStage: "await_hello",
      session: null,
      remoteSenderKey: null,
      senderKeySent: false,
      authenticated: false,
      remoteArtifactCap: false,
      remoteArtifactSpoken: false,
      remoteP2pCapReceived: false,
      localOfferSent: false,
      remoteP2pOffer: null,
      p2pConnecting: false,
      p2pFailed: false,
      localQuicReady: false,
      remoteQuicReady: false,
      outboundCutoverSent: false,
      inboundCutoverDone: false,
      sentCutoverAck: false,
      peerCutoverAcked: false,
      outboundTransport: "relay",
      activeTransport: "relay",
      p2pRecoveryStarted: false,
      recovering: false,
      recoveryPromise: null,
      resolveRecovery: null,
      pendingP2pInboundFrames: [],
      pendingP2pInboundBytes: 0,
    };

    if (pairRole === "initiator") {
      const hs = new InitiatorHandshake({
        channelId: this.channelId,
        psk: this.psk,
        pairContext,
      });
      entry.initiatorHs = hs;
      this.remotePeers.set(peerNum, entry);
      const clientHello = hs.createClientHello();
      if (this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(encodeRoomPeerFrame(peerNum, clientHello), { binary: true });
      }
    } else {
      entry.responderHs = new ResponderHandshake({
        channelId: this.channelId,
        psk: this.psk,
        pairContext,
      });
      this.remotePeers.set(peerNum, entry);
    }
  }

  private rotateAndRedistributeSenderKey(): void {
    if (!this.localSenderKey || this.localSenderKey.isClosed()) {
      return;
    }
    const nextDist = this.localSenderKey.rotate();
    for (const remaining of this.remotePeers.values()) {
      if (remaining.stage === "connected" && !remaining.recovering && remaining.session) {
        try {
          const frame = remaining.session.encrypt({
            type: "sender_key",
            epoch: nextDist.epoch,
            key: nextDist.key,
            next_seq: nextDist.next_seq,
            ...(this.name ? { name: this.name } : {}),
          });
          this.sendPairFrame(remaining, frame);
          remaining.senderKeySent = true;
        } catch {
          // Ignore dead peer during redistribution
        }
      }
    }
  }

  private failSinglePeer(entry: RemotePeerEntry, authFailureMessage?: string): void {
    const wasAuthenticated = entry.authenticated;
    const hadSenderKey = entry.senderKeySent || entry.authenticated;
    const leftName = entry.name;
    const leftPeerId = entry.peerId;
    const wasInitialWelcome = this.initialWelcomePeers.delete(entry.peerNum);

    if (wasInitialWelcome) {
      this.initialFailedCount += 1;
      if (authFailureMessage && this.initialAuthFailureMessage === null) {
        this.initialAuthFailureMessage = authFailureMessage;
      }
    }

    this.failedPeerNums.add(entry.peerNum);
    this.retiredPeerNums.add(entry.peerNum);
    this.remotePeers.delete(entry.peerNum);
    entry.stage = "failed";
    entry.authenticated = false;
    entry.senderKeySent = false;
    entry.recovering = false;
    entry.resolveRecovery?.();
    entry.resolveRecovery = null;
    entry.recoveryPromise = null;
    entry.initiatorHs?.destroy();
    entry.initiatorHs = null;
    entry.responderHs?.destroy();
    entry.responderHs = null;
    entry.session?.close();
    entry.session = null;
    entry.remoteSenderKey?.close();
    entry.remoteSenderKey = null;
    entry.pendingP2pInboundFrames.length = 0;
    entry.pendingP2pInboundBytes = 0;
    this.meshHelper?.removePeer(entry.peerNum);

    if (hadSenderKey) {
      this.rotateAndRedistributeSenderKey();
    }

    if (wasAuthenticated) {
      const leftEvent: RoomRosterEvent = {
        type: "peer_left",
        peer_id: leftPeerId,
        ...(leftName ? { name: leftName } : {}),
        at: new Date().toISOString(),
      };
      this.pushRosterEvent(leftEvent);
      this.emit("peer_left", {
        peer_id: leftPeerId,
        ...(leftName ? { name: leftName } : {}),
        peer_count: this.peerCount,
        max_peers: this.maxPeers,
        at: leftEvent.at,
      });
    }

    this.updateAggregateTransport();
    this.maybeResolveJoinHandshakes();
  }

  private handlePairRelayPayload(fromPeerNum: number, payload: Uint8Array): void {
    let entry = this.remotePeers.get(fromPeerNum);
    if (!entry) {
      // Never re-admit a retired/failed peer via late or raced frames.
      if (this.retiredPeerNums.has(fromPeerNum) || this.failedPeerNums.has(fromPeerNum)) {
        return;
      }
      // Peer frame raced slightly ahead of ROOM_PEER_JOINED; only accept if responder
      if (this.myPeerNum > fromPeerNum && this.psk) {
        this.startPeerHandshake(fromPeerNum);
        entry = this.remotePeers.get(fromPeerNum);
      }
    }
    if (!entry || entry.stage === "failed") {
      return;
    }

    if (entry.stage === "handshaking") {
      try {
        if (entry.pairRole === "initiator" && entry.initiatorHs) {
          const { readyFrame, session } = entry.initiatorHs.processServerHello(payload);
          entry.initiatorHs = null;
          entry.session = session;
          entry.stage = "connected";
          if (this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(encodeRoomPeerFrame(entry.peerNum, readyFrame), { binary: true });
          }
          this.onPairConnected(entry);
          return;
        }
        if (entry.pairRole === "responder" && entry.responderHs) {
          if (entry.responderStage === "await_hello") {
            const serverHello = entry.responderHs.processClientHello(payload);
            entry.responderStage = "await_ready";
            if (this.ws.readyState === WebSocket.OPEN) {
              this.ws.send(encodeRoomPeerFrame(entry.peerNum, serverHello), { binary: true });
            }
            return;
          }
          if (entry.responderStage === "await_ready") {
            const session = entry.responderHs.processReady(payload);
            entry.responderHs = null;
            entry.responderStage = "done";
            entry.session = session;
            entry.stage = "connected";
            this.onPairConnected(entry);
            return;
          }
        }
      } catch (err) {
        // Wrong PSK, cross-wired handshake, or malformed peer: isolate ONLY this peer!
        // If we are a joiner failing against ALL welcome peers, maybeResolveJoinHandshakes()
        // inside failSinglePeer() rejects the join instead of resolving with an empty roster.
        const msg = err instanceof Error ? err.message : "handshake_auth_failed";
        this.failSinglePeer(entry, msg);
      }
      return;
    }

    if (entry.stage === "connected" && entry.recovering) {
      // Ignore duplicate 1-byte rekey trigger if both sides noticed QUIC drop simultaneously.
      if (payload.byteLength === 1 && payload[0] === FRAME_REKEY_TRIGGER) {
        return;
      }
      // Ignore stale pre-recovery old-session data/cutover frames (0x10) that were still in flight
      // on the ordered WebSocket before the remote peer began its recovery handshake.
      if (
        payload[0] === FRAME_DATA &&
        (entry.pairRole === "initiator" || entry.responderStage === "await_hello")
      ) {
        return;
      }
      try {
        if (entry.pairRole === "initiator" && entry.initiatorHs) {
          const { readyFrame, session } = entry.initiatorHs.processServerHello(payload);
          entry.initiatorHs = null;
          entry.session = session;
          if (this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(encodeRoomPeerFrame(entry.peerNum, readyFrame), { binary: true });
          }
          this.onPairRecovered(entry);
          return;
        }
        if (entry.pairRole === "responder" && entry.responderHs) {
          if (entry.responderStage === "await_hello") {
            const serverHello = entry.responderHs.processClientHello(payload);
            entry.responderStage = "await_ready";
            if (this.ws.readyState === WebSocket.OPEN) {
              this.ws.send(encodeRoomPeerFrame(entry.peerNum, serverHello), { binary: true });
            }
            return;
          }
          if (entry.responderStage === "await_ready") {
            const session = entry.responderHs.processReady(payload);
            entry.responderHs = null;
            entry.responderStage = "done";
            entry.session = session;
            this.onPairRecovered(entry);
            return;
          }
        }
      } catch {
        this.failSinglePeer(entry);
      }
      return;
    }

    if (entry.stage === "connected" && entry.session) {
      const hadP2pCutover =
        entry.inboundCutoverDone || entry.outboundCutoverSent || entry.activeTransport === "p2p";
      if (hadP2pCutover && !entry.p2pRecoveryStarted) {
        // Responder noticed post-cutover QUIC drop first and sent 1-byte rekey trigger.
        if (
          entry.pairRole === "initiator" &&
          payload.byteLength === 1 &&
          payload[0] === FRAME_REKEY_TRIGGER
        ) {
          this.recoverPairOnRelay(entry);
          return;
        }
        // Initiator noticed post-cutover QUIC drop first and sent fresh PQ ClientHello.
        if (entry.pairRole === "responder" && payload[0] === FRAME_CLIENT_HELLO) {
          this.recoverPairOnRelay(entry, payload);
          return;
        }
      }
      if (entry.inboundCutoverDone) {
        this.failSinglePeer(entry);
        return;
      }
      try {
        const frameSeq = entry.session.getRecvExpectedSeq();
        const env = entry.session.decrypt(payload);
        this.handlePairEnvelope(entry, env, "relay", frameSeq);
      } catch {
        this.failSinglePeer(entry);
      }
    }
  }

  private onPairConnected(entry: RemotePeerEntry): void {
    if (!entry.session || !this.localSenderKey) {
      return;
    }
    // 1. Distribute our current Sender Key + encrypted display name over the pairwise PQ session.
    const dist = this.localSenderKey.getDistribution();
    const skFrame = entry.session.encrypt({
      type: "sender_key",
      epoch: dist.epoch,
      key: dist.key,
      next_seq: dist.next_seq,
      ...(this.name ? { name: this.name } : {}),
    });
    this.sendPairFrame(entry, skFrame);
    entry.senderKeySent = true;

    // 2. Advertise P2P capability over this pairwise PQ session if eligible.
    if (this.mode === "p2p" && this.p2pBinaryPath !== null) {
      const capFrame = entry.session.encrypt({ type: "ack", id: P2P_CAP_ACK_ID });
      this.sendPairFrame(entry, capFrame);
    }
    this.advertiseArtifactCapability(entry);
  }

  private advertiseArtifactCapability(entry: RemotePeerEntry): void {
    if (!this.artifactReceive || !entry.session) {
      return;
    }
    try {
      this.sendPairFrame(entry, entry.session.encrypt({ type: "ack", id: ARTIFACT_CAP_ACK_ID }));
    } catch {
      // Best-effort: without the advertisement the peer simply never offers files.
    }
  }

  get artifactCapablePeerIds(): string[] {
    return [...this.remotePeers.values()]
      .filter((p) => p.authenticated && p.session !== null && p.remoteArtifactCap)
      .map((p) => p.peerId);
  }

  sendArtifact(peerId: string, envelope: ArtifactEnvelope): boolean {
    const entry = [...this.remotePeers.values()].find((p) => p.peerId === peerId);
    if (
      this.state === "closed" ||
      !entry ||
      !entry.authenticated ||
      !entry.session ||
      entry.recovering
    ) {
      return false;
    }
    const initiates = envelope.type === "artifact_offer" || envelope.type === "artifact_data";
    if (!(entry.remoteArtifactCap || (!initiates && entry.remoteArtifactSpoken))) {
      return false;
    }
    try {
      return this.sendPairFrame(entry, entry.session.encrypt(envelope));
    } catch {
      return false;
    }
  }

  private sendPairFrame(entry: RemotePeerEntry, frame: Uint8Array): boolean {
    if (entry.outboundTransport === "p2p") {
      return this.meshHelper?.sendPeerFrame(entry.peerNum, frame) ?? false;
    }
    if (this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this.ws.send(encodeRoomPeerFrame(entry.peerNum, frame), { binary: true });
      return true;
    } catch {
      return false;
    }
  }

  private handlePairEnvelope(
    entry: RemotePeerEntry,
    envelope: ChannelEnvelope,
    source: "relay" | "p2p",
    frameSeq: bigint,
  ): void {
    if (envelope.type === "sender_key") {
      const nextSeq = BigInt(envelope.next_seq);
      if (!entry.remoteSenderKey) {
        entry.remoteSenderKey = new RemoteSenderKey({
          channelId: this.channelId,
          senderPeerId: entry.peerId,
          epoch: envelope.epoch,
          key: envelope.key,
          nextSeq,
        });
        entry.name =
          envelope.name !== undefined
            ? sanitizeInboundText(envelope.name).text.trim() || undefined
            : undefined;
        entry.authenticated = true;
        this.initialWelcomePeers.delete(entry.peerNum);

        const joinedEvent: RoomRosterEvent = {
          type: "peer_joined",
          peer_id: entry.peerId,
          ...(entry.name ? { name: entry.name } : {}),
          at: new Date().toISOString(),
        };
        if (this.state === "connected" || this.isOwner) {
          this.pushRosterEvent(joinedEvent);
        }
        this.emit("peer_joined", {
          peer_id: entry.peerId,
          ...(entry.name ? { name: entry.name } : {}),
          peer_count: this.peerCount,
          max_peers: this.maxPeers,
          at: joinedEvent.at,
        });

        this.updateAggregateTransport();
        this.maybeResolveJoinHandshakes();
      } else {
        entry.remoteSenderKey.updateKey({
          epoch: envelope.epoch,
          key: envelope.key,
          nextSeq,
        });
        if (envelope.name !== undefined) {
          entry.name = sanitizeInboundText(envelope.name).text.trim() || undefined;
        }
      }
      return;
    }

    if (envelope.type === "msg") {
      if (!entry.authenticated) {
        return;
      }
      if (
        !isValidMessageId(envelope.id) ||
        !isValidIsoTimestamp(envelope.sent_at) ||
        scanSecrets(envelope.id).detected
      ) {
        return;
      }
      const msgBytes = utf8Encode(envelope.text).length;
      const ext = this.externalUnreadStats?.() ?? { count: 0, bytes: 0 };
      if (
        this.unread.length + ext.count + 1 > MAX_UNREAD_MESSAGES ||
        this.unreadBytes + ext.bytes + msgBytes > MAX_UNREAD_BYTES
      ) {
        this.finalizeClose("inbound_queue_overflow", true);
        return;
      }

      if (entry.session) {
        try {
          const ackFrame = entry.session.encrypt({ type: "ack", id: envelope.id });
          this.sendPairFrame(entry, ackFrame);
        } catch {
          // Best-effort ack
        }
      }

      const received: ReceivedMessage = {
        id: envelope.id,
        text: envelope.text,
        sent_at: envelope.sent_at,
        from: {
          peer_id: entry.peerId,
          ...(entry.name ? { name: entry.name } : {}),
        },
        ...(envelope.to ? { to: this.getSelfInfo() } : {}),
      };
      this.pushUnreadMessage(received, msgBytes);
      return;
    }

    if (envelope.type === "ack") {
      if (envelope.id === P2P_CAP_ACK_ID) {
        if (this.mode === "p2p" && this.p2pBinaryPath !== null && !entry.remoteP2pCapReceived) {
          entry.remoteP2pCapReceived = true;
          this.ensureMeshHelperAndOffer(entry);
        }
        return;
      }
      if (envelope.id === ARTIFACT_CAP_ACK_ID) {
        entry.remoteArtifactCap = true;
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
      if (!entry.authenticated) {
        return;
      }
      entry.remoteArtifactSpoken = true;
      // Peer id only: a display name is peer-chosen text and must not ride in on an offer.
      this.emit("artifact", { from: { peer_id: entry.peerId }, envelope } satisfies ArtifactEvent);
      return;
    }

    if (envelope.type === "p2p_offer") {
      if (
        source !== "relay" ||
        this.mode !== "p2p" ||
        !entry.remoteP2pCapReceived ||
        entry.p2pFailed ||
        entry.remoteP2pOffer !== null
      ) {
        return;
      }
      entry.remoteP2pOffer = {
        endpoint_id: envelope.endpoint_id,
        addrs: envelope.addrs,
      };
      this.maybeConnectMeshPeer(entry);
      return;
    }

    if (envelope.type === "p2p_ready") {
      if (
        source !== "relay" ||
        this.mode !== "p2p" ||
        !entry.remoteP2pCapReceived ||
        entry.p2pFailed ||
        entry.remoteQuicReady
      ) {
        return;
      }
      entry.remoteQuicReady = true;
      this.maybeBeginPairCutover(entry);
      return;
    }

    if (envelope.type === "p2p_cutover") {
      if (
        source !== "relay" ||
        this.mode !== "p2p" ||
        !entry.remoteP2pCapReceived ||
        !entry.remoteQuicReady ||
        entry.inboundCutoverDone ||
        BigInt(envelope.last_ws_seq) !== frameSeq
      ) {
        throw new ProtocolError("INVALID_ENVELOPE", "Invalid or unexpected p2p_cutover barrier");
      }
      entry.inboundCutoverDone = true;

      // Drain buffered early QUIC frames from this peer in FIFO order (both pairwise and group).
      const queued = entry.pendingP2pInboundFrames.splice(0, entry.pendingP2pInboundFrames.length);
      entry.pendingP2pInboundBytes = 0;
      for (const frame of queued) {
        if (this.state === "closed" || entry.stage !== "connected") {
          return;
        }
        this.processIncomingP2pFrameForPeer(entry, frame);
      }

      if (this.state === "closed" || entry.stage !== "connected") {
        return;
      }
      this.maybeSendPairCutoverAck(entry);
      this.maybeCompletePairCutover(entry);
      return;
    }

    if (envelope.type === "p2p_cutover_ack") {
      if (source !== "p2p" || !entry.outboundCutoverSent || entry.peerCutoverAcked) {
        return;
      }
      entry.peerCutoverAcked = true;
      this.maybeCompletePairCutover(entry);
      return;
    }

    if (envelope.type === "leave") {
      const safeReason =
        envelope.reason !== undefined
          ? sanitizeInboundText(envelope.reason).text.trim() || undefined
          : undefined;
      void safeReason;
      this.handleRemotePeerLeft(entry.peerNum);
      return;
    }

    if (envelope.type === "close") {
      const safeReason =
        envelope.reason !== undefined
          ? sanitizeInboundText(envelope.reason).text.trim() || undefined
          : undefined;
      // Only the room owner can destroy the entire room via encrypted close envelope.
      if (entry.peerNum === this.ownerPeerNum) {
        this.finalizeClose(safeReason ?? "closed_by_owner", true);
      } else {
        this.handleRemotePeerLeft(entry.peerNum);
      }
    }
  }

  private handleIncomingGroupPayload(
    fromPeerNum: number,
    payload: Uint8Array,
    source: "relay" | "p2p",
  ): void {
    const entry = this.remotePeers.get(fromPeerNum);
    if (!entry || entry.stage !== "connected" || !entry.authenticated || !entry.remoteSenderKey) {
      return;
    }
    if (source === "relay" && entry.inboundCutoverDone) {
      return;
    }
    try {
      const env = entry.remoteSenderKey.decryptBroadcast(payload, fromPeerNum);
      if (
        !isValidMessageId(env.id) ||
        !isValidIsoTimestamp(env.sent_at) ||
        scanSecrets(env.id).detected
      ) {
        return;
      }
      const msgBytes = utf8Encode(env.text).length;
      const ext = this.externalUnreadStats?.() ?? { count: 0, bytes: 0 };
      if (
        this.unread.length + ext.count + 1 > MAX_UNREAD_MESSAGES ||
        this.unreadBytes + ext.bytes + msgBytes > MAX_UNREAD_BYTES
      ) {
        this.finalizeClose("inbound_queue_overflow", true);
        return;
      }
      const received: ReceivedMessage = {
        id: env.id,
        text: env.text,
        sent_at: env.sent_at,
        from: {
          peer_id: entry.peerId,
          ...(entry.name ? { name: entry.name } : {}),
        },
      };
      this.pushUnreadMessage(received, msgBytes);
    } catch {
      // Reject tampered/replayed/wrong-epoch group frame without poisoning other peers.
    }
  }

  private handleRemotePeerLeft(peerNum: number): void {
    const entry = this.remotePeers.get(peerNum);
    this.failedPeerNums.delete(peerNum);
    if (!entry) {
      this.initialWelcomePeers.delete(peerNum);
      this.maybeResolveJoinHandshakes();
      return;
    }
    this.retiredPeerNums.add(peerNum);
    const wasAuthenticated = entry.authenticated;
    const hadSenderKey = entry.senderKeySent || entry.authenticated;
    const leftName = entry.name;
    const leftPeerId = entry.peerId;

    this.remotePeers.delete(peerNum);
    this.initialWelcomePeers.delete(peerNum);
    entry.stage = "failed";
    entry.authenticated = false;
    entry.senderKeySent = false;
    entry.recovering = false;
    entry.resolveRecovery?.();
    entry.resolveRecovery = null;
    entry.recoveryPromise = null;
    entry.initiatorHs?.destroy();
    entry.initiatorHs = null;
    entry.responderHs?.destroy();
    entry.responderHs = null;
    entry.session?.close();
    entry.session = null;
    entry.remoteSenderKey?.close();
    entry.remoteSenderKey = null;
    entry.pendingP2pInboundFrames.length = 0;
    entry.pendingP2pInboundBytes = 0;
    this.meshHelper?.removePeer(peerNum);

    // Forward & post-compromise hygiene: rotate our Sender Key (epoch + 1, fresh 32-byte key,
    // zeroing old key) whenever the departed peer was sent our Sender Key — even if it left
    // before returning its own Sender Key — so it cryptographically CANNOT decrypt future turns!
    if (hadSenderKey) {
      this.rotateAndRedistributeSenderKey();
    }

    if (wasAuthenticated) {
      const leftEvent: RoomRosterEvent = {
        type: "peer_left",
        peer_id: leftPeerId,
        ...(leftName ? { name: leftName } : {}),
        at: new Date().toISOString(),
      };
      this.pushRosterEvent(leftEvent);
      this.emit("peer_left", {
        peer_id: leftPeerId,
        ...(leftName ? { name: leftName } : {}),
        peer_count: this.peerCount,
        max_peers: this.maxPeers,
        at: leftEvent.at,
      });
    }

    this.updateAggregateTransport();
    this.maybeResolveJoinHandshakes();
  }

  private ensureMeshHelperAndOffer(entry: RemotePeerEntry): void {
    if (this.state === "closed" || this.mode !== "p2p" || !this.p2pBinaryPath) {
      return;
    }
    if (this.meshHelperState === "ready") {
      this.sendMeshOfferToPeer(entry);
      this.maybeConnectMeshPeer(entry);
      return;
    }
    if (this.meshHelperState === "spawning" || this.meshHelperState === "failed") {
      return;
    }

    this.meshHelperState = "spawning";
    this.p2pUpgradeStartedAt = Date.now();

    void P2pMeshHelperProcess.spawn({
      binaryPath: this.p2pBinaryPath,
      alpn: this.roomP2pAlpn,
      maxPeers: this.maxPeers,
      stun: this.p2pStun,
      timeoutMs: this.p2pTimeoutMs,
    }).then(
      ({ helper, endpointId, addrs }) => {
        if (this.state === "closed" || this.meshHelperState !== "spawning") {
          helper.close();
          return;
        }
        if (addrs.length === 0) {
          helper.close();
          this.meshHelperState = "failed";
          return;
        }

        this.meshHelper = helper;
        this.localMeshEndpointId = endpointId;
        this.localMeshAddrs = addrs.slice(0, 16);
        this.meshHelperState = "ready";

        helper.on("peer_connected", ({ peerId }: { peerId: number }) =>
          this.handleMeshPeerConnected(peerId),
        );
        helper.on("peer_failed", ({ peerId }: { peerId: number }) =>
          this.handleMeshPeerFailed(peerId),
        );
        helper.on("peer_disconnected", ({ peerId }: { peerId: number }) =>
          this.handleMeshPeerDisconnected(peerId),
        );
        helper.on("peer_frame", ({ peerId, frame }: { peerId: number; frame: Uint8Array }) =>
          this.handleIncomingMeshFrame(peerId, frame),
        );
        helper.on("closed", () => {
          this.meshHelper = null;
          if (this.meshHelperState !== "failed") {
            this.meshHelperState = "failed";
          }
          if (this.state !== "closed") {
            for (const peer of this.remotePeers.values()) {
              if (peer.stage !== "connected") continue;
              if (
                peer.outboundTransport === "p2p" ||
                peer.activeTransport === "p2p" ||
                peer.inboundCutoverDone ||
                peer.outboundCutoverSent
              ) {
                this.recoverPairOnRelay(peer);
              } else if (peer.p2pConnecting) {
                this.handleMeshPeerFailed(peer.peerNum);
              }
            }
          }
        });

        // Send offers to all peers that already advertised P2P capability
        for (const peer of this.remotePeers.values()) {
          if (peer.stage === "connected" && peer.remoteP2pCapReceived && !peer.p2pFailed) {
            this.sendMeshOfferToPeer(peer);
            this.maybeConnectMeshPeer(peer);
          }
        }
      },
      () => {
        this.meshHelperState = "failed";
      },
    );
  }

  private sendMeshOfferToPeer(entry: RemotePeerEntry): void {
    if (
      entry.localOfferSent ||
      entry.stage !== "connected" ||
      !entry.session ||
      !this.localMeshEndpointId ||
      !this.localMeshAddrs ||
      this.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    entry.localOfferSent = true;
    try {
      const offerFrame = entry.session.encrypt({
        type: "p2p_offer",
        endpoint_id: this.localMeshEndpointId,
        addrs: this.localMeshAddrs,
      });
      this.sendPairFrame(entry, offerFrame);
    } catch {
      entry.p2pFailed = true;
    }
  }

  private maybeConnectMeshPeer(entry: RemotePeerEntry): void {
    if (
      this.state === "closed" ||
      !this.meshHelper ||
      this.meshHelper.isClosed() ||
      entry.stage !== "connected" ||
      !entry.session ||
      !entry.localOfferSent ||
      !entry.remoteP2pOffer ||
      entry.p2pConnecting ||
      entry.p2pFailed ||
      entry.localQuicReady
    ) {
      return;
    }

    let authToken: string;
    try {
      authToken = entry.session.getP2pAuthToken();
    } catch {
      entry.p2pFailed = true;
      return;
    }

    entry.p2pConnecting = true;
    const ok = this.meshHelper.addPeer({
      peerId: entry.peerNum,
      role: entry.pairRole,
      peerEndpointId: entry.remoteP2pOffer.endpoint_id,
      peerAddrs: entry.remoteP2pOffer.addrs,
      authToken,
      timeoutMs: this.p2pTimeoutMs,
    });
    if (!ok) {
      entry.p2pConnecting = false;
      entry.p2pFailed = true;
    }
  }

  private handleMeshPeerConnected(peerNum: number): void {
    const entry = this.remotePeers.get(peerNum);
    if (!entry || entry.stage !== "connected" || !entry.session || entry.p2pFailed) {
      this.meshHelper?.removePeer(peerNum);
      return;
    }
    entry.p2pConnecting = false;
    entry.localQuicReady = true;
    if (this.ws.readyState === WebSocket.OPEN) {
      try {
        const readyFrame = entry.session.encrypt({ type: "p2p_ready" });
        this.ws.send(encodeRoomPeerFrame(entry.peerNum, readyFrame), { binary: true });
      } catch {
        entry.p2pFailed = true;
        this.meshHelper?.removePeer(peerNum);
        return;
      }
      this.maybeBeginPairCutover(entry);
    } else {
      entry.p2pFailed = true;
      this.meshHelper?.removePeer(peerNum);
    }
  }

  private handleMeshPeerFailed(peerNum: number): void {
    const entry = this.remotePeers.get(peerNum);
    if (!entry) {
      return;
    }
    entry.p2pConnecting = false;
    if (!entry.outboundCutoverSent && !entry.inboundCutoverDone) {
      entry.p2pFailed = true;
      entry.localQuicReady = false;
      entry.pendingP2pInboundFrames.length = 0;
      entry.pendingP2pInboundBytes = 0;
      // Only THIS peer stays on blind relay; all other pairs keep Direct P2P!
      this.updateAggregateTransport();
    }
  }

  /**
   * Authenticates a fresh pairwise X25519 + ML-KEM-768 + PSK session over the DO WebSocket and
   * rotates our Sender Key when an established QUIC leg drops, cleanly resynchronizing both
   * pairwise DM and group broadcast sequence numbers even if frames were lost in flight on QUIC.
   */
  private recoverPairOnRelay(entry: RemotePeerEntry, incomingClientHello?: Uint8Array): void {
    if (
      this.state === "closed" ||
      entry.stage !== "connected" ||
      entry.p2pRecoveryStarted ||
      !this.psk
    ) {
      return;
    }

    entry.p2pRecoveryStarted = true;
    entry.recovering = true;
    entry.p2pFailed = true;
    entry.p2pConnecting = false;
    entry.localQuicReady = false;
    entry.remoteQuicReady = false;
    entry.outboundCutoverSent = false;
    entry.inboundCutoverDone = false;
    entry.sentCutoverAck = false;
    entry.peerCutoverAcked = false;
    entry.outboundTransport = "relay";
    entry.activeTransport = "relay";
    entry.pendingP2pInboundFrames.length = 0;
    entry.pendingP2pInboundBytes = 0;
    this.meshHelper?.removePeer(entry.peerNum);

    entry.initiatorHs?.destroy();
    entry.initiatorHs = null;
    entry.responderHs?.destroy();
    entry.responderHs = null;
    entry.session?.close();
    entry.session = null;
    // Capability belongs to the session that just ended; the peer re-advertises on the new one.
    entry.remoteArtifactCap = false;
    entry.remoteArtifactSpoken = false;
    this.emit("artifact_peer_reset", { peer_id: entry.peerId });

    entry.recoveryPromise = new Promise<void>((resolve) => {
      entry.resolveRecovery = resolve;
    });

    this.updateAggregateTransport();

    const pairContext = { peerA: this.myPeerId, peerB: entry.peerId };
    if (entry.pairRole === "initiator") {
      const hs = new InitiatorHandshake({
        channelId: this.channelId,
        psk: this.psk,
        pairContext,
      });
      entry.initiatorHs = hs;
      const clientHello = hs.createClientHello();
      if (this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(encodeRoomPeerFrame(entry.peerNum, clientHello), { binary: true });
        } catch {
          this.failSinglePeer(entry);
        }
      } else {
        this.failSinglePeer(entry);
      }
      return;
    }

    const hs = new ResponderHandshake({
      channelId: this.channelId,
      psk: this.psk,
      pairContext,
    });
    entry.responderHs = hs;
    entry.responderStage = "await_hello";

    if (incomingClientHello) {
      try {
        const serverHello = hs.processClientHello(incomingClientHello);
        entry.responderStage = "await_ready";
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(encodeRoomPeerFrame(entry.peerNum, serverHello), { binary: true });
        } else {
          this.failSinglePeer(entry);
        }
      } catch {
        this.failSinglePeer(entry);
      }
      return;
    }

    if (this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(encodeRoomPeerFrame(entry.peerNum, new Uint8Array([FRAME_REKEY_TRIGGER])), {
          binary: true,
        });
      } catch {
        this.failSinglePeer(entry);
      }
    } else {
      this.failSinglePeer(entry);
    }
  }

  private onPairRecovered(entry: RemotePeerEntry): void {
    entry.recovering = false;
    // Rotate & redistribute our Sender Key (epoch + 1, seq = 0) across all live peers including
    // this newly recovered pair so any broadcasts lost in flight on QUIC cannot cause seq gaps.
    this.rotateAndRedistributeSenderKey();
    this.advertiseArtifactCapability(entry);
    entry.resolveRecovery?.();
    entry.resolveRecovery = null;
    entry.recoveryPromise = null;
    this.updateAggregateTransport();
  }

  private handleMeshPeerDisconnected(peerNum: number): void {
    const entry = this.remotePeers.get(peerNum);
    if (!entry) {
      return;
    }
    if (!entry.outboundCutoverSent && !entry.inboundCutoverDone) {
      this.handleMeshPeerFailed(peerNum);
      return;
    }
    // Peer's P2P leg dropped after cutover while the room WebSocket is still open.
    // Re-establish an authenticated pairwise PQ session on WS and rotate Sender Key to resync!
    this.recoverPairOnRelay(entry);
  }

  private maybeBeginPairCutover(entry: RemotePeerEntry): void {
    if (
      !entry.localQuicReady ||
      !entry.remoteQuicReady ||
      entry.outboundCutoverSent ||
      entry.stage !== "connected" ||
      !entry.session ||
      !this.meshHelper ||
      this.meshHelper.isClosed() ||
      this.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }

    try {
      const lastWsSeq = entry.session.getSendSeq();
      const cutoverFrame = entry.session.encrypt({
        type: "p2p_cutover",
        last_ws_seq: lastWsSeq.toString(),
      });
      this.ws.send(encodeRoomPeerFrame(entry.peerNum, cutoverFrame), { binary: true });
      entry.outboundCutoverSent = true;
      entry.outboundTransport = "p2p";
    } catch {
      entry.p2pFailed = true;
      this.meshHelper.removePeer(entry.peerNum);
      return;
    }

    this.maybeSendPairCutoverAck(entry);
    this.maybeCompletePairCutover(entry);
  }

  private maybeSendPairCutoverAck(entry: RemotePeerEntry): void {
    if (
      !entry.inboundCutoverDone ||
      !entry.outboundCutoverSent ||
      entry.sentCutoverAck ||
      entry.stage !== "connected" ||
      !entry.session
    ) {
      return;
    }
    entry.sentCutoverAck = true;
    try {
      const ackFrame = entry.session.encrypt({ type: "p2p_cutover_ack" });
      this.sendPairFrame(entry, ackFrame);
    } catch {
      // Ignore if QUIC closed concurrently
    }
  }

  private maybeCompletePairCutover(entry: RemotePeerEntry): void {
    if (
      !entry.inboundCutoverDone ||
      !entry.outboundCutoverSent ||
      !entry.peerCutoverAcked ||
      entry.activeTransport === "p2p" ||
      entry.stage !== "connected"
    ) {
      return;
    }
    entry.activeTransport = "p2p";
    if (this.p2pUpgradeStartedAt !== null && this.upgradeLatencyMs === undefined) {
      this.upgradeLatencyMs = Date.now() - this.p2pUpgradeStartedAt;
    }
    this.updateAggregateTransport();
  }

  private handleIncomingMeshFrame(peerNum: number, frame: Uint8Array): void {
    if (this.state === "closed") {
      return;
    }
    const entry = this.remotePeers.get(peerNum);
    if (!entry || entry.stage !== "connected" || !entry.session || entry.p2pFailed) {
      return;
    }
    if (!entry.inboundCutoverDone) {
      if (
        entry.pendingP2pInboundFrames.length + 1 > MAX_UNREAD_MESSAGES + 64 ||
        entry.pendingP2pInboundBytes + frame.byteLength > MAX_P2P_CUTOVER_BUFFER_BYTES
      ) {
        this.failSinglePeer(entry);
        return;
      }
      entry.pendingP2pInboundFrames.push(frame);
      entry.pendingP2pInboundBytes += frame.byteLength;
      return;
    }
    this.processIncomingP2pFrameForPeer(entry, frame);
  }

  private processIncomingP2pFrameForPeer(entry: RemotePeerEntry, frame: Uint8Array): void {
    if (frame.byteLength === 0) {
      return;
    }
    if (frame[0] === FRAME_GROUP_DATA) {
      this.handleIncomingGroupPayload(entry.peerNum, frame, "p2p");
      return;
    }
    if (frame[0] === FRAME_DATA && entry.session) {
      try {
        const frameSeq = entry.session.getRecvExpectedSeq();
        const env = entry.session.decrypt(frame);
        this.handlePairEnvelope(entry, env, "p2p", frameSeq);
      } catch {
        this.failSinglePeer(entry);
      }
    }
  }

  private updateAggregateTransport(): void {
    if (this.state === "closed") {
      return;
    }
    const authenticated = [...this.remotePeers.values()].filter((p) => p.authenticated);
    let next: TransportKind = "relay";
    if (authenticated.length > 0) {
      const directCount = authenticated.filter((p) => p.activeTransport === "p2p").length;
      if (directCount === authenticated.length) {
        next = "p2p";
      } else if (directCount > 0) {
        next = "hybrid";
      }
    }
    if (next !== this.currentTransport) {
      this.currentTransport = next;
      this.emit("transport", {
        transport: next,
        mode: this.mode,
        ...(this.upgradeLatencyMs !== undefined ? { latency_ms: this.upgradeLatencyMs } : {}),
      });
    }
  }

  private maybeResolveJoinHandshakes(): void {
    if (this.state === "closed") {
      return;
    }
    const hasAuthenticatedPeer = this.peers.length > 0;
    if (this.role === "initiator") {
      if (hasAuthenticatedPeer && this.state === "waiting") {
        this.markConnectedIfReady();
      }
      return;
    }
    if (this.connectedSettled) {
      return;
    }
    // If all welcome peers have settled: reject if NONE authenticated after a handshake failure!
    if (this.initialWelcomePeers.size === 0) {
      if (this.welcomeGraceTimer) {
        clearTimeout(this.welcomeGraceTimer);
        this.welcomeGraceTimer = null;
      }
      if (this.initialWelcomeCount > 0 && !hasAuthenticatedPeer && this.initialFailedCount > 0) {
        this.finalizeClose(
          `protocol_error: ${this.initialAuthFailureMessage ?? "handshake_auth_failed"}`,
          true,
          false,
          true,
        );
        return;
      }
      this.markConnectedIfReady();
      return;
    }
    // At least one existing peer has already authenticated with our PSK, while one or more
    // other welcome sockets are silent/unresponsive: allow a short grace period for remaining
    // peers to finish, then resolve join() so a silent occupant cannot DoS legitimate joiners.
    if (hasAuthenticatedPeer && !this.welcomeGraceTimer) {
      this.welcomeGraceTimer = setTimeout(() => {
        this.welcomeGraceTimer = null;
        if (this.state !== "closed" && !this.connectedSettled && this.peers.length > 0) {
          this.markConnectedIfReady();
        }
      }, SILENT_WELCOME_PEER_GRACE_MS);
      this.welcomeGraceTimer.unref();
    }
  }

  private markConnectedIfReady(): void {
    if (this.state === "closed") {
      return;
    }
    const wasWaiting = this.state === "waiting";
    this.state = "connected";
    if (this.connectedAt === null) {
      this.connectedAt = Date.now();
    }
    try {
      this.flushPreJoinQueue();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "flush_failed";
      this.finalizeClose(`flush_error: ${msg}`, true);
      return;
    }
    if (!this.connectedSettled) {
      this.connectedSettled = true;
      this.resolveConnected();
    }
    if (wasWaiting) {
      this.emit("connected", {
        fingerprint: this.roomSas.display,
        fingerprint_hex: this.roomSas.hex,
        mode: this.mode,
        transport: this.currentTransport,
        peer_count: this.peerCount,
        max_peers: this.maxPeers,
      });
      this.wakeAllRecvWaiters();
    }
  }

  private pushUnreadMessage(received: ReceivedMessage, msgBytes: number): void {
    this.hasReceivedInbound = true;
    this.unread.push({ message: received, bytes: msgBytes });
    this.unreadBytes += msgBytes;
    this.emit("message", received);
    this.wakeOneRecvWaiter();
  }

  private pushRosterEvent(event: RoomRosterEvent): void {
    if (this.pendingRosterEvents.length >= MAX_ROSTER_EVENTS) {
      this.pendingRosterEvents.shift();
    }
    this.pendingRosterEvents.push(event);
    this.wakeOneRecvWaiter();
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

  private finalizeClose(
    reason: string,
    closeSocket: boolean,
    clearUnread = false,
    isLocalProtocolError = false,
  ): void {
    if (this.state === "closed") {
      if (clearUnread) {
        this.clearUnread();
      }
      return;
    }
    this.state = "closed";
    this.closedReason = reason;
    if (isLocalProtocolError) {
      this.localProtocolError = reason;
    }
    this.inviteUrl = null;

    if (clearUnread) {
      this.clearUnread();
    }
    this.pendingRosterEvents.length = 0;

    if (this.ttlTimer) {
      clearTimeout(this.ttlTimer);
      this.ttlTimer = null;
    }
    if (this.welcomeGraceTimer) {
      clearTimeout(this.welcomeGraceTimer);
      this.welcomeGraceTimer = null;
    }
    this.failedPeerNums.clear();
    this.retiredPeerNums.clear();
    if (this.meshHelper) {
      const helper = this.meshHelper;
      this.meshHelper = null;
      helper.close();
    }

    this.preJoinQueue.length = 0;
    this.localSenderKey?.close();
    this.localSenderKey = null;

    for (const entry of this.remotePeers.values()) {
      entry.recovering = false;
      entry.resolveRecovery?.();
      entry.resolveRecovery = null;
      entry.recoveryPromise = null;
      entry.initiatorHs?.destroy();
      entry.responderHs?.destroy();
      entry.session?.close();
      entry.remoteSenderKey?.close();
      entry.pendingP2pInboundFrames.length = 0;
      entry.pendingP2pInboundBytes = 0;
    }
    this.remotePeers.clear();

    zeroBytes(this.psk);
    this.psk = null;

    if (!this.welcomeSettled) {
      this.welcomeSettled = true;
      this.rejectWelcome(this.formatClosedBeforeError("Room closed before welcome"));
    }
    if (!this.connectedSettled) {
      this.connectedSettled = true;
      this.rejectConnected(this.formatClosedBeforeError("Room closed before connected"));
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
          this.ws.close(1000, "closed");
        }
      } catch {
        // Ignore close error
      }
    }

    this.wakeAllRecvWaiters();
    this.emit("closed", { reason });
  }
}
