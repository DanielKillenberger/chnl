import { isValidIsoTimestamp, isValidMessageId } from "@agentchannel/protocol";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import { maskIfSecret, scanSecrets } from "./dlp.js";
import type { GuardMode } from "./guard.js";
import { MAX_WATCH_CLIENT_BUFFERED_BYTES } from "./watch-bus.js";
import { WATCH_CSP, WATCH_HTML } from "./watch-ui.js";

export const DEFAULT_MAX_WATCH_HTTP_CLIENTS = 16;
export const DEFAULT_MAX_WATCH_REPLAY_MESSAGES = 500;
export const DEFAULT_MAX_WATCH_REPLAY_BYTES = 2 * 1024 * 1024;
export const DEFAULT_CLOSED_TOKEN_RETENTION_MS = 60_000;
export const DEFAULT_WATCH_HEARTBEAT_MS = 15_000;
const MAX_CONTROL_BODY_BYTES = 4096;

export type WatchTransport = "relay" | "hybrid" | "direct";
export type WatchNoticeKind = "awaiting_approval" | "blocked" | "redacted" | "info";

export interface WatchSasInfo {
  readonly words: string;
  readonly emoji: string;
  readonly hex: string;
}

export interface WatchStatusNotice {
  readonly kind: WatchNoticeKind;
  readonly text: string;
  readonly at: string;
  /** Local random id of an open approval, so the viewer can take the notice down once it is answered. */
  readonly id?: string;
}

export interface WatchReplayMessage {
  readonly id: string;
  readonly direction: "in" | "out";
  readonly text: string;
  readonly at: string;
  readonly sender?: string;
  readonly to?: string;
  readonly sanitized_hidden_chars?: number;
  readonly redacted?: boolean;
  /** The human replaced the text before sending, or overrode a DLP finding once. */
  readonly mark?: "edited" | "override";
}

export const WATCH_ARTIFACT_STATES = [
  "Offered",
  "Awaiting approval",
  "Sending",
  "Saved",
  "Declined",
  "Blocked",
  "Expired",
  "Failed",
] as const;
export type WatchArtifactState = (typeof WATCH_ARTIFACT_STATES)[number];

/** Metadata-only file transfer card: never bytes, base64, paths, source filenames, or URLs. */
export interface WatchArtifactCard {
  readonly id: string;
  readonly direction: "in" | "out";
  readonly state: WatchArtifactState;
  readonly name: string;
  readonly size: number;
  readonly sha256_prefix: string;
  readonly sender?: string;
  readonly recipient?: string;
  readonly at: string;
}

const ARTIFACT_CARD_ID_RE = /^[0-9a-f]{16}$/;
const ARTIFACT_CARD_NAME_RE = /^file-[0-9a-f]{8}\.(?:txt|log|json|csv|md|diff|patch)$/;
const ARTIFACT_CARD_SHA_RE = /^[0-9a-f]{16}$/;
const MAX_ARTIFACT_CARD_LABEL_CHARS = 96;

export interface RegisterWatchChannelParams {
  readonly channelId: string;
  readonly status: "waiting" | "connected" | "closed";
  readonly purpose?: string;
  readonly expiresAt: string;
  readonly transport?: WatchTransport;
  readonly guard?: GuardMode;
  readonly maxPeers?: number;
  readonly peerCount?: number;
  readonly sas?: WatchSasInfo;
  readonly closedReason?: string;
  readonly initialMessages?: readonly WatchReplayMessage[];
}

export interface WatchHttpServerOptions {
  readonly onCloseChannel: (channelId: string) => Promise<void> | void;
  readonly maxClients?: number;
  readonly maxReplayMessages?: number;
  readonly maxReplayBytes?: number;
  readonly closedTokenRetentionMs?: number;
  readonly heartbeatIntervalMs?: number;
}

type BufferedWatchEntry =
  | { readonly kind: "message"; readonly message: WatchReplayMessage; readonly bytes: number }
  | { readonly kind: "notice"; readonly notice: WatchStatusNotice; readonly bytes: number }
  | { readonly kind: "artifact"; card: WatchArtifactCard; readonly bytes: number };

function toReplayEvent(entry: BufferedWatchEntry): Record<string, unknown> {
  if (entry.kind === "message") {
    return toMessageEvent(entry.message);
  }
  return entry.kind === "notice" ? toNoticeEvent(entry.notice) : toArtifactEvent(entry.card);
}

