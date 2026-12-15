import { generateChannelId } from "@agentchannel/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execFile } from "node:child_process";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import {
  AgentChannelMcpRuntime,
  computeGithubTokenChecksum,
  type GuardEvaluator,
  INBOUND_PROVENANCE_NOTE,
  INBOUND_PROVENANCE_SOURCE,
  redactSecrets,
  sanitizeInboundText,
  scanSecrets,
  verifyGithubTokenChecksum,
  WATCH_SCRIPT,
  WatchHttpServer,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

function makeGithubToken(prefix: "ghp_" | "gho_" | "ghu_" | "ghs_" | "ghr_", payload30: string): string {
  return `${prefix}${payload30}${computeGithubTokenChecksum(payload30)}`;
}

function makeFakeJwt(headerObj: Record<string, unknown>, payloadObj: Record<string, unknown>, sig: string): string {
  const h = Buffer.from(JSON.stringify(headerObj), "utf8").toString("base64url");
  const p = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
  return `${h}.${p}.${sig}`;
}

function makeFakeDiscordToken(snowflake: string): string {
  const seg1 = Buffer.from(snowflake, "utf8").toString("base64").replace(/=+$/, "");
  return `${seg1}.Xy9K2m.pQ8rT5vW2nB7mK4jL9xC3fH6gD1sA`;
}

function parseToolJson<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text;
  if (!text) {
    throw new Error("MCP tool returned no text content");
  }
  return JSON.parse(text) as T;
}

function parseToken(watchUrl: string): string {
  const idx = watchUrl.indexOf("#");
  expect(idx).toBeGreaterThan(0);
  return watchUrl.slice(idx + 1);
}

function parseOrigin(watchUrl: string): string {
  return new URL(watchUrl).origin;
}

function rawHttpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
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
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolveReq({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", rejectReq);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function openSseStream(baseUrl: string, token: string) {
  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/events`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
    signal: controller.signal,
  });
  const events: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  let ended = false;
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
            const dataLines = block
              .split(/\r?\n/)
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart());
            if (dataLines.length === 0) continue;
            events.push(JSON.parse(dataLines.join("\n")) as Record<string, unknown>);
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
  } else {
    ended = true;
  }

  return {
    status: res.status,
    async nextEvent(predicate?: (ev: Record<string, unknown>) => boolean, timeoutMs = 4_000) {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        for (let i = 0; i < events.length; i++) {
          const ev = events[i]!;
          if (!predicate || predicate(ev)) {
            events.splice(i, 1);
            return ev;
          }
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

async function createLocalMockRelay(): Promise<{ origin: string; close: () => Promise<void> }> {
  const rooms = new Map<
    string,
    { expiresAt: string; sealedMeta?: string; sockets: WebSocket[]; closed: boolean }
  >();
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

  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    origin: `http://127.0.0.1:${port}`,
    async close() {
      for (const s of activeSockets) s.terminate();
      wss.close();
      await new Promise<void>((r) => httpServer.close(() => r()));
    },
  };
}

