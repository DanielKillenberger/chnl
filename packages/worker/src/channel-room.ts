import { DurableObject } from "cloudflare:workers";

export type ChannelStatus = "uninitialized" | "waiting" | "active" | "closed";

export const DEFAULT_TTL_SECONDS = 1800;
export const MIN_TTL_SECONDS = 60;
export const MAX_TTL_SECONDS = 86400;
export const MAX_SEALED_META_CHARS = 4200;
export const MAX_CREATE_BODY_BYTES = 8 * 1024;
export const MAX_HANDSHAKE_BUFFER_BYTES = 8 * 1024;
export const MAX_RELAY_FRAME_BYTES = 900 * 1024;

export const FRAME_PEER_JOINED = 0x00;

export const WS_CLOSE_BINARY_ONLY = 4003;
export const WS_CLOSE_NOT_FOUND = 4004;
export const WS_CLOSE_TTL_OR_PROTOCOL = 4008;
export const WS_CLOSE_CHANNEL_FULL = 4009;
export const WS_CLOSE_CHANNEL_CLOSED = 4010;

const KEY_META = "meta";

interface InitRequestBody {
  ttl_seconds: number;
  sealed_meta?: string;
}

interface ChannelMetaRecord {
  status: Exclude<ChannelStatus, "uninitialized">;
  expiresAt: number;
  everAttached: [boolean, boolean];
}

interface SocketAttachment {
  slot: 0 | 1;
  sm?: string;
  hello?: Uint8Array;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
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

export class ChannelRoom extends DurableObject<unknown> {
  // Pure relay-generated lifecycle metadata (status, expiresAt, slot flags) is stored in
  // KEY_META so hibernation and retired-ID checks survive wakeups.
  // ZERO peer-supplied bytes (messages, ClientHello, or sealed_meta) are ever written to SQLite:
  // - Chat/data frames are forwarded directly between hibernatable WebSockets.
  // - pendingHello lives strictly in V8 RAM and is zeroed on forward/close.
  // - sealedMeta lives in V8 RAM and (while Slot 0 is connected) on Slot 0's ephemeral
  //   WebSocket attachment so it survives hibernation and vanishes when Slot 0 closes.
  private meta: ChannelMetaRecord | null | undefined = undefined;
  private sealedMeta: string | null = null;

  constructor(ctx: DurableObjectState, env: unknown) {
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
    if (!attachment || (attachment.slot !== 0 && attachment.slot !== 1)) {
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
      } satisfies SocketAttachment);
      return;
    }

    await this.teardown(1000, "peer_disconnected");
  }

  override async webSocketClose(): Promise<void> {
    await this.teardown(1000, "peer_disconnected");
  }

  override async webSocketError(): Promise<void> {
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
    if (!slot0) {
      return null;
    }
    const att = slot0.deserializeAttachment() as SocketAttachment | null;
    return typeof att?.sm === "string" && att.sm.length > 0 ? att.sm : null;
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
    const record: ChannelMetaRecord = {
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
      },
      201,
    );
  }

  private async handleStatus(): Promise<Response> {
    const meta = await this.checkExpiry();
    if (!meta) {
      return jsonResponse({ status: "closed", error: "Channel not found or expired" }, 404);
    }
    if (meta.status === "closed") {
      return jsonResponse({
        status: "closed",
        expires_at: new Date(meta.expiresAt).toISOString(),
      });
    }
    const sealedMeta = this.getEphemeralSealedMeta();
    return jsonResponse({
      status: meta.status,
      expires_at: new Date(meta.expiresAt).toISOString(),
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
    const attachment: SocketAttachment =
      slot === 0 && this.sealedMeta ? { slot, sm: this.sealedMeta } : { slot };
    server.serializeAttachment(attachment);

    if (slot === 1) {
      const slot0 = this.ctx.getWebSockets("slot:0")[0];
      const slot0Att = slot0 ? (slot0.deserializeAttachment() as SocketAttachment | null) : null;
      const bufferedHello = slot0Att?.hello;

      if (bufferedHello !== undefined) {
        const helloCopy = new Uint8Array(bufferedHello);
        // Immediately clear buffered hello from Slot 0's attachment
        slot0!.serializeAttachment({
          slot: 0,
          ...(slot0Att?.sm ? { sm: slot0Att.sm } : {}),
        } satisfies SocketAttachment);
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

    return new Response(null, { status: 101, webSocket: client });
  }

  private async teardown(code: number, reason: string): Promise<void> {
    const meta = await this.loadMeta();

    this.sealedMeta = null;

    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.serializeAttachment(null);
      } catch {
        // Best-effort clear before close
      }
      safeCloseSocket(ws, code, reason);
    }

    try {
      await this.ctx.storage.deleteAlarm();
    } catch {
      // Ignore if no alarm was scheduled.
    }

    if (!meta || meta.status === "closed") {
      return;
    }

    // Retain ONLY the minimal retired-ID status marker so a closed or expired channel ID
    // can never be re-initialized. Zero peer-supplied data exists in storage.
    await this.saveMeta({
      ...meta,
      status: "closed",
    });
  }
}