function toArtifactEvent(card: WatchArtifactCard): Record<string, unknown> {
  return { type: "artifact", ...card };
}

interface WatchSseClient {
  readonly res: ServerResponse;
  draining: boolean;
  readonly backlogFrames: string[];
  readonly queuedFrames: string[];
  queuedBytes: number;
  closedFrame: string | null;
  closed: boolean;
}

interface WatchChannelRecord {
  readonly channelId: string;
  readonly tokenBytes: Buffer;
  status: "waiting" | "connected" | "closed";
  purpose?: string;
  expiresAt: string;
  transport: WatchTransport;
  readonly guard: GuardMode;
  maxPeers: number;
  peerCount: number;
  sas?: WatchSasInfo;
  closedReason?: string;
  readonly replay: BufferedWatchEntry[];
  messageCount: number;
  replayBytes: number;
  readonly clients: Set<WatchSseClient>;
  evictionTimer: NodeJS.Timeout | null;
}

const COMMON_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

const WATCH_HTML_BYTES = Buffer.from(WATCH_HTML, "utf8");

function sseFrame(event: Record<string, unknown>): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function toMessageEvent(msg: WatchReplayMessage): Record<string, unknown> {
  return {
    type: msg.direction === "out" ? "message_out" : "message_in",
    id: msg.id,
    text: msg.text,
    at: msg.at,
    ...(msg.sender ? { sender: msg.sender } : {}),
    ...(msg.to ? { to: msg.to } : {}),
    ...(msg.sanitized_hidden_chars && msg.sanitized_hidden_chars > 0
      ? { sanitized_hidden_chars: msg.sanitized_hidden_chars }
      : {}),
    ...(msg.redacted ? { redacted: true } : {}),
    ...(msg.mark ? { mark: msg.mark } : {}),
  };
}

function toNoticeEvent(notice: WatchStatusNotice): Record<string, unknown> {
  return {
    type: "notice",
    kind: notice.kind,
    text: notice.text,
    at: notice.at,
    ...(notice.id !== undefined ? { id: notice.id } : {}),
  };
}

function measureMessageBytes(msg: WatchReplayMessage): number {
  return (
    Buffer.byteLength(msg.id, "utf8") +
    Buffer.byteLength(msg.text, "utf8") +
    Buffer.byteLength(msg.at, "utf8") +
    (msg.sender ? Buffer.byteLength(msg.sender, "utf8") : 0) +
    (msg.to ? Buffer.byteLength(msg.to, "utf8") : 0) +
    64
  );
}

function measureNoticeBytes(notice: WatchStatusNotice): number {
  return (
    Buffer.byteLength(notice.kind, "utf8") +
    Buffer.byteLength(notice.text, "utf8") +
    Buffer.byteLength(notice.at, "utf8") +
    64
  );
}

export class WatchHttpServer {
  private readonly onCloseChannel: (channelId: string) => Promise<void> | void;
  private readonly maxClients: number;
  private readonly maxReplayMessages: number;
  private readonly maxReplayBytes: number;
  private readonly closedTokenRetentionMs: number;
  private readonly heartbeatIntervalMs: number;

  private server: Server | null = null;
  private boundPort: number | null = null;
  private startPromise: Promise<void> | null = null;
  private stopped = false;

  private readonly sockets = new Set<Socket>();
  private readonly allClients = new Set<WatchSseClient>();
  private readonly channelsById = new Map<string, WatchChannelRecord>();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(options: WatchHttpServerOptions) {
    this.onCloseChannel = options.onCloseChannel;
    this.maxClients = Math.max(1, options.maxClients ?? DEFAULT_MAX_WATCH_HTTP_CLIENTS);
    this.maxReplayMessages = Math.max(
      1,
      options.maxReplayMessages ?? DEFAULT_MAX_WATCH_REPLAY_MESSAGES,
    );
    this.maxReplayBytes = Math.max(
      1024,
      options.maxReplayBytes ?? DEFAULT_MAX_WATCH_REPLAY_BYTES,
    );
    this.closedTokenRetentionMs = Math.max(
      0,
      options.closedTokenRetentionMs ?? DEFAULT_CLOSED_TOKEN_RETENTION_MS,
    );
    this.heartbeatIntervalMs = Math.max(
      1000,
      options.heartbeatIntervalMs ?? DEFAULT_WATCH_HEARTBEAT_MS,
    );
  }