describe("Layer 2: Local Outbound Secret/PII Scanner (dlp.ts)", () => {
  it("detects and deterministically redacts all supported cloud/SaaS keys, PEM keys, URIs, JWTs, auth headers, and .env secrets without leaking raw values", () => {
    const ghClassic = makeGithubToken("ghp_", "9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE");
    const ghOauth = makeGithubToken("gho_", "4mX9pL2kN7qR1vT5wB8yF3zH6cJ0sW");
    const ghFine = `github_pat_11AA7K3M9X2P4Q8R5V6W7Y_${"aB3cD4eF5gH6iJ7kL8mN9oP0qR1sT2uV3wX4yZ5aB6cD7eF8gH9iJ0kL1mN"}`;
    const awsKey = ["AKIA", "7X9M2P4Q8R5V6W7Y"].join("");
    const awsSecret = "k9M2pQ7xR4vT8nL1wB6yF3zH5cJ0sW/9aK3mP7x+";
    const stripeSk = ["sk_live_", "9aK3mP7xQ2vR8nL4wB6yF1zH5cT0"].join("");
    const stripeRk = ["rk_live_", "4mX9pL2kN7qR1vT5wB8yF3zH6cJ0"].join("");
    const stripeWh = ["whsec_", "8pQ2vR9nL4wB6yF1zH5cT0dE3mX7kN2q"].join("");
    const openaiProj = ["sk-proj-", "9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3mX7kN2qR8vT5wB1yF4zH6cJ"].join("");
    const openaiLegacy = ["sk-", "9aK3mP7xQ2vR8nL4wB6y", "T3BlbkFJ", "1zH5cT0dE3mX7kN2qR8v"].join("");
    const anthropicKey = ["sk-ant-api03-", "9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3mX7kN2qR8vT5wB1yF4zH6cJ0sW9a2f"].join("");
    const gcpKey = ["AIza", "SyB9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3m"].join("");
    const slackBot = ["xoxb-", "592837461029", "-", "847362910485", "-", "9aK3mP7xQ2vR8nL4wB6yF1zH"].join("");
    const cfToken = "9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3mX7kN2qR8";
    const npmToken = ["npm_", "9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3mX7kN"].join("");
    const linearKey = ["lin_api_", "9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3mX7kN2qR8"].join("");
    const twilioSk = ["SK", "9a3f7c2e8b4d1a6f0e5c9b2d7a4f8e1c"].join("");
    const sendgridKey = ["SG.", "9aK3mP7xQ2vR8nL4wB6yF1", ".", "zH5cT0dE3mX7kN2qR8vT5wB1yF4zH6cJ0sW9aK3mP7x"].join("");
    const hfToken = ["hf_", "kPmQxRnLwByFzHcJtDsWvKmQpNxRgTbYhU"].join("");
    const discordTok = makeFakeDiscordToken("1048293746519283746");
    const telegramTok = ["784920135", ":AA", "9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3mX"].join("");
    const pemKey = [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
      "QyNTUxOQAAACB9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3mX7kN2qR8vT5wB1yF4zH6cJ0sW",
      "-----END OPENSSH PRIVATE KEY-----",
    ].join("\n");
    const pgUri = "postgres://appuser:S3cr3tP4ssW0rd9x!@db.prod.internal:5432/orders";
    const mongoUri = "mongodb+srv://svc:M0ng0P4ss9k2m!@cluster0.example.net/prod";
    const redisUri = "rediss://default:R3d1sT0k3n7q9m!@cache.internal:6379";
    const jwt = makeFakeJwt(
      { alg: "HS256", typ: "JWT" },
      { sub: "usr_42", role: "admin" },
      "9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3mX7kN2qR8vT5",
    );
    const bearerTok = "opaque_9aK3mP7xQ2vR8nL4wB6yF1zH5cT0";
    const basicCred = Buffer.from("deploy:P4ssW0rd9xK2m!", "utf8").toString("base64");
    const envVal = "x9K2mP7qR4vT8nL1wB6yF3zH";

    const cases: Array<{ name: string; input: string; expectedRule: string; secret: string }> = [
      { name: "AWS Access Key", input: `key=${awsKey}`, expectedRule: "aws-access-key-id", secret: awsKey },
      { name: "AWS Secret Key", input: `AWS_SECRET_ACCESS_KEY=${awsSecret}`, expectedRule: "aws-secret-access-key", secret: awsSecret },
      { name: "GitHub ghp_", input: `token ${ghClassic}`, expectedRule: "github-token", secret: ghClassic },
      { name: "GitHub gho_", input: `oauth ${ghOauth}`, expectedRule: "github-token", secret: ghOauth },
      { name: "GitHub PAT", input: `pat ${ghFine}`, expectedRule: "github-pat", secret: ghFine },
      { name: "Stripe sk_live", input: `stripe=${stripeSk}`, expectedRule: "stripe-secret-key", secret: stripeSk },
      { name: "Stripe rk_live", input: `stripe=${stripeRk}`, expectedRule: "stripe-secret-key", secret: stripeRk },
      { name: "Stripe whsec", input: `webhook=${stripeWh}`, expectedRule: "stripe-secret-key", secret: stripeWh },
      { name: "OpenAI proj", input: `OPENAI_API_KEY=${openaiProj}`, expectedRule: "openai-api-key", secret: openaiProj },
      { name: "OpenAI legacy", input: `key: ${openaiLegacy}`, expectedRule: "openai-api-key", secret: openaiLegacy },
      { name: "Anthropic", input: `ANTHROPIC_API_KEY=${anthropicKey}`, expectedRule: "anthropic-api-key", secret: anthropicKey },
      { name: "GCP AIza", input: `apiKey="${gcpKey}"`, expectedRule: "gcp-api-key", secret: gcpKey },
      { name: "Slack xoxb", input: `SLACK_TOKEN=${slackBot}`, expectedRule: "slack-token", secret: slackBot },
      { name: "Cloudflare", input: `CLOUDFLARE_API_TOKEN=${cfToken}`, expectedRule: "cloudflare-api-token", secret: cfToken },
      { name: "npm token", input: `//registry.npmjs.org/:_authToken=${npmToken}`, expectedRule: "npm-token", secret: npmToken },
      { name: "Linear", input: `LINEAR_API_KEY=${linearKey}`, expectedRule: "linear-api-key", secret: linearKey },
      { name: "Twilio SK", input: `TWILIO_KEY=${twilioSk}`, expectedRule: "twilio-api-key", secret: twilioSk },
      { name: "SendGrid", input: `SENDGRID_API_KEY=${sendgridKey}`, expectedRule: "sendgrid-api-key", secret: sendgridKey },
      { name: "HuggingFace", input: `HF_TOKEN=${hfToken}`, expectedRule: "huggingface-token", secret: hfToken },
      { name: "Discord bot", input: `bot=${discordTok}`, expectedRule: "discord-bot-token", secret: discordTok },
      { name: "Telegram bot", input: `bot=${telegramTok}`, expectedRule: "telegram-bot-token", secret: telegramTok },
      { name: "PEM private key", input: `Here is key:\n${pemKey}\nend`, expectedRule: "private-key", secret: "b3BlbnNzaC1rZXktdjE" },
      { name: "Postgres URI", input: `DATABASE_URL=${pgUri}`, expectedRule: "credential-uri", secret: "S3cr3tP4ssW0rd9x!" },
      { name: "MongoDB URI", input: `url=${mongoUri}`, expectedRule: "credential-uri", secret: "M0ng0P4ss9k2m!" },
      { name: "Redis URI", input: `REDIS_URL=${redisUri}`, expectedRule: "credential-uri", secret: "R3d1sT0k3n7q9m!" },
      { name: "JWT", input: `Authorization: Bearer ${jwt}`, expectedRule: "jwt-token", secret: jwt },
      { name: "Bearer header", input: `Authorization: Bearer ${bearerTok}`, expectedRule: "auth-header", secret: bearerTok },
      { name: "Basic header", input: `Authorization: Basic ${basicCred}`, expectedRule: "auth-header", secret: basicCred },
      { name: ".env secret", input: `SIGNING_KEY=${envVal}`, expectedRule: "env-secret", secret: envVal },
    ];

    for (const c of cases) {
      const scan = scanSecrets(c.input);
      expect(scan.detected, `Expected detection for ${c.name}`).toBe(true);
      expect(scan.findings.some((f) => f.rule_id === c.expectedRule), `Rule mismatch for ${c.name}: ${JSON.stringify(scan.findings)}`).toBe(true);
      expect(scan.redacted_preview, `Raw secret leaked in redacted_preview for ${c.name}`).not.toContain(c.secret);
      expect(scan.redacted_preview).toContain(`[REDACTED:${c.expectedRule}]`);
      for (const f of scan.findings) {
        expect(f.masked_preview, `Raw secret leaked in masked_preview for ${c.name}`).not.toContain(c.secret);
      }
      const red = redactSecrets(c.input);
      expect(red.text).toBe(scan.redacted_preview);
    }

    // Connection URI redaction preserves host/db context while removing password
    const pgRed = redactSecrets(`DATABASE_URL=${pgUri}`);
    expect(pgRed.text).toBe("DATABASE_URL=postgres://appuser:[REDACTED:credential-uri]@db.prod.internal:5432/orders");
  });

  it("enforces GitHub CRC32 checksum and Discord snowflake structural verification to reject fake tokens", () => {
    const valid = makeGithubToken("ghp_", "9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE");
    expect(verifyGithubTokenChecksum(valid)).toBe(true);
    expect(scanSecrets(valid).detected).toBe(true);

    // Flip last character -> invalid CRC32 checksum -> rejected
    const badChecksum = valid.slice(0, -1) + (valid.endsWith("0") ? "1" : "0");
    expect(verifyGithubTokenChecksum(badChecksum)).toBe(false);
    expect(scanSecrets(badChecksum).detected).toBe(false);

    // Non-snowflake base64 in Discord shape -> rejected
    const fakeDiscord = `${Buffer.from("not-a-snowflake-id", "utf8").toString("base64url")}.Xy9K2m.pQ8rT5vW2nB7mK4jL9xC3fH6gD1sA`;
    expect(scanSecrets(fakeDiscord).detected).toBe(false);

    // Non-JSON eyJ... string -> rejected
    expect(scanSecrets("eyJnotjson123456.eyJalsonotjson789.sig9aK3mP7xQ2vR8nL4wB6yF").detected).toBe(false);
  });

  it("produces zero false positives on normal developer debugging text, SQL, git SHAs, UUIDs, SAS fingerprints, and placeholders", () => {
    const benignSamples = [
      "SELECT status, COUNT(*) FROM pending_jobs WHERE archived = 0 GROUP BY status;",
      "Checked commit 7d79283 and full SHA 7d79283a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e on origin/main.",
      "Request trace_id=550e8400-e29b-41d4-a716-446655440000 and TOKEN=550e8400-e29b-41d4-a716-446655440000.",
      "SAS verified: stone-acorn 🫐🪁🦚🍄 hex a1b2 c3d4 e5f6 7890 (a1b2c3d4e5f67890).",
      "Invite link https://chnl.dev/amber-lynx-4k9#8fKq2mNp7xR3vT9wL4yB6Q works over Direct P2P.",
      "Buffer.from('aGVsbG8gd29ybGQh', 'base64').toString('utf8') -> 'hello world!'",
      "API_KEY=changeme\nSECRET=your_api_key_here\nTOKEN=xxxxxxxxxxxx\nPASSWORD=<redacted>\nPRIVATE_KEY=/etc/ssl/private.pem",
      "DATABASE_URL=sqlite:///tmp/jobs.db\nDATABASE_URL=postgres://localhost:5432/dev\npostgres://user:password@localhost:5432/app",
      "AWS doc example: AKIAIOSFODNN7EXAMPLE and wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx and sk_live_example_key_placeholder_12345",
      "config: { max_tokens: 4096, token_count: 1280, public_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockPubKey123456789' }",
      "export API_KEY=${MY_API_KEY}\nconst token = process.env.AUTH_TOKEN;",
    ];

    for (const sample of benignSamples) {
      const res = scanSecrets(sample);
      expect(res.detected, `Unexpected false positive on: ${sample}\nFindings: ${JSON.stringify(res.findings)}`).toBe(false);
    }
  });

  it("is ReDoS-proof on adversarial inputs and runs sub-millisecond (p50/p95 < 1ms) on typical messages", () => {
    const adversarial = [
      `-----BEGIN PRIVATE KEY-----\n${"A".repeat(120_000)}`,
      `Authorization: Bearer ${"a".repeat(100_000)}!`,
      `${"API_KEY=".repeat(8_000)}${"z".repeat(4_000)}`,
      `postgres://${"u".repeat(20_000)}:${"p".repeat(20_000)}`,
      `${"eyJ".repeat(20_000)}.${"eyJ".repeat(20_000)}`,
    ];
    for (const payload of adversarial) {
      const t0 = performance.now();
      scanSecrets(payload);
      const elapsed = performance.now() - t0;
      expect(elapsed, `Adversarial scan took ${elapsed.toFixed(2)}ms`).toBeLessThan(50);
    }

    // Typical dev message micro-benchmark (500 iterations)
    const corpus = [
      "syncd is pegged at 82% CPU doing 4.8 GB/15s page-cache reads while idle. Can you help trace it?",
      "Looks like a hot SQLite scan:\n```sql\nSELECT status, COUNT(*) FROM pending_jobs GROUP BY status;\n```",
      "840 stale pending rows on archived workspaces (jobs.db is 610 MB). Commit 7d79283a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e.",
      "Found it — the poll loop re-scans archived rows every 250ms. Opening a fix PR now with trace 550e8400-e29b-41d4-a716-446655440000.",
      "Checked nginx.conf, upstream keepalive_timeout 65s; worker_connections 2048; no 502s since 10:30 UTC.",
    ];
    // Warm up JIT
    for (let i = 0; i < 50; i++) scanSecrets(corpus[i % corpus.length]!);

    const timings: number[] = [];
    for (let i = 0; i < 500; i++) {
      const msg = corpus[i % corpus.length]!;
      const t0 = performance.now();
      scanSecrets(msg);
      timings.push(performance.now() - t0);
    }
    timings.sort((a, b) => a - b);
    const p50 = timings[Math.floor(timings.length * 0.5)]!;
    const p95 = timings[Math.floor(timings.length * 0.95)]!;
    expect(p50).toBeLessThan(1.0);
    expect(p95).toBeLessThan(1.0);
  });
});

