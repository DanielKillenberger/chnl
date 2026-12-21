import { generateChannelId, generateLegacyChannelId } from "@agentchannel/protocol/url";
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock("../src/ui/favicon.svg", () => ({ default: "<svg></svg>" }));
vi.mock("../src/ui/og.png", () => ({ default: new ArrayBuffer(8) }));

import { ChannelRoom } from "../src/channel-room.js";
import worker, { type Env } from "../src/index.js";
import {
  buildSanitizedWsHeaders,
  classifyHttpClientKind,
  classifyWsClientKind,
  INTERNAL_HEADER_CLIENT_KIND,
  INTERNAL_HEADER_COLO,
  INTERNAL_HEADER_COUNTRY,
  sanitizeColo,
  sanitizeCountry,
  sanitizeRefererHost,
} from "../src/telemetry.js";
import { SECRET_LIB_PATH } from "../src/ui/pages.js";
import { SEO_PAGE_PATHS } from "../src/ui/seo-pages.js";
import { SEO_STYLE_PATH } from "../src/ui/invite-client.bundle.js";

class MockSocket {
  attachment: unknown = null;
  sent: unknown[] = [];
  closed: { code?: number; reason?: string } | null = null;
  accepted = false;
  failSend = false;

  accept() {
    this.accepted = true;
  }
  serializeAttachment(v: unknown) {
    this.attachment = v;
  }
  deserializeAttachment() {
    return this.attachment;
  }
  send(data: unknown) {
    if (this.failSend) {
      throw new Error("mock send failed");
    }
    this.sent.push(data instanceof Uint8Array ? new Uint8Array(data) : data);
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
}

function makeMockState() {
  const store = new Map<string, unknown>();
  const sockets = new Map<string, MockSocket[]>();

  const ctx = {
    storage: {
      async get(key: string) {
        return store.get(key);
      },
      async put(key: string, value: unknown) {
        store.set(key, structuredClone(value));
      },
      async delete(keyOrKeys: string | string[]) {
        for (const k of Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys]) {
          store.delete(k);
        }
      },
      async setAlarm() {},
      async deleteAlarm() {},
    },
    acceptWebSocket(ws: MockSocket, tags: string[] = []) {
      ws.accepted = true;
      for (const tag of tags) {
        const list = sockets.get(tag) ?? [];
        list.push(ws);
        sockets.set(tag, list);
      }
      const all = sockets.get("*") ?? [];
      all.push(ws);
      sockets.set("*", all);
    },
    getWebSockets(tag?: string) {
      return sockets.get(tag ?? "*") ?? [];
    },
  };

  return { ctx: ctx as unknown as DurableObjectState, sockets, store };
}

function makeAnalyticsSpy() {
  const points: AnalyticsEngineDataPoint[] = [];
  const dataset: AnalyticsEngineDataset = {
    writeDataPoint(event?: AnalyticsEngineDataPoint) {
      if (event) {
        points.push(structuredClone(event));
      }
    },
  };
  return { dataset, points };
}

function makeRequest(
  url: string,
  init: RequestInit & { cf?: Record<string, unknown> } = {},
): Request {
  const { cf, ...reqInit } = init;
  const req = new Request(url, reqInit);
  if (cf !== undefined) {
    Object.defineProperty(req, "cf", { value: cf, configurable: true });
  }
  return req;
}