  get port(): number | null {
    return this.boundPort;
  }

  get baseUrl(): string | null {
    return this.boundPort !== null ? `http://127.0.0.1:${this.boundPort}` : null;
  }

  getClientCount(): number {
    return this.allClients.size;
  }

  hasActiveClients(channelId: string): boolean {
    const record = this.channelsById.get(channelId);
    return record !== undefined && record.clients.size > 0;
  }

  getCachedMessageCount(channelId: string): number {
    return this.channelsById.get(channelId)?.messageCount ?? 0;
  }

  getGuardMode(channelId: string): GuardMode | undefined {
    return this.channelsById.get(channelId)?.guard;
  }

  hasChannel(channelId: string): boolean {
    return this.channelsById.has(channelId);
  }

  async ensureStarted(): Promise<void> {
    if (this.stopped) {
      throw new Error("WatchHttpServer has been stopped");
    }
    if (this.server && this.boundPort !== null) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = new Promise<void>((resolveStart, rejectStart) => {
      const server = createServer((req, res) => {
        void this.handleRequest(req, res).catch(() => {
          this.sendJson(res, 500, { error: "Internal server error" });
        });
      });

      server.on("connection", (socket) => {
        this.sockets.add(socket);
        socket.once("close", () => this.sockets.delete(socket));
      });

      server.once("error", (err) => {
        this.startPromise = null;
        rejectStart(err);
      });

      server.listen(0, "127.0.0.1", () => {
        server.removeAllListeners("error");
        if (this.stopped) {
          server.close(() => {
            this.startPromise = null;
            rejectStart(new Error("WatchHttpServer has been stopped"));
          });
          return;
        }
        const addr = server.address();
        if (!addr || typeof addr !== "object" || addr.address !== "127.0.0.1") {
          server.close(() => {
            this.startPromise = null;
            rejectStart(new Error("WatchHttpServer failed to bind strictly to 127.0.0.1"));
          });
          return;
        }
        server.unref();
        this.server = server;
        this.boundPort = addr.port;
        this.startHeartbeat();
        resolveStart();
      });
    });

    return this.startPromise;
  }

  async registerChannel(params: RegisterWatchChannelParams): Promise<string> {
    await this.ensureStarted();
    return this.registerChannelSync(params);
  }

  registerChannelSync(params: RegisterWatchChannelParams): string {
    if (this.stopped || this.boundPort === null) {
      throw new Error("WatchHttpServer is not running");
    }
    const existing = this.channelsById.get(params.channelId);
    if (existing) {
      this.evictChannel(params.channelId, existing);
    }

    const token = randomBytes(16).toString("base64url");
    const isClosed = params.status === "closed";
    const record: WatchChannelRecord = {
      channelId: params.channelId,
      tokenBytes: Buffer.from(token, "utf8"),
      status: params.status,
      ...(!isClosed && params.purpose ? { purpose: params.purpose } : {}),
      expiresAt: params.expiresAt,
      transport: params.transport ?? "relay",
      guard: params.guard ?? "standard",
      maxPeers: params.maxPeers ?? 2,
      peerCount: params.peerCount ?? (isClosed ? 0 : params.status === "connected" ? 2 : 1),
      ...(!isClosed && params.sas ? { sas: params.sas } : {}),
      ...(isClosed && params.closedReason ? { closedReason: params.closedReason } : {}),
      replay: [],
      messageCount: 0,
      replayBytes: 0,
      clients: new Set<WatchSseClient>(),
      evictionTimer: null,
    };

    if (!isClosed && params.initialMessages) {
      for (const msg of params.initialMessages) {
        this.appendReplay(record, {
          kind: "message",
          message: msg,
          bytes: measureMessageBytes(msg),
        });
      }
    }

    this.channelsById.set(params.channelId, record);

    if (isClosed) {
      this.scheduleEviction(record);
    }

    return `http://127.0.0.1:${this.boundPort}/#${token}`;
  }

  getWatchUrl(channelId: string): string | undefined {
    if (this.boundPort === null) {
      return undefined;
    }
    const record = this.channelsById.get(channelId);
    if (!record) {
      return undefined;
    }
    return `http://127.0.0.1:${this.boundPort}/#${record.tokenBytes.toString("utf8")}`;
  }