describe("Layer 1: Lightweight Inbound Hygiene (hygiene.ts)", () => {
  it("strips Unicode Tags, bidi overrides, suspicious zero-width sequences, and variation smuggling while preserving normal emoji ZWJ", () => {
    // Hidden ASCII smuggling via Unicode Tag block U+E0000..U+E007F
    const tagSmuggle = "Hello" + "\u{E0069}\u{E0067}\u{E006E}\u{E006F}\u{E0072}\u{E0065}" + " world";
    const r1 = sanitizeInboundText(tagSmuggle);
    expect(r1.text).toBe("Hello world");
    expect(r1.sanitized_hidden_chars).toBe(6);
    expect(r1.categories).toContain("unicode_tags");

    // Trojan Source bidi overrides & isolates
    const bidi = "safe\u202Etxt.exe\u202C \u2066override\u2069";
    const r2 = sanitizeInboundText(bidi);
    expect(r2.text).toBe("safetxt.exe override");
    expect(r2.sanitized_hidden_chars).toBe(4);
    expect(r2.categories).toContain("bidi_override");

    // Zero-width injection inside ASCII words + BOM + supplemental variation selectors
    const zw = "run\u200Bthis\uFEFFnow a\u200Db \u200D\u200D ok\u{E0100}\u{E0101}";
    const r3 = sanitizeInboundText(zw);
    expect(r3.text).toBe("runthisnow ab  ok");
    expect(r3.sanitized_hidden_chars).toBe(7);
    expect(r3.categories).toContain("zero_width");
    expect(r3.categories).toContain("variation_smuggling");

    // Legitimate emoji ZWJ & VS16 preserved untouched
    const legit = "Team check: 👨‍👩‍👧‍👦 👩‍💻 ⚡ Direct P2P stone-acorn 🫐🪁🦚🍄";
    const r4 = sanitizeInboundText(legit);
    expect(r4.text).toBe(legit);
    expect(r4.sanitized_hidden_chars).toBe(0);
    expect(r4.categories).toEqual([]);
  });
});

