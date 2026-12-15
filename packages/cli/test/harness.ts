// Shared helpers for the v1.0.0 suites: a local 1:1 relay, an MCP agent with scripted
// elicitation replies, throwaway export/import roots, and a Watch SSE reader.

import { generateChannelId } from "@agentchannel/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { AgentChannelMcpRuntime, type McpServerOptions } from "../src/mcp-server.js";

export function parseToolJson<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text;
  if (!text) throw new Error("No text content");
  return JSON.parse(text) as T;
}

export interface ElicitPrompt {
  readonly message: string;
  readonly properties: Record<string, { enum?: string[]; default?: unknown }>;
  readonly required: string[];
}

export type ElicitReply =
  | { action: "accept"; content: Record<string, unknown> }
  | { action: "decline" }
  | { action: "cancel" };

export interface TestAgent {
  readonly client: Client;
  readonly runtime: AgentChannelMcpRuntime;
  /** Every elicitation the human was shown, oldest first. */
  readonly prompts: ElicitPrompt[];
  /** Replace how the simulated human answers. */
  respond(fn: (prompt: ElicitPrompt) => ElicitReply | Promise<ElicitReply>): void;
  call<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}

/** The first enum of the form, answered with `value` (e.g. decision: "approve"). */
export function choose(value: string, extra: Record<string, unknown> = {}) {
  return (prompt: ElicitPrompt): ElicitReply => {
    const field = prompt.required[0] ?? "decision";
    return { action: "accept", content: { [field]: value, ...extra } };
  };
}

export async function startAgent(
  options: McpServerOptions & { readonly elicitation?: boolean; readonly name?: string } = {},
): Promise<TestAgent> {
  const { elicitation = true, name = "agent", ...runtimeOptions } = options;
  const runtime = new AgentChannelMcpRuntime({
    defaultMode: "relay",
    enableWatchBus: false,
    enableWatchHttp: false,
    approvalTimeoutMs: 5_000,
    ...runtimeOptions,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name, version: "1.0.0" },
    elicitation ? { capabilities: { elicitation: { form: {} } } } : undefined,
  );
  const prompts: ElicitPrompt[] = [];
  let responder: (prompt: ElicitPrompt) => ElicitReply | Promise<ElicitReply> = () => ({
    action: "decline",
  });
  if (elicitation) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      const params = req.params as {
        message: string;
        requestedSchema?: { properties?: ElicitPrompt["properties"]; required?: string[] };
      };
      const prompt: ElicitPrompt = {
        message: params.message,
        properties: params.requestedSchema?.properties ?? {},
        required: params.requestedSchema?.required ?? [],
      };
      prompts.push(prompt);
      return responder(prompt);
    });
  }
  await Promise.all([runtime.start(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    runtime,
    prompts,
    respond(fn) {
      responder = fn;
    },
    async call<T>(toolName: string, args: Record<string, unknown>) {
      return parseToolJson<T>(await client.callTool({ name: toolName, arguments: args }));
    },
    async close() {
      await runtime.shutdown();
      await client.close().catch(() => {});
    },
  };
}

export interface TestRoots {
  readonly exportDir: string;
  readonly importDir: string;
  cleanup(): void;
}

/** Two sibling 0700 directories under a fresh temp dir, realpath-resolved. */
export function makeRoots(): TestRoots {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "chnl-art-")));
  const exportDir = join(base, "outbox");
  const importDir = join(base, "inbox");
  mkdirSync(exportDir, { mode: 0o700 });
  mkdirSync(importDir, { mode: 0o700 });
  chmodSync(exportDir, 0o700);
  chmodSync(importDir, 0o700);
  return {
    exportDir,
    importDir,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

export interface MockRelay {
  readonly origin: string;
  /** Every binary frame the relay forwarded, for "zero plaintext on the wire" sweeps. */
  readonly frames: Buffer[];
  /** Every HTTP request line and body the relay saw. */
  readonly http: string[];
  close(): Promise<void>;
}

/** A blind 1:1 relay: two sockets per channel, frames forwarded verbatim and recorded. */
export async function createLocalMockRelay(): Promise<MockRelay> {
  const rooms = new Map<
    string,
    { expiresAt: string; sealedMeta?: string; sockets: WebSocket[]; closed: boolean }
  >();
  const activeSockets = new Set<WebSocket>();
  const frames: Buffer[] = [];
  const http: string[] = [];
  const httpServer: HttpServer = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    http.push(`${req.method} ${req.url}`);
    if (req.method === "POST" && url.pathname === "/api/channels") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        http.push(body);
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
    http.push(`UPGRADE ${req.url}`);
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
        frames.push(Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]));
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

  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    origin: `http://127.0.0.1:${port}`,
    frames,
    http,
    async close() {
      for (const s of activeSockets) s.terminate();
      wss.close();
      await new Promise<void>((r) => httpServer.close(() => r()));
    },
  };
}

export type SseEvent = Record<string, unknown>;

/** Read a Watch page's event stream. `all` keeps every event ever received for leak sweeps. */
export async function openWatchStream(watchUrl: string) {
  const url = new URL(watchUrl);
  const controller = new AbortController();
  const res = await fetch(`${url.origin}/events`, {
    headers: { Authorization: `Bearer ${url.hash.slice(1)}`, Accept: "text/event-stream" },
    signal: controller.signal,
  });
  const queue: SseEvent[] = [];
  const all: SseEvent[] = [];
  const waiters: Array<() => void> = [];
  let ended = !(res.ok && res.body);
  if (res.ok && res.body) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const blocks = buf.split(/\r?\n\r?\n/);
          buf = blocks.pop() ?? "";
          for (const block of blocks) {
            const data = block
              .split(/\r?\n/)
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart());
            if (data.length === 0) continue;
            const ev = JSON.parse(data.join("\n")) as SseEvent;
            queue.push(ev);
            all.push(ev);
            while (waiters.length > 0) waiters.shift()?.();
          }
        }
      } catch {
        // Aborted
      } finally {
        ended = true;
        while (waiters.length > 0) waiters.shift()?.();
      }
    })();
  }
  return {
    all,
    async next(predicate: (ev: SseEvent) => boolean, timeoutMs = 4_000): Promise<SseEvent> {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const idx = queue.findIndex(predicate);
        if (idx >= 0) {
          return queue.splice(idx, 1)[0]!;
        }
        if (ended) throw new Error("SSE ended before expected event");
        const rem = deadline - Date.now();
        if (rem <= 0) throw new Error("Timed out waiting for SSE event");
        await new Promise<void>((r) => {
          const t = setTimeout(r, rem);
          waiters.push(() => {
            clearTimeout(t);
            r();
          });
        });
      }
    },
    close() {
      controller.abort();
    },
  };
}

/** Poll until `fn` returns a value, for state that settles asynchronously. */
export async function until<T>(
  fn: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 4_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await fn();
    if (value !== undefined && value !== false) {
      return value;
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}