  updatePurpose(channelId: string, purpose: string): void {
    const record = this.channelsById.get(channelId);
    if (!record || record.status === "closed") {
      return;
    }
    record.purpose = purpose;
    this.broadcast(record, { type: "purpose", purpose });
  }

  markConnected(
    channelId: string,
    params: {
      sas?: WatchSasInfo;
      purpose?: string;
      expiresAt?: string;
      transport?: WatchTransport;
      peerCount?: number;
      maxPeers?: number;
    } = {},
  ): void {
    const record = this.channelsById.get(channelId);
    if (!record || record.status === "closed") {
      return;
    }
    const wasConnected = record.status === "connected";
    record.status = "connected";
    if (params.sas) {
      record.sas = params.sas;
    }
    if (params.purpose) {
      record.purpose = params.purpose;
    }
    if (params.expiresAt) {
      record.expiresAt = params.expiresAt;
    }
    if (params.transport) {
      record.transport = params.transport;
    }
    if (params.maxPeers !== undefined) {
      record.maxPeers = params.maxPeers;
    }
    if (params.peerCount !== undefined) {
      record.peerCount = params.peerCount;
    } else if (!wasConnected && record.peerCount < 2) {
      record.peerCount = 2;
    }
    if (!wasConnected) {
      this.broadcast(record, {
        type: "connected",
        ...(record.sas ? { sas: record.sas } : {}),
        ...(record.purpose ? { purpose: record.purpose } : {}),
        expires_at: record.expiresAt,
        transport: record.transport,
        max_peers: record.maxPeers,
        peer_count: record.peerCount,
      });
    }
  }

  updateTransport(channelId: string, transport: WatchTransport): void {
    const record = this.channelsById.get(channelId);
    if (!record || record.status === "closed" || record.transport === transport) {
      return;
    }
    record.transport = transport;
    if (transport === "direct") {
      this.broadcast(record, { type: "direct", transport: "direct" });
    } else {
      this.broadcast(record, { type: "transport", transport });
    }
  }

  markDirect(channelId: string): void {
    this.updateTransport(channelId, "direct");
  }

  recordPeerEvent(
    channelId: string,
    event: "peer_joined" | "peer_left",
    peer: { peer_id: string; name?: string },
    peerCount: number,
  ): void {
    const record = this.channelsById.get(channelId);
    if (!record || record.status === "closed") {
      return;
    }
    record.peerCount = peerCount;
    this.broadcast(record, {
      type: event,
      peer_id: peer.peer_id,
      ...(peer.name ? { name: peer.name } : {}),
      peer_count: peerCount,
      max_peers: record.maxPeers,
    });
  }

  recordMessage(channelId: string, msg: WatchReplayMessage): void {
    const record = this.channelsById.get(channelId);
    if (!record || record.status === "closed") {
      return;
    }
    const safeId =
      isValidMessageId(msg.id) && !scanSecrets(msg.id).detected ? msg.id : "[redacted-id]";
    const safeAt = isValidIsoTimestamp(msg.at) ? msg.at : new Date().toISOString();
    const safeMsg: WatchReplayMessage =
      safeId === msg.id && safeAt === msg.at ? msg : { ...msg, id: safeId, at: safeAt };
    this.appendReplay(record, {
      kind: "message",
      message: safeMsg,
      bytes: measureMessageBytes(safeMsg),
    });
    this.broadcast(record, toMessageEvent(safeMsg));
  }

  /**
   * Emit a strictly read-only status notice (never containing raw secrets).
   */
  recordNotice(
    channelId: string,
    notice: { readonly kind: WatchNoticeKind; readonly text: string; readonly at?: string },
  ): void {
    const record = this.channelsById.get(channelId);
    if (!record || record.status === "closed") {
      return;
    }
    const entry: WatchStatusNotice = {
      kind: notice.kind,
      text: notice.text,
      at: notice.at ?? new Date().toISOString(),
    };
    this.appendReplay(record, {
      kind: "notice",
      notice: entry,
      bytes: measureNoticeBytes(entry),
    });
    this.broadcast(record, toNoticeEvent(entry));
  }