function makeMockEnv(options: {
  analytics?: AnalyticsEngineDataset;
  rooms?: Map<string, ChannelRoom>;
  stores?: Map<string, Map<string, unknown>>;
  onStubFetch?: (channelId: string, request: Request) => void;
  defaultDomain?: string;
} = {}): Env {
  const rooms = options.rooms ?? new Map<string, ChannelRoom>();
  const stores = options.stores ?? new Map<string, Map<string, unknown>>();
  const ns = {
    idFromName(name: string) {
      return name as unknown as DurableObjectId;
    },
    get(id: DurableObjectId) {
      const channelId = String(id);
      return {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const req = input instanceof Request ? input : new Request(input, init);
          options.onStubFetch?.(channelId, req);
          let room = rooms.get(channelId);
          if (!room) {
            const { ctx, store } = makeMockState();
            room = new ChannelRoom(ctx, { ANALYTICS: options.analytics });
            rooms.set(channelId, room);
            stores.set(channelId, store);
          }
          return room.fetch(req);
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;

  return {
    CHANNEL_ROOM: ns,
    ANALYTICS: options.analytics,
    DEFAULT_DOMAIN: options.defaultDomain ?? "chnl.dev",
    RATE_LIMIT_PER_MIN: "1000",
  };
}

async function withMockWebSocketGlobals<T>(
  fn: (createdPairs: Array<[MockSocket, MockSocket]>) => Promise<T>,
): Promise<T> {
  const createdPairs: Array<[MockSocket, MockSocket]> = [];
  const origWsp = (globalThis as Record<string, unknown>).WebSocketPair;
  const origResponse = globalThis.Response;

  (globalThis as Record<string, unknown>).WebSocketPair = class {
    0: MockSocket;
    1: MockSocket;
    constructor() {
      const a = new MockSocket();
      const b = new MockSocket();
      this[0] = a;
      this[1] = b;
      createdPairs.push([a, b]);
    }
  };
  (globalThis as Record<string, unknown>).Response = class MockResponse extends origResponse {
    webSocket?: unknown;
    constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
      super(body, init?.status === 101 ? { ...init, status: 200 } : init);
      this.webSocket = init?.webSocket;
    }
  };

  try {
    return await fn(createdPairs);
  } finally {
    (globalThis as Record<string, unknown>).WebSocketPair = origWsp;
    globalThis.Response = origResponse;
  }
}

describe("telemetry classification & sanitization unit tests", () => {
  it("classifies HTTP client_kind accurately across all categories", () => {
    const browserHeaders = {
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    };

    expect(
      classifyHttpClientKind(makeRequest("https://chnl.dev/", { headers: browserHeaders }), null),
    ).toBe("browser_nav");

    expect(
      classifyHttpClientKind(
        makeRequest("https://chnl.dev/", { headers: browserHeaders }),
        "text/markdown",
      ),
    ).toBe("agent_text");

    expect(
      classifyHttpClientKind(
        makeRequest("https://chnl.dev/", { headers: { "user-agent": "curl/8.5" } }),
        "text/plain",
      ),
    ).toBe("agent_text");

    expect(
      classifyHttpClientKind(
        makeRequest("https://chnl.dev/", {
          headers: browserHeaders,
          cf: { botManagement: { verifiedBot: true } },
        }),
        null,
      ),
    ).toBe("verified_bot");

    expect(
      classifyHttpClientKind(
        makeRequest("https://chnl.dev/", {
          headers: { "user-agent": "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)" },
        }),
        null,
      ),
    ).toBe("verified_bot");

    expect(
      classifyHttpClientKind(
        makeRequest("https://chnl.dev/", {
          headers: { "user-agent": "ClaudeBot/1.0" },
        }),
        null,
      ),
    ).toBe("verified_bot");

    for (const ua of ["Claude-SearchBot/1.0", "Claude-User/1.0", "OAI-SearchBot/1.0", "ChatGPT-User/1.0"]) {
      expect(
        classifyHttpClientKind(
          makeRequest("https://chnl.dev/", {
            headers: {
              "user-agent": ua,
              "sec-fetch-mode": "navigate",
              "sec-fetch-dest": "document",
            },
          }),
          null,
        ),
      ).toBe("verified_bot");
    }

    expect(
      classifyHttpClientKind(
        makeRequest("https://chnl.dev/", {
          headers: {
            "user-agent": "SiteAuditBot/0.97",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        }),
        null,
      ),
    ).toBe("bot_or_script");

    expect(
      classifyHttpClientKind(
        makeRequest("https://chnl.dev/", {
          headers: {
            "user-agent": "Mozilla/5.0 HeadlessChrome/131.0.0.0",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        }),
        null,
      ),
    ).toBe("bot_or_script");

    expect(
      classifyHttpClientKind(
        makeRequest("https://chnl.dev/", {
          headers: {
            "user-agent": browserHeaders["user-agent"],
            "sec-fetch-mode": "cors",
            "sec-fetch-dest": "empty",
          },
        }),
        null,
      ),
    ).toBe("bot_or_script");

    for (const ua of ["node", "Node.js/22.11.0", "undici", "chnl-dev/1.1.1", "chnl/1.0"]) {
      expect(
        classifyHttpClientKind(
          makeRequest("https://chnl.dev/api/channels", {
            method: "POST",
            headers: { "user-agent": ua },
          }),
          null,
        ),
      ).toBe("cli_node");
    }

    expect(
      classifyHttpClientKind(
        makeRequest("https://chnl.dev/", { headers: { "user-agent": "curl/8.6.0" } }),
        null,
      ),
    ).toBe("bot_or_script");
  });

  it("classifies WS client_kind accurately", () => {
    expect(
      classifyWsClientKind(
        makeRequest("https://chnl.dev/ws/abc", {
          headers: {
            origin: "https://chnl.dev",
            "sec-fetch-mode": "websocket",
            "user-agent": "Mozilla/5.0 Safari/605.1.15",
          },
        }),
      ),
    ).toBe("ws_browser");

    expect(
      classifyWsClientKind(
        makeRequest("https://chnl.dev/ws/abc", {
          headers: {
            origin: "https://chnl.dev",
            "user-agent": "chnl-dev/1.1.1",
          },
        }),
      ),
    ).toBe("ws_client");

    expect(
      classifyWsClientKind(
        makeRequest("https://chnl.dev/ws/abc", {
          headers: { "user-agent": "node" },
        }),
      ),
    ).toBe("ws_client");

    expect(classifyWsClientKind(makeRequest("https://chnl.dev/ws/abc"))).toBe("ws_client");
  });

  it("sanitizes Referer hostnames strictly", () => {
    expect(
      sanitizeRefererHost("https://user:pass@News.YCombinator.COM:443/item?id=12345#top"),
    ).toBe("news.ycombinator.com");
    expect(sanitizeRefererHost("https://x.com/daniel/status/123")).toBe("x.com");
    expect(sanitizeRefererHost("https://chnl.dev/how-it-works")).toBe("");
    expect(sanitizeRefererHost("https://CHNL.DEV./security")).toBe("");
    expect(sanitizeRefererHost("https://www.chnl.dev/")).toBe("");
    expect(sanitizeRefererHost("https://custom.relay.example/x", ["custom.relay.example"])).toBe(
      "",
    );
    expect(sanitizeRefererHost(null)).toBe("");
    expect(sanitizeRefererHost("not a url")).toBe("");
    expect(sanitizeRefererHost("javascript:alert(1)")).toBe("");
    expect(sanitizeRefererHost("file:///etc/passwd")).toBe("");
    expect(sanitizeRefererHost("http://localhost:3000/test")).toBe("");
    expect(sanitizeRefererHost("http://intranet/secret")).toBe("");
    expect(sanitizeRefererHost("http://203.0.113.10/path")).toBe("");
    expect(sanitizeRefererHost("https://[2001:db8::1]/path")).toBe("");
    expect(sanitizeRefererHost(`https://${"a".repeat(125)}.com/x`)).toBe("");
    // Reject private/local/dev/identifying suffixes and embedded IPv4 labels
    for (const privateRef of [
      "http://daniels-macbook-pro.local:3000/",
      "https://laptop.tail1234.ts.net/app",
      "https://alice-chnl-x7q9.app.github.dev/",
      "https://wiki.internal/secret",
      "http://router.lan/admin",
      "http://nas.home.arpa/",
      "http://10.0.0.5.nip.io/app",
      "https://10-0-0-5.sslip.io/app",
      "https://foo.192.168.1.2.example.com/",
      "http://hiddenservice.onion/",
    ]) {
      expect(sanitizeRefererHost(privateRef)).toBe("");
    }
  });

  it("sanitizes country and colo codes strictly", () => {
    expect(sanitizeCountry("ch")).toBe("CH");
    expect(sanitizeCountry(" US ")).toBe("US");
    expect(sanitizeCountry("T1")).toBe("XX");
    expect(sanitizeCountry("USA")).toBe("XX");
    expect(sanitizeCountry("")).toBe("XX");
    expect(sanitizeCountry(null)).toBe("XX");

    expect(sanitizeColo("zrh")).toBe("ZRH");
    expect(sanitizeColo(" fra ")).toBe("FRA");
    expect(sanitizeColo("ZRH1")).toBe("UNK");
    expect(sanitizeColo("ZH")).toBe("UNK");
    expect(sanitizeColo(undefined)).toBe("UNK");
  });
});

describe("Worker HTTP telemetry emission", () => {
  it("emits page_view for GET on /, /s, /llms.txt, /llms-full.txt, and all SEO_PAGE_PATHS only", async () => {
    const { dataset, points } = makeAnalyticsSpy();
    const env = makeMockEnv({ analytics: dataset });

    const publicPaths = ["/", "/s", "/llms.txt", "/llms-full.txt", ...SEO_PAGE_PATHS];
    for (const path of publicPaths) {
      const res = await worker.fetch(
        makeRequest(`https://chnl.dev${path}`, {
          headers: {
            "user-agent": "Mozilla/5.0 Chrome/131.0.0.0",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
            referer: "https://News.YCombinator.com/item?id=42",
          },
          cf: { country: "CH", colo: "ZRH" },
        }),
        env,
      );
      expect(res.status).toBe(200);
    }

    expect(points).toHaveLength(publicPaths.length);
    for (let i = 0; i < publicPaths.length; i++) {
      const path = publicPaths[i]!;
      const expectedDetail = path === "/llms.txt" || path === "/llms-full.txt" ? "text" : "html";
      expect(points[i]).toEqual({
        indexes: ["page_view"],
        blobs: [
          "page_view",
          path,
          "browser_nav",
          "news.ycombinator.com",
          "CH",
          "ZRH",
          expectedDetail,
        ],
        doubles: [1, 0],
      });
    }

    // Negotiated markdown & plain text on / and /s
    points.length = 0;
    const homeMd = await worker.fetch(
      makeRequest("https://chnl.dev/", {
        headers: { accept: "text/markdown", referer: "https://github.com/DanielKillenberger/chnl" },
        cf: { country: "DE", colo: "FRA" },
      }),
      env,
    );
    expect(homeMd.status).toBe(200);
    expect(points[0]).toEqual({
      indexes: ["page_view"],
      blobs: ["page_view", "/", "agent_text", "github.com", "DE", "FRA", "markdown"],
      doubles: [1, 0],
    });

    const secretTxt = await worker.fetch(
      makeRequest("https://chnl.dev/s", {
        headers: { accept: "text/plain" },
        cf: { country: "US", colo: "SJC" },
      }),
      env,
    );
    expect(secretTxt.status).toBe(200);
    expect(points[1]).toEqual({
      indexes: ["page_view"],
      blobs: ["page_view", "/s", "agent_text", "", "US", "SJC", "text"],
      doubles: [1, 0],
    });
  });

  it("emits zero events for HEAD, static assets, robots/sitemap, status polls, 404s, and 405s", async () => {
    const { dataset, points } = makeAnalyticsSpy();
    const env = makeMockEnv({ analytics: dataset });
    const channelId = generateChannelId();
    const legacyId = generateLegacyChannelId();

    const headPaths = [
      "/",
      "/s",
      `/s/${legacyId}`,
      `/${channelId}`,
      "/llms.txt",
      "/llms-full.txt",
      "/security",
    ];
    for (const path of headPaths) {
      const res = await worker.fetch(makeRequest(`https://chnl.dev${path}`, { method: "HEAD" }), env);
      expect(res.status).toBe(200);
    }

    const silentGetPaths = [
      "/favicon.ico",
      "/favicon.svg",
      "/og.png",
      SEO_STYLE_PATH,
      SECRET_LIB_PATH,
      "/robots.txt",
      "/sitemap.xml",
      `/api/channels/${channelId}`,
      "/not-a-real-route-xyz",
    ];
    for (const path of silentGetPaths) {
      await worker.fetch(makeRequest(`https://chnl.dev${path}`), env);
    }

    const delRes = await worker.fetch(makeRequest("https://chnl.dev/", { method: "DELETE" }), env);
    expect(delRes.status).toBe(405);

    expect(points).toHaveLength(0);
  });

  it("emits invite_view and secret_view with fixed route buckets and empty referer_host", async () => {
    const { dataset, points } = makeAnalyticsSpy();
    const env = makeMockEnv({ analytics: dataset });
    const channelId = generateChannelId();
    const legacyId = generateLegacyChannelId();

    const inviteRes = await worker.fetch(
      makeRequest(`https://chnl.dev/${channelId}`, {
        headers: {
          "user-agent": "Mozilla/5.0 Chrome/131.0.0.0",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          referer: "https://slack.com/archives/C12345",
        },
        cf: { country: "CH", colo: "ZRH" },
      }),
      env,
    );
    expect(inviteRes.status).toBe(200);
    expect(inviteRes.headers.get("referrer-policy")).toBe("no-referrer");

    const inviteTextRes = await worker.fetch(
      makeRequest(`https://chnl.dev/${channelId}`, {
        headers: {
          accept: "text/markdown",
          referer: "https://evil.example/leak",
        },
        cf: { country: "GB", colo: "LHR" },
      }),
      env,
    );
    expect(inviteTextRes.status).toBe(200);

    const secretRes = await worker.fetch(
      makeRequest(`https://chnl.dev/s/${legacyId}`, {
        headers: {
          "user-agent": "Mozilla/5.0 Chrome/131.0.0.0",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          referer: "https://mail.google.com/secret-thread",
        },
        cf: { country: "US", colo: "IAD" },
      }),
      env,
    );
    expect(secretRes.status).toBe(200);
    expect(secretRes.headers.get("referrer-policy")).toBe("no-referrer");

    expect(points).toEqual([
      {
        indexes: ["invite_view"],
        blobs: ["invite_view", "/<invite>", "browser_nav", "", "CH", "ZRH", "html"],
        doubles: [1, 0],
      },
      {
        indexes: ["invite_view"],
        blobs: ["invite_view", "/<invite>", "agent_text", "", "GB", "LHR", "markdown"],
        doubles: [1, 0],
      },
      {
        indexes: ["secret_view"],
        blobs: ["secret_view", "/s/<secret>", "browser_nav", "", "US", "IAD", "html"],
        doubles: [1, 0],
      },
    ]);
  });

  it("emits channel_create on 201 only with 1to1, legacy_secret, and room details", async () => {
    const { dataset, points } = makeAnalyticsSpy();
    const env = makeMockEnv({ analytics: dataset });

    const r1 = await worker.fetch(
      makeRequest("https://chnl.dev/api/channels", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "chnl-dev/1.1.1",
          referer: "https://private.example/secret",
        },
        body: JSON.stringify({ id_format: "friendly" }),
        cf: { country: "CH", colo: "ZRH" },
      }),
      env,
    );
    expect(r1.status).toBe(201);

    const r2 = await worker.fetch(
      makeRequest("https://chnl.dev/api/channels", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Mozilla/5.0 Chrome/131.0.0.0",
          "sec-fetch-mode": "cors",
          "sec-fetch-dest": "empty",
        },
        body: JSON.stringify({ id_format: "legacy", max_peers: 2 }),
        cf: { country: "DE", colo: "FRA" },
      }),
      env,
    );
    expect(r2.status).toBe(201);

    const r3 = await worker.fetch(
      makeRequest("https://chnl.dev/api/channels", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "node",
        },
        body: JSON.stringify({ id_format: "friendly", max_peers: 5 }),
        cf: { country: "US", colo: "EWR" },
      }),
      env,
    );
    expect(r3.status).toBe(201);

    // Invalid body -> 400 -> must emit nothing
    const bad = await worker.fetch(
      makeRequest("https://chnl.dev/api/channels", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad json",
      }),
      env,
    );
    expect(bad.status).toBe(400);

    expect(points).toEqual([
      {
        indexes: ["channel_create"],
        blobs: ["channel_create", "/api/channels", "cli_node", "", "CH", "ZRH", "1to1"],
        doubles: [1, 2],
      },
      {
        indexes: ["channel_create"],
        blobs: ["channel_create", "/api/channels", "bot_or_script", "", "DE", "FRA", "legacy_secret"],
        doubles: [1, 2],
      },
      {
        indexes: ["channel_create"],
        blobs: ["channel_create", "/api/channels", "cli_node", "", "US", "EWR", "room"],
        doubles: [1, 5],
      },
    ]);
  });

  it("is strictly fail-open when ANALYTICS is missing or throws", async () => {
    const throwingAnalytics: AnalyticsEngineDataset = {
      writeDataPoint() {
        throw new Error("analytics engine unavailable");
      },
    };

    for (const analytics of [undefined, throwingAnalytics]) {
      const env = makeMockEnv({ analytics });
      const homeRes = await worker.fetch(makeRequest("https://chnl.dev/"), env);
      expect(homeRes.status).toBe(200);

      const createRes = await worker.fetch(
        makeRequest("https://chnl.dev/api/channels", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id_format: "friendly" }),
        }),
        env,
      );
      expect(createRes.status).toBe(201);
    }
  });
});

