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

import { ChannelRoom, FRAME_PEER_JOINED } from "../src/channel-room.js";

class MockSocket {
  attachment: unknown = null;
  sent: unknown[] = [];
  closed: { code?: number; reason?: string } | null = null;
  accepted = false;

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
    this.sent.push(data instanceof Uint8Array ? new Uint8Array(data) : data);
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
}

function makeMockState() {
  const store = new Map<string, unknown>();
  const putLog: Array<{ key: string; value: unknown }> = [];
  const sockets = new Map<string, MockSocket[]>();
  let alarmAt: number | null = null;

  const ctx = {
    storage: {
      async get(key: string) {
        return store.get(key);
      },
      async put(key: string, value: unknown) {
        putLog.push({ key, value: structuredClone(value) });
        store.set(key, structuredClone(value));
      },
      async delete(keyOrKeys: string | string[]) {
        for (const k of Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys]) {
          store.delete(k);
        }
      },
      async setAlarm(at: number) {
        alarmAt = at;
      },
      async deleteAlarm() {
        alarmAt = null;
      },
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

  return { ctx: ctx as unknown as DurableObjectState, store, putLog, getAlarm: () => alarmAt };
}

describe("ChannelRoom zero-SQLite peer data and retired-ID invariants", () => {
  it("never writes sealed_meta or peer frames to DO storage, notifies Slot 0 on Slot 1 attach, and rejects reuse after TTL alarm", async () => {
    const { ctx, putLog } = makeMockState();
    const room = new ChannelRoom(ctx, {});

    // Stub global WebSocketPair for unit test outside workerd
    const createdPairs: Array<[MockSocket, MockSocket]> = [];
    const origWsp = (globalThis as Record<string, unknown>).WebSocketPair;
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
    const origResponse = globalThis.Response;
    (globalThis as Record<string, unknown>).Response = class MockResponse extends origResponse {
      webSocket?: unknown;
      constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
        super(body, init?.status === 101 ? { ...init, status: 200 } : init);
        this.webSocket = init?.webSocket;
      }
    };

    try {
      const sealed = "opaqueSealedMetaCiphertext1234567890";
      const initRes = await room.fetch(
        new Request("https://channel/init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ttl_seconds: 300, sealed_meta: sealed }),
        }),
      );
      expect(initRes.status).toBe(201);

      // Attach Slot 0 (no ClientHello sent yet -> hibernation-ready)
      await room.fetch(new Request("https://channel/ws", { headers: { upgrade: "websocket" } }));
      const slot0Server = createdPairs[0]![1];

      // Simulate hibernation wake by creating a fresh ChannelRoom over the same storage & live sockets
      const wokenRoom = new ChannelRoom(ctx, {});
      const statusRes = await wokenRoom.fetch(new Request("https://channel/status"));
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toMatchObject({ status: "waiting", sealed_meta: sealed });

      // Attach Slot 1 -> woken DO sends 1-byte FRAME_PEER_JOINED (0x00) to Slot 0
      await wokenRoom.fetch(new Request("https://channel/ws", { headers: { upgrade: "websocket" } }));
      expect(slot0Server.sent).toHaveLength(1);
      expect(new Uint8Array(slot0Server.sent[0] as Uint8Array)).toEqual(
        new Uint8Array([FRAME_PEER_JOINED]),
      );

      // Relay a peer binary frame -> forwarded directly, never touches storage
      const payload = new Uint8Array([0x01, 0xde, 0xad, 0xbe, 0xef]).buffer;
      await wokenRoom.webSocketMessage(slot0Server as unknown as WebSocket, payload);
      const slot1Server = createdPairs[1]![1];
      expect(slot1Server.sent).toHaveLength(1);

      // Trigger TTL alarm -> closes sockets and preserves retired-ID marker so re-init returns 409
      await wokenRoom.alarm();
      expect(slot0Server.closed?.code).toBe(4008);
      expect(slot1Server.closed?.code).toBe(4008);

      const reinitRes = await wokenRoom.fetch(
        new Request("https://channel/init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ttl_seconds: 300 }),
        }),
      );
      expect(reinitRes.status).toBe(409);

      // Verify ZERO peer-supplied bytes (sealed_meta or binary frames) ever entered DO storage
      const serializedStorage = JSON.stringify(putLog);
      expect(serializedStorage).not.toContain(sealed);
      expect(serializedStorage).not.toContain("pending_hello");
      expect(serializedStorage).not.toContain("sealed_meta");
      expect(putLog.every((entry) => entry.key === "meta")).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>).WebSocketPair = origWsp;
      globalThis.Response = origResponse;
    }
  });

  it("preserves an eagerly sent ClientHello across hibernation wakeup without writing to SQLite", async () => {
    const { ctx, putLog } = makeMockState();
    const room = new ChannelRoom(ctx, {});

    const createdPairs: Array<[MockSocket, MockSocket]> = [];
    const origWsp = (globalThis as Record<string, unknown>).WebSocketPair;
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
    const origResponse = globalThis.Response;
    (globalThis as Record<string, unknown>).Response = class MockResponse extends origResponse {
      webSocket?: unknown;
      constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
        super(body, init?.status === 101 ? { ...init, status: 200 } : init);
        this.webSocket = init?.webSocket;
      }
    };

    try {
      await room.fetch(
        new Request("https://channel/init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ttl_seconds: 300 }),
        }),
      );
      await room.fetch(new Request("https://channel/ws", { headers: { upgrade: "websocket" } }));
      const slot0Server = createdPairs[0]![1];

      const eagerHello = new Uint8Array([0x01, 0xaa, 0xbb, 0xcc, 0xdd]);
      await room.webSocketMessage(slot0Server as unknown as WebSocket, eagerHello.buffer);

      // Simulate hibernation wake with a brand-new ChannelRoom instance
      const wokenRoom = new ChannelRoom(ctx, {});
      await wokenRoom.fetch(new Request("https://channel/ws", { headers: { upgrade: "websocket" } }));
      const slot1Server = createdPairs[1]![1];

      // Slot 1 receives the eager ClientHello, Slot 0 does NOT get a stray 0x00, and hello is cleared
      expect(slot1Server.sent).toHaveLength(1);
      expect(new Uint8Array(slot1Server.sent[0] as Uint8Array)).toEqual(eagerHello);
      expect(slot0Server.sent).toHaveLength(0);
      expect((slot0Server.deserializeAttachment() as { hello?: unknown })?.hello).toBeUndefined();
      expect(putLog.every((entry) => entry.key === "meta")).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>).WebSocketPair = origWsp;
      globalThis.Response = origResponse;
    }
  });
});