  /**
   * Show that a human approval is open. The returned function takes the notice down once the
   * approval is answered, so the viewer lists only approvals that are still waiting.
   */
  recordAwaiting(channelId: string, text: string): () => void {
    const record = this.channelsById.get(channelId);
    if (!record || record.status === "closed") {
      return () => {};
    }
    const notice: WatchStatusNotice = {
      kind: "awaiting_approval",
      text,
      at: new Date().toISOString(),
      id: randomBytes(8).toString("hex"),
    };
    const entry: BufferedWatchEntry = { kind: "notice", notice, bytes: measureNoticeBytes(notice) };
    this.appendReplay(record, entry);
    this.broadcast(record, toNoticeEvent(notice));
    return () => {
      if (this.channelsById.get(channelId) !== record || record.status === "closed") {
        return;
      }
      const index = record.replay.indexOf(entry);
      if (index >= 0) {
        record.replay.splice(index, 1);
        record.replayBytes = Math.max(0, record.replayBytes - entry.bytes);
      }
      this.broadcast(record, { type: "notice_done", id: notice.id });
    };
  }

  /**
   * Show or update one file transfer card. Every field is re-validated here so a caller bug can
   * never put file content, a path, or peer-chosen free text into the viewer.
   */
  recordArtifact(channelId: string, card: Omit<WatchArtifactCard, "at"> & { at?: string }): void {
    const record = this.channelsById.get(channelId);
    if (
      !record ||
      record.status === "closed" ||
      !ARTIFACT_CARD_ID_RE.test(card.id) ||
      !ARTIFACT_CARD_NAME_RE.test(card.name) ||
      !ARTIFACT_CARD_SHA_RE.test(card.sha256_prefix) ||
      !Number.isInteger(card.size) ||
      card.size < 1 ||
      card.size > 65_536 ||
      !WATCH_ARTIFACT_STATES.includes(card.state) ||
      (card.direction !== "in" && card.direction !== "out")
    ) {
      return;
    }
    const label = (value: string | undefined): string | undefined =>
      value ? maskIfSecret(value).slice(0, MAX_ARTIFACT_CARD_LABEL_CHARS) : undefined;
    const sender = label(card.sender);
    const recipient = label(card.recipient);
    const safe: WatchArtifactCard = {
      id: card.id,
      direction: card.direction,
      state: card.state,
      name: card.name,
      size: card.size,
      sha256_prefix: card.sha256_prefix,
      ...(sender ? { sender } : {}),
      ...(recipient ? { recipient } : {}),
      at: card.at !== undefined && isValidIsoTimestamp(card.at) ? card.at : new Date().toISOString(),
    };
    const existing = record.replay.find(
      (entry) => entry.kind === "artifact" && entry.card.id === safe.id,
    );
    if (existing?.kind === "artifact") {
      existing.card = safe;
    } else {
      this.appendReplay(record, { kind: "artifact", card: safe, bytes: 512 });
    }
    this.broadcast(record, toArtifactEvent(safe));
  }

  markClosed(channelId: string, reason?: string): void {
    const record = this.channelsById.get(channelId);
    if (!record || record.status === "closed") {
      return;
    }
    record.status = "closed";
    record.closedReason = reason;

    // Immediately wipe all cached plaintext and metadata from RAM on close.
    record.replay.length = 0;
    record.messageCount = 0;
    record.replayBytes = 0;
    record.purpose = undefined;
    record.sas = undefined;

    const frame = sseFrame({
      type: "closed",
      ...(reason ? { reason } : {}),
    });
    for (const client of [...record.clients]) {
      // Immediately drop any unsent catch-up replay or queued plaintext frames from RAM.
      client.backlogFrames.length = 0;
      client.queuedFrames.length = 0;
      client.queuedBytes = 0;
      if (client.draining) {
        const frameBytes = Buffer.byteLength(frame, "utf8");
        if (this.getClientBufferedBytes(client) + frameBytes > MAX_WATCH_CLIENT_BUFFERED_BYTES) {
          this.removeClient(record, client);
          client.res.destroy();
        } else {
          client.closedFrame = frame;
        }
      } else {
        this.enqueueOrWrite(record, client, frame, true);
      }
    }

    this.scheduleEviction(record);
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const [id, record] of [...this.channelsById.entries()]) {
      this.evictChannel(id, record);
    }
    this.channelsById.clear();

