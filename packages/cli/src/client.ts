import {
  type ChannelEnvelope,
  ChannelSession,
  deriveRelayEndpoints,
  formatInviteUrl,
  generatePsk,
  InitiatorHandshake,
  parseInviteUrl,
  ResponderHandshake,
  sealMeta,
  unsealMeta,
  zeroBytes,
} from "@agentchannel/protocol";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import WebSocket from "ws";

export type PeerState = "waiting" | "connected" | "closed";

export interface ReceivedMessage {
  readonly id: string;
  readonly text: string;
  readonly sent_at: string;
}

export interface SendResult {
  readonly message_id: string;
  readonly delivered: boolean;
}

export interface RecvResult {
  readonly status: PeerState;
  readonly fingerprint?: string;
  readonly messages: ReceivedMessage[];
  readonly closed_reason?: string;
  readonly timed_out: boolean;
}

export interface OpenChannelOptions {
  relayUrl: string;
  purpose?: string;
  ttlMinutes?: number;
}

export interface JoinChannelOptions {
  url: string;
  handshakeTimeoutMs?: number;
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

function waitForSocketOpen(ws: WebSocket, timeoutMs = 15_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      ws.terminate();
      reject(new Error("Timed out connecting to relay WebSocket"));
    }, timeoutMs);
    timer.unref();

    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = (code: number, reason: Buffer) => {
      cleanup();
      reject(new Error(`Relay closed connection before open (${code}: ${reason.toString()})`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("open", onOpen);
      ws.off("error", onError);
      ws.off("close", onClose);
    };

    ws.once("open", onOpen);
    ws.once("error", onError);
    ws.once("close", onClose);
  });
}

export class ChannelPeer extends EventEmitter {
  readonly channelId: string;
  readonly role: "initiator" | "responder";
  readonly url: string;
  readonly publicUrl: string;
  readonly expiresAt: string;
  readonly purpose?: string;

  private ws: WebSocket;
  private psk: Uint8Array | null;
  private initiatorHs: InitiatorHandshake | null = null;
  private pendingClientHello: Uint8Array | null = null;
  private responderHs: ResponderHandshake | null = null;
  private responderStage: "await_hello" | "await_ready" | "done" = "await_hello";
  private session: ChannelSession | null = null;
  private state: PeerState = "waiting";
  private closedReason?: string;

  private readonly unread: ReceivedMessage[] = [];
  private readonly recvWaiters = new Set<() => void>();
  private readonly pendingAcks = new Map<string, (delivered: boolean) => void>();
  private readonly connectedPromise: Promise<void>;
  private resolveConnected!: () => void;
  private rejectConnected!: (err: Error) => void;
  private connectedSettled = false;

  private constructor(params: {
    channelId: string;
    role: "initiator" | "responder";
    url: string;
    publicUrl: string;
    expiresAt: string;
    purpose?: string;
    ws: WebSocket;
    psk: Uint8Array;
    initiatorHs?: InitiatorHandshake;
    pendingClientHello?: Uint8Array;
    responderHs?: ResponderHandshake;
  }) {
    super();
    this.channelId = params.channelId;
    this.role = params.role;
    this.url = params.url;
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

    this.attachSocketListeners();
  }

