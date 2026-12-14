import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import { MAX_WATCH_CLIENT_BUFFERED_BYTES } from "./watch-bus.js";
import { WATCH_CSP, WATCH_HTML } from "./watch-ui.js";

export const DEFAULT_MAX_WATCH_HTTP_CLIENTS = 16;
export const DEFAULT_MAX_WATCH_REPLAY_MESSAGES = 500;
export const DEFAULT_MAX_WATCH_REPLAY_BYTES = 2 * 1024 * 1024;
export const DEFAULT_CLOSED_TOKEN_RETENTION_MS = 60_000;
export const DEFAULT_WATCH_HEARTBEAT_MS = 15_000;
const MAX_CLOSE_BODY_BYTES = 4096;
const MAX_SEEN_IDS_PER_CHANNEL = 2048;

export type WatchTransport = "relay" | "direct";

export interface WatchSasInfo {
  readonly words: string;
  readonly emoji: string;
  readonly hex: string;
}

export interface WatchReplayMessage {
  readonly id: string;
  readonly direction: "in" | "out";
  readonly text: string;
  readonly at: string;
  readonly sender?: string;
}

export interface RegisterWatchChannelParams {
  readonly channelId: string;
  readonly status: "waiting" | "connected" | "closed";
  readonly purpose?: string;
  readonly expiresAt: string;
  readonly transport?: WatchTransport;
  readonly sas?: WatchSasInfo;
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

interface BufferedWatchMessage {
  readonly message: WatchReplayMessage;
  readonly bytes: number;
}

interface WatchChannelRecord {
  readonly channelId: string;
  readonly tokenBytes: Buffer;
  status: "waiting" | "connected" | "closed";
  purpose?: string;
  expiresAt: string;
  transport: WatchTransport;
  sas?: WatchSasInfo;
  closedReason?: string;
  readonly messages: BufferedWatchMessage[];
  replayBytes: number;
  readonly seenMessageIds: Set<string>;
  readonly clients: Set<ServerResponse>;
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

function measureMessageBytes(msg: WatchReplayMessage): number {
  return (
    Buffer.byteLength(msg.id, "utf8") +
    Buffer.byteLength(msg.text, "utf8") +
    Buffer.byteLength(msg.at, "utf8") +
    (msg.sender ? Buffer.byteLength(msg.sender, "utf8") : 0) +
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
  private readonly allClients = new Set<ServerResponse>();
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

  getCachedMessageCount(channelId: string): number {
    return this.channelsById.get(channelId)?.messages.length ?? 0;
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
        void this.handleRequest(req, res);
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
    const existing = this.channelsById.get(params.channelId);
    if (existing) {
      this.evictChannel(params.channelId, existing);
    }

    const token = randomBytes(16).toString("base64url");
    const record: WatchChannelRecord = {
      channelId: params.channelId,
      tokenBytes: Buffer.from(token, "utf8"),
      status: params.status,
      ...(params.purpose ? { purpose: params.purpose } : {}),
      expiresAt: params.expiresAt,
      transport: params.transport ?? "relay",
      ...(params.sas ? { sas: params.sas } : {}),
      messages: [],
      replayBytes: 0,
      seenMessageIds: new Set<string>(),
      clients: new Set<ServerResponse>(),
      evictionTimer: null,
    };

    if (params.initialMessages && params.status !== "closed") {
      for (const msg of params.initialMessages) {
        this.appendReplay(record, msg);
      }
    }

    this.channelsById.set(params.channelId, record);

    if (params.status === "closed") {
      this.scheduleEviction(record);
    }

    return `http://127.0.0.1:${this.boundPort!}/#${token}`;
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
    if (!wasConnected) {
      this.broadcast(record, {
        type: "connected",
        ...(record.sas ? { sas: record.sas } : {}),
        ...(record.purpose ? { purpose: record.purpose } : {}),
        expires_at: record.expiresAt,
        transport: record.transport,
      });
    }
  }

  markDirect(channelId: string): void {
    const record = this.channelsById.get(channelId);
    if (!record || record.status === "closed" || record.transport === "direct") {
      return;
    }
    record.transport = "direct";
    this.broadcast(record, { type: "direct" });
  }

  recordMessage(channelId: string, msg: WatchReplayMessage): void {
    const record = this.channelsById.get(channelId);
    if (!record || record.status === "closed") {
      return;
    }
    if (!this.appendReplay(record, msg)) {
      return;
    }
    this.broadcast(record, {
      type: msg.direction === "out" ? "message_out" : "message_in",
      id: msg.id,
      text: msg.text,
      at: msg.at,
      ...(msg.sender ? { sender: msg.sender } : {}),
    });
  }

  markClosed(channelId: string, reason?: string): void {
    const record = this.channelsById.get(channelId);
    if (!record || record.status === "closed") {
      return;
    }
    record.status = "closed";
    record.closedReason = reason;

    // Immediately wipe cached plaintext and metadata from RAM on close.
    record.messages.length = 0;
    record.replayBytes = 0;
    record.seenMessageIds.clear();
    record.purpose = undefined;
    record.sas = undefined;

    const frame = sseFrame({
      type: "closed",
      ...(reason ? { reason } : {}),
    });
    for (const client of [...record.clients]) {
      this.writeSse(record, client, frame);
      this.removeClient(record, client);
      if (!client.destroyed && !client.writableEnded) {
        client.end();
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
      client.destroy();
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
          this.writeSse(record, client, ": keepalive\n\n");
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
    record.messages.length = 0;
    record.replayBytes = 0;
    record.seenMessageIds.clear();
    record.purpose = undefined;
    record.sas = undefined;
    record.tokenBytes.fill(0);
    for (const client of [...record.clients]) {
      this.removeClient(record, client);
      if (!client.destroyed && !client.writableEnded) {
        client.end();
      }
    }
    if (this.channelsById.get(channelId) === record) {
      this.channelsById.delete(channelId);
    }
  }

  private appendReplay(record: WatchChannelRecord, msg: WatchReplayMessage): boolean {
    if (msg.id) {
      if (record.seenMessageIds.has(msg.id)) {
        return false;
      }
      record.seenMessageIds.add(msg.id);
      if (record.seenMessageIds.size > MAX_SEEN_IDS_PER_CHANNEL) {
        const oldest = record.seenMessageIds.values().next().value;
        if (oldest !== undefined) {
          record.seenMessageIds.delete(oldest);
        }
      }
    }

    const bytes = measureMessageBytes(msg);
    if (bytes <= this.maxReplayBytes) {
      while (
        record.messages.length >= this.maxReplayMessages ||
        (record.messages.length > 0 && record.replayBytes + bytes > this.maxReplayBytes)
      ) {
        const dropped = record.messages.shift();
        if (dropped) {
          record.replayBytes = Math.max(0, record.replayBytes - dropped.bytes);
        }
      }
      record.messages.push({ message: msg, bytes });
      record.replayBytes += bytes;
    }
    return true;
  }

  private removeClient(record: WatchChannelRecord, res: ServerResponse): void {
    record.clients.delete(res);
    this.allClients.delete(res);
  }

  private writeSse(record: WatchChannelRecord, res: ServerResponse, payload: string): boolean {
    if (res.destroyed || res.writableEnded) {
      this.removeClient(record, res);
      return false;
    }
    const payloadBytes = Buffer.byteLength(payload, "utf8");
    const buffered = res.writableLength + (res.socket?.writableLength ?? 0);
    if (buffered + payloadBytes > MAX_WATCH_CLIENT_BUFFERED_BYTES) {
      this.removeClient(record, res);
      res.destroy();
      return false;
    }
    res.write(payload);
    return true;
  }

  private broadcast(record: WatchChannelRecord, event: Record<string, unknown>): void {
    if (record.clients.size === 0) {
      return;
    }
    const payload = sseFrame(event);
    for (const client of [...record.clients]) {
      this.writeSse(record, client, payload);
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

      const snapshotPayload = sseFrame({
        type: "snapshot",
        channel_id: record.channelId,
        status: record.status,
        ...(record.purpose ? { purpose: record.purpose } : {}),
        expires_at: record.expiresAt,
        transport: record.transport,
        ...(record.sas ? { sas: record.sas } : {}),
        ...(record.closedReason ? { reason: record.closedReason } : {}),
        messages:
          record.status === "closed"
            ? []
            : record.messages.map((entry) => entry.message),
      });

      if (record.status === "closed") {
        res.end(snapshotPayload);
        return;
      }

      record.clients.add(res);
      this.allClients.add(res);
      const cleanup = () => this.removeClient(record, res);
      req.once("close", cleanup);
      res.once("close", cleanup);
      res.once("error", cleanup);

      this.writeSse(record, res, snapshotPayload);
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
      const contentLengthHeader = req.headers["content-length"];
      if (contentLengthHeader !== undefined) {
        const declared = Number(contentLengthHeader.trim());
        if (!Number.isFinite(declared) || declared > MAX_CLOSE_BODY_BYTES) {
          this.sendJson(res, 413, { error: "Request body too large" });
          return;
        }
      }

      const record = this.authenticateBearer(req);
      if (!record) {
        this.sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      let bodyBytes = 0;
      let tooLarge = false;
      req.on("data", (chunk: Buffer) => {
        bodyBytes += chunk.byteLength;
        if (bodyBytes > MAX_CLOSE_BODY_BYTES) {
          tooLarge = true;
          req.destroy();
        }
      });
      await new Promise<void>((resolveDrain) => {
        if (req.complete) {
          resolveDrain();
          return;
        }
        req.once("end", resolveDrain);
        req.once("close", resolveDrain);
        req.once("error", resolveDrain);
        req.resume();
      });
      if (tooLarge) {
        if (!res.writableEnded) {
          this.sendJson(res, 413, { error: "Request body too large" });
        }
        return;
      }

      if (record.status !== "closed") {
        try {
          await this.onCloseChannel(record.channelId);
        } finally {
          this.markClosed(record.channelId, "closed_from_watch");
        }
      }
      this.sendJson(res, 200, { closed: true });
      return;
    }

    this.sendJson(res, 404, { error: "Not found" });
  }
}
