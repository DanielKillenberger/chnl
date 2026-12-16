import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHash } from "node:crypto";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { generateChannelId } from "@agentchannel/protocol";
import {
  AgentChannelMcpRuntime,
  WATCH_HTML,
  WATCH_SCRIPT,
  WATCH_SCRIPT_HASH,
  WATCH_STYLE,
  WATCH_STYLE_HASH,
  WatchHttpServer,
} from "../src/index.js";
import { openWatchStream } from "./harness.js";

function rawHttpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function openSseStream(
  baseUrl: string,
  token: string,
): Promise<{
  status: number;
  headers: Headers;
  nextEvent: (timeoutMs?: number) => Promise<Record<string, unknown>>;
  waitEnd: (timeoutMs?: number) => Promise<void>;
  close: () => Promise<void>;
}> {
  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/events`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "text/event-stream",
    },
    signal: controller.signal,
  });

  const events: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  let ended = false;
  let endWaiters: Array<() => void> = [];

  if (res.ok && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";

    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const blocks = buf.split(/\r?\n\r?\n/);
          buf = blocks.pop() ?? "";
          for (const block of blocks) {
            const dataLines = block
              .split(/\r?\n/)
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart());
            if (dataLines.length === 0) continue;
            events.push(JSON.parse(dataLines.join("\n")) as Record<string, unknown>);
            while (waiters.length > 0) {
              waiters.shift()?.();
            }
          }
        }
      } catch {
        // Stream aborted by test cleanup
      } finally {
        ended = true;
        while (waiters.length > 0) waiters.shift()?.();
        while (endWaiters.length > 0) endWaiters.shift()?.();
      }
    })();
  } else {
    ended = true;
  }

  return {
    status: res.status,
    headers: res.headers,
    async nextEvent(timeoutMs = 3_000): Promise<Record<string, unknown>> {
      const deadline = Date.now() + timeoutMs;
      while (events.length === 0) {
        if (ended) {
          throw new Error("SSE stream ended before expected event");
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error("Timed out waiting for SSE event");
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, remaining);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      return events.shift()!;
    },
    async waitEnd(timeoutMs = 3_000): Promise<void> {
      if (ended) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for SSE end")), timeoutMs);
        endWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    async close(): Promise<void> {
      controller.abort();
    },
  };
}

function parseToken(watchUrl: string): string {
  const hashIdx = watchUrl.indexOf("#");
  expect(hashIdx).toBeGreaterThan(0);
  return watchUrl.slice(hashIdx + 1);
}

async function createLocalMockRelay(): Promise<{ origin: string; close: () => Promise<void> }> {
  const rooms = new Map<string, { expiresAt: string; sealedMeta?: string; sockets: WebSocket[]; closed: boolean }>();
  const activeSockets = new Set<WebSocket>();
  const httpServer: HttpServer = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/api/channels") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = body ? (JSON.parse(body) as { sealed_meta?: string }) : {};
        const channelId = generateChannelId();
        const expiresAt = new Date(Date.now() + 600_000).toISOString();
        rooms.set(channelId, { expiresAt, sealedMeta: parsed.sealed_meta, sockets: [], closed: false });
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ channel_id: channelId, expires_at: expiresAt }));
      });
      return;
    }
    const m = /^\/api\/channels\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      const room = rooms.get(m[1]!);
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
    res.writeHead(404).end();
  });

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const m = /^\/ws\/([^/]+)$/.exec(url.pathname);
    if (!m) {
      socket.destroy();
      return;
    }
    const channelId = m[1]!;
    wss.handleUpgrade(req, socket, head, (ws) => {
      activeSockets.add(ws);
      ws.once("close", () => activeSockets.delete(ws));
      const room = rooms.get(channelId);
      if (!room || room.closed) {
        ws.close(4004, "not_found");
        return;
      }
      room.sockets.push(ws);
      const slot = room.sockets.length - 1;
      if (slot === 1) {
        const slot0 = room.sockets[0];
        if (slot0 && slot0.readyState === slot0.OPEN) {
          slot0.send(new Uint8Array([0x00]), { binary: true });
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
  return {
    origin: `http://127.0.0.1:${port}`,
    async close() {
      for (const s of activeSockets) s.terminate();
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

describe("WatchHttpServer security, streaming, isolation, and MCP integration", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("binds strictly to 127.0.0.1, rejects bad Host/Origin/Sec-Fetch-Site, and serves secret-free hash-locked CSP HTML on GET /", async () => {
    const srv = new WatchHttpServer({
      onCloseChannel: () => {},
      closedTokenRetentionMs: 100,
    });
    cleanups.push(() => srv.stop());

    // Lazy start: not bound before first channel
    expect(srv.port).toBeNull();
    expect(srv.baseUrl).toBeNull();

    const secretPurpose = "TOP_SECRET_PURPOSE_9981";
    const secretMessage = "TOP_SECRET_MESSAGE_4421";
    const watchUrl = await srv.registerChannel({
      channelId: "amber-lynx-4k9",
      status: "connected",
      purpose: secretPurpose,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      sas: { words: "stone-acorn", emoji: "🫐🪁🦚🍄", hex: "8d42a71ce6293b0f" },
    });
    srv.recordMessage("amber-lynx-4k9", {
      id: "m1",
      direction: "in",
      text: secretMessage,
      at: new Date().toISOString(),
    });

    expect(srv.port).toBeGreaterThan(0);
    expect(watchUrl).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${srv.port}/#[A-Za-z0-9_-]{22}$`));
    const token = parseToken(watchUrl);
    const port = srv.port!;

    // 1. Valid GET / returns static shell with zero channel metadata/plaintext and exact SHA-256 CSP
    const rootRes = await rawHttpRequest({
      port,
      path: "/",
      headers: { host: `127.0.0.1:${port}` },
    });
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(rootRes.headers["cache-control"]).toBe("no-store");
    expect(rootRes.headers["pragma"]).toBe("no-cache");
    expect(rootRes.headers["referrer-policy"]).toBe("no-referrer");
    expect(rootRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(rootRes.headers["x-frame-options"]).toBe("DENY");

    const csp = String(rootRes.headers["content-security-policy"] ?? "");
    const expectedStyleHash = `'sha256-${createHash("sha256").update(WATCH_STYLE, "utf8").digest("base64")}'`;
    const expectedScriptHash = `'sha256-${createHash("sha256").update(WATCH_SCRIPT, "utf8").digest("base64")}'`;
    expect(WATCH_STYLE_HASH).toBe(expectedStyleHash);
    expect(WATCH_SCRIPT_HASH).toBe(expectedScriptHash);
    expect(csp).toBe(
      `default-src 'none'; script-src ${expectedScriptHash}; style-src ${expectedStyleHash}; img-src data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
    );

    // Zero secrets/channel data in static HTML and zero DOM injection sinks
    expect(rootRes.body).toBe(WATCH_HTML);
    expect(rootRes.body).not.toContain("amber-lynx-4k9");
    expect(rootRes.body).not.toContain(secretPurpose);
    expect(rootRes.body).not.toContain(secretMessage);
    expect(rootRes.body).not.toContain("stone-acorn");
    expect(rootRes.body).not.toContain("8d42");
    expect(rootRes.body).not.toContain(token);
    expect(rootRes.body).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    // No unquoted SVG attribute touching `/>`
    expect(rootRes.body).not.toMatch(/=(?!["'])[^\s>]*\/>/);

    // 2. DNS rebinding / Host header mismatch rejected with 403 on every route
    for (const badHost of [`evil.example:${port}`, `localhost:${port}`, `[::1]:${port}`, "127.0.0.1:1"]) {
      for (const req of [
        { method: "GET", path: "/" },
        { method: "GET", path: "/events" },
        { method: "POST", path: "/close" },
      ]) {
        const res = await rawHttpRequest({
          port,
          method: req.method,
          path: req.path,
          headers: { host: badHost, authorization: `Bearer ${token}` },
        });
        expect(res.status).toBe(403);
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.headers["x-frame-options"]).toBe("DENY");
      }
    }

    // 3. Cross-origin Origin header rejected with 403
    for (const badOrigin of ["https://evil.example", `http://localhost:${port}`, `https://127.0.0.1:${port}`]) {
      const res = await rawHttpRequest({
        port,
        method: "POST",
        path: "/close",
        headers: {
          host: `127.0.0.1:${port}`,
          origin: badOrigin,
          authorization: `Bearer ${token}`,
        },
      });
      expect(res.status).toBe(403);
    }

    // 4. Forbidden Sec-Fetch-Site rejected with 403; same-origin & none allowed
    for (const badFetchSite of ["cross-site", "same-site"]) {
      const res = await rawHttpRequest({
        port,
        method: "GET",
        path: "/",
        headers: {
          host: `127.0.0.1:${port}`,
          "sec-fetch-site": badFetchSite,
        },
      });
      expect(res.status).toBe(403);
    }
    for (const goodFetchSite of ["same-origin", "none"]) {
      const res = await rawHttpRequest({
        port,
        method: "GET",
        path: "/",
        headers: {
          host: `127.0.0.1:${port}`,
          "sec-fetch-site": goodFetchSite,
        },
      });
      expect(res.status).toBe(200);
    }

    // 5. Missing/invalid Bearer token returns 401; ?token= query param is rejected (400)
    for (const req of [
      { method: "GET", path: "/events" },
      { method: "POST", path: "/close" },
    ]) {
      const noAuth = await rawHttpRequest({
        port,
        method: req.method,
        path: req.path,
        headers: { host: `127.0.0.1:${port}` },
      });
      expect(noAuth.status).toBe(401);

      const wrongAuth = await rawHttpRequest({
        port,
        method: req.method,
        path: req.path,
        headers: { host: `127.0.0.1:${port}`, authorization: "Bearer wrong-token-value-123456" },
      });
      expect(wrongAuth.status).toBe(401);

      const queryToken = await rawHttpRequest({
        port,
        method: req.method,
        path: `${req.path}?token=${token}`,
        headers: { host: `127.0.0.1:${port}` },
      });
      expect(queryToken.status).toBe(400);
    }
  });

  it("streams snapshot catch-up + live events, enforces per-channel isolation, caps clients/replay, and wipes RAM immediately on POST /close", async () => {
    const closedChannels: string[] = [];
    const srv = new WatchHttpServer({
      onCloseChannel: (id) => {
        closedChannels.push(id);
      },
      maxClients: 2,
      maxReplayMessages: 3,
      closedTokenRetentionMs: 150,
    });
    cleanups.push(() => srv.stop());

    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const urlA = await srv.registerChannel({
      channelId: "amber-lynx-4k9",
      status: "waiting",
      purpose: "Channel A purpose",
      expiresAt,
    });
    const urlB = await srv.registerChannel({
      channelId: "solar-otter-7m2",
      status: "connected",
      purpose: "Channel B purpose",
      expiresAt,
      sas: { words: "cedar-fox", emoji: "🦊🌿🔥🌊", hex: "1122334455667788" },
    });

    const tokenA = parseToken(urlA);
    const tokenB = parseToken(urlB);
    expect(tokenA).not.toBe(tokenB);

    // Seed 4 messages into Channel B -> bounded ring buffer keeps only the latest 3
    for (let i = 1; i <= 4; i++) {
      srv.recordMessage("solar-otter-7m2", {
        id: `b-${i}`,
        direction: i % 2 === 0 ? "out" : "in",
        text: `B message ${i}`,
        at: new Date().toISOString(),
        sender: i % 2 === 0 ? "Claude Code" : "Codex",
      });
    }
    expect(srv.getCachedMessageCount("solar-otter-7m2")).toBe(3);

    // Connect SSE stream to Channel A and Channel B
    const streamA = await openSseStream(srv.baseUrl!, tokenA);
    const streamB = await openSseStream(srv.baseUrl!, tokenB);
    cleanups.push(() => streamA.close(), () => streamB.close());

    expect(streamA.status).toBe(200);
    expect(streamA.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");

    const snapA = await streamA.nextEvent();
    expect(snapA).toMatchObject({
      type: "snapshot",
      channel_id: "amber-lynx-4k9",
      status: "waiting",
      purpose: "Channel A purpose",
      transport: "relay",
      messages: [],
    });

    const snapB = await streamB.nextEvent();
    expect(snapB).toMatchObject({
      type: "snapshot",
      channel_id: "solar-otter-7m2",
      status: "connected",
      purpose: "Channel B purpose",
      sas: { words: "cedar-fox", emoji: "🦊🌿🔥🌊", hex: "1122334455667788" },
      messages: [],
    });
    const catchupB = [
      await streamB.nextEvent(),
      await streamB.nextEvent(),
      await streamB.nextEvent(),
    ];
    expect(catchupB.map((m) => m.text)).toEqual(["B message 2", "B message 3", "B message 4"]);
    expect(catchupB[0]?.sender).toBe("Claude Code");

    // 3rd concurrent SSE stream rejected with 503 due to maxClients=2
    const overflowRes = await fetch(`${srv.baseUrl!}/events`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(overflowRes.status).toBe(503);

    // Live events on Channel A arrive on streamA and NEVER leak to streamB
    srv.markConnected("amber-lynx-4k9", {
      sas: { words: "stone-acorn", emoji: "🫐🪁🦚🍄", hex: "8d42a71ce6293b0f" },
    });
    expect(await streamA.nextEvent()).toMatchObject({
      type: "connected",
      sas: { words: "stone-acorn", emoji: "🫐🪁🦚🍄", hex: "8d42a71ce6293b0f" },
    });

    srv.recordMessage("amber-lynx-4k9", {
      id: "a-1",
      direction: "out",
      text: "Hello from A",
      at: new Date().toISOString(),
    });
    srv.markDirect("amber-lynx-4k9");
    srv.recordMessage("amber-lynx-4k9", {
      id: "a-2",
      direction: "in",
      text: "<script>alert(1)</script>",
      at: new Date().toISOString(),
    });

    expect(await streamA.nextEvent()).toMatchObject({ type: "message_out", id: "a-1", text: "Hello from A" });
    expect(await streamA.nextEvent()).toMatchObject({ type: "direct" });
    expect(await streamA.nextEvent()).toMatchObject({
      type: "message_in",
      id: "a-2",
      text: "<script>alert(1)</script>",
    });
    expect(srv.getCachedMessageCount("amber-lynx-4k9")).toBe(2);

    // POST /close with Channel A's token closes ONLY Channel A and wipes A's plaintext immediately
    const closeRes = await fetch(`${srv.baseUrl!}/close`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        Origin: srv.baseUrl!,
        "Sec-Fetch-Site": "same-origin",
      },
    });
    expect(closeRes.status).toBe(200);
    expect(await closeRes.json()).toEqual({ closed: true });
    expect(closedChannels).toEqual(["amber-lynx-4k9"]);

    // Active tab receives closed event and stream terminates cleanly
    expect(await streamA.nextEvent()).toMatchObject({ type: "closed" });
    await streamA.waitEnd();

    // Plaintext messages wiped immediately from RAM
    expect(srv.getCachedMessageCount("amber-lynx-4k9")).toBe(0);

    // New tab opened briefly after close sees ONLY closed snapshot with zero messages/purpose/SAS
    const lateTabA = await openSseStream(srv.baseUrl!, tokenA);
    cleanups.push(() => lateTabA.close());
    const lateSnapA = await lateTabA.nextEvent();
    expect(lateSnapA).toMatchObject({
      type: "snapshot",
      channel_id: "amber-lynx-4k9",
      status: "closed",
      messages: [],
    });
    expect(lateSnapA.purpose).toBeUndefined();
    expect(lateSnapA.sas).toBeUndefined();
    await lateTabA.waitEnd();

    // Channel B is STILL alive and receives live events unaffected by Channel A's close
    srv.recordMessage("solar-otter-7m2", {
      id: "b-5",
      direction: "in",
      text: "Channel B still live",
      at: new Date().toISOString(),
    });
    expect(await streamB.nextEvent()).toMatchObject({
      type: "message_in",
      id: "b-5",
      text: "Channel B still live",
    });

    // After closedTokenRetentionMs, Channel A's token is evicted and returns 401
    await new Promise((r) => setTimeout(r, 220));
    const afterEvict = await fetch(`${srv.baseUrl!}/events`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(afterEvict.status).toBe(401);
  });

  it("integrates with AgentChannelMcpRuntime: returns watch_url + watch_command + watch_hint, streams real PQ messages, and closes real peer on POST /close", async () => {
    const relay = await createLocalMockRelay();
    cleanups.push(() => relay.close());

    const runtimeA = new AgentChannelMcpRuntime({ relayUrl: relay.origin, enableWatchBus: false });
    const runtimeB = new AgentChannelMcpRuntime({ relayUrl: relay.origin, enableWatchBus: false });
    const [clientTransportA, serverTransportA] = InMemoryTransport.createLinkedPair();
    const [clientTransportB, serverTransportB] = InMemoryTransport.createLinkedPair();
    const clientA = new Client({ name: "watch-opener", version: "1.0.0" });
    const clientB = new Client({ name: "watch-joiner", version: "1.0.0" });

    cleanups.push(
      () => runtimeA.shutdown("test"),
      () => runtimeB.shutdown("test"),
      () => clientA.close(),
      () => clientB.close(),
    );

    await Promise.all([
      runtimeA.server.connect(serverTransportA),
      clientA.connect(clientTransportA),
      runtimeB.server.connect(serverTransportB),
      clientB.connect(clientTransportB),
    ]);

    // Tool descriptions instruct agents to share both watch_url and chnl watch
    const { tools } = await clientA.listTools();
    const openTool = tools.find((t) => t.name === "channel_open");
    const joinTool = tools.find((t) => t.name === "channel_join");
    expect(openTool?.description).toContain("watch_url");
    expect(openTool?.description).toContain("chnl watch");
    expect(joinTool?.description).toContain("watch_url");
    expect(joinTool?.description).toContain("chnl watch");

    // Opener opens channel with initial_message
    const openRes = parseToolJson<{
      channel_id: string;
      url: string;
      watch_url: string;
      watch_command: string;
      watch_hint: string;
    }>(
      await clientA.callTool({
        name: "channel_open",
        arguments: { purpose: "Webhook 401 triage", initial_message: "Opening context from A" },
      }),
    );

    expect(openRes.watch_url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#[A-Za-z0-9_-]{22}$/);
    expect(openRes.watch_command).toBe("chnl watch");
    expect(openRes.watch_hint).toContain(openRes.watch_url);
    expect(openRes.watch_hint).toContain("chnl watch");
    expect(openRes.watch_hint).toContain("npx -y chnl-dev watch");

    // Attach watch SSE stream to opener BEFORE joiner connects
    const openUrl = new URL(openRes.watch_url);
    const openToken = openUrl.hash.slice(1);
    const openerStream = await openSseStream(openUrl.origin, openToken);
    cleanups.push(() => openerStream.close());

    expect(await openerStream.nextEvent()).toMatchObject({
      type: "snapshot",
      channel_id: openRes.channel_id,
      status: "waiting",
      purpose: "Webhook 401 triage",
    });

    // Joiner joins channel -> gets its own watch_url + watch_command + watch_hint
    const joinRes = parseToolJson<{
      channel_id: string;
      fingerprint: string;
      fingerprint_hex: string;
      watch_url: string;
      watch_command: string;
      watch_hint: string;
      messages: Array<{ text: string }>;
    }>(
      await clientB.callTool({
        name: "channel_join",
        arguments: { url: openRes.url, initial_wait_ms: 1500 },
      }),
    );

    expect(joinRes.watch_url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#[A-Za-z0-9_-]{22}$/);
    expect(joinRes.watch_command).toBe("chnl watch");
    expect(joinRes.watch_hint).toContain(joinRes.watch_url);
    expect(joinRes.watch_hint).toContain("chnl watch");
    expect(joinRes.watch_hint).toContain("npx -y chnl-dev watch");
    expect(joinRes.messages.map((m) => m.text)).toEqual(["Opening context from A"]);

    // Opener watch stream received real SAS connected event BEFORE flushed initial_message!
    const connEv = await openerStream.nextEvent();
    expect(connEv).toMatchObject({ type: "connected" });
    const sas = connEv.sas as { words: string; emoji: string; hex: string };
    expect(`${sas.words} ${sas.emoji}`).toBe(joinRes.fingerprint);
    expect(sas.hex).toBe(joinRes.fingerprint_hex);

    const initMsgEv = await openerStream.nextEvent();
    expect(initMsgEv).toMatchObject({
      type: "message_out",
      text: "Opening context from A",
    });

    // Joiner's watch stream catches up with opener's initial_message and matching SAS
    const joinUrl = new URL(joinRes.watch_url);
    const joinToken = joinUrl.hash.slice(1);
    const joinerStream = await openSseStream(joinUrl.origin, joinToken);
    cleanups.push(() => joinerStream.close());
    const joinSnap = await joinerStream.nextEvent();
    expect(joinSnap).toMatchObject({
      type: "snapshot",
      channel_id: openRes.channel_id,
      status: "connected",
      purpose: "Webhook 401 triage",
      sas,
      messages: [],
    });
    expect(await joinerStream.nextEvent()).toMatchObject({
      type: "message_in",
      text: "Opening context from A",
    });

    // Clicking Close channel on opener's watch UI closes the real MCP peer and notifies joiner!
    const closeRes = await fetch(`${openUrl.origin}/close`, {
      method: "POST",
      headers: { Authorization: `Bearer ${openToken}` },
    });
    expect(closeRes.status).toBe(200);

    expect(await openerStream.nextEvent()).toMatchObject({ type: "closed" });
    expect(await joinerStream.nextEvent()).toMatchObject({ type: "closed" });
    expect(runtimeA.getActiveChannelCount()).toBe(0);

    // enableWatchHttp: false disables HTTP watch server cleanly
    const disabledRuntime = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    const [cTransD, sTransD] = InMemoryTransport.createLinkedPair();
    const clientD = new Client({ name: "watch-disabled", version: "1.0.0" });
    cleanups.push(() => disabledRuntime.shutdown("test"), () => clientD.close());
    await Promise.all([disabledRuntime.server.connect(sTransD), clientD.connect(cTransD)]);

    const disabledOpen = parseToolJson<{
      watch_url?: string;
      watch_command: string;
      watch_hint: string;
      next_action: string;
    }>(
      await clientD.callTool({ name: "channel_open", arguments: {} }),
    );
    expect(disabledOpen.watch_url).toBeUndefined();
    expect(disabledOpen.watch_command).toBe("chnl watch");
    expect(disabledOpen.watch_hint).toContain("chnl watch");
    expect(disabledOpen.next_action).not.toContain("watch_url");
    expect(disabledOpen.next_action).toContain("chnl watch");
  }, 15_000);

  it("streams >1 MiB replay catch-up cleanly, strips metadata on initially closed registrations, preserves reused peer message IDs, handles hashchange, and returns 500 on close callback error", async () => {
    let failClose = true;
    const srv = new WatchHttpServer({
      onCloseChannel: async () => {
        if (failClose) {
          throw new Error("simulated close failure");
        }
      },
      closedTokenRetentionMs: 500,
    });
    cleanups.push(() => srv.stop());

    const expiresAt = new Date(Date.now() + 600_000).toISOString();

    // 1. S1: 9 x 128 KiB (~1.15 MiB > 1 MiB client buffer cap) replays cleanly in bounded chunks
    const bigUrl = await srv.registerChannel({
      channelId: "amber-lynx-4k9",
      status: "connected",
      purpose: "Large replay test",
      expiresAt,
      sas: { words: "cedar-fox", emoji: "🦊🌿🔥🌊", hex: "1122334455667788" },
    });
    const payload128k = "x".repeat(128 * 1024);
    for (let i = 0; i < 9; i++) {
      srv.recordMessage("amber-lynx-4k9", {
        id: `big-${i}`,
        direction: i % 2 === 0 ? "out" : "in",
        text: `${i}:${payload128k.slice(2)}`,
        at: new Date().toISOString(),
      });
    }
    const bigStream = await openSseStream(srv.baseUrl!, parseToken(bigUrl));
    cleanups.push(() => bigStream.close());
    expect(await bigStream.nextEvent()).toMatchObject({
      type: "snapshot",
      channel_id: "amber-lynx-4k9",
      status: "connected",
      messages: [],
    });
    for (let i = 0; i < 9; i++) {
      const ev = await bigStream.nextEvent(5_000);
      expect(ev.id).toBe(`big-${i}`);
      expect((ev.text as string).startsWith(`${i}:`)).toBe(true);
    }

    // 2. S4: Peer reusing an outgoing or prior incoming message ID must NOT hide distinct messages
    srv.recordMessage("amber-lynx-4k9", {
      id: "reused-id",
      direction: "out",
      text: "outgoing turn",
      at: new Date().toISOString(),
    });
    srv.recordMessage("amber-lynx-4k9", {
      id: "reused-id",
      direction: "in",
      text: "incoming turn with spoofed id",
      at: new Date().toISOString(),
    });
    srv.recordMessage("amber-lynx-4k9", {
      id: "reused-id",
      direction: "in",
      text: "second incoming turn with same spoofed id",
      at: new Date().toISOString(),
    });
    expect(await bigStream.nextEvent()).toMatchObject({ type: "message_out", text: "outgoing turn" });
    expect(await bigStream.nextEvent()).toMatchObject({
      type: "message_in",
      text: "incoming turn with spoofed id",
    });
    expect(await bigStream.nextEvent()).toMatchObject({
      type: "message_in",
      text: "second incoming turn with same spoofed id",
    });

    // 3. S2: Initially closed channel registration must strip purpose, sas, and initialMessages
    const closedUrl = await srv.registerChannel({
      channelId: "solar-otter-7m2",
      status: "closed",
      purpose: "SHOULD_NOT_LEAK_PURPOSE",
      expiresAt,
      sas: { words: "secret-words", emoji: "🦊🌿🔥🌊", hex: "deadbeef01020304" },
      closedReason: "already_closed",
      initialMessages: [
        { id: "m-drop", direction: "in", text: "SHOULD_NOT_LEAK_MSG", at: new Date().toISOString() },
      ],
    });
    expect(srv.getCachedMessageCount("solar-otter-7m2")).toBe(0);
    const closedStream = await openSseStream(srv.baseUrl!, parseToken(closedUrl));
    cleanups.push(() => closedStream.close());
    const closedSnap = await closedStream.nextEvent();
    expect(closedSnap).toMatchObject({
      type: "snapshot",
      channel_id: "solar-otter-7m2",
      status: "closed",
      reason: "already_closed",
      messages: [],
    });
    expect(closedSnap.purpose).toBeUndefined();
    expect(closedSnap.sas).toBeUndefined();
    await closedStream.waitEnd();

    // 4. S5: Rejected onCloseChannel returns 500 and keeps channel open (no unhandled rejection)
    let unhandled: unknown = null;
    const onUnhandled = (err: unknown) => {
      unhandled = err;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const failedClose = await fetch(`${srv.baseUrl!}/close`, {
        method: "POST",
        headers: { Authorization: `Bearer ${parseToken(bigUrl)}` },
      });
      expect(failedClose.status).toBe(500);
      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toBeNull();
      // Channel is still active and streams messages
      srv.recordMessage("amber-lynx-4k9", {
        id: "still-open",
        direction: "in",
        text: "still alive after failed close",
        at: new Date().toISOString(),
      });
      expect(await bigStream.nextEvent()).toMatchObject({
        type: "message_in",
        text: "still alive after failed close",
      });

      // Now allow close to succeed -> 200 and channel closes cleanly
      failClose = false;
      const okClose = await fetch(`${srv.baseUrl!}/close`, {
        method: "POST",
        headers: { Authorization: `Bearer ${parseToken(bigUrl)}` },
      });
      expect(okClose.status).toBe(200);
      expect(await bigStream.nextEvent()).toMatchObject({ type: "closed" });
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // 5. S3: Browser script handles fragment-only navigation via hashchange reload
    expect(WATCH_SCRIPT).toContain("hashchange");
    expect(WATCH_SCRIPT).toContain("location.reload()");
  }, 15_000);

  it("S8 & S9: drops unsent catch-up/queued plaintext immediately on close and enforces combined 1 MiB buffer cap without double-counting", async () => {
    const srv = new WatchHttpServer({
      onCloseChannel: () => {},
      // Exceed large Linux CI loopback TCP buffers (~2.5-4 MiB) so catch-up deterministically hits backpressure.
      maxReplayBytes: 10 * 1024 * 1024,
      closedTokenRetentionMs: 500,
    });
    cleanups.push(() => srv.stop());

    const expiresAt = new Date(Date.now() + 600_000).toISOString();

    // S8: Paused SSE reader mid-catchup must NOT receive unsent replay/queued plaintext after markClosed()
    const urlA = await srv.registerChannel({
      channelId: "amber-lynx-4k9",
      status: "connected",
      purpose: "Catchup close test",
      expiresAt,
    });
    const chunk128k = "a".repeat(128 * 1024);
    for (let i = 0; i < 72; i++) {
      srv.recordMessage("amber-lynx-4k9", {
        id: `replay-${i}`,
        direction: "in",
        text: `MARKER_${i}_${chunk128k}`,
        at: new Date().toISOString(),
      });
    }

    const tokenA = parseToken(urlA);
    const pausedData = await new Promise<string>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: srv.port!,
          method: "GET",
          path: "/events",
          headers: {
            host: `127.0.0.1:${srv.port!}`,
            authorization: `Bearer ${tokenA}`,
          },
        },
        (res) => {
          res.pause();
          // Let catch-up fill the loopback socket buffer and pause on drain, then queue a live message and close!
          setTimeout(() => {
            srv.recordMessage("amber-lynx-4k9", {
              id: "queued-live",
              direction: "in",
              text: "QUEUED_LIVE_MUST_BE_DROPPED_ON_CLOSE",
              at: new Date().toISOString(),
            });
            srv.markClosed("amber-lynx-4k9", "user_closed");
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
            res.on("error", reject);
            res.resume();
          }, 50);
        },
      );
      req.on("error", reject);
      req.end();
    });

    expect(pausedData.includes("QUEUED_LIVE_MUST_BE_DROPPED_ON_CLOSE")).toBe(false);
    expect(pausedData.includes("MARKER_71_")).toBe(false);
    expect(pausedData.includes('"type":"closed"')).toBe(true);

    // S9: Combined writableLength + queuedBytes cap disconnects a paused draining client exceeding 1 MiB
    const urlB = await srv.registerChannel({
      channelId: "solar-otter-7m2",
      status: "connected",
      purpose: "Combined cap test",
      expiresAt,
    });
    const bigEscaped = "\u0000".repeat(120 * 1024); // ~720 KiB JSON-escaped
    for (let i = 0; i < 10; i++) {
      srv.recordMessage("solar-otter-7m2", {
        id: `b-big-${i}`,
        direction: "in",
        text: bigEscaped,
        at: new Date().toISOString(),
      });
    }

    const tokenB = parseToken(urlB);
    const closedOrDisconnected = await new Promise<boolean>((resolve) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: srv.port!,
          method: "GET",
          path: "/events",
          headers: {
            host: `127.0.0.1:${srv.port!}`,
            authorization: `Bearer ${tokenB}`,
          },
        },
        (res) => {
          res.pause();
          setTimeout(() => {
            // Queue live frames while catch-up is backpressured -> combined > 1 MiB -> disconnect!
            for (let i = 0; i < 20 && srv.getClientCount() > 0; i++) {
              srv.recordMessage("solar-otter-7m2", {
                id: `b-live-overflow-${i}`,
                direction: "in",
                text: bigEscaped,
                at: new Date().toISOString(),
              });
            }
            setTimeout(() => {
              const disconnected = srv.getClientCount() === 0;
              res.destroy();
              resolve(disconnected);
            }, 60);
          }, 40);
        },
      );
      req.on("error", () => resolve(true));
      req.end();
    });
    expect(closedOrDisconnected).toBe(true);
  }, 15_000);

  it("v1.0.0: renders review badges and metadata-only file cards, refuses malformed cards, and still has no approval endpoint", async () => {
    // The viewer script carries every state label; nothing in it can approve or edit.
    for (const label of [
      "Redacted before sending",
      "Edited by you",
      "Sent unredacted (override)",
      "Offered",
      "Awaiting approval",
      "Sending",
      "Saved",
      "Declined",
      "Blocked",
      "Expired",
      "Failed",
    ]) {
      expect(WATCH_SCRIPT, label).toContain(label);
    }
    expect(WATCH_SCRIPT).not.toMatch(/approve|edited_text|allow_once|\/approvals|\/guard/);

    const srv = new WatchHttpServer({ onCloseChannel: () => {} });
    cleanups.push(() => srv.stop());
    const channelId = "amber-lynx-4k9";
    const watchUrl = await srv.registerChannel({
      channelId,
      status: "connected",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const { origin, hash } = new URL(watchUrl);
    const auth = { Authorization: `Bearer ${hash.slice(1)}` };

    const card = {
      id: "0123456789abcdef",
      direction: "in" as const,
      state: "Offered" as const,
      name: "file-0a1b2c3d.md",
      size: 1_024,
      sha256_prefix: "0a1b2c3d4e5f6071",
      sender: "p2 · sk-ant-api03-9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3mX7kN2qR8vT5wB1yF4zH6cJ0sW9a2f",
    };
    srv.recordMessage(channelId, { id: "m1", direction: "out", text: "rewritten", at: new Date().toISOString(), mark: "edited" });
    srv.recordArtifact(channelId, card);
    srv.recordArtifact(channelId, { ...card, state: "Saved" });
    // Anything that is not the fixed metadata shape is dropped, never rendered.
    const malformed = [
      { id: "../../etc/passwd" },
      { id: "0123456789ABCDEF" },
      { name: "notes.md" },
      { name: "file-0a1b2c3d.exe" },
      { name: "file-0a1b2c3d.md\n<script>" },
      { sha256_prefix: "zz" },
      { sha256_prefix: "0a1b2c3d4e5f60710a1b2c3d4e5f6071" },
      { size: 0 },
      { size: 65_537 },
      { size: 1.5 },
      { state: "Approved" },
      { direction: "sideways" },
    ];
    for (const patch of malformed) {
      srv.recordArtifact(channelId, { ...card, id: "fedcba9876543210", ...patch } as never);
    }
    srv.recordArtifact("solar-otter-7m2", card);

    const sse = await fetch(`${origin}/events`, { headers: { ...auth, Accept: "text/event-stream" } });
    const reader = sse.body!.getReader();
    let text = "";
    const deadline = Date.now() + 3_000;
    while (!text.includes('"Saved"') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    await reader.cancel();
    const events = text
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
    const artifacts = events.filter((e) => e.type === "artifact");
    // One card per artifact, replayed in its latest state, with the sender label masked.
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({ id: card.id, state: "Saved", name: card.name, size: 1_024, direction: "in" });
    expect(Object.keys(artifacts[0]!).sort()).toEqual(
      ["at", "direction", "id", "name", "sender", "sha256_prefix", "size", "state", "type"].sort(),
    );
    expect(text).not.toContain("sk-ant-api03-9aK3mP7x");
    expect(text).not.toContain("fedcba9876543210");
    expect(events.find((e) => e.type === "message_out")).toMatchObject({ text: "rewritten", mark: "edited" });

    // Watch stays a viewer: every approval-shaped route is absent, with or without the token.
    for (const path of ["/approvals/1", "/approve", "/guard", "/artifacts", "/artifacts/0123456789abcdef", "/files"]) {
      for (const method of ["GET", "POST", "PUT"]) {
        const res = await fetch(`${origin}${path}`, { method, headers: auth });
        expect(res.status, `${method} ${path}`).toBe(404);
      }
    }
  });

  it("v1.0.0: lists an open approval only until it is answered", async () => {
    const srv = new WatchHttpServer({ onCloseChannel: () => {} });
    cleanups.push(() => srv.stop());
    const channelId = "amber-lynx-4k9";
    const watchUrl = await srv.registerChannel({
      channelId,
      status: "connected",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    const answered = srv.recordAwaiting(channelId, "Awaiting approval · Outbound message");
    const live = await openWatchStream(watchUrl);
    cleanups.push(() => live.close());
    const shown = await live.next((e) => e.type === "notice" && e.kind === "awaiting_approval");
    expect(shown.id).toMatch(/^[0-9a-f]{16}$/);
    expect(shown.text).toBe("Awaiting approval · Outbound message");

    srv.recordAwaiting(channelId, "Awaiting approval · File share");
    answered();
    expect((await live.next((e) => e.type === "notice_done")).id).toBe(shown.id);

    // A viewer that connects later sees only the approval that is still open.
    const later = await openWatchStream(watchUrl);
    cleanups.push(() => later.close());
    expect((await later.next((e) => e.type === "notice")).text).toBe("Awaiting approval · File share");
    expect(later.all.filter((e) => e.type === "notice" || e.type === "notice_done")).toHaveLength(1);

    // Answering after the channel is gone, or for an unknown channel, does nothing.
    expect(() => srv.recordAwaiting("solar-otter-7m2", "Awaiting approval · Outbound message")()).not.toThrow();
  });
});