  static async open(options: OpenChannelOptions): Promise<ChannelPeer> {
    const ttlMinutes = options.ttlMinutes ?? 30;
    const ttlSeconds = Math.round(ttlMinutes * 60);
    if (!Number.isFinite(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 86400) {
      throw new Error("ttl_minutes must be between 1 and 1440");
    }

    const psk = generatePsk();
    const trimmedPurpose = options.purpose?.trim() || undefined;
    const sealedMeta = trimmedPurpose ? sealMeta(psk, trimmedPurpose) : undefined;

    const cleanOrigin = options.relayUrl.replace(/\/+$/, "");
    let createRes: Response;
    try {
      createRes = await fetch(`${cleanOrigin}/api/channels`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ttl_seconds: ttlSeconds,
          ...(sealedMeta ? { sealed_meta: sealedMeta } : {}),
        }),
      });
    } catch (err) {
      zeroBytes(psk);
      throw new Error(`Failed to reach relay at ${cleanOrigin}: ${(err as Error).message}`);
    }

    if (!createRes.ok) {
      zeroBytes(psk);
      const errBody = await createRes.text().catch(() => "");
      throw new Error(`Relay refused channel creation (${createRes.status}): ${errBody}`);
    }

    const created = (await createRes.json()) as { channel_id: string; expires_at: string };
    const endpoints = deriveRelayEndpoints(cleanOrigin, created.channel_id);
    const inviteUrl = formatInviteUrl(endpoints.origin, created.channel_id, psk);

    const ws = new WebSocket(endpoints.wsUrl);
    try {
      await waitForSocketOpen(ws);
    } catch (err) {
      zeroBytes(psk);
      throw err;
    }

    const initiatorHs = new InitiatorHandshake({ channelId: created.channel_id, psk });
    const clientHello = initiatorHs.createClientHello();

    const peer = new ChannelPeer({
      channelId: created.channel_id,
      role: "initiator",
      url: inviteUrl,
      publicUrl: endpoints.publicUrl,
      expiresAt: created.expires_at,
      purpose: trimmedPurpose,
      ws,
      psk,
      initiatorHs,
      pendingClientHello: clientHello,
    });

    // Hold ClientHello locally until the relay signals that Slot 1 has attached (0x00),
    // allowing the Durable Object to hibernate with zero handshake bytes stored on Cloudflare.
    return peer;
  }

  static async join(options: JoinChannelOptions): Promise<ChannelPeer> {
    const parsed = parseInviteUrl(options.url);
    const endpoints = deriveRelayEndpoints(parsed.origin, parsed.channelId);

    let purpose: string | undefined;
    let expiresAt = new Date(Date.now() + 1800_000).toISOString();

    // Fetch channel metadata strictly without the #fragment
    try {
      const statusRes = await fetch(endpoints.apiChannelUrl, {
        headers: { "cache-control": "no-store" },
      });
      if (statusRes.status === 404) {
        zeroBytes(parsed.psk);
        throw new Error("Channel not found or already expired");
      }
      if (statusRes.ok) {
        const meta = (await statusRes.json()) as {
          status: string;
          expires_at?: string;
          sealed_meta?: string;
        };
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
      }
    } catch (err) {
      zeroBytes(parsed.psk);
      throw err;
    }

    const ws = new WebSocket(endpoints.wsUrl);
    try {
      await waitForSocketOpen(ws);
    } catch (err) {
      zeroBytes(parsed.psk);
      throw err;
    }

    const responderHs = new ResponderHandshake({
      channelId: parsed.channelId,
      psk: parsed.psk,
    });

    const peer = new ChannelPeer({
      channelId: parsed.channelId,
      role: "responder",
      url: options.url.trim(),
      publicUrl: endpoints.publicUrl,
      expiresAt,
      purpose,
      ws,
      psk: parsed.psk,
      responderHs,
    });

    const timeoutMs = options.handshakeTimeoutMs ?? 15_000;
    await peer.waitUntilConnected(timeoutMs);
    return peer;
  }

  get status(): PeerState {
    return this.state;
  }

  get fingerprint(): string | undefined {
    return this.session?.sas.display;
  }

  get sasHex(): string | undefined {
    return this.session?.sas.hex;
  }

  get closeReason(): string | undefined {
    return this.closedReason;
  }

  async waitUntilConnected(timeoutMs = 15_000): Promise<void> {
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
    if (this.state === "waiting") {
      try {
        await this.waitUntilConnected(2_000);
      } catch {
        throw new Error(
          "Peer has not joined the channel yet. Share the invite link and wait with channel_recv.",
        );
      }
    }
    if (this.state !== "connected" || !this.session) {
      throw new Error(this.closedReason ? `Channel closed: ${this.closedReason}` : "Channel is closed");
    }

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
    return { message_id: messageId, delivered };
  }

  async recv(timeoutSeconds = 60): Promise<RecvResult> {
    if (this.unread.length > 0) {
      const messages = this.unread.splice(0, this.unread.length);
      return {
        status: this.state,
        ...(this.fingerprint ? { fingerprint: this.fingerprint } : {}),
        messages,
        ...(this.closedReason ? { closed_reason: this.closedReason } : {}),
        timed_out: false,
      };
    }

    if (this.state === "closed") {
      return {
        status: "closed",
        ...(this.fingerprint ? { fingerprint: this.fingerprint } : {}),
        messages: [],
        ...(this.closedReason ? { closed_reason: this.closedReason } : {}),
        timed_out: false,
      };
    }

    const timeoutMs = Math.max(0, Math.round(timeoutSeconds * 1000));
    if (timeoutMs === 0) {
      return {
        status: this.status,
        ...(this.fingerprint ? { fingerprint: this.fingerprint } : {}),
        messages: [],
        timed_out: true,
      };
    }

    const deadline = Date.now() + timeoutMs;
    while (this.unread.length === 0 && this.status !== "closed") {
      const remaining = deadline - Date.now();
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

    const messages = this.unread.splice(0, this.unread.length);
    const currentState = this.status;
    const timedOut = messages.length === 0 && currentState !== "closed";
    return {
      status: currentState,
      ...(this.fingerprint ? { fingerprint: this.fingerprint } : {}),
      messages,
      ...(this.closedReason ? { closed_reason: this.closedReason } : {}),
      timed_out: timedOut,
    };
  }

  async close(reason?: string): Promise<void> {
    if (this.state === "closed") {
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
    this.finalizeClose(finalReason, true);
  }

  private attachSocketListeners(): void {
    this.ws.on("message", (data, isBinary) => {
      if (this.state === "closed") {
        return;
      }
      if (!isBinary) {
        this.finalizeClose("protocol_error: non-binary frame", true);
        return;
      }
      const frame = toUint8Array(data);
      this.handleIncomingFrame(frame);
    });

    this.ws.on("close", (code, reasonBuf) => {
      const reasonText = reasonBuf.toString() || `ws_close_${code}`;
      this.finalizeClose(this.closedReason ?? reasonText, false);
    });

    this.ws.on("error", (err) => {
      this.finalizeClose(this.closedReason ?? `ws_error: ${err.message}`, false);
    });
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
      // Immediately send encrypted delivery ack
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
      this.unread.push(received);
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
    if (!this.connectedSettled) {
      this.connectedSettled = true;
      this.resolveConnected();
    }
    this.emit("connected", { fingerprint: this.fingerprint });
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

  private finalizeClose(reason: string, closeSocket: boolean): void {
    if (this.state === "closed") {
      return;
    }
    this.state = "closed";
    this.closedReason = reason;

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
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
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