describe("ChannelRoom ws_attach telemetry transitions", () => {
  it("emits 1to1_peer1 -> 1to1_peer2 and nothing on full/closed/not-found/426/failed attaches", async () => {
    await withMockWebSocketGlobals(async (createdPairs) => {
      const { dataset, points } = makeAnalyticsSpy();
      const { ctx } = makeMockState();
      const room = new ChannelRoom(ctx, { ANALYTICS: dataset });

      // Non-upgrade (426) emits nothing
      const nonWs = await room.fetch(new Request("https://channel/ws"));
      expect(nonWs.status).toBe(426);
      expect(points).toHaveLength(0);

      // Uninitialized (4004) emits nothing
      await room.fetch(new Request("https://channel/ws", { headers: { upgrade: "websocket" } }));
      expect(createdPairs[0]![1].closed?.code).toBe(4004);
      expect(points).toHaveLength(0);

      // Init 1:1 channel
      const initRes = await room.fetch(
        new Request("https://channel/init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ttl_seconds: 300 }),
        }),
      );
      expect(initRes.status).toBe(201);

      // Peer 1 attaches (ws_browser)
      await room.fetch(
        new Request("https://channel/ws", {
          headers: {
            upgrade: "websocket",
            [INTERNAL_HEADER_COUNTRY]: "CH",
            [INTERNAL_HEADER_COLO]: "ZRH",
            [INTERNAL_HEADER_CLIENT_KIND]: "ws_browser",
          },
        }),
      );
      // Peer 2 attaches (ws_client)
      await room.fetch(
        new Request("https://channel/ws", {
          headers: {
            upgrade: "websocket",
            [INTERNAL_HEADER_COUNTRY]: "DE",
            [INTERNAL_HEADER_COLO]: "FRA",
            [INTERNAL_HEADER_CLIENT_KIND]: "ws_client",
          },
        }),
      );
      // Peer 3 rejected (4009 channel_full) -> emits nothing
      await room.fetch(
        new Request("https://channel/ws", {
          headers: {
            upgrade: "websocket",
            [INTERNAL_HEADER_COUNTRY]: "US",
            [INTERNAL_HEADER_COLO]: "IAD",
            [INTERNAL_HEADER_CLIENT_KIND]: "ws_client",
          },
        }),
      );
      expect(createdPairs[3]![1].closed?.code).toBe(4009);

      // Close channel via alarm -> subsequent attach gets 4010 and emits nothing
      await room.alarm();
      await room.fetch(
        new Request("https://channel/ws", {
          headers: { upgrade: "websocket" },
        }),
      );
      expect(createdPairs[4]![1].closed?.code).toBe(4010);

      expect(points).toEqual([
        {
          indexes: ["ws_attach"],
          blobs: ["ws_attach", "/ws", "ws_browser", "", "CH", "ZRH", "1to1_peer1"],
          doubles: [1, 1],
        },
        {
          indexes: ["ws_attach"],
          blobs: ["ws_attach", "/ws", "ws_client", "", "DE", "FRA", "1to1_peer2"],
          doubles: [1, 2],
        },
      ]);
    });
  });

  it("emits room_peer1 -> room_peer2 -> room_peer3plus and nothing when full", async () => {
    await withMockWebSocketGlobals(async (createdPairs) => {
      const { dataset, points } = makeAnalyticsSpy();
      const { ctx } = makeMockState();
      const room = new ChannelRoom(ctx, { ANALYTICS: dataset });

      const initRes = await room.fetch(
        new Request("https://channel/init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ttl_seconds: 300, max_peers: 4 }),
        }),
      );
      expect(initRes.status).toBe(201);

      for (let i = 0; i < 4; i++) {
        await room.fetch(
          new Request("https://channel/ws", {
            headers: {
              upgrade: "websocket",
              [INTERNAL_HEADER_COUNTRY]: "CH",
              [INTERNAL_HEADER_COLO]: "ZRH",
              [INTERNAL_HEADER_CLIENT_KIND]: "ws_client",
            },
          }),
        );
      }

      // 5th peer exceeds max_peers=4 -> 4009, emits nothing
      await room.fetch(
        new Request("https://channel/ws", {
          headers: { upgrade: "websocket" },
        }),
      );
      expect(createdPairs[4]![1].closed?.code).toBe(4009);

      expect(points).toEqual([
        {
          indexes: ["ws_attach"],
          blobs: ["ws_attach", "/ws", "ws_client", "", "CH", "ZRH", "room_peer1"],
          doubles: [1, 1],
        },
        {
          indexes: ["ws_attach"],
          blobs: ["ws_attach", "/ws", "ws_client", "", "CH", "ZRH", "room_peer2"],
          doubles: [1, 2],
        },
        {
          indexes: ["ws_attach"],
          blobs: ["ws_attach", "/ws", "ws_client", "", "CH", "ZRH", "room_peer3plus"],
          doubles: [1, 3],
        },
        {
          indexes: ["ws_attach"],
          blobs: ["ws_attach", "/ws", "ws_client", "", "CH", "ZRH", "room_peer3plus"],
          doubles: [1, 4],
        },
      ]);
    });
  });

  it("does not emit ws_attach when initial notify, buffered-hello forward, or room welcome send fails", async () => {
    await withMockWebSocketGlobals(async (createdPairs) => {
      const { dataset, points } = makeAnalyticsSpy();

      // 1. 1:1 notify_failed on Slot 1 attach
      const { ctx: ctx1 } = makeMockState();
      const room1 = new ChannelRoom(ctx1, { ANALYTICS: dataset });
      await room1.fetch(
        new Request("https://channel/init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ttl_seconds: 300 }),
        }),
      );
      await room1.fetch(new Request("https://channel/ws", { headers: { upgrade: "websocket" } }));
      expect(points).toHaveLength(1);
      createdPairs[0]![1].failSend = true;
      await room1.fetch(new Request("https://channel/ws", { headers: { upgrade: "websocket" } }));
      expect(points).toHaveLength(1);
      expect(createdPairs[1]![1].closed?.code).toBe(1011);

      // 2. 1:1 forward_failed when Slot 0 buffered ClientHello and Slot 1 send throws
      const { ctx: ctx2 } = makeMockState();
      const room2 = new ChannelRoom(ctx2, { ANALYTICS: dataset });
      await room2.fetch(
        new Request("https://channel/init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ttl_seconds: 300 }),
        }),
      );
      await room2.fetch(new Request("https://channel/ws", { headers: { upgrade: "websocket" } }));
      expect(points).toHaveLength(2);
      const slot0Server2 = createdPairs[2]![1];
      await room2.webSocketMessage(
        slot0Server2 as unknown as WebSocket,
        new Uint8Array([0x01, 0x02, 0x03]).buffer,
      );
      // Force the next WebSocketPair server socket (Slot 1) to throw on send
      const origWsp = (globalThis as Record<string, unknown>).WebSocketPair as new () => {
        0: MockSocket;
        1: MockSocket;
      };
      (globalThis as Record<string, unknown>).WebSocketPair = class extends origWsp {
        constructor() {
          super();
          this[1].failSend = true;
        }
      };
      try {
        await room2.fetch(new Request("https://channel/ws", { headers: { upgrade: "websocket" } }));
        expect(points).toHaveLength(2);
        expect(createdPairs[3]![1].closed?.code).toBe(1011);

        // 3. Room welcome_failed when server.send(welcomeFrame) throws
        const { ctx: ctx3 } = makeMockState();
        const room3 = new ChannelRoom(ctx3, { ANALYTICS: dataset });
        await room3.fetch(
          new Request("https://channel/init", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ttl_seconds: 300, max_peers: 4 }),
          }),
        );
        await room3.fetch(new Request("https://channel/ws", { headers: { upgrade: "websocket" } }));
        expect(points).toHaveLength(2);
        expect(createdPairs[4]![1].closed).toEqual({ code: 1000, reason: "room_empty" });
        const room3Status = (await (
          await room3.fetch(new Request("https://channel/status"))
        ).json()) as { status: string };
        expect(room3Status.status).toBe("closed");
      } finally {
        (globalThis as Record<string, unknown>).WebSocketPair = origWsp;
      }
    });
  });

  it("stays fail-open if ANALYTICS throws inside ChannelRoom", async () => {
    await withMockWebSocketGlobals(async (createdPairs) => {
      const { ctx } = makeMockState();
      const room = new ChannelRoom(ctx, {
        ANALYTICS: {
          writeDataPoint() {
            throw new Error("do analytics throw");
          },
        },
      });
      await room.fetch(
        new Request("https://channel/init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ttl_seconds: 300 }),
        }),
      );
      const res = (await room.fetch(
        new Request("https://channel/ws", { headers: { upgrade: "websocket" } }),
      )) as Response & { webSocket?: unknown };
      expect(res.status).toBe(200);
      expect(res.webSocket).toBe(createdPairs[0]![0]);
      expect(createdPairs[0]![1].accepted).toBe(true);
      expect(createdPairs[0]![1].closed).toBeNull();
    });
  });
});

