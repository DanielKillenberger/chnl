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

import {
  decodeRoomGroupFrom,
  decodeRoomPeerEvent,
  decodeRoomPeerFrame,
  decodeRoomWelcome,
  encodeRoomBroadcast,
  encodeRoomMulticast,
  encodeRoomPeerFrame,
  MAX_GROUP_FRAME_BYTES,
  ROOM_TAG_CLOSED,
  ROOM_TAG_DESTROY,
  ROOM_TAG_LEAVE,
  ROOM_TAG_PEER_JOINED,
  ROOM_TAG_PEER_LEFT,
} from "@agentchannel/protocol/room-wire";
import { ChannelRoom, FRAME_PEER_JOINED, WS_CLOSE_RATE_LIMITED } from "../src/channel-room.js";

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

  it("enforces multiplayer zero-SQLite peer data, 16-peer cap, anti-amplification limits, leave vs owner destroy", async () => {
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
      const sealed = "opaqueRoomMetaCiphertext9876543210";
      const initRes = await room.fetch(
        new Request("https://channel/init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ttl_seconds: 300, max_peers: 16, sealed_meta: sealed }),
        }),
      );
      expect(initRes.status).toBe(201);

      // Connect 16 peers
      const servers: MockSocket[] = [];
      for (let i = 0; i < 16; i++) {
        const res = await room.fetch(
          new Request("https://channel/ws", { headers: { upgrade: "websocket" } }),
        );
        expect(res.status).toBe(200);
        const srv = createdPairs[i]![1];
        servers.push(srv);
        const welcome = decodeRoomWelcome(srv.sent[0] as Uint8Array);
        expect(welcome.myPeerNum).toBe(i + 1);
        expect(welcome.maxPeers).toBe(16);
        expect(welcome.ownerPeerNum).toBe(1);
        expect(welcome.peerNums).toHaveLength(i);
      }

      // 17th peer rejected with 4009 channel_full
      await room.fetch(new Request("https://channel/ws", { headers: { upgrade: "websocket" } }));
      expect(createdPairs[16]![1].closed).toEqual({ code: 4009, reason: "channel_full" });

      // Clear welcome/join frames so we inspect data frames cleanly
      for (const s of servers) s.sent.length = 0;

      // Targeted unicast p1 -> p2
      const unicast = new Uint8Array([0x10, 1, 2, 3]);
      await room.webSocketMessage(
        servers[0] as unknown as WebSocket,
        encodeRoomPeerFrame(2, unicast).buffer,
      );
      expect(servers[1]!.sent).toHaveLength(1);
      expect(decodeRoomPeerFrame(servers[1]!.sent[0] as Uint8Array)).toEqual({
        peerNum: 1,
        peerId: "p1",
        payload: unicast,
      });
      expect(servers[2]!.sent).toHaveLength(0);

      // Multicast p1 -> [p2, p4] only
      for (const s of servers) s.sent.length = 0;
      const multiPayload = new Uint8Array([0x20, 9, 8, 7]);
      await room.webSocketMessage(
        servers[0] as unknown as WebSocket,
        encodeRoomMulticast([2, 4], multiPayload).buffer,
      );
      expect(decodeRoomGroupFrom(servers[1]!.sent[0] as Uint8Array).payload).toEqual(multiPayload);
      expect(decodeRoomGroupFrom(servers[3]!.sent[0] as Uint8Array).payload).toEqual(multiPayload);
      expect(servers[2]!.sent).toHaveLength(0);

      // Non-owner ROOM_DESTROY kicks ONLY the rogue peer (p16) without harming p1..p15
      for (const s of servers) s.sent.length = 0;
      await room.webSocketMessage(
        servers[15] as unknown as WebSocket,
        new Uint8Array([ROOM_TAG_DESTROY]).buffer,
      );
      expect(servers[15]!.closed).toEqual({ code: 4008, reason: "owner_only" });
      expect(servers[0]!.closed).toBeNull();
      expect(decodeRoomPeerEvent(servers[0]!.sent[0] as Uint8Array)).toEqual({
        tag: ROOM_TAG_PEER_LEFT,
        peerNum: 16,
        peerId: "p16",
      });

      // Oversized group frame (> 256 KiB) kicks ONLY offender (p15)
      for (const s of servers) s.sent.length = 0;
      const huge = new Uint8Array(MAX_GROUP_FRAME_BYTES + 2);
      huge[0] = 0x84;
      await room.webSocketMessage(servers[14] as unknown as WebSocket, huge.buffer);
      expect(servers[14]!.closed).toEqual({ code: 1009, reason: "frame_too_large" });
      expect(servers[0]!.closed).toBeNull();

      // Anti-amplification: p14 spamming 250 KiB broadcasts to 13 other peers exceeds its per-sender egress budget
      for (const s of servers) s.sent.length = 0;
      const bigPayload = new Uint8Array(250 * 1024);
      bigPayload[0] = 0x20;
      const bigBroadcast = encodeRoomBroadcast(bigPayload);
      for (let i = 0; i < 4; i++) {
        if (servers[13]!.closed) break;
        await room.webSocketMessage(servers[13] as unknown as WebSocket, bigBroadcast.buffer);
      }
      expect(servers[13]!.closed).toEqual({
        code: WS_CLOSE_RATE_LIMITED,
        reason: "rate_limit_exceeded",
      });
      // Innocent peers stay connected AND keep their full untouched budget for Sender Key rotation!
      expect(servers[0]!.closed).toBeNull();
      for (const s of servers) s.sent.length = 0;
      const rekeyPayload = new Uint8Array([0x10, 1, 2, 3, 4]);
      for (let target = 2; target <= 13; target++) {
        await room.webSocketMessage(
          servers[0] as unknown as WebSocket,
          encodeRoomPeerFrame(target, rekeyPayload).buffer,
        );
      }
      expect(servers[0]!.closed).toBeNull();
      expect(decodeRoomPeerFrame(servers[1]!.sent[0] as Uint8Array)).toEqual({
        peerNum: 1,
        peerId: "p1",
        payload: rekeyPayload,
      });

      // Small-frame fan-out spam by p12 hits per-sender egress frame cap without harming innocent peers
      const tinyBroadcast = encodeRoomBroadcast(new Uint8Array([0x20, 7, 8, 9]));
      for (let i = 0; i < 40; i++) {
        if (servers[11]!.closed) break;
        await room.webSocketMessage(servers[11] as unknown as WebSocket, tinyBroadcast.buffer);
      }
      expect(servers[11]!.closed).toEqual({
        code: WS_CLOSE_RATE_LIMITED,
        reason: "rate_limit_exceeded",
      });
      // Innocent p1 can still broadcast immediately in the same window!
      for (const s of servers) s.sent.length = 0;
      await room.webSocketMessage(servers[0] as unknown as WebSocket, tinyBroadcast.buffer);
      expect(servers[0]!.closed).toBeNull();
      expect(decodeRoomGroupFrom(servers[1]!.sent[0] as Uint8Array).fromPeerNum).toBe(1);

      // S6 + S17 + S18: Fixed max_peers rate-limit slots retain 10s window usage across departures:
      // - Churning senders cannot farm fresh quotas past the room's fixed max_peers * 2 MiB ceiling
      //   (once the freed slots fill up, subsequent churning senders get 4029 directly).
      // - Innocent connected peers in their own untouched slots NEVER get 4029 AND NEVER have
      //   frames silently dropped (preserving strict contiguous encrypted sequence delivery!).
      let deliveredChurnBroadcasts = 0;
      let rejectedChurnSenders = 0;
      const chunkPayload = new Uint8Array(128 * 1024);
      chunkPayload[0] = 0x20;
      const chunkBroadcast = encodeRoomBroadcast(chunkPayload);
      for (let round = 0; round < 12; round++) {
        const pairBefore = createdPairs.length;
        const joinRes = await room.fetch(
          new Request("https://channel/ws", { headers: { upgrade: "websocket" } }),
        );
        expect(joinRes.status).toBe(200);
        const churnServer = createdPairs[pairBefore]![1];
        servers[0]!.sent.length = 0;
        await room.webSocketMessage(churnServer as unknown as WebSocket, chunkBroadcast.buffer);
        if (churnServer.closed?.code === WS_CLOSE_RATE_LIMITED) {
          rejectedChurnSenders += 1;
          // Broadcast was NOT forwarded — only ROOM_TAG_PEER_LEFT was sent to remaining peers!
          expect(servers[0]!.sent.length).toBe(1);
          expect(decodeRoomPeerEvent(servers[0]!.sent[0] as Uint8Array).tag).toBe(
            ROOM_TAG_PEER_LEFT,
          );
        } else {
          expect(churnServer.closed).toBeNull();
          expect(servers[0]!.sent.length).toBe(1);
          deliveredChurnBroadcasts += 1;
          await room.webSocketMessage(
            churnServer as unknown as WebSocket,
            new Uint8Array([ROOM_TAG_LEAVE]).buffer,
          );
        }
      }
      // Only the 2 genuinely fresh free slots (from p15/p16) could emit 1.5 MiB each before all
      // freed slots hit the 2 MiB per-slot ceiling and started rejecting churning senders with 4029!
      expect(deliveredChurnBroadcasts).toBeGreaterThan(0);
      expect(deliveredChurnBroadcasts).toBeLessThanOrEqual(4);
      expect(rejectedChurnSenders).toBeGreaterThan(0);

      // Innocent p1 (in its own untouched slot 0) delivers BOTH a broadcast AND a pairwise DM
      // cleanly with ZERO 4029 and ZERO silent frame drops!
      for (const s of servers) s.sent.length = 0;
      await room.webSocketMessage(servers[0] as unknown as WebSocket, chunkBroadcast.buffer);
      expect(servers[0]!.closed).toBeNull();
      expect(decodeRoomGroupFrom(servers[1]!.sent[0] as Uint8Array).fromPeerNum).toBe(1);

      for (const s of servers) s.sent.length = 0;
      await room.webSocketMessage(
        servers[0] as unknown as WebSocket,
        encodeRoomPeerFrame(2, rekeyPayload).buffer,
      );
      expect(servers[0]!.closed).toBeNull();
      expect(decodeRoomPeerFrame(servers[1]!.sent[0] as Uint8Array)).toEqual({
        peerNum: 1,
        peerId: "p1",
        payload: rekeyPayload,
      });

      // Graceful leave by p13 notifies remaining peers and keeps room active
      for (const s of servers) s.sent.length = 0;
      await room.webSocketMessage(
        servers[12] as unknown as WebSocket,
        new Uint8Array([ROOM_TAG_LEAVE]).buffer,
      );
      expect(servers[12]!.closed).toEqual({ code: 1000, reason: "peer_left" });
      expect(decodeRoomPeerEvent(servers[0]!.sent[0] as Uint8Array)).toEqual({
        tag: ROOM_TAG_PEER_LEFT,
        peerNum: 13,
        peerId: "p13",
      });

      // Owner ROOM_DESTROY sends ROOM_CLOSED, tears down remaining peers with 4010, and retires the room
      for (const s of servers) s.sent.length = 0;
      await room.webSocketMessage(
        servers[0] as unknown as WebSocket,
        new Uint8Array([ROOM_TAG_DESTROY]).buffer,
      );
      expect(new Uint8Array(servers[1]!.sent[0] as Uint8Array)).toEqual(
        new Uint8Array([ROOM_TAG_CLOSED]),
      );
      expect(servers[1]!.closed).toEqual({ code: 4010, reason: "closed_by_owner" });

      // Zero peer bytes ever touched DO SQLite storage
      expect(putLog.every((entry) => entry.key === "meta")).toBe(true);
      expect(JSON.stringify(putLog)).not.toContain(sealed);
    } finally {
      (globalThis as Record<string, unknown>).WebSocketPair = origWsp;
      globalThis.Response = origResponse;
    }
  });

  it("keeps inbound rate accounting per-peer so a departed peer's inbound exhaustion never poisons a replacement joiner (S19)", async () => {
    const { ctx } = makeMockState();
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
      const initRes = await room.fetch(
        new Request("https://channel/init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ttl_seconds: 300, max_peers: 3 }),
        }),
      );
      expect(initRes.status).toBe(201);

      // p1 stays connected in slot 0; p2 joins slot 1, sends 1 small frame, and leaves;
      // p3 joins slot 2 and exhausts its inbound frame allowance with zero egress (absent target 999).
      for (let i = 0; i < 3; i++) {
        expect(
          (await room.fetch(new Request("https://channel/ws", { headers: { upgrade: "websocket" } }))).status,
        ).toBe(200);
      }
      const p1 = createdPairs[0]![1];
      const p2 = createdPairs[1]![1];
      const p3 = createdPairs[2]![1];

      await room.webSocketMessage(p2 as unknown as WebSocket, encodeRoomPeerFrame(1, new Uint8Array([1])).buffer);
      await room.webSocketMessage(p2 as unknown as WebSocket, new Uint8Array([ROOM_TAG_LEAVE]).buffer);

      const zeroEgress = encodeRoomPeerFrame(999, new Uint8Array([1, 2, 3]));
      for (let i = 0; i < 201; i++) {
        if (p3.closed) break;
        await room.webSocketMessage(p3 as unknown as WebSocket, zeroEgress.buffer);
      }
      expect(p3.closed?.code).toBe(WS_CLOSE_RATE_LIMITED);

      // Two consecutive legitimate replacement joiners (taking both vacated slots) must succeed cleanly!
      for (let r = 0; r < 2; r++) {
        const idx = createdPairs.length;
        expect(
          (await room.fetch(new Request("https://channel/ws", { headers: { upgrade: "websocket" } }))).status,
        ).toBe(200);
        const joiner = createdPairs[idx]![1];
        p1.sent.length = 0;
        await room.webSocketMessage(
          joiner as unknown as WebSocket,
          encodeRoomPeerFrame(1, new Uint8Array([9, 8, r])).buffer,
        );
        expect(joiner.closed).toBeNull();
        expect(decodeRoomPeerFrame(p1.sent[0] as Uint8Array).payload).toEqual(new Uint8Array([9, 8, r]));
      }

      // v0.6.2: ROOM_MULTICAST exceeding max_peers - 1 (3 targets in a max_peers=3 room) disconnects offender
      const offender = createdPairs[createdPairs.length - 1]![1];
      await room.webSocketMessage(
        offender as unknown as WebSocket,
        encodeRoomMulticast([1, 2, 3], new Uint8Array([0x20, 1, 2])).buffer,
      );
      expect(offender.closed).toEqual({ code: 1009, reason: "invalid_multicast_frame" });
      expect(p1.closed).toBeNull();
    } finally {
      (globalThis as Record<string, unknown>).WebSocketPair = origWsp;
      globalThis.Response = origResponse;
    }
  });
});
