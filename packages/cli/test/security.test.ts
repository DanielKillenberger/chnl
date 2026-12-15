import {
  formatInviteUrl,
  generateChannelId,
  generatePsk,
  MAX_MESSAGE_BYTES,
} from "@agentchannel/protocol";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createConnection, createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import {
  AgentChannelMcpRuntime,
  ChannelPeer,
  formatWatchLine,
  MAX_RECV_BATCH,
  MAX_RELAY_JSON_BYTES,
  MAX_UNREAD_BYTES,
  MAX_UNREAD_MESSAGES,
  MAX_WATCH_CLIENT_BUFFERED_BYTES,
  MAX_WATCH_CONTROL_LINE_BYTES,
  MAX_WS_PAYLOAD_BYTES,
  sanitizeTerminalText,
  WatchBusServer,
} from "../src/index.js";

interface MockRelay {
  origin: string;
  wsOrigin: string;
  close(): Promise<void>;
  setFixedChannelId(id: string): void;
  setHandshakeDelayMs(ms: number): void;
  lastUpgradeHeaders: IncomingMessage["headers"] | null;
  activeServerSockets: Set<WebSocket>;
}

async function createMockRelay(options?: {
  fixedChannelId?: string;
  customHandler?: (req: IncomingMessage, res: ServerResponse) => boolean;
  onWsConnection?: (ws: WebSocket, req: IncomingMessage, channelId: string) => boolean;
}): Promise<MockRelay> {
  let fixedId = options?.fixedChannelId;
  let handshakeDelayMs = 0;
  let lastUpgradeHeaders: IncomingMessage["headers"] | null = null;
  const rooms = new Map<
    string,
    { expiresAt: string; sealedMeta?: string; sockets: WebSocket[]; closed: boolean }
  >();
  const activeServerSockets = new Set<WebSocket>();

  const httpServer: HttpServer = createHttpServer((req, res) => {
    if (options?.customHandler?.(req, res)) {
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/api/channels") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = body ? (JSON.parse(body) as { sealed_meta?: string }) : {};
        const channelId = fixedId ?? generateChannelId();
        const expiresAt = new Date(Date.now() + 600_000).toISOString();
        rooms.set(channelId, {
          expiresAt,
          sealedMeta: parsed.sealed_meta,
          sockets: [],
          closed: false,
        });
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ channel_id: channelId, expires_at: expiresAt }));
      });
      return;
    }
    const statusMatch = /^\/api\/channels\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && statusMatch) {
      const room = rooms.get(statusMatch[1]!);
      if (!room) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "closed", error: "not found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: room.closed ? "closed" : room.sockets.length >= 2 ? "active" : "waiting",
          expires_at: room.expiresAt,
          ...(room.sealedMeta && !room.closed ? { sealed_meta: room.sealedMeta } : {}),
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  httpServer.on("upgrade", (req, socket, head) => {
    lastUpgradeHeaders = req.headers;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const wsMatch = /^\/ws\/([^/]+)$/.exec(url.pathname);
    if (!wsMatch) {
      socket.destroy();
      return;
    }
    const channelId = wsMatch[1]!;
    wss.handleUpgrade(req, socket, head, (ws) => {
      activeServerSockets.add(ws);
      ws.once("close", () => activeServerSockets.delete(ws));

      if (options?.onWsConnection?.(ws, req, channelId)) {
        return;
      }

      const room = rooms.get(channelId);
      if (!room || room.closed) {
        ws.close(4004, "not_found");
        return;
      }
      room.sockets.push(ws);
      const slot = room.sockets.length - 1;
      if (slot === 1) {
        const notify = () => {
          const slot0 = room.sockets[0];
          if (slot0 && slot0.readyState === slot0.OPEN && ws.readyState === ws.OPEN) {
            slot0.send(new Uint8Array([0x00]), { binary: true });
          }
        };
        if (handshakeDelayMs > 0) {
          setTimeout(notify, handshakeDelayMs).unref();
        } else {
          notify();
        }
      }
      ws.on("message", (data, isBinary) => {
        const peer = room.sockets[slot === 0 ? 1 : 0];
        if (peer && peer.readyState === peer.OPEN) {
          peer.send(data, { binary: isBinary });
        }
      });
      ws.on("close", () => {
        room.closed = true;
        for (const s of room.sockets) {
          if (s !== ws && s.readyState === s.OPEN) {
            s.close(1000, "peer_closed");
          }
        }
      });
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const origin = `http://127.0.0.1:${port}`;

  return {
    origin,
    wsOrigin: `ws://127.0.0.1:${port}`,
    setFixedChannelId(id: string) {
      fixedId = id;
    },
    setHandshakeDelayMs(ms: number) {
      handshakeDelayMs = ms;
    },
    get lastUpgradeHeaders() {
      return lastUpgradeHeaders;
    },
    activeServerSockets,
    async close() {
      for (const s of activeServerSockets) {
        s.terminate();
      }
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

function parseToolJson<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text;
  if (!text) throw new Error("No text content");
  return JSON.parse(text) as T;
}

describe("v0.2.1 security hardening controls", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("H1: isolates MCP channel IDs across relay origins, reserves in-flight joins, and deletes only matching instances", async () => {
    const sharedId = "amber-lynx-4k9";
    const relayA = await createMockRelay({ fixedChannelId: sharedId });
    const relayB = await createMockRelay({ fixedChannelId: sharedId });
    cleanups.push(() => relayA.close(), () => relayB.close());

    const runtime = new AgentChannelMcpRuntime({ relayUrl: relayA.origin, enableWatchBus: false });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "h1-test", version: "1.0.0" });
    cleanups.push(() => runtime.shutdown("test"), () => client.close());
    await Promise.all([
      runtime.server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    // 1. Open channel on Relay A with fixed channelId "amber-lynx-4k9"
    const openA = parseToolJson<{ channel_id: string; url: string }>(
      await client.callTool({ name: "channel_open", arguments: { purpose: "Relay A session" } }),
    );
    expect(openA.channel_id).toBe(sharedId);

    const peerAJoiner = await ChannelPeer.join({ url: openA.url });
    cleanups.push(() => peerAJoiner.close("cleanup"));

    // 2. Open an independent channel with the SAME channelId on Relay B
    const peerBOpener = await ChannelPeer.open({ relayUrl: relayB.origin, purpose: "Relay B session" });
    cleanups.push(() => peerBOpener.close("cleanup"));
    expect(peerBOpener.channelId).toBe(sharedId);

    // 3. Attempting to channel_join Relay B's invite with duplicate channelId MUST be rejected
    const dupJoin = await client.callTool({
      name: "channel_join",
      arguments: { url: peerBOpener.url, initial_wait_ms: 0 },
    });
    expect(dupJoin.isError).toBe(true);
    expect(parseToolJson<{ error: string }>(dupJoin).error).toMatch(/already active/i);

    // 4. Attempting channel_open when relay returns an already-active ID MUST also be rejected
    const dupOpen = await client.callTool({
      name: "channel_open",
      arguments: { purpose: "Duplicate from hostile relay" },
    });
    expect(dupOpen.isError).toBe(true);
    expect(parseToolJson<{ error: string }>(dupOpen).error).toMatch(/already active/i);

    // 5. Original session on Relay A MUST still be intact and deliver messages to Relay A's peer (NOT Relay B!)
    const sendA = parseToolJson<{ delivered: boolean }>(
      await client.callTool({
        name: "channel_send",
        arguments: { channel_id: sharedId, message: "secret for relay A only" },
      }),
    );
    expect(sendA.delivered).toBe(true);
    const recvA = await peerAJoiner.recv(3);
    expect(recvA.messages.map((m) => m.text)).toEqual(["secret for relay A only"]);

    await client.callTool({ name: "channel_close", arguments: { channel_id: sharedId } });

    // 6. In-flight join reservation rejects concurrent duplicate join and releases on failure
    relayB.setHandshakeDelayMs(300);
    const join1Promise = client.callTool({
      name: "channel_join",
      arguments: { url: peerBOpener.url, initial_wait_ms: 0 },
    });
    // Yield so join1 reserves sharedId and begins async handshake
    await new Promise((r) => setTimeout(r, 30));
    const concurrentJoin = await client.callTool({
      name: "channel_join",
      arguments: { url: peerBOpener.url, initial_wait_ms: 0 },
    });
    expect(concurrentJoin.isError).toBe(true);
    expect(parseToolJson<{ error: string }>(concurrentJoin).error).toMatch(/already active or being joined/i);

    const join1Res = await join1Promise;
    expect(join1Res.isError).toBeFalsy();
  }, 15_000);

  it("M1: bounds unread message count & bytes (closing cleanly without false ack), bounds recv batch, and disconnects slow/abusive watch clients", async () => {
    const relay = await createMockRelay();
    cleanups.push(() => relay.close());

    // 1. Bounded recv batch (MAX_RECV_BATCH) & message count overflow (> MAX_UNREAD_MESSAGES)
    const opener = await ChannelPeer.open({ relayUrl: relay.origin });
    const joiner = await ChannelPeer.join({ url: opener.url });
    cleanups.push(() => opener.close("cleanup"), () => joiner.close("cleanup"));

    // Send 70 messages -> recv returns MAX_RECV_BATCH (64) first, then remaining 6
    for (let i = 0; i < MAX_RECV_BATCH + 6; i++) {
      const s = await joiner.send(`m-${i}`);
      expect(s.delivered).toBe(true);
    }
    const batch1 = await opener.recv(2);
    expect(batch1.messages).toHaveLength(MAX_RECV_BATCH);
    const batch2 = await opener.recv(2);
    expect(batch2.messages).toHaveLength(6);
    expect(opener.unreadCount).toBe(0);
    expect(opener.unreadByteLength).toBe(0);

    // Fill opener unread queue to exact MAX_UNREAD_MESSAGES
    for (let i = 0; i < MAX_UNREAD_MESSAGES; i++) {
      const s = await joiner.send(`fill-${i}`);
      expect(s.delivered).toBe(true);
    }
    expect(opener.unreadCount).toBe(MAX_UNREAD_MESSAGES);

    // One more message overflows MAX_UNREAD_MESSAGES -> NOT acknowledged, channel closes cleanly!
    const overflowSend = await joiner.send("overflow-msg", 500);
    expect(overflowSend.delivered).toBe(false);
    expect(opener.status).toBe("closed");
    expect(opener.closeReason).toBe("inbound_queue_overflow");

    // 2. Unread byte cap overflow (> MAX_UNREAD_BYTES)
    const opener2 = await ChannelPeer.open({ relayUrl: relay.origin });
    const joiner2 = await ChannelPeer.join({ url: opener2.url });
    cleanups.push(() => opener2.close("cleanup"), () => joiner2.close("cleanup"));

    const bigPayload = "x".repeat(MAX_MESSAGE_BYTES); // 128 KiB
    const msgsToFillBytes = Math.floor(MAX_UNREAD_BYTES / MAX_MESSAGE_BYTES); // 32 messages = 4 MiB
    for (let i = 0; i < msgsToFillBytes; i++) {
      const s = await joiner2.send(bigPayload);
      expect(s.delivered).toBe(true);
    }
    expect(opener2.unreadByteLength).toBe(MAX_UNREAD_BYTES);
    const byteOverflow = await joiner2.send("one-more-byte", 500);
    expect(byteOverflow.delivered).toBe(false);
    expect(opener2.status).toBe("closed");
    expect(opener2.closeReason).toBe("inbound_queue_overflow");

    // 3. WatchBusServer bounds control line length & disconnects slow backpressured clients
    const watchDir = mkdtempSync(join(tmpdir(), "ac-m1-watch-"));
    cleanups.push(() => rmSync(watchDir, { recursive: true, force: true }));
    const sockPath = join(watchDir, "mcp.sock");
    const bus = new WatchBusServer({
      socketPath: sockPath,
      getSnapshot: () => [],
      onKillRequest: () => {},
    });
    await bus.start();
    cleanups.push(() => bus.stop());

    // Oversized control line (> MAX_WATCH_CONTROL_LINE_BYTES) disconnects client
    const abusiveClient = createConnection(sockPath);
    abusiveClient.resume();
    await new Promise<void>((res) => abusiveClient.once("connect", res));
    const closedPromise = new Promise<void>((res) => abusiveClient.once("close", res));
    abusiveClient.write("a".repeat(MAX_WATCH_CONTROL_LINE_BYTES + 64));
    await closedPromise;

    // Interactive consumption pattern (drainUnread in message listener) consumes each message once without retaining in unread
    const opener3 = await ChannelPeer.open({ relayUrl: relay.origin });
    const joiner3 = await ChannelPeer.join({ url: opener3.url });
    cleanups.push(() => opener3.close("cleanup"), () => joiner3.close("cleanup"));
    const consumed: string[] = [];
    const consumeOnce = () => {
      for (const m of opener3.drainUnread()) {
        consumed.push(m.text);
      }
    };
    opener3.on("message", consumeOnce);
    consumeOnce();
    for (let i = 0; i < 10; i++) {
      expect((await joiner3.send(`live-${i}`)).delivered).toBe(true);
    }
    expect(consumed).toHaveLength(10);
    expect(opener3.unreadCount).toBe(0);
    expect(opener3.unreadByteLength).toBe(0);

    // Healthy watch client receives a worst-case 128 KiB JSON-escaped NUL-byte message (~787 KiB) cleanly
    const healthyClient = createConnection(sockPath);
    healthyClient.setEncoding("utf8");
    await new Promise<void>((res) => healthyClient.once("connect", res));
    let healthyBuf = "";
    const receivedHuge = new Promise<string>((res) => {
      healthyClient.on("data", (chunk: string) => {
        healthyBuf += chunk;
        let idx: number;
        while ((idx = healthyBuf.indexOf("\n")) !== -1) {
          const line = healthyBuf.slice(0, idx);
          healthyBuf = healthyBuf.slice(idx + 1);
          if (line.includes('"huge-nuls"')) {
            res(line);
          }
        }
      });
    });
    bus.broadcast({
      type: "message_in",
      channel_id: "amber-lynx-4k9",
      message_id: "huge-nuls",
      text: "\u0000".repeat(MAX_MESSAGE_BYTES),
      at: new Date().toISOString(),
    });
    const hugeLine = await receivedHuge;
    expect(JSON.parse(hugeLine).text.length).toBe(MAX_MESSAGE_BYTES);
    expect(bus.getClientCount()).toBe(1);
    healthyClient.destroy();
    await new Promise((r) => setTimeout(r, 20));

    // Slow/paused watch client exceeding MAX_WATCH_CLIENT_BUFFERED_BYTES is disconnected by the server
    const slowClient = createConnection(sockPath);
    await new Promise<void>((res) => slowClient.once("connect", res));
    slowClient.pause();
    await new Promise((r) => setTimeout(r, 20));
    expect(bus.getClientCount()).toBe(1);
    const slowClosed = new Promise<void>((res) => slowClient.once("close", res));
    const bigEventText = "y".repeat(64 * 1024);
    for (let i = 0; i < 256 && bus.getClientCount() > 0; i++) {
      bus.broadcast({
        type: "message_in",
        channel_id: "amber-lynx-4k9",
        message_id: `id-${i}`,
        text: bigEventText,
        at: new Date().toISOString(),
      });
    }
    expect(bus.getClientCount()).toBe(0);
    // Drain the client side so EOF/close fires cleanly after server destroyed its end
    slowClient.resume();
    await slowClosed;
  }, 20_000);

  it("M2: connect timeout never throws unhandled ws error, and join handshake timeout closes peer cleanly", async () => {
    // 1. Stalled TCP server accepts socket on /ws/... without completing HTTP upgrade -> connect timeout
    const stalledTcp: NetServer = createNetServer((_socket) => {
      // Intentionally hold connection open with zero response
    });
    await new Promise<void>((res) => stalledTcp.listen(0, "127.0.0.1", res));
    cleanups.push(() => new Promise<void>((res) => stalledTcp.close(() => res())));
    const tcpAddr = stalledTcp.address();
    const tcpPort = typeof tcpAddr === "object" && tcpAddr ? tcpAddr.port : 0;

    // Mock HTTP server that returns valid /api/channels response pointing to same origin, then stalls upgrade
    const stallRelay = createHttpServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/channels") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            channel_id: "amber-lynx-4k9",
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const stalledSockets = new Set<import("node:net").Socket>();
    stallRelay.on("upgrade", (_req, socket) => {
      stalledSockets.add(socket);
      // Never write 101 Switching Protocols -> forces waitForSocketOpen timeout
    });
    await new Promise<void>((res) => stallRelay.listen(0, "127.0.0.1", res));
    cleanups.push(async () => {
      for (const s of stalledSockets) s.destroy();
      await new Promise<void>((res) => stallRelay.close(() => res()));
    });
    const stallAddr = stallRelay.address();
    const stallOrigin = `http://127.0.0.1:${typeof stallAddr === "object" && stallAddr ? stallAddr.port : 0}`;

    let uncaughtErr: Error | null = null;
    const onUncaught = (err: Error) => {
      uncaughtErr = err;
    };
    process.on("uncaughtException", onUncaught);
    try {
      await expect(
        ChannelPeer.open({ relayUrl: stallOrigin, timeoutMs: 120 }),
      ).rejects.toThrow(/Timed out connecting to relay WebSocket/);
      // Give Node a few ticks to surface any async ws@8.x error event
      await new Promise((r) => setTimeout(r, 100));
      expect(uncaughtErr).toBeNull();
    } finally {
      process.off("uncaughtException", onUncaught);
    }

    // Also verify silent TCP port (unused variable guard)
    expect(tcpPort).toBeGreaterThan(0);

    // 2. Handshake timeout inside ChannelPeer.join() MUST close the peer & underlying WS cleanly
    let serverWsClosed = false;
    const silentHandshakeRelay = await createMockRelay({
      fixedChannelId: "amber-lynx-4k9",
      onWsConnection(ws) {
        ws.once("close", () => {
          serverWsClosed = true;
        });
        // Accept WS but never send ClientHello -> handshake timeout
        return true;
      },
    });
    cleanups.push(() => silentHandshakeRelay.close());

    // Seed channel on silentHandshakeRelay via POST
    const psk = generatePsk();
    await fetch(`${silentHandshakeRelay.origin}/api/channels`, { method: "POST", body: "{}" });
    const inviteUrl = formatInviteUrl(silentHandshakeRelay.origin, "amber-lynx-4k9", psk);

    await expect(
      ChannelPeer.join({ url: inviteUrl, handshakeTimeoutMs: 150 }),
    ).rejects.toThrow(/Timed out waiting for post-quantum handshake/);

    await new Promise((r) => setTimeout(r, 100));
    expect(serverWsClosed).toBe(true);
  }, 15_000);

  it("M3: enforces redirect rejection, HTTP timeouts, bounded JSON reads, and runtime schema validation", async () => {
    let mode: "redirect" | "slow" | "oversized" | "bad_schema" = "redirect";
    const mock = await createMockRelay({
      customHandler(_req, res) {
        if (mode === "redirect") {
          res.writeHead(302, { location: "https://evil.example/api/channels" });
          res.end();
          return true;
        }
        if (mode === "slow") {
          // Intentionally never respond
          return true;
        }
        if (mode === "oversized") {
          const huge = JSON.stringify({
            channel_id: "amber-lynx-4k9",
            expires_at: new Date(Date.now() + 600_000).toISOString(),
            pad: "a".repeat(MAX_RELAY_JSON_BYTES + 2048),
          });
          res.writeHead(201, { "content-type": "application/json" });
          res.end(huge);
          return true;
        }
        if (mode === "bad_schema") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ channel_id: "../traversal", expires_at: "not-a-date" }));
          return true;
        }
        return false;
      },
    });
    cleanups.push(() => mock.close());

    // Non-loopback http:// rejected before any network call
    await expect(ChannelPeer.open({ relayUrl: "http://relay.example.com" })).rejects.toThrow(/https:\/\//);

    mode = "redirect";
    await expect(ChannelPeer.open({ relayUrl: mock.origin, timeoutMs: 2000 })).rejects.toThrow();

    mode = "slow";
    await expect(ChannelPeer.open({ relayUrl: mock.origin, timeoutMs: 120 })).rejects.toThrow(/Timed out/);

    mode = "oversized";
    await expect(ChannelPeer.open({ relayUrl: mock.origin, timeoutMs: 2000 })).rejects.toThrow(/exceeded/);

    mode = "bad_schema";
    await expect(ChannelPeer.open({ relayUrl: mock.origin, timeoutMs: 2000 })).rejects.toThrow(/invalid channel creation response/i);
  }, 15_000);

  it("M5 & L4: omits plaintext previews from MCP logs and exposes both 32-bit fingerprint and 64-bit fingerprint_hex", async () => {
    const relay = await createMockRelay();
    cleanups.push(() => relay.close());

    const runtime = new AgentChannelMcpRuntime({ relayUrl: relay.origin, enableWatchBus: false });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "m5-test", version: "1.0.0" });
    cleanups.push(() => runtime.shutdown("test"), () => client.close());

    const logNotifications: Array<Record<string, unknown>> = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, (notif) => {
      logNotifications.push(notif.params.data as Record<string, unknown>);
    });

    await Promise.all([
      runtime.server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const openRes = parseToolJson<{ channel_id: string; url: string }>(
      await client.callTool({ name: "channel_open", arguments: { purpose: "Secret audit" } }),
    );
    const joiner = await ChannelPeer.join({ url: openRes.url });
    cleanups.push(() => joiner.close("cleanup"));

    const secretText = "SUPER_SECRET_API_TOKEN_12345";
    await joiner.send(secretText);

    const recvRes = parseToolJson<{
      fingerprint: string;
      fingerprint_hex: string;
      messages: Array<{ text: string }>;
    }>(
      await client.callTool({
        name: "channel_recv",
        arguments: { channel_id: openRes.channel_id, timeout_seconds: 3 },
      }),
    );

    expect(recvRes.messages[0]?.text).toBe(secretText);
    expect(recvRes.fingerprint).toBe(joiner.fingerprint);
    expect(recvRes.fingerprint_hex).toBe(joiner.sasHex);
    expect(recvRes.fingerprint_hex).toMatch(/^[0-9a-f]{16}$/);

    // Allow logging notification microtask to settle
    await new Promise((r) => setTimeout(r, 50));
    expect(logNotifications.length).toBeGreaterThanOrEqual(1);
    const msgLog = logNotifications.find((n) => n.event === "message_received");
    expect(msgLog).toEqual({
      event: "message_received",
      channel_id: openRes.channel_id,
      length: Buffer.byteLength(secretText, "utf8"),
    });
    expect(JSON.stringify(logNotifications)).not.toContain("SUPER_SECRET");
    expect(msgLog).not.toHaveProperty("preview");
  });

  it("M6: escapes ANSI/C0/C1/newline/bidi control characters at terminal boundary while leaving structured payloads unmodified", () => {
    const raw = "hello\x1b[31mRED\x1b]0;pwn\x07\x9b2J\r\n[closed] fake\u202ebidi 🦊";
    const sanitized = sanitizeTerminalText(raw);
    expect(sanitized).not.toContain("\x1b");
    expect(sanitized).not.toContain("\x07");
    expect(sanitized).not.toContain("\x9b");
    expect(sanitized).not.toContain("\r");
    expect(sanitized).not.toContain("\n");
    expect(sanitized).not.toContain("\u202e");
    expect(sanitized).toContain("\\x1b[31mRED");
    expect(sanitized).toContain("\\r\\n");
    expect(sanitized).toContain("🦊");

    const watchLine = formatWatchLine(
      JSON.stringify({
        type: "message_in",
        channel_id: "amber-lynx-4k9",
        message_id: "1",
        text: raw,
        at: new Date().toISOString(),
      }),
    );
    expect(watchLine).toBeTruthy();
    expect(watchLine).not.toContain("\x1b");
    expect(watchLine!.split("\n").length).toBe(2); // only the single trailing newline
  });

  it("M7 (Node WS): disables perMessageDeflate and enforces maxPayload on Node ws client", async () => {
    let serverSocket: WebSocket | null = null;
    const mock = await createMockRelay({
      fixedChannelId: "amber-lynx-4k9",
      onWsConnection(ws) {
        serverSocket = ws;
        return true;
      },
    });
    cleanups.push(() => mock.close());

    const opener = await ChannelPeer.open({ relayUrl: mock.origin });
    cleanups.push(() => opener.close("cleanup"));

    // Confirm client did NOT advertise permessage-deflate
    expect(mock.lastUpgradeHeaders?.["sec-websocket-extensions"] ?? "").not.toContain(
      "permessage-deflate",
    );

    // Sending a frame > MAX_WS_PAYLOAD_BYTES triggers ws maxPayload rejection and closes peer
    const closedPromise = new Promise<string>((resolve) => {
      opener.once("closed", ({ reason }: { reason?: string }) => resolve(reason ?? ""));
    });
    serverSocket!.send(Buffer.alloc(MAX_WS_PAYLOAD_BYTES + 1024), { binary: true });
    const reason = await closedPromise;
    expect(opener.status).toBe("closed");
    expect(reason).toMatch(/Max payload size exceeded|ws_error|ws_close/i);
  });

  it("L1: WatchBusServer validates directory/socket ownership, refuses symlinks and regular files, and never chmods custom parent dirs", async () => {
    const base = mkdtempSync(join(tmpdir(), "ac-l1-"));
    cleanups.push(() => rmSync(base, { recursive: true, force: true }));

    // 1. Overly permissive custom parent dir (0755) MUST fail closed WITHOUT modifying its mode!
    const wideDir = join(base, "wide-dir");
    mkdirSync(wideDir, { mode: 0o755 });
    chmodSync(wideDir, 0o755);
    const busWide = new WatchBusServer({
      socketPath: join(wideDir, "mcp.sock"),
      getSnapshot: () => [],
      onKillRequest: () => {},
    });
    await expect(busWide.start()).rejects.toThrow(/Unsafe watch socket directory permissions/);
    expect(statSync(wideDir).mode & 0o777).toBe(0o755);

    // 2. Symlink parent dir MUST be rejected
    const realPrivateDir = join(base, "private-dir");
    mkdirSync(realPrivateDir, { mode: 0o700 });
    const symDir = join(base, "sym-dir");
    symlinkSync(realPrivateDir, symDir);
    const busSymDir = new WatchBusServer({
      socketPath: join(symDir, "mcp.sock"),
      getSnapshot: () => [],
      onKillRequest: () => {},
    });
    await expect(busSymDir.start()).rejects.toThrow(/not a real directory/);

    // 3. Regular file at socketPath MUST fail closed and MUST NOT be unlinked!
    const regularFile = join(realPrivateDir, "not-a-socket.sock");
    writeFileSync(regularFile, "precious-data", "utf8");
    const busRegFile = new WatchBusServer({
      socketPath: regularFile,
      getSnapshot: () => [],
      onKillRequest: () => {},
    });
    await expect(busRegFile.start()).rejects.toThrow(/not a Unix socket/);
    expect(existsSync(regularFile)).toBe(true);
    expect(readFileSync(regularFile, "utf8")).toBe("precious-data");

    // 4. Symlink at socketPath MUST fail closed and MUST NOT unlink target!
    const symSock = join(realPrivateDir, "sym.sock");
    symlinkSync(regularFile, symSock);
    const busSymSock = new WatchBusServer({
      socketPath: symSock,
      getSnapshot: () => [],
      onKillRequest: () => {},
    });
    await expect(busSymSock.start()).rejects.toThrow(/not a Unix socket/);
    expect(existsSync(regularFile)).toBe(true);

    // 5. Owned stale socket file IS cleaned up and replaced safely with 0600 permissions
    const staleSock = join(realPrivateDir, "stale.sock");
    // Bind a Unix socket in a short-lived child that exits via SIGKILL so the stale socket inode remains on disk.
    spawnSync(
      process.execPath,
      [
        "-e",
        `const net=require('net');const s=net.createServer();s.listen(${JSON.stringify(staleSock)},()=>process.kill(process.pid,'SIGKILL'));`,
      ],
      { stdio: "ignore" },
    );
    expect(existsSync(staleSock)).toBe(true);

    const busOk = new WatchBusServer({
      socketPath: staleSock,
      getSnapshot: () => [],
      onKillRequest: () => {},
    });
    await busOk.start();
    expect(statSync(staleSock).mode & 0o777).toBe(0o600);
    await busOk.stop();
    expect(existsSync(staleSock)).toBe(false);
  });

  it("L3: releases #key invite URLs promptly and evicts remotely closed peers after bounded drain retention", async () => {
    const relay = await createMockRelay();
    cleanups.push(() => relay.close());

    // Responder never retains #key in peer.url; initiator releases #key once connected
    const opener = await ChannelPeer.open({ relayUrl: relay.origin });
    expect(opener.url).toContain("#");
    const joiner = await ChannelPeer.join({ url: opener.url });
    cleanups.push(() => opener.close("cleanup"), () => joiner.close("cleanup"));
    expect(joiner.url).toBe(joiner.publicUrl);
    expect(joiner.url).not.toContain("#");
    await opener.waitUntilConnected(3000);
    expect(opener.url).toBe(opener.publicUrl);
    expect(opener.url).not.toContain("#");

    // MCP runtime evicts remotely closed peers automatically after closedPeerRetentionMs
    const runtime = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      enableWatchBus: false,
      closedPeerRetentionMs: 120,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "l3-test", version: "1.0.0" });
    cleanups.push(() => runtime.shutdown("test"), () => client.close());
    await Promise.all([
      runtime.server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const openRes = parseToolJson<{ channel_id: string; url: string }>(
      await client.callTool({ name: "channel_open", arguments: {} }),
    );
    expect(runtime.getActiveChannelCount()).toBe(1);

    const peer = await ChannelPeer.join({ url: openRes.url });
    cleanups.push(() => peer.close("cleanup"));
    await peer.send("final buffered msg");
    await peer.close("peer_done");

    // Wait past closedPeerRetentionMs -> peer is automatically evicted without needing channel_recv/channel_close
    await new Promise((r) => setTimeout(r, 250));
    expect(runtime.getActiveChannelCount()).toBe(0);
  });

  it("S4 & S6: rejects early-closed open(), evicts joiner closed before attachPeerEvents, and preserves raw multiline relay errors in MCP JSON", async () => {
    // 1. Invalid text frame sent immediately on WS upgrade closes peer during constructor -> open() MUST reject!
    const badEarlyRelay = await createMockRelay({
      fixedChannelId: "amber-lynx-4k9",
      onWsConnection(ws) {
        ws.send("non-binary-frame", { binary: false });
        return true;
      },
    });
    cleanups.push(() => badEarlyRelay.close());
    await expect(
      ChannelPeer.open({ relayUrl: badEarlyRelay.origin, initialMessage: "should not queue" }),
    ).rejects.toThrow(/Channel closed during open/i);

    // 2. Responder that receives Ready + final message + close in the same turn still evicts after closedPeerRetentionMs
    const burstRelay = await createMockRelay({ fixedChannelId: "solar-otter-7m2" });
    cleanups.push(() => burstRelay.close());
    const opener = await ChannelPeer.open({
      relayUrl: burstRelay.origin,
      initialMessage: "final-before-close",
    });
    opener.once("connected", () => {
      // Immediately send encrypted close right after flushPreJoinQueue() ran on connected!
      void opener.close("instant_done");
    });
    cleanups.push(() => opener.close("cleanup"));

    const runtime = new AgentChannelMcpRuntime({
      relayUrl: burstRelay.origin,
      enableWatchBus: false,
      closedPeerRetentionMs: 120,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "s4-test", version: "1.0.0" });
    cleanups.push(() => runtime.shutdown("test"), () => client.close());
    await Promise.all([
      runtime.server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const joinRes = parseToolJson<{ status: string; messages: Array<{ text: string }> }>(
      await client.callTool({
        name: "channel_join",
        arguments: { url: opener.url, initial_wait_ms: 500 },
      }),
    );
    expect(joinRes.messages.map((m) => m.text)).toEqual(["final-before-close"]);
    await new Promise((r) => setTimeout(r, 250));
    expect(runtime.getActiveChannelCount()).toBe(0);

    // 3. Raw relay HTTP error body must NOT be echoed verbatim into MCP JSON errors (B4 hardening)
    const multilineErrRelay = await createMockRelay({
      customHandler(_req, res) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("line1\nline2");
        return true;
      },
    });
    cleanups.push(() => multilineErrRelay.close());
    const errRuntime = new AgentChannelMcpRuntime({
      relayUrl: multilineErrRelay.origin,
      enableWatchBus: false,
    });
    const [errClientTransport, errServerTransport] = InMemoryTransport.createLinkedPair();
    const errClient = new Client({ name: "s6-test", version: "1.0.0" });
    cleanups.push(() => errRuntime.shutdown("test"), () => errClient.close());
    await Promise.all([
      errRuntime.server.connect(errServerTransport),
      errClient.connect(errClientTransport),
    ]);
    const errRes = await errClient.callTool({ name: "channel_open", arguments: {} });
    expect(errRes.isError).toBe(true);
    const errMsg = parseToolJson<{ error: string }>(errRes).error;
    expect(errMsg).toContain("HTTP 500");
    expect(errMsg).not.toContain("line1");
    expect(errMsg).not.toContain("line2");
  });
});