describe("Adversarial canary privacy-regression suite", () => {
  it("leaks zero canary bytes across every HTTP route, WS header spoof, Referer, sealed_meta, query string, and WS frame", async () => {
    await withMockWebSocketGlobals(async (createdPairs) => {
      const { dataset, points } = makeAnalyticsSpy();
      const rooms = new Map<string, ChannelRoom>();
      const stores = new Map<string, Map<string, unknown>>();
      const forwardedWsHeaders: Headers[] = [];

      const env = makeMockEnv({
        analytics: dataset,
        rooms,
        stores,
        onStubFetch(_channelId, req) {
          if (new URL(req.url).pathname === "/ws") {
            forwardedWsHeaders.push(new Headers(req.headers));
          }
        },
      });

      const canaries = {
        channelId: generateChannelId(),
        legacyId: generateLegacyChannelId(),
        sealedMeta: "CanarySealedMetaSecretPayload9876543210",
        query: "CanaryQuerySecret777",
        refInvite: "canary-invite-ref.example",
        refSecret: "canary-secret-ref.example",
        refCreate: "canary-create-ref.example",
        refWs: "canary-ws-ref.example",
        refPath: "CanaryPrivatePathSegment",
        spoofCountry: "C1",
        spoofColo: "CNY9",
        spoofKind: "CanaryClientKind",
        spoofExtra: "CanaryExtraHeaderValue",
        ip: "198.51.100.42",
        ua: "CanaryUserAgentSecret",
        wsFrame: "CanaryBinaryFrameSecretPayload",
      };

      // 1. Public page with query canary + referer path/query canary + IP + UA canary
      await worker.fetch(
        makeRequest(`https://chnl.dev/?token=${canaries.query}`, {
          headers: {
            "user-agent": `Mozilla/5.0 ${canaries.ua}`,
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
            "cf-connecting-ip": canaries.ip,
            referer: `https://external-site.example/${canaries.refPath}?secret=${canaries.query}#frag`,
          },
          cf: { country: "CH", colo: "ZRH" },
        }),
        env,
      );

      // 2. Invite view with channelId + query + Referer canary
      await worker.fetch(
        makeRequest(`https://chnl.dev/${canaries.channelId}?q=${canaries.query}`, {
          headers: {
            "user-agent": `Mozilla/5.0 ${canaries.ua}`,
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
            "cf-connecting-ip": canaries.ip,
            referer: `https://${canaries.refInvite}/room/${canaries.channelId}`,
          },
          cf: { country: "US", colo: "SJC" },
        }),
        env,
      );

      // 3. Secret view with legacyId + query + Referer canary
      await worker.fetch(
        makeRequest(`https://chnl.dev/s/${canaries.legacyId}?q=${canaries.query}`, {
          headers: {
            "user-agent": `Mozilla/5.0 ${canaries.ua}`,
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
            "cf-connecting-ip": canaries.ip,
            referer: `https://${canaries.refSecret}/dm/${canaries.legacyId}`,
          },
          cf: { country: "GB", colo: "LHR" },
        }),
        env,
      );

      // 4. Channel create with sealed_meta + query + Referer + IP canary
      const createRes = await worker.fetch(
        makeRequest(`https://chnl.dev/api/channels?q=${canaries.query}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": `chnl-dev/1.1.1 ${canaries.ua}`,
            "cf-connecting-ip": canaries.ip,
            referer: `https://${canaries.refCreate}/app`,
          },
          body: JSON.stringify({
            id_format: "friendly",
            sealed_meta: canaries.sealedMeta,
            max_peers: 2,
          }),
          cf: { country: "DE", colo: "FRA" },
        }),
        env,
      );
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { channel_id: string };

      // 5. WebSocket attach through worker.fetch with spoofed x-chnl-* headers, Referer, query, IP
      await worker.fetch(
        makeRequest(`https://chnl.dev/ws/${created.channel_id}?q=${canaries.query}`, {
          headers: {
            upgrade: "websocket",
            "user-agent": `chnl-dev/1.1.1 ${canaries.ua}`,
            "cf-connecting-ip": canaries.ip,
            referer: `https://${canaries.refWs}/secret`,
            "x-chnl-country": canaries.spoofCountry,
            "x-chnl-colo": canaries.spoofColo,
            "x-chnl-client-kind": canaries.spoofKind,
            "x-chnl-evil": canaries.spoofExtra,
          },
          cf: { country: "FR", colo: "CDG" },
        }),
        env,
      );

      // Verify index.ts stripped all client x-chnl-* and referer before forwarding to DO
      expect(forwardedWsHeaders).toHaveLength(1);
      const fwd = forwardedWsHeaders[0]!;
      expect(fwd.get("x-chnl-evil")).toBeNull();
      expect(fwd.get("referer")).toBeNull();
      expect(fwd.get(INTERNAL_HEADER_COUNTRY)).toBe("FR");
      expect(fwd.get(INTERNAL_HEADER_COLO)).toBe("CDG");
      expect(fwd.get(INTERNAL_HEADER_CLIENT_KIND)).toBe("ws_client");

      // Attach second peer and relay a WS binary frame containing a canary
      await worker.fetch(
        makeRequest(`https://chnl.dev/ws/${created.channel_id}`, {
          headers: {
            upgrade: "websocket",
            origin: "https://chnl.dev",
            "sec-fetch-mode": "websocket",
            "user-agent": `Mozilla/5.0 ${canaries.ua}`,
          },
          cf: { country: "CH", colo: "ZRH" },
        }),
        env,
      );
      const room = rooms.get(created.channel_id)!;
      const frameBytes = new TextEncoder().encode(canaries.wsFrame);
      await room.webSocketMessage(createdPairs[0]![1] as unknown as WebSocket, frameBytes.buffer);

      // 6. Direct ChannelRoom call with malformed/spoofed x-chnl-* headers -> DO re-validates independently
      const { ctx: directCtx } = makeMockState();
      const directRoom = new ChannelRoom(directCtx, { ANALYTICS: dataset });
      await directRoom.fetch(
        new Request("https://channel/init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ttl_seconds: 300 }),
        }),
      );
      await directRoom.fetch(
        new Request("https://channel/ws", {
          headers: {
            upgrade: "websocket",
            [INTERNAL_HEADER_COUNTRY]: canaries.spoofCountry,
            [INTERNAL_HEADER_COLO]: canaries.spoofColo,
            [INTERNAL_HEADER_CLIENT_KIND]: canaries.spoofKind,
          },
        }),
      );

      // Last datapoint must have defaulted all spoofed fields safely
      const directPoint = points[points.length - 1]!;
      expect(directPoint).toEqual({
        indexes: ["ws_attach"],
        blobs: ["ws_attach", "/ws", "ws_client", "", "XX", "UNK", "1to1_peer1"],
        doubles: [1, 1],
      });

      // Global canary sweep across EVERY emitted datapoint AND DO storage
      expect(points.length).toBeGreaterThanOrEqual(7);
      const serialized = JSON.stringify(points);
      const serializedLower = serialized.toLowerCase();
      const serializedStores = JSON.stringify(
        [...stores.values()].map((m) => Object.fromEntries(m.entries())),
      );

      const forbiddenTokens = [
        ...Object.values(canaries),
        created.channel_id,
      ];
      for (const token of forbiddenTokens) {
        expect(serialized).not.toContain(token);
        expect(serializedLower).not.toContain(token.toLowerCase());
        expect(serializedStores).not.toContain(token);
      }

      // Also assert buildSanitizedWsHeaders drops mixed-case and repeated X-Chnl-* headers
      const repeatedHeaders = new Headers();
      repeatedHeaders.append("X-Chnl-Country", "ZZ");
      repeatedHeaders.append("x-chnl-country", "YY");
      repeatedHeaders.append("X-Chnl-Foo", "bad");
      repeatedHeaders.append("Referer", "https://leak.example/x");
      const mixed = buildSanitizedWsHeaders(
        makeRequest("https://chnl.dev/ws/test", {
          headers: repeatedHeaders,
          cf: { country: "JP", colo: "NRT" },
        }),
      );
      expect(mixed.get("x-chnl-foo")).toBeNull();
      expect(mixed.get("referer")).toBeNull();
      expect(mixed.get(INTERNAL_HEADER_COUNTRY)).toBe("JP");
      expect(mixed.get(INTERNAL_HEADER_COLO)).toBe("NRT");
    });
  });
});

