import {
  type ChannelEnvelope,
  ChannelSession,
  deriveRelayEndpoints,
  formatInviteUrl,
  generatePsk,
  InitiatorHandshake,
  isValidChannelId,
  MAX_MESSAGE_BYTES,
  MAX_SEALED_META_CHARS,
  normalizeRelayOrigin,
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

export type PeerState = "waiting" | "connected" | "closed";

export const MAX_PRE_JOIN_QUEUE = 32;
export const MAX_UNREAD_MESSAGES = 256;
export const MAX_UNREAD_BYTES = 4 * 1024 * 1024;
export const MAX_RECV_BATCH = 64;
export const MAX_WS_PAYLOAD_BYTES = 1_048_576;
export const MAX_RELAY_JSON_BYTES = 16 * 1024;
export const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
export const DEFAULT_PEER_JOIN_GRACE_MS = 3_000;

const MAX_RELAY_ERROR_BYTES = 1024;

const CreateChannelResponseSchema = z.object({
  channel_id: z.string().refine(isValidChannelId, "Invalid channel_id from relay"),
  expires_at: z
    .string()
    .refine((value) => Number.isFinite(Date.parse(value)), "Invalid expires_at from relay"),
});

const ChannelStatusResponseSchema = z.object({
  status: z.enum(["waiting", "active", "closed"]),
  expires_at: z
    .string()
    .refine((value) => Number.isFinite(Date.parse(value)), "Invalid expires_at from relay")
    .optional(),
  sealed_meta: z
    .string()
    .min(1)
    .max(MAX_SEALED_META_CHARS)
    .regex(/^[A-Za-z0-9_-]+$/, "Invalid sealed_meta encoding from relay")
    .optional(),
});

export interface ReceivedMessage {
  readonly id: string;
  readonly text: string;
  readonly sent_at: string;
}

export interface SendResult {
  readonly message_id: string;
  readonly delivered: boolean;
  readonly status: "sent" | "queued_until_peer_joins";
  readonly queued_count?: number;
}

export interface RecvOptions {
  readonly returnOnPeerJoin?: boolean;
}

export interface RecvResult {
  readonly status: PeerState;
  readonly event?: "peer_joined";
  readonly peer_joined: boolean;
  readonly peer_connected: boolean;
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
  ttlMinutes?: number;
  timeoutMs?: number;
}

export interface JoinChannelOptions {
  url: string;
  handshakeTimeoutMs?: number;
  timeoutMs?: number;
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

interface OpenedSocket {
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
    const onClose = (code: number, reason: Buffer) => {
      if (settled) return;
      settled = true;
      cleanup();
      detachEarly();
      safeTerminateSocket(ws);
      reject(
        new Error(`Relay closed connection before open (${code}: ${reason.toString()})`),
      );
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
  readonly publicUrl: string;
  readonly expiresAt: string;
  readonly purpose?: string;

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
  private connectedAt: number | null = null;
  private hasSentOutbound = false;
  private hasReceivedInbound = false;
  private peerJoinedEventReturned = false;

  private readonly preJoinQueue: ReceivedMessage[] = [];
  private readonly unread: BufferedInboundMessage[] = [];
  private unreadBytes = 0;
  private readonly recvWaiters = new Set<() => void>();
  private readonly pendingAcks = new Map<string, (delivered: boolean) => void>();
  private readonly connectedPromise: Promise<void>;
  private resolveConnected!: () => void;
  private rejectConnected!: (err: Error) => void;
  private connectedSettled = false;

  private constructor(params: {
    channelId: string;
    role: "initiator" | "responder";
    inviteUrl: string | null;
    publicUrl: string;
    expiresAt: string;
    purpose?: string;
    ws: WebSocket;
    openedSocket: OpenedSocket;
    psk: Uint8Array;
    initiatorHs?: InitiatorHandshake;
    pendingClientHello?: Uint8Array;
    responderHs?: ResponderHandshake;
  }) {
    super();
    this.channelId = params.channelId;
    this.role = params.role;
    this.inviteUrl = params.inviteUrl;
    this.publicUrl = params.publicUrl;
    this.expiresAt = params.expiresAt;
    this.purpose = params.purpose;
    this.ws = params.ws;
    this.psk = params.psk;
    this.initiatorHs = params.initiatorHs ?? null;
    this.pendingClientHello = params.pendingClientHello ?? null;
    this.responderHs = params.responderHs ?? null;

    this.connectedPromise = new Promise<void>((resolve, reject) => {
      this.resolveConnected = resolve;
      this.rejectConnected = reject;
    });
    // Prevent unhandled rejections if initiator closes before anyone awaits connectedPromise.
    this.connectedPromise.catch(() => {});

    this.attachSocketListeners(params.openedSocket);
  }

  static async open(options: OpenChannelOptions): Promise<ChannelPeer> {
    const cleanOrigin = normalizeRelayOrigin(options.relayUrl);
    const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    const ttlMinutes = options.ttlMinutes ?? 30;
    const ttlSeconds = Math.round(ttlMinutes * 60);
    if (!Number.isFinite(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 86400) {
      throw new Error("ttl_minutes must be between 1 and 1440");
    }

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
              ...(sealedMeta ? { sealed_meta: sealedMeta } : {}),
            }),
          },
          { timeoutMs, maxBytes: MAX_RELAY_JSON_BYTES },
        );
      } catch (err) {
        zeroBytes(psk);
        throw new Error(`Failed to reach relay at ${cleanOrigin}: ${(err as Error).message}`);
      }
      if (createRes.status !== 409) {
        break;
      }
    }

    if (!createRes || !createRes.ok) {
      zeroBytes(psk);
      throw new Error(
        `Relay refused channel creation (${createRes?.status ?? "unknown"}): ${createRes?.text ?? ""}`,
      );
    }

    let created: z.infer<typeof CreateChannelResponseSchema>;
    try {
      const parsedJson = JSON.parse(createRes.text) as unknown;
      created = CreateChannelResponseSchema.parse(parsedJson);
    } catch (err) {
      zeroBytes(psk);
      throw new Error(
        `Relay returned invalid channel creation response: ${(err as Error).message}`,
      );
    }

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

    let peer: ChannelPeer | undefined;
    try {
      const initiatorHs = new InitiatorHandshake({ channelId: created.channel_id, psk });
      const clientHello = initiatorHs.createClientHello();

      peer = new ChannelPeer({
        channelId: created.channel_id,
        role: "initiator",
        inviteUrl,
        publicUrl: endpoints.publicUrl,
        expiresAt: created.expires_at,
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
        peer.enqueuePreJoinMessage(options.initialMessage);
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
    const parsed = parseInviteUrl(options.url);
    const endpoints = deriveRelayEndpoints(parsed.origin, parsed.channelId);
    const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;

    let purpose: string | undefined;
    let expiresAt = new Date(Date.now() + 1800_000).toISOString();

    // Fetch channel metadata strictly without the #fragment
    try {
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
        throw new Error(`Relay status check failed (${statusRes.status}): ${statusRes.text}`);
      }

      let meta: z.infer<typeof ChannelStatusResponseSchema>;
      try {
        meta = ChannelStatusResponseSchema.parse(JSON.parse(statusRes.text) as unknown);
      } catch (err) {
        zeroBytes(parsed.psk);
        throw new Error(
          `Relay returned invalid channel status response: ${(err as Error).message}`,
        );
      }

      if (meta.status === "closed") {
        zeroBytes(parsed.psk);
        throw new Error("Channel is already closed");
      }
      if (meta.status === "active") {
        zeroBytes(parsed.psk);
        throw new Error("Channel already has two peers connected");
      }
      if (meta.expires_at) {
        expiresAt = meta.expires_at;
      }
      if (meta.sealed_meta) {
        purpose = unsealMeta(parsed.psk, meta.sealed_meta);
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
      const responderHs = new ResponderHandshake({
        channelId: parsed.channelId,
        psk: parsed.psk,
      });

      peer = new ChannelPeer({
        channelId: parsed.channelId,
        role: "responder",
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

      const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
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
    return this.inviteUrl ?? this.publicUrl;
  }

  releaseInviteUrl(): void {
    this.inviteUrl = null;
  }

  get status(): PeerState {
    return this.state;
  }

  get fingerprint(): string | undefined {
    return this.session?.sas.display;
  }

  get sasWords(): string | undefined {
    return this.session?.sas.words;
  }

  get sasEmoji(): string | undefined {
    return this.session?.sas.emoji;
  }

  get sasHex(): string | undefined {
    return this.session?.sas.hex;
  }

  peekUnread(): ReceivedMessage[] {
    return this.unread.map((entry) => entry.message);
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

  clearUnread(): void {
    this.unread.length = 0;
    this.unreadBytes = 0;
  }

  async waitUntilConnected(timeoutMs = DEFAULT_HTTP_TIMEOUT_MS): Promise<void> {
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
  }

  async send(text: string, ackTimeoutMs = 5_000): Promise<SendResult> {
    validateMessageText(text);

    if (this.state === "waiting") {
      if (this.role === "initiator") {
        const queued = this.enqueuePreJoinMessage(text);
        return {
          message_id: queued.id,
          delivered: false,
          status: "queued_until_peer_joins",
          queued_count: this.preJoinQueue.length,
        };
      }
      throw new Error("Post-quantum handshake has not completed yet.");
    }

    if (this.state !== "connected" || !this.session) {
      throw new Error(this.closedReason ? `Channel closed: ${this.closedReason}` : "Channel is closed");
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

    this.ws.send(frame, { binary: true });
    this.emit("outgoing", { id: messageId, text, sent_at: sentAt });

    const delivered = await ackPromise;
    return { message_id: messageId, delivered, status: "sent" };
  }

  drainUnread(): ReceivedMessage[] {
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
    const buildResult = (
      messages: ReceivedMessage[],
      timedOut: boolean,
      event?: "peer_joined",
    ): RecvResult => ({
      status: this.state,
      ...(event ? { event } : {}),
      peer_joined: this.connectedAt !== null,
      peer_connected: this.state === "connected",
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

  async close(reason?: string): Promise<void> {
    if (this.state === "closed") {
      this.clearUnread();
      return;
    }

    if (this.state === "connected" && this.session && this.ws.readyState === WebSocket.OPEN) {
      try {
        const frame = this.session.encrypt(
          reason ? { type: "close", reason } : { type: "close" },
        );
        this.ws.send(frame, { binary: true });
      } catch {
        // Ignore send failures during shutdown.
      }
    }

    const finalReason = reason ?? "closed_by_local";
    this.finalizeClose(finalReason, true, true);
  }

  private enqueuePreJoinMessage(text: string): ReceivedMessage {
    if (this.preJoinQueue.length >= MAX_PRE_JOIN_QUEUE) {
      throw new Error(
        `Pre-join outbound queue is full (max ${MAX_PRE_JOIN_QUEUE} messages). Wait for the peer to join before sending more.`,
      );
    }
    const item: ReceivedMessage = {
      id: randomUUID(),
      text,
      sent_at: new Date().toISOString(),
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

    this.ws.on("close", (code, reasonBuf) => {
      const reasonText = reasonBuf.toString() || `ws_close_${code}`;
      this.finalizeClose(this.closedReason ?? reasonText, false);
    });

    this.ws.on("error", (err) => {
      this.finalizeClose(this.closedReason ?? `ws_error: ${err.message}`, false);
    });

    // Replay any frames that arrived between WebSocket 'open' and listener attachment.
    for (const early of openedSocket.earlyMessages) {
      onMessage(early.data, early.isBinary);
    }
    openedSocket.earlyMessages.length = 0;
  }

  private handleIncomingFrame(frame: Uint8Array): void {
    try {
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
        const envelope = this.session.decrypt(frame);
        this.handleEnvelope(envelope);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "protocol_error";
      this.finalizeClose(`protocol_error: ${msg}`, true);
    }
  }

  private handleEnvelope(envelope: ChannelEnvelope): void {
    if (envelope.type === "msg") {
      const msgBytes = utf8Encode(envelope.text).length;
      if (
        this.unread.length + 1 > MAX_UNREAD_MESSAGES ||
        this.unreadBytes + msgBytes > MAX_UNREAD_BYTES
      ) {
        // Close cleanly without acknowledging the message we cannot buffer.
        if (this.session && this.ws.readyState === WebSocket.OPEN) {
          try {
            const closeFrame = this.session.encrypt({
              type: "close",
              reason: "inbound_queue_overflow",
            });
            this.ws.send(closeFrame, { binary: true });
          } catch {
            // Best-effort close notification
          }
        }
        this.finalizeClose("inbound_queue_overflow", true);
        return;
      }

      // Send encrypted delivery ack only once accepted into the bounded queue
      if (this.session && this.ws.readyState === WebSocket.OPEN) {
        try {
          const ackFrame = this.session.encrypt({ type: "ack", id: envelope.id });
          this.ws.send(ackFrame, { binary: true });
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
      const resolve = this.pendingAcks.get(envelope.id);
      if (resolve) {
        this.pendingAcks.delete(envelope.id);
        resolve(true);
      }
      return;
    }

    if (envelope.type === "close") {
      this.finalizeClose(envelope.reason ?? "closed_by_peer", true);
    }
  }

  private enterConnected(): void {
    this.state = "connected";
    this.connectedAt = Date.now();
    // One-time invite URL is no longer needed once the peer has joined.
    this.inviteUrl = null;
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
    this.emit("connected", { fingerprint: this.fingerprint, fingerprint_hex: this.sasHex });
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
      this.rejectConnected(new Error(`Channel closed before connected: ${reason}`));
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
