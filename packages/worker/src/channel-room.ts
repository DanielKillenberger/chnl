export type ChannelStatus = "uninitialized" | "waiting" | "active" | "closed";

export const DEFAULT_TTL_SECONDS = 1800;
export const MIN_TTL_SECONDS = 60;
export const MAX_TTL_SECONDS = 86400;
export const MAX_SEALED_META_CHARS = 2048;
export const MAX_HANDSHAKE_BUFFER_BYTES = 8 * 1024;
export const MAX_RELAY_FRAME_BYTES = 900 * 1024;

export const WS_CLOSE_BINARY_ONLY = 4003;
export const WS_CLOSE_NOT_FOUND = 4004;
export const WS_CLOSE_TTL_OR_PROTOCOL = 4008;
export const WS_CLOSE_CHANNEL_FULL = 4009;
export const WS_CLOSE_CHANNEL_CLOSED = 4010;

interface InitRequestBody {
  ttl_seconds: number;
  sealed_meta?: string;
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

function extractBinaryFrameSync(data: unknown): Uint8Array | null {
  if (typeof data === "string") {
    return null;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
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

export class ChannelRoom implements DurableObject {
  private readonly ctx: DurableObjectState;
  private status: ChannelStatus = "uninitialized";
  private expiresAt: number | null = null;
  private sealedMeta: string | null = null;
  private slots: [WebSocket | null, WebSocket | null] = [null, null];
  private everAttached: [boolean, boolean] = [false, false];
  private pendingHello: Uint8Array | null = null;

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
  }

  async fetch(request: Request): Promise<Response> {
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

  async alarm(): Promise<void> {
    await this.teardown(WS_CLOSE_TTL_OR_PROTOCOL, "ttl_expired");
  }

  private async checkExpiry(): Promise<boolean> {
    if (
      this.expiresAt !== null &&
      (this.status === "waiting" || this.status === "active") &&
      Date.now() >= this.expiresAt
    ) {
      await this.teardown(WS_CLOSE_TTL_OR_PROTOCOL, "ttl_expired");
      return true;
    }
    return false;
  }

  private async handleInit(request: Request): Promise<Response> {
    await this.checkExpiry();
    if (this.status !== "uninitialized") {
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

    if (body.sealed_meta !== undefined) {
      if (
        typeof body.sealed_meta !== "string" ||
        body.sealed_meta.length === 0 ||
        body.sealed_meta.length > MAX_SEALED_META_CHARS ||
        !/^[A-Za-z0-9_-]+$/.test(body.sealed_meta)
      ) {
        return jsonResponse({ error: "Invalid sealed_meta format" }, 400);
      }
      this.sealedMeta = body.sealed_meta;
    }

    this.status = "waiting";
    this.expiresAt = Date.now() + Math.floor(ttlSeconds * 1000);
    await this.ctx.storage.setAlarm(this.expiresAt);

    return jsonResponse(
      {
        status: this.status,
        expires_at: new Date(this.expiresAt).toISOString(),
      },
      201,
    );
  }

  private async handleStatus(): Promise<Response> {
    await this.checkExpiry();
    if (this.status === "uninitialized") {
      return jsonResponse({ status: "closed", error: "Channel not found or expired" }, 404);
    }
    if (this.status === "closed") {
      return jsonResponse({
        status: "closed",
        expires_at: this.expiresAt ? new Date(this.expiresAt).toISOString() : null,
      });
    }
    return jsonResponse({
      status: this.status,
      expires_at: new Date(this.expiresAt!).toISOString(),
      ...(this.sealedMeta ? { sealed_meta: this.sealedMeta } : {}),
    });
  }

  private async handleWebSocket(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return jsonResponse({ error: "Expected Upgrade: websocket" }, 426);
    }

    await this.checkExpiry();

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    server.binaryType = "arraybuffer";

    if (this.status === "uninitialized") {
      safeCloseSocket(server, WS_CLOSE_NOT_FOUND, "channel_not_found");
      return new Response(null, { status: 101, webSocket: client });
    }

    if (this.status === "closed") {
      safeCloseSocket(server, WS_CLOSE_CHANNEL_CLOSED, "channel_closed");
      return new Response(null, { status: 101, webSocket: client });
    }

    let slot: 0 | 1;
    if (!this.everAttached[0]) {
      slot = 0;
      this.everAttached[0] = true;
      this.slots[0] = server;
    } else if (!this.everAttached[1]) {
      slot = 1;
      this.everAttached[1] = true;
      this.slots[1] = server;
      this.status = "active";
    } else {
      safeCloseSocket(server, WS_CLOSE_CHANNEL_FULL, "channel_full");
      return new Response(null, { status: 101, webSocket: client });
    }

    server.addEventListener("message", (event: MessageEvent) => {
      const syncBytes = extractBinaryFrameSync(event.data);
      if (syncBytes) {
        this.handleBinaryFrame(slot, syncBytes);
        return;
      }
      if (typeof Blob !== "undefined" && event.data instanceof Blob) {
        void event.data.arrayBuffer().then((buf) => this.handleBinaryFrame(slot, new Uint8Array(buf)));
        return;
      }
      void this.teardown(WS_CLOSE_BINARY_ONLY, "binary_frames_only");
    });

    server.addEventListener("close", () => {
      void this.teardown(1000, "peer_disconnected");
    });

    server.addEventListener("error", () => {
      void this.teardown(1011, "peer_error");
    });

    if (slot === 1 && this.pendingHello !== null) {
      const hello = this.pendingHello;
      this.pendingHello = null;
      try {
        server.send(hello);
      } catch {
        hello.fill(0);
        await this.teardown(1011, "forward_failed");
        return new Response(null, { status: 101, webSocket: client });
      }
      hello.fill(0);
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  private handleBinaryFrame(slot: 0 | 1, bytes: Uint8Array): void {
    if (this.status === "closed") {
      return;
    }
    if (this.expiresAt !== null && Date.now() >= this.expiresAt) {
      void this.teardown(WS_CLOSE_TTL_OR_PROTOCOL, "ttl_expired");
      return;
    }

    if (bytes.byteLength === 0 || bytes.byteLength > MAX_RELAY_FRAME_BYTES) {
      void this.teardown(1009, "frame_too_large");
      return;
    }

    const otherSlot: 0 | 1 = slot === 0 ? 1 : 0;
    const peer = this.slots[otherSlot];

    if (peer) {
      try {
        peer.send(bytes);
      } catch {
        void this.teardown(1011, "peer_send_failed");
      }
      return;
    }

    if (slot === 0 && !this.everAttached[1]) {
      if (this.pendingHello !== null) {
        void this.teardown(WS_CLOSE_TTL_OR_PROTOCOL, "handshake_buffer_full");
        return;
      }
      if (bytes.byteLength > MAX_HANDSHAKE_BUFFER_BYTES) {
        void this.teardown(1009, "handshake_frame_too_large");
        return;
      }
      this.pendingHello = new Uint8Array(bytes);
      return;
    }

    void this.teardown(1000, "peer_disconnected");
  }

  private async teardown(code: number, reason: string): Promise<void> {
    if (this.status === "closed") {
      return;
    }
    this.status = "closed";

    if (this.pendingHello) {
      this.pendingHello.fill(0);
      this.pendingHello = null;
    }
    this.sealedMeta = null;

    const [s0, s1] = this.slots;
    this.slots = [null, null];

    safeCloseSocket(s0, code, reason);
    safeCloseSocket(s1, code, reason);

    try {
      await this.ctx.storage.deleteAlarm();
    } catch {
      // Ignore if no alarm was scheduled.
    }
  }
}