describe("scripts/metrics.mjs parsing and aggregation", () => {
  it("parses CLI flags and validates --days bounds", async () => {
    const metrics = await import("../../../scripts/metrics.mjs");
    expect(metrics.parseArgs([])).toEqual({ days: 7, json: false, help: false });
    expect(metrics.parseArgs(["--days", "30", "--json"])).toEqual({
      days: 30,
      json: true,
      help: false,
    });
    expect(metrics.parseArgs(["--days=14"])).toEqual({ days: 14, json: false, help: false });
    expect(() => metrics.parseArgs(["--days", "0"])).toThrow(/between 1 and 90/);
    expect(() => metrics.parseArgs(["--days", "91"])).toThrow(/between 1 and 90/);
    expect(() => metrics.parseArgs(["--days", "7; DROP TABLE"])).toThrow(/between 1 and 90/);
    expect(() => metrics.parseArgs(["--bogus"])).toThrow(/Unknown argument/);
  });

  it("aggregates funnel, referrers, geo split, and 2-peer completion rate", async () => {
    const metrics = await import("../../../scripts/metrics.mjs");
    const agg = metrics.aggregateTelemetry(
      [
        { event: "page_view", route: "/", client_kind: "browser_nav", detail: "html", total: 10 },
        { event: "page_view", route: "/security", client_kind: "browser_nav", detail: "html", total: 4 },
        { event: "page_view", route: "/", client_kind: "agent_text", detail: "markdown", total: 3 },
        { event: "invite_view", route: "/<invite>", client_kind: "browser_nav", detail: "html", total: 5 },
        { event: "secret_view", route: "/s/<secret>", client_kind: "browser_nav", detail: "html", total: 2 },
        { event: "channel_create", route: "/api/channels", client_kind: "cli_node", detail: "1to1", total: 8 },
        { event: "channel_create", route: "/api/channels", client_kind: "cli_node", detail: "room", total: 2 },
        { event: "channel_create", route: "/api/channels", client_kind: "bot_or_script", detail: "legacy_secret", total: 3 },
        { event: "ws_attach", route: "/ws", client_kind: "ws_client", detail: "1to1_peer1", total: 8 },
        { event: "ws_attach", route: "/ws", client_kind: "ws_client", detail: "1to1_peer2", total: 6 },
        { event: "ws_attach", route: "/ws", client_kind: "ws_client", detail: "room_peer1", total: 2 },
        { event: "ws_attach", route: "/ws", client_kind: "ws_client", detail: "room_peer2", total: 2 },
        { event: "ws_attach", route: "/ws", client_kind: "ws_client", detail: "room_peer3plus", total: 3 },
      ],
      [
        { referer_host: "news.ycombinator.com", total: 7 },
        { referer_host: "github.com", total: 3 },
      ],
      [
        { country: "CH", event: "page_view", client_kind: "browser_nav", total: 6 },
        { country: "US", event: "page_view", client_kind: "browser_nav", total: 10 },
        { country: "DE", event: "channel_create", client_kind: "cli_node", total: 4 },
        { country: "XX", event: "page_view", client_kind: "bot_or_script", total: 1 },
      ],
    );

    expect(agg.page_views.by_client_kind.browser_nav).toBe(14);
    expect(agg.page_views.by_client_kind.agent_text).toBe(3);
    expect(agg.page_views.browser_nav_by_route).toEqual({ "/": 10, "/security": 4 });
    expect(agg.top_referrers).toEqual([
      { host: "news.ycombinator.com", count: 7 },
      { host: "github.com", count: 3 },
    ]);
    expect(agg.geo).toMatchObject({ ch: 6, external: 14, unknown: 1 });
    expect(agg.funnel.channel_creates).toEqual({ total: 13, "1to1": 8, room: 2, legacy_secret: 3 });
    expect(agg.funnel.windowed_peer2_to_peer1_ratio).toBe(0.75);
    expect(agg.funnel.ws_attach.room_peer3plus).toBe(3);

    // Window-boundary case where peer2 > peer1 does not claim cohort completion percentage
    const edgeAgg = metrics.aggregateTelemetry(
      [
        { event: "ws_attach", route: "/ws", client_kind: "ws_client", detail: "1to1_peer1", total: 1 },
        { event: "ws_attach", route: "/ws", client_kind: "ws_client", detail: "1to1_peer2", total: 2 },
      ],
      [],
      [],
    );
    expect(edgeAgg.funnel.windowed_peer2_to_peer1_ratio).toBe(2);
    const edgeText = metrics.formatTextReport({
      generated_at: "2026-12-21T00:00:00.000Z",
      window_days: 7,
      telemetry: { status: "ok", data: edgeAgg },
      npm: { status: "unavailable", package: "chnl-dev", note: "test" },
      github: { status: "unavailable", repo: "DanielKillenberger/chnl", note: "test" },
    });
    expect(edgeText).toContain("windowed peer2/peer1 ratio: 2.00x");
    expect(edgeText).not.toContain("200%");
    expect(edgeText).not.toContain("completion");
  });

  it("closes child stdin immediately in runSubprocess and preserves partial query failures honestly", async () => {
    const metrics = await import("../../../scripts/metrics.mjs");

    // Child process that reads stdin until EOF must exit immediately, never stalling on open stdin
    const res = await metrics.runSubprocess(
      process.execPath,
      [
        "-e",
        "let data=''; process.stdin.on('data', c => data += c); process.stdin.on('end', () => { process.stdout.write('EOF:' + data.length); });",
      ],
      { timeoutMs: 3_000 },
    );
    expect(res.stdout).toBe("EOF:0");

    // Partial failure: events succeed, referrers fail, geo fails -> status='partial', no fabricated zeros
    let callIdx = 0;
    const partial = await metrics.fetchTelemetry(7, async () => {
      callIdx++;
      if (callIdx === 1) {
        return {
          ok: true,
          rows: [
            { event: "page_view", route: "/", client_kind: "browser_nav", detail: "html", total: 5 },
          ],
        };
      }
      if (callIdx === 2) {
        return { ok: false, status: "unavailable", reason: "referrers timeout" };
      }
      return { ok: false, status: "unavailable", reason: "geo timeout" };
    });

    expect(partial.status).toBe("partial");
    expect(partial.section_errors).toEqual({
      referrers: "referrers timeout",
      geo: "geo timeout",
    });
    expect(partial.data.page_views.total).toBe(5);
    expect(partial.data.top_referrers).toBeNull();
    expect(partial.data.geo).toBeNull();

    const text = metrics.formatTextReport({
      generated_at: "2026-12-21T00:00:00.000Z",
      window_days: 7,
      telemetry: partial,
      npm: { status: "unavailable", package: "chnl-dev", note: "test" },
      github: { status: "unavailable", repo: "DanielKillenberger/chnl", note: "test" },
    });
    expect(text).toContain("[partial]");
    expect(text).toContain("Top external referrers: [unavailable] referrers timeout");
    expect(text).toContain("Geo split: [unavailable] geo timeout");
    expect(text).not.toContain("Top external referrers: none");

    // Primary query unavailable -> data is null (never fabricated zero counts)
    const unavail = await metrics.fetchTelemetry(7, async () => ({
      ok: false,
      status: "unavailable",
      reason: "cf timed out",
    }));
    expect(unavail.status).toBe("unavailable");
    expect(unavail.data).toBeNull();

    // Empty dataset -> status='empty' with zero-count data structure
    const empty = await metrics.fetchTelemetry(7, async () => ({
      ok: false,
      status: "empty",
      reason: "Dataset chnl_telemetry has no data yet",
    }));
    expect(empty.status).toBe("empty");
    expect(empty.data?.total_events).toBe(0);

    // Timeout escalates to SIGKILL and actually terminates a SIGTERM-ignoring child
    let childPid = 0;
    try {
      await metrics.runSubprocess(
        process.execPath,
        [
          "-e",
          "process.on('SIGTERM', () => {}); process.stdout.write(String(process.pid) + '\\n'); setTimeout(() => {}, 10000);",
        ],
        { timeoutMs: 150 },
      );
      throw new Error("expected timeout");
    } catch (err) {
      expect(err).toMatchObject({ code: "ETIMEDOUT" });
      childPid = Number.parseInt(String((err as { stdout?: string }).stdout ?? "").trim(), 10);
    }
    expect(childPid).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 350));
    expect(() => process.kill(childPid, 0)).toThrow();

    await expect(
      metrics.runSubprocess(
        process.execPath,
        ["-e", "process.stdout.write('x'.repeat(4096));"],
        { timeoutMs: 3_000, maxBuffer: 512 },
      ),
    ).rejects.toMatchObject({ code: "EMAXBUFFER" });
  });
});