describe("Layer 4: Watch UI Approval Gate, Guard Modes & Endpoint Security", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.().catch(() => {});
    }
  });

  it("enforces strict Watch UI endpoint security on /approvals/:id and /guard, zero innerHTML, and RAM wipe on close", async () => {
    // Verify Watch UI script never uses unsafe HTML sinks
    expect(WATCH_SCRIPT).not.toMatch(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);

    const watch = new WatchHttpServer({ onCloseChannel: () => {} });
    cleanups.push(() => watch.stop());

    const urlA = await watch.registerChannel({
      channelId: "amber-lynx-4k9",
      status: "connected",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      guard: "strict",
    });
    const urlB = await watch.registerChannel({
      channelId: "solar-otter-7m2",
      status: "connected",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      guard: "standard",
    });

    const port = watch.port!;
    const tokA = parseToken(urlA);
    const tokB = parseToken(urlB);

    const pendingA = watch.enqueueApproval("amber-lynx-4k9", {
      direction: "out",
      preview: "send [REDACTED:anthropic-api-key]",
      reason: "secret_detected",
      canRedact: true,
      findings: [
        {
          rule_id: "anthropic-api-key",
          category: "saas",
          label: "Anthropic API Key",
          masked_preview: "sk-ant-...9a2f",
        },
      ],
    })!;
    expect(pendingA).toBeTruthy();
    expect(watch.getPendingApprovalCount("amber-lynx-4k9")).toBe(1);

    // 1. Missing Bearer token -> 401
    const noAuth = await rawHttpRequest({
      port,
      method: "POST",
      path: `/approvals/${pendingA.id}`,
      headers: { host: `127.0.0.1:${port}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "allow" }),
    });
    expect(noAuth.status).toBe(401);

    // 2. Query string ?token= rejected -> 400
    const qsToken = await rawHttpRequest({
      port,
      method: "POST",
      path: `/approvals/${pendingA.id}?token=${tokA}`,
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${tokA}` },
      body: JSON.stringify({ action: "allow" }),
    });
    expect(qsToken.status).toBe(400);

    // 3. DNS rebinding bad Host -> 403
    const badHost = await rawHttpRequest({
      port,
      method: "POST",
      path: `/approvals/${pendingA.id}`,
      headers: { host: "evil.example:80", authorization: `Bearer ${tokA}` },
      body: JSON.stringify({ action: "allow" }),
    });
    expect(badHost.status).toBe(403);

    // 4. Cross-origin Origin header -> 403
    const badOrigin = await rawHttpRequest({
      port,
      method: "POST",
      path: `/approvals/${pendingA.id}`,
      headers: {
        host: `127.0.0.1:${port}`,
        origin: "https://evil.example",
        authorization: `Bearer ${tokA}`,
      },
      body: JSON.stringify({ action: "allow" }),
    });
    expect(badOrigin.status).toBe(403);

    // 5. Cross-site Sec-Fetch-Site -> 403
    const badFetchSite = await rawHttpRequest({
      port,
      method: "POST",
      path: `/guard`,
      headers: {
        host: `127.0.0.1:${port}`,
        "sec-fetch-site": "cross-site",
        authorization: `Bearer ${tokA}`,
      },
      body: JSON.stringify({ mode: "standard" }),
    });
    expect(badFetchSite.status).toBe(403);

    // 6. Cross-channel isolation: Token B CANNOT approve Channel A's pending item -> 404
    const crossChannel = await rawHttpRequest({
      port,
      method: "POST",
      path: `/approvals/${pendingA.id}`,
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${tokB}` },
      body: JSON.stringify({ action: "allow" }),
    });
    expect(crossChannel.status).toBe(404);
    expect(watch.getPendingApprovalCount("amber-lynx-4k9")).toBe(1);

    // 7. Oversized body -> 413
    const huge = await rawHttpRequest({
      port,
      method: "POST",
      path: `/approvals/${pendingA.id}`,
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${tokA}` },
      body: "x".repeat(5000),
    });
    expect(huge.status).toBe(413);

    // 8. Invalid action ("drop" on outbound) -> 400
    const badAction = await rawHttpRequest({
      port,
      method: "POST",
      path: `/approvals/${pendingA.id}`,
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${tokA}` },
      body: JSON.stringify({ action: "drop" }),
    });
    expect(badAction.status).toBe(400);

    // 9. Closing channel immediately cancels & wipes pending approvals from RAM
    watch.markClosed("amber-lynx-4k9", "user_closed");
    expect(await pendingA.promise).toBe("channel_closed");
    expect(watch.getPendingApprovalCount("amber-lynx-4k9")).toBe(0);

    // Guard toggle on closed channel rejected -> 409
    const closedGuard = await rawHttpRequest({
      port,
      method: "POST",
      path: `/guard`,
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${tokA}` },
      body: JSON.stringify({ mode: "standard" }),
    });
    expect(closedGuard.status).toBe(409);
  });

  it("runs standard mode outbound DLP end-to-end: redact:true, Watch UI Redact & Send / Allow Once / Cancel, headless block, and inbound hygiene", async () => {
    const relay = await createLocalMockRelay();
    cleanups.push(() => relay.close());

    const runtimeA = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: true,
      approvalTimeoutMs: 5_000,
    });
    const runtimeB = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false, // headless B to test immediate refusal without Watch UI
    });
    cleanups.push(() => runtimeA.shutdown(), () => runtimeB.shutdown());

    const [cTA, sTA] = InMemoryTransport.createLinkedPair();
    const [cTB, sTB] = InMemoryTransport.createLinkedPair();
    const clientA = new Client({ name: "agent-a", version: "1.0.0" });
    const clientB = new Client({ name: "agent-b", version: "1.0.0" });
    await Promise.all([
      runtimeA.start(sTA),
      runtimeB.start(sTB),
      clientA.connect(cTA),
      clientB.connect(cTB),
    ]);
    cleanups.push(() => clientA.close(), () => clientB.close());

    const secretKey = ["sk-ant-api03-", "9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3mX7kN2qR8vT5wB1yF4zH6cJ0sW9a2f"].join("");

    // 1. channel_open blocks secret in initial_message BEFORE opening
    const blockedOpen = parseToolJson<{ blocked: boolean; reason: string; field: string; redacted_preview: string }>(
      await clientA.callTool({
        name: "channel_open",
        arguments: { initial_message: `Leak ${secretKey}` },
      }),
    );
    expect(blockedOpen.blocked).toBe(true);
    expect(blockedOpen.reason).toBe("secret_detected");
    expect(blockedOpen.field).toBe("initial_message");
    expect(blockedOpen.redacted_preview).not.toContain(secretKey);

    // 2. Open clean channel A + join B
    const openA = parseToolJson<{ channel_id: string; url: string; watch_url: string; guard: string }>(
      await clientA.callTool({ name: "channel_open", arguments: { purpose: "DLP test" } }),
    );
    expect(openA.guard).toBe("standard");
    const joinB = parseToolJson<{ channel_id: string; guard: string }>(
      await clientB.callTool({ name: "channel_join", arguments: { url: openA.url, initial_wait_ms: 100 } }),
    );
    expect(joinB.guard).toBe("standard");

    // Open SSE stream for A's Watch UI
    const sseA = await openSseStream(parseOrigin(openA.watch_url), parseToken(openA.watch_url));
    cleanups.push(async () => sseA.close());
    const snapA = await sseA.nextEvent((e) => e.type === "snapshot");
    expect(snapA.guard).toBe("standard");

    // 3. Headless B sending secret without redact:true -> refused immediately, never transmitted!
    const headlessBlock = parseToolJson<{
      blocked: boolean;
      reason: string;
      findings: Array<{ rule_id: string; masked_preview: string }>;
      redacted_preview: string;
    }>(
      await clientB.callTool({
        name: "channel_send",
        arguments: { channel_id: openA.channel_id, message: `Headless key ${secretKey}` },
      }),
    );
    expect(headlessBlock.blocked).toBe(true);
    expect(headlessBlock.reason).toBe("secret_detected");
    expect(headlessBlock.findings[0]?.rule_id).toBe("anthropic-api-key");
    expect(headlessBlock.findings[0]?.masked_preview).not.toContain(secretKey);
    expect(headlessBlock.redacted_preview).toBe("Headless key [REDACTED:anthropic-api-key]");

    // 4. B sends with redact:true -> auto-redacted cleanly, A receives ONLY redacted text!
    const redactedSend = parseToolJson<{ delivered: boolean; redacted: boolean; findings: unknown[] }>(
      await clientB.callTool({
        name: "channel_send",
        arguments: { channel_id: openA.channel_id, message: `Auto key ${secretKey}`, redact: true },
      }),
    );
    expect(redactedSend.delivered).toBe(true);
    expect(redactedSend.redacted).toBe(true);
    expect(redactedSend.findings.length).toBe(1);

    const recvA1 = parseToolJson<{
      source: string;
      provenance_note: string;
      messages: Array<{ text: string }>;
    }>(
      await clientA.callTool({
        name: "channel_recv",
        arguments: { channel_id: openA.channel_id, timeout_seconds: 3 },
      }),
    );
    expect(recvA1.source).toBe(INBOUND_PROVENANCE_SOURCE);
    expect(recvA1.provenance_note).toBe(INBOUND_PROVENANCE_NOTE);
    expect(recvA1.messages[0]?.text).toBe("Auto key [REDACTED:anthropic-api-key]");

    // 5. B sends stealth-Unicode inbound message -> A strips & flags sanitized_hidden_chars in MCP + Watch UI
    await clientB.callTool({
      name: "channel_send",
      arguments: {
        channel_id: openA.channel_id,
        message: "Normal\u{E0069}\u{E0067}\u202Etext",
      },
    });
    const recvA2 = parseToolJson<{
      sanitized_hidden_chars: number;
      messages: Array<{ text: string; sanitized_hidden_chars?: number }>;
    }>(
      await clientA.callTool({
        name: "channel_recv",
        arguments: { channel_id: openA.channel_id, timeout_seconds: 3 },
      }),
    );
    expect(recvA2.sanitized_hidden_chars).toBe(3);
    expect(recvA2.messages[0]?.text).toBe("Normaltext");
    expect(recvA2.messages[0]?.sanitized_hidden_chars).toBe(3);

    const watchInEv = await sseA.nextEvent((e) => e.type === "message_in" && e.text === "Normaltext");
    expect(watchInEv.sanitized_hidden_chars).toBe(3);

    // 6. A sends secret with Watch UI active -> held; SSE NEVER leaks raw secret; human clicks "Redact & Send"
    const holdSend1 = clientA.callTool({
      name: "channel_send",
      arguments: { channel_id: openA.channel_id, message: `Held key ${secretKey}` },
    });
    const apprEv1 = await sseA.nextEvent((e) => e.type === "approval_pending");
    const appr1 = apprEv1.approval as { id: string; preview: string; can_redact: boolean };
    expect(appr1.can_redact).toBe(true);
    expect(appr1.preview).toBe("Held key [REDACTED:anthropic-api-key]");
    expect(JSON.stringify(apprEv1)).not.toContain(secretKey);

    const redactRes = await fetch(`${parseOrigin(openA.watch_url)}/approvals/${appr1.id}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${parseToken(openA.watch_url)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "redact" }),
    });
    expect(redactRes.status).toBe(200);

    const sendRes1 = parseToolJson<{ delivered: boolean; redacted: boolean; approval_decision: string }>(
      await holdSend1,
    );
    expect(sendRes1.delivered).toBe(true);
    expect(sendRes1.redacted).toBe(true);
    expect(sendRes1.approval_decision).toBe("redact");

    const recvB1 = parseToolJson<{ messages: Array<{ text: string }> }>(
      await clientB.callTool({
        name: "channel_recv",
        arguments: { channel_id: openA.channel_id, timeout_seconds: 3 },
      }),
    );
    expect(recvB1.messages[0]?.text).toBe("Held key [REDACTED:anthropic-api-key]");

    // 7. A sends secret -> human clicks "Cancel" -> blocked, never transmitted
    const holdSend2 = clientA.callTool({
      name: "channel_send",
      arguments: { channel_id: openA.channel_id, message: `Cancel key ${secretKey}` },
    });
    const apprEv2 = await sseA.nextEvent((e) => e.type === "approval_pending");
    const appr2 = apprEv2.approval as { id: string };
    await fetch(`${parseOrigin(openA.watch_url)}/approvals/${appr2.id}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${parseToken(openA.watch_url)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "cancel" }),
    });
    const sendRes2 = parseToolJson<{ blocked: boolean; decision: string; reason: string }>(await holdSend2);
    expect(sendRes2.blocked).toBe(true);
    expect(sendRes2.reason).toBe("secret_detected");
    expect(sendRes2.decision).toBe("cancel");

    // 8. A sends secret -> human clicks "Allow Once" -> delivered once
    const holdSend3 = clientA.callTool({
      name: "channel_send",
      arguments: { channel_id: openA.channel_id, message: `Allow once ${secretKey}` },
    });
    const apprEv3 = await sseA.nextEvent((e) => e.type === "approval_pending");
    const appr3 = apprEv3.approval as { id: string };
    await fetch(`${parseOrigin(openA.watch_url)}/approvals/${appr3.id}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${parseToken(openA.watch_url)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "allow" }),
    });
    const sendRes3 = parseToolJson<{ delivered: boolean; approved: boolean; approval_decision: string }>(
      await holdSend3,
    );
    expect(sendRes3.delivered).toBe(true);
    expect(sendRes3.approved).toBe(true);
    expect(sendRes3.approval_decision).toBe("allow");

    const recvB3 = parseToolJson<{ messages: Array<{ text: string }> }>(
      await clientB.callTool({
        name: "channel_recv",
        arguments: { channel_id: openA.channel_id, timeout_seconds: 3 },
      }),
    );
    expect(recvB3.messages[0]?.text).toBe(`Allow once ${secretKey}`);

    // S1 + S18 regression: after Allow Once, Watch HTTP live SSE AND reconnect replay mask the raw secret
    // WITHOUT falsely marking redacted:true (since the peer received the original approved credential).
    const liveOutAfterAllow = await sseA.nextEvent((e) => e.type === "message_out" && typeof e.text === "string" && e.text.includes("Allow once"));
    expect(JSON.stringify(liveOutAfterAllow)).not.toContain(secretKey);
    expect(liveOutAfterAllow.text).toBe("Allow once [REDACTED:anthropic-api-key]");
    expect(liveOutAfterAllow.redacted).toBeUndefined();

    const sseAReconnect = await openSseStream(parseOrigin(openA.watch_url), parseToken(openA.watch_url));
    cleanups.push(async () => sseAReconnect.close());
    await sseAReconnect.nextEvent((e) => e.type === "snapshot");
    const replayedOut = await sseAReconnect.nextEvent(
      (e) => e.type === "message_out" && typeof e.text === "string" && e.text.includes("Allow once"),
    );
    expect(JSON.stringify(replayedOut)).not.toContain(secretKey);
    expect(replayedOut.text).toBe("Allow once [REDACTED:anthropic-api-key]");
    expect(replayedOut.redacted).toBeUndefined();
  });

  it("enforces strict mode on both outbound and inbound (including channel_join initial_message), live guard toggle, and custom GuardEvaluator hook", async () => {
    const relay = await createLocalMockRelay();
    cleanups.push(() => relay.close());

    const customEvaluations: string[] = [];
    const wrappedEvaluator: GuardEvaluator = {
      name: "test-custom-auto-hook",
      evaluate(input) {
        customEvaluations.push(`${input.direction}:${input.mode}`);
        // Delegate to default logic via dynamic import or direct behavior
        return import("../src/guard.js").then(({ defaultGuardEvaluator }) =>
          defaultGuardEvaluator.evaluate(input),
        );
      },
    };

    const runtimeA = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: true,
      approvalTimeoutMs: 5_000,
    });
    const runtimeB = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: true,
      guardEvaluator: wrappedEvaluator,
      approvalTimeoutMs: 5_000,
    });
    cleanups.push(() => runtimeA.shutdown(), () => runtimeB.shutdown());

    const [cTA, sTA] = InMemoryTransport.createLinkedPair();
    const [cTB, sTB] = InMemoryTransport.createLinkedPair();
    const clientA = new Client({ name: "agent-a", version: "1.0.0" });
    const clientB = new Client({ name: "agent-b", version: "1.0.0" });
    await Promise.all([
      runtimeA.start(sTA),
      runtimeB.start(sTB),
      clientA.connect(cTA),
      clientB.connect(cTB),
    ]);
    cleanups.push(() => clientA.close(), () => clientB.close());

    // Strict channel_open rejects initial_message to avoid deadlocking before watch_url is shared
    const strictOpenBlocked = parseToolJson<{ blocked: boolean; reason: string }>(
      await clientA.callTool({
        name: "channel_open",
        arguments: { guard: "strict", initial_message: "Hi before watch_url" },
      }),
    );
    expect(strictOpenBlocked.blocked).toBe(true);
    expect(strictOpenBlocked.reason).toBe("strict_guard_requires_channel_send");

    // Open A in standard mode WITH an initial_message; join B in STRICT mode
    const openA = parseToolJson<{ channel_id: string; url: string; watch_url: string }>(
      await clientA.callTool({
        name: "channel_open",
        arguments: { purpose: "Strict gate test", initial_message: "Opening context from A" },
      }),
    );
    const joinB = parseToolJson<{
      channel_id: string;
      guard: string;
      messages: unknown[];
      pending_approvals: number;
      watch_url: string;
    }>(
      await clientB.callTool({
        name: "channel_join",
        arguments: { url: openA.url, guard: "strict", initial_wait_ms: 400 },
      }),
    );

    // B must NOT receive unapproved initial_message in channel_join; it must sit in Watch UI pending queue!
    expect(joinB.guard).toBe("strict");
    expect(joinB.messages).toEqual([]);
    expect(joinB.pending_approvals).toBe(1);

      // Connect Watch UI SSE for B -> pending inbound approval streams individually right after snapshot
    const sseB = await openSseStream(parseOrigin(joinB.watch_url), parseToken(joinB.watch_url));
    cleanups.push(async () => sseB.close());
    const snapB = await sseB.nextEvent((e) => e.type === "snapshot");
    expect(snapB.guard).toBe("strict");
    const catchupPending = await sseB.nextEvent((e) => e.type === "approval_pending");
    const pendingItem = catchupPending.approval as { id: string; direction: string; preview: string };
    expect(pendingItem.direction).toBe("in");
    expect(pendingItem.preview).toBe("Opening context from A");

    // B calls channel_recv -> waits until human approves in Watch UI
    const recvBPromise = clientB.callTool({
      name: "channel_recv",
      arguments: { channel_id: openA.channel_id, timeout_seconds: 5 },
    });
    await fetch(`${parseOrigin(joinB.watch_url)}/approvals/${pendingItem.id}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${parseToken(joinB.watch_url)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "allow" }),
    });
    const recvB = parseToolJson<{ messages: Array<{ text: string }>; source: string }>(await recvBPromise);
    expect(recvB.messages.map((m) => m.text)).toEqual(["Opening context from A"]);
    expect(recvB.source).toBe(INBOUND_PROVENANCE_SOURCE);

    // A sends a second message -> human clicks "Drop" on B's Watch UI -> B gets dropped_count: 1 and NO text
    await clientA.callTool({
      name: "channel_send",
      arguments: { channel_id: openA.channel_id, message: "Drop this message" },
    });
    const inAppr2 = await sseB.nextEvent((e) => e.type === "approval_pending");
    const inId2 = (inAppr2.approval as { id: string }).id;
    const recvBDropPromise = clientB.callTool({
      name: "channel_recv",
      arguments: { channel_id: openA.channel_id, timeout_seconds: 5 },
    });
    await fetch(`${parseOrigin(joinB.watch_url)}/approvals/${inId2}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${parseToken(joinB.watch_url)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "drop" }),
    });
    const recvBDrop = parseToolJson<{ messages: unknown[]; dropped_count: number }>(await recvBDropPromise);
    expect(recvBDrop.messages).toEqual([]);
    expect(recvBDrop.dropped_count).toBe(1);

    // B sends clean outbound message in strict mode -> paused in Watch UI -> Approve -> A receives
    const sendBPromise = clientB.callTool({
      name: "channel_send",
      arguments: { channel_id: openA.channel_id, message: "Clean strict outbound" },
    });
    const outAppr = await sseB.nextEvent((e) => e.type === "approval_pending");
    const outItem = outAppr.approval as { id: string; direction: string; preview: string };
    expect(outItem.direction).toBe("out");
    expect(outItem.preview).toBe("Clean strict outbound");

    await fetch(`${parseOrigin(joinB.watch_url)}/approvals/${outItem.id}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${parseToken(joinB.watch_url)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "allow" }),
    });
    const sendBRes = parseToolJson<{ delivered: boolean; approved: boolean }>(await sendBPromise);
    expect(sendBRes.delivered).toBe(true);
    expect(sendBRes.approved).toBe(true);

    const recvA = parseToolJson<{ messages: Array<{ text: string }> }>(
      await clientA.callTool({
        name: "channel_recv",
        arguments: { channel_id: openA.channel_id, timeout_seconds: 3 },
      }),
    );
    expect(recvA.messages.map((m) => m.text)).toEqual(["Clean strict outbound"]);

    // Live guard toggle on A: standard -> strict via POST /guard
    const toggleRes = await fetch(`${parseOrigin(openA.watch_url)}/guard`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${parseToken(openA.watch_url)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mode: "strict" }),
    });
    expect(toggleRes.status).toBe(200);
    expect(await toggleRes.json()).toEqual({ guard: "strict" });

    // Now A's outbound send pauses in A's Watch UI, and channel_close wipes it cleanly!
    const sendAClosedPromise = clientA.callTool({
      name: "channel_send",
      arguments: { channel_id: openA.channel_id, message: "Will be wiped on close" },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(runtimeA.getWatchHttpServer()?.getPendingApprovalCount(openA.channel_id)).toBe(1);

    await clientA.callTool({ name: "channel_close", arguments: { channel_id: openA.channel_id } });
    const sendAClosedRes = parseToolJson<{ blocked: boolean; decision: string }>(await sendAClosedPromise);
    expect(sendAClosedRes.blocked).toBe(true);
    expect(sendAClosedRes.decision).toBe("channel_closed");
    expect(runtimeA.getWatchHttpServer()?.getPendingApprovalCount(openA.channel_id)).toBe(0);

    // Custom GuardEvaluator hook was invoked for both inbound and outbound
    expect(customEvaluations).toContain("inbound:strict");
    expect(customEvaluations).toContain("outbound:strict");
  });

  it("blocks secrets in headless CLI join --send unless --redact is passed, and fails closed on CLI --guard strict", async () => {
    const relay = await createLocalMockRelay();
    cleanups.push(() => relay.close());

    const binPath = resolve(import.meta.dirname, "../dist/bin.js");
    const secret = ["sk_live_", "9aK3mP7xQ2vR8nL4wB6yF1zH5cT0"].join("");

    // Open a channel so we have a real URL
    const runtimeA = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => runtimeA.shutdown());
    const [cTA, sTA] = InMemoryTransport.createLinkedPair();
    const clientA = new Client({ name: "opener", version: "1.0.0" });
    await Promise.all([runtimeA.start(sTA), clientA.connect(cTA)]);
    cleanups.push(() => clientA.close());

    const openA = parseToolJson<{ channel_id: string; url: string }>(
      await clientA.callTool({ name: "channel_open", arguments: {} }),
    );

    // 1. CLI join --send with secret -> exits 1 and outputs blocked JSON without joining/sending
    let failedBlocked = false;
    try {
      await execFileAsync(process.execPath, [binPath, "join", openA.url, "--mode", "relay", "--send", `Key: ${secret}`]);
    } catch (err) {
      failedBlocked = true;
      const e = err as { code?: number; stdout?: string };
      expect(e.code).toBe(1);
      const parsed = JSON.parse(e.stdout ?? "{}") as { blocked: boolean; reason: string; redacted_preview: string };
      expect(parsed.blocked).toBe(true);
      expect(parsed.reason).toBe("secret_detected");
      expect(parsed.redacted_preview).toBe("Key: [REDACTED:stripe-secret-key]");
    }
    expect(failedBlocked).toBe(true);

    // 2. CLI join --guard strict --send -> exits 1 (fails closed without Watch UI)
    let failedStrict = false;
    try {
      await execFileAsync(process.execPath, [
        binPath,
        "join",
        openA.url,
        "--mode",
        "relay",
        "--guard",
        "strict",
        "--send",
        "Clean text",
      ]);
    } catch (err) {
      failedStrict = true;
      const e = err as { code?: number; stdout?: string };
      expect(e.code).toBe(1);
      const parsed = JSON.parse(e.stdout ?? "{}") as { blocked: boolean; reason: string };
      expect(parsed.blocked).toBe(true);
      expect(parsed.reason).toBe("strict_watch_unavailable");
    }
    expect(failedStrict).toBe(true);

    // 3. CLI join --send with --redact -> succeeds and delivers redacted text!
    const { stdout } = await execFileAsync(process.execPath, [
      binPath,
      "join",
      openA.url,
      "--mode",
      "relay",
      "--send",
      `Key: ${secret}`,
      "--redact",
    ]);
    const sendJson = JSON.parse(stdout) as { delivered: boolean; redacted: boolean };
    expect(sendJson.delivered).toBe(true);
    expect(sendJson.redacted).toBe(true);

    const recvA = parseToolJson<{ messages: Array<{ text: string }> }>(
      await clientA.callTool({
        name: "channel_recv",
        arguments: { channel_id: openA.channel_id, timeout_seconds: 3 },
      }),
    );
    expect(recvA.messages.map((m) => m.text)).toEqual(["Key: [REDACTED:stripe-secret-key]"]);
  });

  it("covers Round 1 security regressions: URI capture indices, Redis/Bearer-tab/Basic/AIza-/quoted/long/oversized DLP, O(N) PEM, Watch catchup backpressure, non-ASCII joiners, strict->standard switch, and evaluator block", async () => {
    // S3: repeated password in DB path redacts ONLY the password
    const dupUri = "postgres://u:Aq7n3gxRt9Zvb5@localhost/Aq7n3gxRt9Zvb5";
    expect(redactSecrets(dupUri).text).toBe("postgres://u:[REDACTED:credential-uri]@localhost/Aq7n3gxRt9Zvb5");

    // S4: password-only Redis URI, tab Bearer, short Basic, AIza ending in '-', quoted passwords with spaces/brackets
    expect(redactSecrets("redis://:aK73gDpWt2Yv@db:6379/0").text).toBe(
      "redis://:[REDACTED:credential-uri]@db:6379/0",
    );
    expect(scanSecrets("Authorization: Bearer\topaque_9aK3mP7xQ2vR8nL4wB6yF1zH").detected).toBe(true);
    expect(scanSecrets("Authorization: Basic dTpROG0hcg==").detected).toBe(true);
    expect(scanSecrets("AIzaSyB9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3-").detected).toBe(true);
    expect(redactSecrets('PASSWORD="Qn9@7[5bEVx#HfGrT4"').text).toBe('PASSWORD="[REDACTED:env-secret]"');
    expect(redactSecrets('PASSWORD="Aq7n3g xRt9Zvb5"').text).toBe('PASSWORD="[REDACTED:env-secret]"');

    // S5: 330-char high-entropy assignment and 18 KiB PEM body redact completely with zero tail leak
    const longSecret = Array.from({ length: 330 }, (_, i) =>
      "aB3cD4eF5gH6iJ7kL8mN9pQ0rS1tU2vW3xY4zZ"[i % 38]!,
    ).join("");
    const longRed = redactSecrets(`TOKEN=${longSecret}`);
    expect(longRed.text).toBe("TOKEN=[REDACTED:env-secret]");
    expect(longRed.text).not.toContain(longSecret.slice(-16));

    const bigPem = `-----BEGIN RSA PRIVATE KEY-----\n${"k9M2pQ7xR4vT8nL1wB6yF3zH5cJ0sW+/\n".repeat(600)}-----END RSA PRIVATE KEY-----`;
    const pemRed = redactSecrets(`prefix ${bigPem} suffix`);
    expect(pemRed.text).toBe("prefix [REDACTED:private-key] suffix");

    // S5 (Round 2): quoted SECRET with high-entropy prefix + URI must NOT expose the prefix
    const mixedSecretUri = 'SECRET="x9K2mP7qR4vT8nL1 postgres://u:Aq7n3gxRt9Zvb5@db.internal/app"';
    const mixedRed = redactSecrets(mixedSecretUri);
    expect(mixedRed.text).not.toContain("x9K2mP7qR4vT8nL1");
    expect(mixedRed.text).not.toContain("Aq7n3gxRt9Zvb5");

    // S15 (Round 2): prefixed log lines (`config: PASSWORD = ...`, `env: TOKEN="..."`) still detected
    expect(scanSecrets("config: PASSWORD = Z2WPxY@405bKp9").detected).toBe(true);
    expect(redactSecrets("config: PASSWORD = Z2WPxY@405bKp9").text).toBe(
      "config: PASSWORD = [REDACTED:env-secret]",
    );
    expect(scanSecrets('env: TOKEN="q2B3zcT301hJ"').detected).toBe(true);
    expect(redactSecrets('env: TOKEN="q2B3zcT301hJ"').text).toBe('env: TOKEN="[REDACTED:env-secret]"');

    // S7: > MAX_DLP_SCAN_CHARS never appends unscanned suffix verbatim
    const oversized = `${"x".repeat(263_000)} sk-ant-api03-9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3mX7kN2qR8vT5wB1yF4zH6cJ0sW9a2f`;
    const overScan = scanSecrets(oversized);
    expect(overScan.detected).toBe(true);
    expect(overScan.redacted_preview).toContain("[REDACTED:oversized-unscanned]");
    expect(overScan.redacted_preview).not.toContain("sk-ant-api03-");

    // S8: O(N) on repeated unterminated PEM headers (112 KiB) and 6,800 assignments
    const repPem = "-----BEGIN PRIVATE KEY-----\n".repeat(4000);
    const tPem = performance.now();
    scanSecrets(repPem);
    expect(performance.now() - tPem).toBeLessThan(40);

    const manyEnv = "TOKEN=9aK3mP7xQ2vR8n\n".repeat(6000);
    const tEnv = performance.now();
    scanSecrets(manyEnv);
    expect(performance.now() - tEnv).toBeLessThan(150);

    // S7/S13/S14: non-ASCII deceptive joiners stripped while Arabic/emoji preserved
    const nonAsciiJoiner = sanitizeInboundText("é\u200Dé\u200Cé é\u200Dñ 中\u200C文 \n\u200D\n");
    expect(nonAsciiJoiner.text).toBe("ééé éñ 中文 \n\n");
    expect(nonAsciiJoiner.sanitized_hidden_chars).toBe(5);
    const legitEmoji = sanitizeInboundText("👨‍👩‍👧‍👦 👩‍💻");
    expect(legitEmoji.sanitized_hidden_chars).toBe(0);

    // S6/S9: 9 pending 120 KiB inbound approvals stream individually without disconnecting Watch SSE
    const bigWatch = new WatchHttpServer({ onCloseChannel: () => {} });
    cleanups.push(() => bigWatch.stop());
    const bigUrl = await bigWatch.registerChannel({
      channelId: "amber-lynx-4k9",
      status: "connected",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      guard: "strict",
    });
    const bigBody = "a".repeat(120_000);
    for (let i = 0; i < 9; i++) {
      expect(
        bigWatch.enqueueApproval("amber-lynx-4k9", {
          direction: "in",
          preview: `${i}:${bigBody}`,
          reason: "strict_approval_required",
        }),
      ).toBeTruthy();
    }
    const bigSse = await openSseStream(parseOrigin(bigUrl), parseToken(bigUrl));
    cleanups.push(async () => bigSse.close());
    const bigSnap = await bigSse.nextEvent((e) => e.type === "snapshot");
    expect(bigSnap.type).toBe("snapshot");
    for (let i = 0; i < 9; i++) {
      const ev = await bigSse.nextEvent((e) => e.type === "approval_pending", 5_000);
      expect((ev.approval as { preview: string }).preview.startsWith(`${i}:`)).toBe(true);
    }

    // S2: standalone CLI `chnl open --guard strict` (without --send) fails closed immediately
    const binPath = resolve(import.meta.dirname, "../dist/bin.js");
    let openStrictFailed = false;
    try {
      await execFileAsync(process.execPath, [binPath, "open", "--guard", "strict", "--no-copy"]);
    } catch (err) {
      openStrictFailed = true;
      const e = err as { code?: number; stdout?: string };
      expect(e.code).toBe(1);
      expect(JSON.parse(e.stdout ?? "{}").reason).toBe("strict_watch_unavailable");
    }
    expect(openStrictFailed).toBe(true);

    // S9 + S12: switching strict -> standard with an unresolved hold does NOT stall new standard messages,
    // AND custom GuardEvaluator returning block on standard inbound blocks MCP + Watch delivery.
    const relay = await createLocalMockRelay();
    cleanups.push(() => relay.close());

    const blockingEvaluator: GuardEvaluator = {
      name: "block-keyword-in-standard",
      evaluate(input) {
        if (input.direction === "inbound" && input.text.includes("FORBIDDEN_KEYWORD")) {
          return {
            action: "block",
            reason: "custom_policy_block",
            text: input.text,
            findings: [],
            evaluator: "block-keyword-in-standard",
          };
        }
        return import("../src/guard.js").then(({ defaultGuardEvaluator }) =>
          defaultGuardEvaluator.evaluate(input),
        );
      },
    };

    const rtA = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: true,
    });
    const rtB = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: true,
      guardEvaluator: blockingEvaluator,
    });
    cleanups.push(() => rtA.shutdown(), () => rtB.shutdown());

    const [cTA, sTA] = InMemoryTransport.createLinkedPair();
    const [cTB, sTB] = InMemoryTransport.createLinkedPair();
    const clientA = new Client({ name: "a", version: "1.0.0" });
    const clientB = new Client({ name: "b", version: "1.0.0" });
    await Promise.all([rtA.start(sTA), rtB.start(sTB), clientA.connect(cTA), clientB.connect(cTB)]);
    cleanups.push(() => clientA.close(), () => clientB.close());

    const openA = parseToolJson<{ channel_id: string; url: string }>(
      await clientA.callTool({ name: "channel_open", arguments: {} }),
    );
    const joinB = parseToolJson<{ watch_url: string }>(
      await clientB.callTool({ name: "channel_join", arguments: { url: openA.url, guard: "strict", initial_wait_ms: 50 } }),
    );

    // Send 1 message while B is strict -> held unresolved
    await clientA.callTool({ name: "channel_send", arguments: { channel_id: openA.channel_id, message: "Held strict msg" } });
    await new Promise((r) => setTimeout(r, 80));
    expect(rtB.getWatchHttpServer()?.getPendingApprovalCount(openA.channel_id)).toBe(1);

    // Switch B live from strict -> standard while old approval remains pending
    const sw = await fetch(`${parseOrigin(joinB.watch_url)}/guard`, {
      method: "POST",
      headers: { Authorization: `Bearer ${parseToken(joinB.watch_url)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "standard" }),
    });
    expect(sw.status).toBe(200);

    // Send a new clean message under standard -> must drain immediately without stalling on the old strict hold!
    await clientA.callTool({ name: "channel_send", arguments: { channel_id: openA.channel_id, message: "Fresh standard msg" } });
    const recvBStd = parseToolJson<{ messages: Array<{ text: string }>; pending_approvals: number }>(
      await clientB.callTool({ name: "channel_recv", arguments: { channel_id: openA.channel_id, timeout_seconds: 2 } }),
    );
    expect(recvBStd.messages.map((m) => m.text)).toEqual(["Fresh standard msg"]);
    expect(recvBStd.pending_approvals).toBe(1);

    // S12: custom evaluator returning block on standard inbound prevents delivery to MCP and Watch UI
    await clientA.callTool({
      name: "channel_send",
      arguments: { channel_id: openA.channel_id, message: "Contains FORBIDDEN_KEYWORD payload" },
    });
    const recvBBlocked = parseToolJson<{ messages: unknown[]; timed_out: boolean }>(
      await clientB.callTool({ name: "channel_recv", arguments: { channel_id: openA.channel_id, timeout_seconds: 0.4 } }),
    );
    expect(recvBBlocked.messages).toEqual([]);
    // Watch UI replay must NOT contain the blocked message
    expect(rtB.getWatchHttpServer()?.getCachedMessageCount(openA.channel_id)).toBe(1); // only "Fresh standard msg"

    // S10/S11: return_on_peer_join on connected joiner must NOT emit peer_joined
    const joinerRecv = parseToolJson<{ event?: string; timed_out: boolean }>(
      await clientB.callTool({
        name: "channel_recv",
        arguments: { channel_id: openA.channel_id, timeout_seconds: 0.1, return_on_peer_join: true },
      }),
    );
    expect(joinerRecv.event).toBeUndefined();
    expect(joinerRecv.timed_out).toBe(true);

    // S7: channel_send rejects > 128 KiB message before guard evaluation
    const tooLargeRes = await clientA.callTool({
      name: "channel_send",
      arguments: { channel_id: openA.channel_id, message: "a".repeat(131_073) },
    });
    expect(tooLargeRes.isError).toBe(true);

    // S16: exact 4 MiB payload budget (32 x 128 KiB) accepted without premature overflow,
    // and 33rd message triggers pre-ack inbound_queue_overflow (delivered: false).
    const openCap = parseToolJson<{ channel_id: string; url: string }>(
      await clientA.callTool({ name: "channel_open", arguments: {} }),
    );
    await clientB.callTool({ name: "channel_join", arguments: { url: openCap.url, initial_wait_ms: 50 } });
    const chunk128k = "x".repeat(131_072);
    for (let i = 0; i < 32; i++) {
      const s = parseToolJson<{ delivered: boolean }>(
        await clientA.callTool({ name: "channel_send", arguments: { channel_id: openCap.channel_id, message: chunk128k } }),
      );
      expect(s.delivered).toBe(true);
    }
    const overflowSend = parseToolJson<{ delivered: boolean }>(
      await clientA.callTool({ name: "channel_send", arguments: { channel_id: openCap.channel_id, message: "overflow-33" } }),
    );
    expect(overflowSend.delivered).toBe(false);
  });
});