    for (const client of [...this.allClients]) {
      client.closed = true;
      client.backlogFrames.length = 0;
      client.queuedFrames.length = 0;
      client.queuedBytes = 0;
      client.closedFrame = null;
      client.res.destroy();
    }
    this.allClients.clear();

    for (const socket of [...this.sockets]) {
      socket.destroy();
    }
    this.sockets.clear();

    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    this.startPromise = null;
    if (srv) {
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      for (const record of this.channelsById.values()) {
        for (const client of [...record.clients]) {
          if (!client.draining) {
            this.enqueueOrWrite(record, client, ": keepalive\n\n");
          }
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  private scheduleEviction(record: WatchChannelRecord): void {
    if (record.evictionTimer) {
      clearTimeout(record.evictionTimer);
      record.evictionTimer = null;
    }
    if (this.closedTokenRetentionMs === 0) {
      this.evictChannel(record.channelId, record);
      return;
    }
    const timer = setTimeout(() => {
      record.evictionTimer = null;
      this.evictChannel(record.channelId, record);
    }, this.closedTokenRetentionMs);
    timer.unref();
    record.evictionTimer = timer;
  }

  private evictChannel(channelId: string, record: WatchChannelRecord): void {
    if (record.evictionTimer) {
      clearTimeout(record.evictionTimer);
      record.evictionTimer = null;
    }
    record.replay.length = 0;
    record.messageCount = 0;
    record.replayBytes = 0;
    record.purpose = undefined;
    record.sas = undefined;
    record.tokenBytes.fill(0);
    for (const client of [...record.clients]) {
      this.removeClient(record, client);
      if (!client.res.destroyed && !client.res.writableEnded) {
        client.res.end();
      }
    }
    if (this.channelsById.get(channelId) === record) {
      this.channelsById.delete(channelId);
    }
  }

  private appendReplay(record: WatchChannelRecord, entry: BufferedWatchEntry): void {
    if (entry.bytes <= this.maxReplayBytes) {
      while (
        record.replay.length >= this.maxReplayMessages ||
        (record.replay.length > 0 && record.replayBytes + entry.bytes > this.maxReplayBytes)
      ) {
        const dropped = record.replay.shift();
        if (dropped) {
          record.replayBytes = Math.max(0, record.replayBytes - dropped.bytes);
          if (dropped.kind === "message") {
            record.messageCount = Math.max(0, record.messageCount - 1);
          }
        }
      }
      record.replay.push(entry);
      record.replayBytes += entry.bytes;
      if (entry.kind === "message") {
        record.messageCount++;
      }
    }
  }

  private getClientBufferedBytes(client: WatchSseClient): number {
    return client.res.writableLength + client.queuedBytes;
  }

  private removeClient(record: WatchChannelRecord, client: WatchSseClient): void {
    client.closed = true;
    client.backlogFrames.length = 0;
    client.queuedFrames.length = 0;
    client.queuedBytes = 0;
    client.closedFrame = null;
    record.clients.delete(client);
    this.allClients.delete(client);
  }

  private enqueueOrWrite(
    record: WatchChannelRecord,
    client: WatchSseClient,
    payload: string,
    endAfter = false,
  ): boolean {
    if (client.closed || client.res.destroyed || client.res.writableEnded) {
      this.removeClient(record, client);
      return false;
    }
    const payloadBytes = Buffer.byteLength(payload, "utf8");
    if (this.getClientBufferedBytes(client) + payloadBytes > MAX_WATCH_CLIENT_BUFFERED_BYTES) {
      this.removeClient(record, client);
      client.res.destroy();
      return false;
    }
    if (client.draining) {
      client.queuedFrames.push(payload);
      client.queuedBytes += payloadBytes;
      return true;
    }

    client.res.write(payload);
    if (endAfter) {
      this.removeClient(record, client);
      if (!client.res.destroyed && !client.res.writableEnded) {
        client.res.end();
      }
    }
    return true;
  }

  private async writeFrameWithBackpressure(
    record: WatchChannelRecord,
    client: WatchSseClient,
    payload: string,
  ): Promise<boolean> {
    if (client.closed || client.res.destroyed || client.res.writableEnded) {
      this.removeClient(record, client);
      return false;
    }
    const payloadBytes = Buffer.byteLength(payload, "utf8");
    if (this.getClientBufferedBytes(client) + payloadBytes > MAX_WATCH_CLIENT_BUFFERED_BYTES) {
      this.removeClient(record, client);
      client.res.destroy();
      return false;
    }
    const ok = client.res.write(payload);
    if (!ok) {
      await new Promise<void>((resolve) => {
        const done = () => {
          client.res.off("drain", done);
          client.res.off("close", done);
          client.res.off("error", done);
          resolve();
        };
        client.res.once("drain", done);
        client.res.once("close", done);
        client.res.once("error", done);
      });
      if (client.closed || client.res.destroyed || client.res.writableEnded) {
        this.removeClient(record, client);
        return false;
      }
    }
    return true;
  }

  private async pumpClientCatchup(
    record: WatchChannelRecord,
    client: WatchSseClient,
    snapshotPayload: string,
  ): Promise<void> {
    if (!(await this.writeFrameWithBackpressure(record, client, snapshotPayload))) {
      return;
    }
    while (client.backlogFrames.length > 0 && client.closedFrame === null) {
      const frame = client.backlogFrames.shift()!;
      if (!(await this.writeFrameWithBackpressure(record, client, frame))) {
        return;
      }
    }
    while (client.queuedFrames.length > 0 && client.closedFrame === null) {
      const next = client.queuedFrames.shift()!;
      client.queuedBytes = Math.max(0, client.queuedBytes - Buffer.byteLength(next, "utf8"));
      if (!(await this.writeFrameWithBackpressure(record, client, next))) {
        return;
      }
    }
    client.draining = false;
    if (client.closedFrame !== null) {
      const finalFrame = client.closedFrame;
      client.closedFrame = null;
      this.enqueueOrWrite(record, client, finalFrame, true);
    }
  }

  private broadcast(record: WatchChannelRecord, event: Record<string, unknown>): void {
    if (record.clients.size === 0) {
      return;
    }
    const payload = sseFrame(event);
    for (const client of [...record.clients]) {
      this.enqueueOrWrite(record, client, payload);
    }
  }

  private validateLoopbackHeaders(req: IncomingMessage): boolean {
    if (this.boundPort === null) {
      return false;
    }
    const expectedHost = `127.0.0.1:${this.boundPort}`;
    if (req.headers.host !== expectedHost) {
      return false;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${expectedHost}`) {
      return false;
    }
    const secFetchSite = req.headers["sec-fetch-site"];
    if (
      secFetchSite !== undefined &&
      secFetchSite !== "same-origin" &&
      secFetchSite !== "none"
    ) {
      return false;
    }
    return true;
  }

  private authenticateBearer(req: IncomingMessage): WatchChannelRecord | null {
    const auth = req.headers.authorization;
    if (typeof auth !== "string" || !auth.startsWith("Bearer ")) {
      return null;
    }
    const candidate = auth.slice("Bearer ".length);
    if (candidate.length === 0 || candidate.length > 128) {
      return null;
    }
    const candidateBuf = Buffer.from(candidate, "utf8");
    let matched: WatchChannelRecord | null = null;
    for (const record of this.channelsById.values()) {
      if (
        candidateBuf.length === record.tokenBytes.length &&
        timingSafeEqual(candidateBuf, record.tokenBytes)
      ) {
        matched = record;
      }
    }
    return matched;
  }

  private sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
    if (res.writableEnded || res.destroyed) {
      return;
    }
    const data = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, {
      ...COMMON_HEADERS,
      "content-type": "application/json; charset=utf-8",
      "content-length": String(data.byteLength),
    });
    res.end(data);
  }

  private async readBoundedText(
    req: IncomingMessage,
    res: ServerResponse,
    maxBytes = MAX_CONTROL_BODY_BYTES,
  ): Promise<string | null> {
    const contentLengthHeader = req.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader.trim());
      if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
        this.sendJson(res, 413, { error: "Request body too large" });
        return null;
      }
    }

    const chunks: Buffer[] = [];
    let bodyBytes = 0;
    let tooLarge = false;
    await new Promise<void>((resolveDrain) => {
      if (req.complete) {
        resolveDrain();
        return;
      }
      const finish = () => {
        req.off("data", onData);
        req.off("end", finish);
        req.off("close", finish);
        req.off("error", finish);
        resolveDrain();
      };
      const onData = (chunk: Buffer) => {
        bodyBytes += chunk.byteLength;
        if (bodyBytes > maxBytes) {
          tooLarge = true;
          chunks.length = 0;
          req.pause();
          finish();
          return;
        }
        chunks.push(chunk);
      };
      req.on("data", onData);
      req.once("end", finish);
      req.once("close", finish);
      req.once("error", finish);
      req.resume();
    });
    if (tooLarge) {
      if (!res.writableEnded && !res.destroyed) {
        const data = Buffer.from(JSON.stringify({ error: "Request body too large" }), "utf8");
        res.writeHead(413, {
          ...COMMON_HEADERS,
          "content-type": "application/json; charset=utf-8",
          "content-length": String(data.byteLength),
          connection: "close",
        });
        res.end(data, () => {
          req.destroy();
        });
      }
      return null;
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.validateLoopbackHeaders(req)) {
      this.sendJson(res, 403, { error: "Forbidden" });
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort!}`);
    } catch {
      this.sendJson(res, 400, { error: "Bad request" });
      return;
    }

    const method = req.method ?? "GET";
    const { pathname } = url;

    if (pathname === "/") {
      if (method !== "GET" && method !== "HEAD") {
        this.sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      res.writeHead(200, {
        ...COMMON_HEADERS,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": WATCH_CSP,
        "content-length": String(WATCH_HTML_BYTES.byteLength),
      });
      res.end(method === "HEAD" ? undefined : WATCH_HTML_BYTES);
      return;
    }

    if (pathname === "/events") {
      if (method !== "GET") {
        this.sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      if (url.searchParams.has("token")) {
        this.sendJson(res, 400, {
          error: "Bearer token must be sent in the Authorization header, never in query string",
        });
        return;
      }
      const record = this.authenticateBearer(req);
      if (!record) {
        this.sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      if (this.allClients.size >= this.maxClients) {
        this.sendJson(res, 503, { error: "Too many concurrent watch streams" });
        return;
      }

      res.writeHead(200, {
        ...COMMON_HEADERS,
        "content-type": "text/event-stream; charset=utf-8",
        "x-accel-buffering": "no",
      });
      res.flushHeaders?.();

      const isClosed = record.status === "closed";
      const snapshotPayload = sseFrame({
        type: "snapshot",
        channel_id: record.channelId,
        status: record.status,
        ...(!isClosed && record.purpose ? { purpose: record.purpose } : {}),
        expires_at: record.expiresAt,
        transport: record.transport,
        guard: record.guard,
        max_peers: record.maxPeers,
        peer_count: record.peerCount,
        ...(!isClosed && record.sas ? { sas: record.sas } : {}),
        ...(record.closedReason ? { reason: record.closedReason } : {}),
        messages: [],
      });

      if (isClosed) {
        res.end(snapshotPayload);
        return;
      }

      const client: WatchSseClient = {
        res,
        draining: true,
        backlogFrames: record.replay.map((entry) => sseFrame(toReplayEvent(entry))),
        queuedFrames: [],
        queuedBytes: 0,
        closedFrame: null,
        closed: false,
      };
      record.clients.add(client);
      this.allClients.add(client);
      const cleanup = () => this.removeClient(record, client);
      req.once("close", cleanup);
      res.once("close", cleanup);
      res.once("error", cleanup);

      void this.pumpClientCatchup(record, client, snapshotPayload).catch(() => {
        this.removeClient(record, client);
        res.destroy();
      });
      return;
    }

    if (pathname === "/close") {
      if (method !== "POST") {
        this.sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      if (url.searchParams.has("token")) {
        this.sendJson(res, 400, {
          error: "Bearer token must be sent in the Authorization header, never in query string",
        });
        return;
      }
      const record = this.authenticateBearer(req);
      if (!record) {
        this.sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      const body = await this.readBoundedText(req, res, MAX_CONTROL_BODY_BYTES);
      if (body === null) {
        return;
      }

      if (record.status !== "closed") {
        try {
          await this.onCloseChannel(record.channelId);
        } catch {
          this.sendJson(res, 500, { error: "Failed to close channel" });
          return;
        }
        this.markClosed(record.channelId, "closed_from_watch");
      }
      this.sendJson(res, 200, { closed: true });
      return;
    }

    this.sendJson(res, 404, { error: "Not found" });
  }
}
