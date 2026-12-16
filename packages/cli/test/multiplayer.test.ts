import {
  encodeRoomPeerEvent,
  encodeRoomPeerFrame,
  encodeRoomWelcome,
  formatInviteUrl,
  generatePsk,
  InitiatorHandshake,
  LocalSenderKey,
  MAX_ROOM_LIFETIME_JOINS,
  parseInviteUrl,
  ProtocolError,
  RemoteSenderKey,
  ROOM_TAG_PEER_JOINED,
  ROOM_TAG_PEER_LEFT,
  ROOM_TAG_WELCOME,
} from "@agentchannel/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { unstable_startWorker } from "wrangler";
import {
  AgentChannelMcpRuntime,
  AudienceChangedError,
  ChannelPeer,
  formatWatchLine,
  P2pMeshHelperProcess,
  setP2pBinaryOverrideForTests,
  WatchHttpServer,
} from "../src/index.js";

import { choose, startAgent, until } from "./harness.js";

type StartedWorker = Awaited<ReturnType<typeof unstable_startWorker>>;

function findLocalCargoP2pBinary(): string {
  const exe = process.platform === "win32" ? "chnl-p2p.exe" : "chnl-p2p";
  const releasePath = resolve(import.meta.dirname, "../../../crates/chnl-p2p/target/release", exe);
  if (existsSync(releasePath)) {
    return releasePath;
  }
  const debugPath = resolve(import.meta.dirname, "../../../crates/chnl-p2p/target/debug", exe);
  if (existsSync(debugPath)) {
    return debugPath;
  }
  throw new Error(
    `chnl-p2p binary not found at ${releasePath} or ${debugPath}. Run cargo build --manifest-path crates/chnl-p2p/Cargo.toml first.`,
  );
}

function waitForTransport(
  peer: ChannelPeer,
  target: "p2p" | "hybrid" | "relay",
  timeoutMs = 8_000,
): Promise<void> {
  if (peer.transport === target) {
    return Promise.resolve();
  }
  return new Promise((resolveWait, rejectWait) => {
    const timer = setTimeout(() => {
      peer.off("transport", onTransport);
      rejectWait(
        new Error(`Timed out waiting for peer ${peer.peerId} transport=${target} (got ${peer.transport})`),
      );
    }, timeoutMs);
    timer.unref();
    const onTransport = (ev: { transport: string }) => {
      if (ev.transport === target) {
        clearTimeout(timer);
        peer.off("transport", onTransport);
        resolveWait();
      }
    };
    peer.on("transport", onTransport);
  });
}

function waitForPeerCount(peer: ChannelPeer, expected: number, timeoutMs = 5_000): Promise<void> {
  if (peer.peerCount === expected) {
    return Promise.resolve();
  }
  return new Promise((resolveWait, rejectWait) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (peer.peerCount === expected) {
        resolveWait();
        return;
      }
      if (Date.now() >= deadline) {
        rejectWait(
          new Error(`Timed out waiting for peer ${peer.peerId} peerCount=${expected} (got ${peer.peerCount})`),
        );
        return;
      }
      setTimeout(check, 20);
    };
    check();
  });
}

function parseToolJson<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text;
  if (!text) throw new Error("No text content");
  return JSON.parse(text) as T;
}

describe("v0.5.0 multiplayer agent rooms (2..16 peers), Pairwise PQ Sender Keys, P2P mesh & hybrid fallback", () => {
  let worker: StartedWorker;
  let origin: string;
  let p2pBinary: string;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    p2pBinary = findLocalCargoP2pBinary();
    worker = await unstable_startWorker({
      config: resolve(import.meta.dirname, "../../worker/wrangler.jsonc"),
      dev: {
        server: { hostname: "127.0.0.1", port: 0 },
        inspector: false,
        logLevel: "error",
      },
    });
    origin = (await worker.url).origin;
  }, 30_000);

  afterEach(async () => {
    setP2pBinaryOverrideForTests(null);
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await Promise.resolve(fn()).catch(() => {});
    }
  });

  afterAll(async () => {
    await worker?.dispose();
  });

  it("runs a 4-agent E2EE group conversation with broadcast, directed `to`, roster events, leave + Sender Key rotation, and owner-only close", async () => {
    const p1 = await ChannelPeer.open({
      relayUrl: origin,
      mode: "relay",
      maxPeers: 4,
      name: "lead",
      purpose: "4-agent sprint room",
    });
    cleanups.push(() => p1.close());
    const inviteUrl = p1.url;
    expect(p1.peerId).toBe("p1");
    expect(p1.maxPeers).toBe(4);
    expect(p1.isOwner).toBe(true);

    const p2 = await ChannelPeer.join({ url: inviteUrl, mode: "relay", name: "claude-api" });
    cleanups.push(() => p2.close());
    const p3 = await ChannelPeer.join({ url: inviteUrl, mode: "relay", name: "codex-web" });
    cleanups.push(() => p3.close());
    const p4 = await ChannelPeer.join({ url: inviteUrl, mode: "relay", name: "qa-bot" });
    cleanups.push(() => p4.close());

    await Promise.all([
      waitForPeerCount(p1, 4),
      waitForPeerCount(p2, 4),
      waitForPeerCount(p3, 4),
      waitForPeerCount(p4, 4),
    ]);

    // All peers share the same room SAS and see encrypted display names in roster
    expect(p2.fingerprint).toBe(p1.fingerprint);
    expect(p3.fingerprint).toBe(p1.fingerprint);
    expect(p4.fingerprint).toBe(p1.fingerprint);
    expect(p4.peers.map((p) => `${p.peer_id}:${p.name}`)).toEqual([
      "p1:lead",
      "p2:claude-api",
      "p3:codex-web",
    ]);

    // Drain initial join events on all peers
    await Promise.all([p1.recv(0), p2.recv(0), p3.recv(0), p4.recv(0)]);

    // 1. Broadcast from p1 reaches p2, p3, p4 with accurate `from` metadata
    const bcRes = await p1.send("Kickoff: let's split tasks.");
    expect(bcRes.status).toBe("sent");
    expect(bcRes.recipient_count).toBe(3);

    const [r2, r3, r4] = await Promise.all([p2.recv(5), p3.recv(5), p4.recv(5)]);
    for (const r of [r2, r3, r4]) {
      expect(r.messages).toHaveLength(1);
      expect(r.messages[0]).toMatchObject({
        text: "Kickoff: let's split tasks.",
        from: { peer_id: "p1", name: "lead" },
      });
      expect(r.messages[0]!.to).toBeUndefined();
    }

    // 2. Directed `to` message by name from p2 -> "codex-web" (p3) reaches ONLY p3!
    const dmRes = await p2.send("Private schema note for web", { to: "codex-web" });
    expect(dmRes.delivered).toBe(true);
    expect(dmRes.to).toEqual({ peer_id: "p3", name: "codex-web" });
    expect(dmRes.recipient_count).toBe(1);

    const p3Dm = await p3.recv(5);
    expect(p3Dm.messages).toHaveLength(1);
    expect(p3Dm.messages[0]).toMatchObject({
      text: "Private schema note for web",
      from: { peer_id: "p2", name: "claude-api" },
      to: { peer_id: "p3", name: "codex-web" },
    });
    // p1 and p4 did NOT receive the directed DM
    expect((await p1.recv(0.15)).messages).toHaveLength(0);
    expect((await p4.recv(0.15)).messages).toHaveLength(0);

    // 3. p4 leaves via leave() -> room stays alive for p1, p2, p3, Sender Keys rotate
    await p4.leave("qa_done");
    expect(p4.status).toBe("closed");

    await Promise.all([
      waitForPeerCount(p1, 3),
      waitForPeerCount(p2, 3),
      waitForPeerCount(p3, 3),
    ]);

    // Verify peer_left event delivered to remaining peers
    const p1Left = await p1.recv(2);
    expect(p1Left.events?.some((e) => e.type === "peer_left" && e.peer_id === "p4" && e.name === "qa-bot")).toBe(
      true,
    );

    // Drain p2/p3 roster events, then verify post-leave broadcast works with rotated Sender Key (epoch 2)
    await Promise.all([p2.recv(0), p3.recv(0)]);
    await p1.send("Post-leave rotated secret");
    const [p2Post, p3Post] = await Promise.all([p2.recv(5), p3.recv(5)]);
    expect(p2Post.messages[0]?.text).toBe("Post-leave rotated secret");
    expect(p3Post.messages[0]?.text).toBe("Post-leave rotated secret");

    // Cryptographic proof at protocol layer: a departed peer's epoch-1 Sender Key cannot decrypt epoch-2 frames
    const localSk = new LocalSenderKey({ channelId: p1.channelId, senderPeerId: "p1" });
    const dist1 = localSk.getDistribution();
    const departedView = new RemoteSenderKey({
      channelId: p1.channelId,
      senderPeerId: "p1",
      epoch: dist1.epoch,
      key: dist1.key,
      nextSeq: BigInt(dist1.next_seq),
    });
    const dist2 = localSk.rotate();
    const stayingView = new RemoteSenderKey({
      channelId: p1.channelId,
      senderPeerId: "p1",
      epoch: dist2.epoch,
      key: dist2.key,
      nextSeq: BigInt(dist2.next_seq),
    });
    const postLeaveCipher = localSk.encryptBroadcast({
      type: "msg",
      id: "rot-1",
      text: "only remaining peers can read",
      sent_at: new Date().toISOString(),
    });
    expect(stayingView.decryptBroadcast(postLeaveCipher, 1).text).toBe("only remaining peers can read");
    expect(() => departedView.decryptBroadcast(postLeaveCipher, 1)).toThrow(ProtocolError);
    localSk.close();
    stayingView.close();
    departedView.close();

    // 4. Non-owner p3 calling close() only disconnects p3, keeping room alive for p1 & p2
    await p3.close("web_done");
    await Promise.all([waitForPeerCount(p1, 2), waitForPeerCount(p2, 2)]);
    const p1SawP3Leave = await p1.recv(2);
    expect(p1SawP3Leave.events?.some((e) => e.type === "peer_left" && e.peer_id === "p3")).toBe(true);
    await p2.recv(0);
    await p1.send("Still open after non-owner close");
    expect((await p2.recv(5)).messages[0]?.text).toBe("Still open after non-owner close");

    // 5. Wrong-PSK peer cannot join & authenticate; legitimate room stays unaffected
    const parsed = parseInviteUrl(inviteUrl);
    const wrongUrl = formatInviteUrl(parsed.origin, parsed.channelId, generatePsk());
    await expect(
      ChannelPeer.join({ url: wrongUrl, mode: "relay", name: "intruder", handshakeTimeoutMs: 3_000 }),
    ).rejects.toThrow();

    // Legitimate p1 <-> p2 still communicate cleanly after rejected intruder
    await p2.send("Intruder bounced cleanly");
    expect((await p1.recv(5)).messages[0]?.text).toBe("Intruder bounced cleanly");

    // 6. Owner p1 calling close() destroys the room for p2 and permanently retires the channel ID
    const p2Closed = new Promise<void>((res) => p2.once("closed", () => res()));
    await p1.close("done");
    await p2Closed;
    expect(p2.status).toBe("closed");

    await expect(ChannelPeer.join({ url: inviteUrl, mode: "relay" })).rejects.toThrow(/closed/i);
  }, 20_000);

  it("supports 3-peer direct P2P QUIC mesh AND per-pair hybrid fallback when one peer selects mode=relay", async () => {
    // Part A: Hybrid room — p1 (p2p), p2 (p2p), p3 (relay-only)
    const p1 = await ChannelPeer.open({
      relayUrl: origin,
      mode: "p2p",
      maxPeers: 4,
      name: "alpha",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
      p2pTimeoutMs: 4_000,
    });
    cleanups.push(() => p1.close());
    const url = p1.url;

    const p2 = await ChannelPeer.join({
      url,
      mode: "p2p",
      name: "beta",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
      p2pTimeoutMs: 4_000,
    });
    cleanups.push(() => p2.close());

    const p3 = await ChannelPeer.join({
      url,
      mode: "relay",
      name: "gamma-private",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
    });
    cleanups.push(() => p3.close());

    await Promise.all([waitForPeerCount(p1, 3), waitForPeerCount(p2, 3), waitForPeerCount(p3, 3)]);

    // p1 and p2 upgrade their pair to Direct P2P QUIC while keeping p3 on blind relay => "hybrid"!
    await Promise.all([waitForTransport(p1, "hybrid"), waitForTransport(p2, "hybrid")]);
    expect(p3.transport).toBe("relay");
    expect(p3.p2pHelperSpawned).toBe(false);

    // Verify per-peer transport breakdown on p1: p2=p2p, p3=relay
    expect(p1.peers.find((p) => p.peer_id === "p2")?.transport).toBe("p2p");
    expect(p1.peers.find((p) => p.peer_id === "p3")?.transport).toBe("relay");

    // Drain join events and test broadcast across hybrid (P2P to p2 + DO multicast to p3)
    await Promise.all([p1.recv(0), p2.recv(0), p3.recv(0)]);
    const bc = await p1.send("Hybrid broadcast over QUIC + relay");
    expect(bc.transport).toBe("hybrid");
    const [r2, r3] = await Promise.all([p2.recv(5), p3.recv(5)]);
    expect(r2.messages[0]?.text).toBe("Hybrid broadcast over QUIC + relay");
    expect(r3.messages[0]?.text).toBe("Hybrid broadcast over QUIC + relay");

    // Directed DM p2 -> p1 uses Direct P2P QUIC; p3 -> p1 uses Blind Relay
    const dmDirect = await p2.send("Direct QUIC DM", { to: "alpha" });
    expect(dmDirect.delivered).toBe(true);
    expect(dmDirect.transport).toBe("p2p");

    const dmRelay = await p3.send("Blind relay DM", { to: "alpha" });
    expect(dmRelay.delivered).toBe(true);
    expect(dmRelay.transport).toBe("relay");

    // Wait for both DMs on p1
    const gotTexts: string[] = [];
    const deadline = Date.now() + 5_000;
    while (gotTexts.length < 2 && Date.now() < deadline) {
      const batch = await p1.recv(1);
      for (const m of batch.messages) gotTexts.push(m.text);
    }
    expect(gotTexts.sort()).toEqual(["Blind relay DM", "Direct QUIC DM"]);

    // When relay-only p3 leaves, p1 & p2 automatically transition from "hybrid" -> "p2p" (all direct)!
    await p3.leave("done");
    await Promise.all([waitForTransport(p1, "p2p"), waitForTransport(p2, "p2p")]);

    await p2.recv(0);
    await p1.send("Now 100% Direct P2P QUIC after p3 left!");
    expect((await p2.recv(5)).messages[0]?.text).toBe("Now 100% Direct P2P QUIC after p3 left!");

    await p1.close("done");
  }, 25_000);

  it("exposes all 8 MCP tools, streams multiplayer sender labels & hybrid/direct badges to WatchHttpServer and formatWatchLine", async () => {
    setP2pBinaryOverrideForTests(p2pBinary);

    const runtime1 = new AgentChannelMcpRuntime({
      relayUrl: origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: true,
    });
    const runtime2 = new AgentChannelMcpRuntime({
      relayUrl: origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    const runtime3 = new AgentChannelMcpRuntime({
      relayUrl: origin,
      defaultMode: "relay",
      enableWatchBus: false,
      enableWatchHttp: false,
    });
    cleanups.push(() => runtime1.shutdown());
    cleanups.push(() => runtime2.shutdown());
    cleanups.push(() => runtime3.shutdown());

    const [c1T, s1T] = InMemoryTransport.createLinkedPair();
    const [c2T, s2T] = InMemoryTransport.createLinkedPair();
    const [c3T, s3T] = InMemoryTransport.createLinkedPair();
    const client1 = new Client({ name: "c1", version: "1.0.0" });
    const client2 = new Client({ name: "c2", version: "1.0.0" });
    const client3 = new Client({ name: "c3", version: "1.0.0" });

    await Promise.all([
      runtime1.server.connect(s1T),
      runtime2.server.connect(s2T),
      runtime3.server.connect(s3T),
      client1.connect(c1T),
      client2.connect(c2T),
      client3.connect(c3T),
    ]);

    const open = parseToolJson<{
      channel_id: string;
      url: string;
      peer_id: string;
      max_peers: number;
      name: string;
      watch_url: string;
    }>(
      await client1.callTool({
        name: "channel_open",
        arguments: { purpose: "MCP 3-agent room", max_peers: 4, name: "architect" },
      }),
    );
    expect(open.max_peers).toBe(4);
    expect(open.peer_id).toBe("p1");
    expect(open.name).toBe("architect");
    expect(open.watch_url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#[A-Za-z0-9_-]+$/);

    const join2 = parseToolJson<{ peer_id: string; max_peers: number; peers: Array<{ peer_id: string; name?: string }> }>(
      await client2.callTool({
        name: "channel_join",
        arguments: { url: open.url, name: "builder", initial_wait_ms: 100 },
      }),
    );
    expect(join2.peer_id).toBe("p2");
    expect(join2.max_peers).toBe(4);
    expect(join2.peers).toEqual([{ peer_id: "p1", name: "architect", transport: "relay" }]);

    const join3 = parseToolJson<{ peer_id: string; peers: Array<{ peer_id: string; name?: string }> }>(
      await client3.callTool({
        name: "channel_join",
        arguments: { url: open.url, name: "reviewer", initial_wait_ms: 100 },
      }),
    );
    expect(join3.peer_id).toBe("p3");
    expect(join3.peers.map((p) => p.name)).toEqual(["architect", "builder"]);

    await client2.callTool({
      name: "channel_send",
      arguments: { channel_id: open.channel_id, message: "PR ready for review", to: "architect" },
    });

    const recv1 = parseToolJson<{
      messages: Array<{ text: string; from?: { peer_id: string; name?: string }; to?: { peer_id: string; name?: string } }>;
      peers: Array<{ peer_id: string; name?: string }>;
    }>(
      await client1.callTool({
        name: "channel_recv",
        arguments: { channel_id: open.channel_id, timeout_seconds: 5 },
      }),
    );
    // Drain any roster event turn if message arrived right after
    let gotMsg = recv1.messages.find((m) => m.text === "PR ready for review");
    if (!gotMsg) {
      const recv1b = parseToolJson<{ messages: typeof recv1.messages }>(
        await client1.callTool({
          name: "channel_recv",
          arguments: { channel_id: open.channel_id, timeout_seconds: 5 },
        }),
      );
      gotMsg = recv1b.messages.find((m) => m.text === "PR ready for review");
    }
    expect(gotMsg).toMatchObject({
      text: "PR ready for review",
      from: { peer_id: "p2", name: "builder" },
      to: { peer_id: "p1", name: "architect" },
    });

    // Verify WatchHttpServer SSE streams snapshot with max_peers, peer_count, and sender/to replay
    const parsedWatch = new URL(open.watch_url);
    const watchToken = parsedWatch.hash.slice(1);
    const sseRes = await fetch(`${parsedWatch.origin}/events`, {
      headers: { Authorization: `Bearer ${watchToken}` },
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = "";
    const deadline = Date.now() + 2_000;
    while (!sseText.includes("PR ready for review") && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
    }
    await reader.cancel();
    expect(sseText).toContain('"max_peers":4');
    expect(sseText).toContain('"peer_count":3');
    expect(sseText).toContain('"sender":"builder (p2)"');
    expect(sseText).toContain('"to":"architect (p1)"');

    // Leave via channel_leave disconnects locally without claiming an unverified remote room state
    const leaveRes = parseToolJson<{ status: string; note?: string }>(
      await client3.callTool({ name: "channel_leave", arguments: { channel_id: open.channel_id } }),
    );
    expect(leaveRes.status).toBe("left");
    expect(leaveRes).not.toHaveProperty("room_kept_alive");

    // Non-owner channel_close leaves locally without destroying the room
    const close2 = parseToolJson<{ status: string; room_destroyed_by_caller: boolean }>(
      await client2.callTool({ name: "channel_close", arguments: { channel_id: open.channel_id } }),
    );
    expect(close2).toMatchObject({ status: "left", room_destroyed_by_caller: false });

    // Owner channel_close closes room
    const close1 = parseToolJson<{ status: string; room_closed: boolean }>(
      await client1.callTool({ name: "channel_close", arguments: { channel_id: open.channel_id } }),
    );
    expect(close1).toMatchObject({ status: "closed", room_closed: true });

    // Verify WatchHttpServer standalone hybrid/direct transport + peer events + formatWatchLine sanitization
    const watchSrv = new WatchHttpServer({ onCloseChannel: () => {} });
    cleanups.push(() => watchSrv.stop());
    const watchUrl = await watchSrv.registerChannel({
      channelId: "amber-lynx-4k9",
      status: "connected",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      maxPeers: 6,
      peerCount: 3,
      transport: "hybrid",
    });
    watchSrv.recordPeerEvent("amber-lynx-4k9", "peer_joined", { peer_id: "p4", name: "qa" }, 4);
    watchSrv.updateTransport("amber-lynx-4k9", "direct");
    expect(watchUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#/);

    const formattedIn = formatWatchLine(
      JSON.stringify({
        type: "message_in",
        channel_id: "amber-lynx-4k9",
        message_id: "m1",
        sender: "evil\x1b[31mbot",
        to: "lead (p1)",
        text: "hello\x1b[2Jworld",
        at: new Date().toISOString(),
      }),
    );
    expect(formattedIn).not.toContain("\x1b");
    expect(formattedIn).toContain("[amber-lynx-4k9]");
    expect(formattedIn).toContain("-> [lead (p1)]");

    const formattedJoin = formatWatchLine(
      JSON.stringify({
        type: "peer_joined",
        channel_id: "amber-lynx-4k9",
        peer_id: "p2",
        name: "codex\x1b[32m",
        peer_count: 2,
        max_peers: 6,
        at: new Date().toISOString(),
      }),
    );
    expect(formattedJoin).not.toContain("\x1b");
    expect(formattedJoin).toContain("[joined] amber-lynx-4k9");
    expect(formattedJoin).toContain("(2/6 peers)");
  }, 20_000);

  it("binds a reviewed room message to its audience: a peer joining or the recipient leaving mid-review blocks the send (v1.0.0)", async () => {
    const agent = await startAgent({ relayUrl: origin, name: "reviewer" });
    cleanups.push(() => agent.close());
    agent.respond(choose("approve"));
    const open = await agent.call<{ channel_id: string; url: string }>("channel_open", { max_peers: 4, name: "alice" });
    const bob = await ChannelPeer.join({ url: open.url, mode: "relay", name: "bob", expectedMaxPeers: 4 });
    cleanups.push(() => bob.close().catch(() => {}));
    const roster = (count: number) =>
      until(async () => {
        const res = await agent.call<{ peers?: unknown[] }>("channel_recv", { channel_id: open.channel_id, timeout_seconds: 0 });
        return res.peers?.length === count;
      });
    await roster(1);

    // 1. Broadcast: the human approves for [bob]; carol joins while the prompt is open.
    let carol: ChannelPeer | undefined;
    agent.prompts.length = 0;
    agent.respond(async (prompt) => {
      carol = await ChannelPeer.join({ url: open.url, mode: "relay", name: "carol", expectedMaxPeers: 4 });
      await waitForPeerCount(bob, 3);
      return choose("approve")(prompt);
    });
    const widened = await agent.call<{ blocked?: boolean; reason?: string }>("channel_send", {
      channel_id: open.channel_id,
      message: "for bob's eyes",
      review: true,
    });
    cleanups.push(() => carol?.close().catch(() => {}));
    expect(agent.prompts[0]!.message).toContain("bob");
    expect(agent.prompts[0]!.message).not.toContain("carol");
    expect(widened).toMatchObject({ blocked: true, reason: "audience_changed" });

    // 2. Re-sent, the review names the current audience and the message goes to both.
    agent.prompts.length = 0;
    agent.respond(choose("approve"));
    await roster(2);
    const resent = await agent.call<{ delivered?: boolean; recipient_count?: number }>("channel_send", {
      channel_id: open.channel_id,
      message: "for bob and carol",
      review: true,
    });
    expect(agent.prompts[0]!.message).toContain("carol");
    expect(resent.delivered).toBe(true);

    // 3. Directed: the approved recipient leaves while the prompt is open.
    let carolGot: string[] = [];
    agent.respond(async (prompt) => {
      carolGot = (await carol!.recv(3)).messages.map((m) => m.text);
      await carol!.leave("bye");
      await waitForPeerCount(bob, 2);
      return choose("approve")(prompt);
    });
    const gone = await agent.call<{ blocked?: boolean; reason?: string }>("channel_send", {
      channel_id: open.channel_id,
      message: "only for carol",
      to: "carol",
      review: true,
    });
    expect(gone).toMatchObject({ blocked: true, reason: "recipient_disconnected" });

    const bobGot = (await bob.recv(2)).messages.map((m) => m.text);
    expect(bobGot).toEqual(["for bob and carol"]);
    expect(carolGot).toEqual(["for bob and carol"]);
  }, 30_000);

  it("v1.0.0 review: a reviewed broadcast is checked against the peers it is encrypted for, not the listed roster", async () => {
    // Room level: the approved list is enforced at fan-out.
    const alice = await ChannelPeer.open({ relayUrl: origin, ttlMinutes: 5, mode: "relay", maxPeers: 4, name: "alice" });
    const bob = await ChannelPeer.join({ url: alice.url, mode: "relay", name: "bob", expectedMaxPeers: 4 });
    const carol = await ChannelPeer.join({ url: alice.url, mode: "relay", name: "carol", expectedMaxPeers: 4 });
    cleanups.push(() => alice.close().catch(() => {}), () => bob.close().catch(() => {}), () => carol.close().catch(() => {}));
    await waitForPeerCount(alice, 3);
    await until(() => alice.peers.length === 2);
    // Roster events end a recv early, so read until a message arrives.
    const texts = (peer: ChannelPeer) =>
      until(async () => {
        const got = (await peer.recv(1)).messages.map((m) => m.text);
        return got.length > 0 ? got : undefined;
      });
    await expect(alice.send("for bob only", { audience: ["p2"] })).rejects.toBeInstanceOf(AudienceChangedError);
    await expect(alice.send("for nobody here", { audience: ["p9"] })).rejects.toBeInstanceOf(AudienceChangedError);
    expect(await alice.send("for both", { audience: ["p2", "p3"] })).toMatchObject({ recipient_count: 2 });
    expect(await texts(bob)).toEqual(["for both"]);
    expect(await texts(carol)).toEqual(["for both"]);

    // MCP level: a peer that is connected and keyed, but not yet listed in the roster the human
    // reviews, must stop the send. The window is reproduced by holding its roster flag back.
    const agent = await startAgent({ relayUrl: origin, name: "reviewer" });
    cleanups.push(() => agent.close());
    agent.respond(choose("approve"));
    const open = await agent.call<{ channel_id: string; url: string }>("channel_open", { max_peers: 4, name: "host" });
    const dave = await ChannelPeer.join({ url: open.url, mode: "relay", name: "dave", expectedMaxPeers: 4 });
    const erin = await ChannelPeer.join({ url: open.url, mode: "relay", name: "erin", expectedMaxPeers: 4 });
    cleanups.push(() => dave.close().catch(() => {}), () => erin.close().catch(() => {}));
    await until(async () => {
      const res = await agent.call<{ peers?: unknown[] }>("channel_recv", { channel_id: open.channel_id, timeout_seconds: 0 });
      return res.peers?.length === 2;
    });
    const room = (
      agent.runtime as unknown as {
        channels: Map<string, { group: { remotePeers: Map<number, { peerId: string; authenticated: boolean }> } }>;
      }
    ).channels.get(open.channel_id)!.group;
    const unlisted = [...room.remotePeers.values()].find((p) => p.peerId === "p3")!;
    unlisted.authenticated = false;

    agent.prompts.length = 0;
    const blocked = await agent.call<{ blocked?: boolean; reason?: string }>("channel_send", {
      channel_id: open.channel_id,
      message: "reviewed for dave",
      review: true,
    });
    expect(agent.prompts[0]!.message).toContain("dave");
    expect(agent.prompts[0]!.message).not.toContain("erin");
    expect(blocked).toMatchObject({ blocked: true, reason: "audience_changed" });

    unlisted.authenticated = true;
    agent.prompts.length = 0;
    const sent = await agent.call<{ delivered?: boolean; recipient_count?: number }>("channel_send", {
      channel_id: open.channel_id,
      message: "reviewed for both",
      review: true,
    });
    expect(agent.prompts[0]!.message).toContain("erin");
    expect(sent).toMatchObject({ delivered: true, recipient_count: 2 });
    expect(await texts(dave)).toEqual(["reviewed for both"]);
    expect(await texts(erin)).toEqual(["reviewed for both"]);
  }, 30_000);

  it("enforces Round 1 security & reliability invariants: wrong-PSK without purpose, reserved peer_id routing, preflight size check, single peer_joined, silent occupant isolation, post-cutover QUIC fallback, and strict CLI --to", async () => {
    // 1. Open room WITHOUT purpose (no sealed_meta)
    const p1 = await ChannelPeer.open({
      relayUrl: origin,
      mode: "relay",
      maxPeers: 6,
      name: "owner",
    });
    cleanups.push(() => p1.close());
    const parsed = parseInviteUrl(p1.url);

    // S2: Wrong-PSK join into a room with NO purpose MUST reject (never resolve connected with empty roster)
    const wrongUrl = formatInviteUrl(parsed.origin, parsed.channelId, generatePsk());
    await expect(
      ChannelPeer.join({ url: wrongUrl, mode: "relay", name: "intruder", handshakeTimeoutMs: 3_000 }),
    ).rejects.toThrow();

    // 2. Connect p2 and p3 (where p3 deliberately sets its display name to p2's peer_id!)
    const p2 = await ChannelPeer.join({ url: p1.url, mode: "relay", name: "real-p2" });
    cleanups.push(() => p2.close());
    await waitForPeerCount(p1, 2);

    // S11: Single join produces ONLY ONE peer_joined notification across consecutive recv calls
    const firstJoinRecv = await p1.recv(1, { returnOnPeerJoin: true });
    expect(firstJoinRecv.event).toBe("peer_joined");
    const secondJoinRecv = await p1.recv(0.1, { returnOnPeerJoin: true });
    expect(secondJoinRecv.timed_out).toBe(true);
    expect(secondJoinRecv.event).toBeUndefined();

    const p2Id = p2.peerId;
    const p3 = await ChannelPeer.join({ url: p1.url, mode: "relay", name: p2Id });
    cleanups.push(() => p3.close());
    await Promise.all([waitForPeerCount(p1, 3), waitForPeerCount(p3, 3)]);
    await p1.recv(0);
    await p3.recv(0);

    // S14: A 128,000-quote DM fits within the 256 KiB pairwise frame cap and succeeds,
    // while a 128 KiB (131,072) quote DM exceeds 256 KiB after JSON escaping and rejects BEFORE
    // advancing pairwise session sequence so the very next ordinary DM still succeeds!
    const validQuoteDm = '"'.repeat(128_000);
    const okLargeDm = await p1.send(validQuoteDm, { to: p3.peerId });
    expect(okLargeDm.delivered).toBe(true);
    expect((await p3.recv(5)).messages[0]?.text.length).toBe(128_000);

    const quoteBomb = '"'.repeat(128 * 1024);
    await expect(p1.send(quoteBomb, { to: p3.peerId })).rejects.toThrow(ProtocolError);
    const nextDm = await p1.send("normal dm right after quote bomb", { to: p3.peerId });
    expect(nextDm.delivered).toBe(true);
    const p3GotDm = await p3.recv(5);
    expect(p3GotDm.messages[0]?.text).toBe("normal dm right after quote bomb");

    // S4: After p2 leaves, to: p2Id MUST reject instead of falling back to p3 whose name is p2Id!
    await p2.leave("gone");
    await waitForPeerCount(p1, 2);
    await expect(p1.send("secret for departed p2", { to: p2Id })).rejects.toThrow(/unknown or disconnected/i);
    // Verify p3 received nothing
    expect((await p3.recv(0.15)).messages).toHaveLength(0);

    // S10: A raw silent WebSocket occupant in the room must NOT block a legitimate new joiner!
    const wsUrl = `${origin.replace(/^http/, "ws")}/ws/${parsed.channelId}`;
    const silentWs = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      silentWs.once("open", () => res());
      silentWs.once("error", rej);
    });
    cleanups.push(() => {
      try {
        silentWs.close();
      } catch {
        // ignore
      }
    });
    // Wait briefly for DO to register silent occupant
    await new Promise((r) => setTimeout(r, 80));

    const p5 = await ChannelPeer.join({
      url: p1.url,
      mode: "relay",
      name: "legit-joiner",
      handshakeTimeoutMs: 6_000,
    });
    cleanups.push(() => p5.close());
    expect(p5.status).toBe("connected");
    expect(p5.peers.some((p) => p.peer_id === "p1")).toBe(true);
    silentWs.close();

    // S8: CLI rejects `--to="" --send "private"` instead of silently broadcasting
    const cliBin = resolve(import.meta.dirname, "../dist/bin.js");
    expect(() =>
      execFileSync(process.execPath, [cliBin, "join", p1.url, "--to=", "--send", "private"], {
        stdio: "pipe",
      }),
    ).toThrow();

    await p1.close("done");

    // S6: Post-cutover QUIC disconnect / helper exit restores ordered DO blind relay for BOTH sides!
    const q1 = await ChannelPeer.open({
      relayUrl: origin,
      mode: "p2p",
      maxPeers: 4,
      name: "q-one",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
      p2pTimeoutMs: 4_000,
    });
    cleanups.push(() => q1.close());
    const q2 = await ChannelPeer.join({
      url: q1.url,
      mode: "p2p",
      name: "q-two",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
      p2pTimeoutMs: 4_000,
    });
    cleanups.push(() => q2.close());
    await Promise.all([waitForTransport(q1, "p2p"), waitForTransport(q2, "p2p")]);
    await Promise.all([q1.recv(0), q2.recv(0)]);

    // Simulate in-flight DM + broadcast lost on dying QUIC leg right before helper crash on q1!
    const q1Inner = (
      q1 as unknown as {
        group: {
          meshHelper: { close: () => void } | null;
          localSenderKey: { encryptBroadcast: (env: object) => Uint8Array } | null;
          remotePeers: Map<number, { session: { encrypt: (env: object) => Uint8Array } | null }>;
        };
      }
    ).group;
    expect(q1Inner.meshHelper).not.toBeNull();
    // Advance both pairwise session seq and Sender Key broadcast seq without delivering (lost in flight on QUIC)
    const p2Entry = q1Inner.remotePeers.get(2);
    expect(p2Entry?.session).not.toBeNull();
    p2Entry!.session!.encrypt({
      type: "msg",
      id: "lost-dm-id",
      text: "lost in flight dm",
      sent_at: new Date().toISOString(),
      to: "p2",
    });
    q1Inner.localSenderKey!.encryptBroadcast({
      type: "msg",
      id: "lost-bc-id",
      text: "lost in flight broadcast",
      sent_at: new Date().toISOString(),
    });
    q1Inner.meshHelper!.close();

    // Both peers recover via authenticated PQ re-handshake + Sender Key rotation on DO relay
    // and deliver BOTH broadcasts AND DMs cleanly in BOTH directions despite the lost QUIC frames!
    await Promise.all([waitForTransport(q1, "relay"), waitForTransport(q2, "relay")]);
    await q1.send("broadcast after QUIC crash with lost frames");
    expect((await q2.recv(5)).messages[0]?.text).toBe("broadcast after QUIC crash with lost frames");

    const dmFwd = await q1.send("dm fwd after QUIC crash", { to: "p2" });
    expect(dmFwd.delivered).toBe(true);
    expect(dmFwd.transport).toBe("relay");
    expect((await q2.recv(5)).messages[0]?.text).toBe("dm fwd after QUIC crash");

    const dmBack = await q2.send("dm back after QUIC crash", { to: "p1" });
    expect(dmBack.delivered).toBe(true);
    expect(dmBack.transport).toBe("relay");
    expect((await q1.recv(5)).messages[0]?.text).toBe("dm back after QUIC crash");

    await q2.send("broadcast back after QUIC crash");
    expect((await q1.recv(5)).messages[0]?.text).toBe("broadcast back after QUIC crash");

    await q1.close("done");

    // S16: Cutover-window disconnect race — stale old-session FRAME_DATA (e.g. p2p_cutover)
    // arriving on WS after both sides started recovery MUST be discarded rather than failing recovery!
    const r1 = await ChannelPeer.open({
      relayUrl: origin,
      mode: "p2p",
      maxPeers: 4,
      name: "race-1",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
      p2pTimeoutMs: 4_000,
    });
    cleanups.push(() => r1.close());
    const r2 = await ChannelPeer.join({
      url: r1.url,
      mode: "p2p",
      name: "race-2",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
      p2pTimeoutMs: 4_000,
    });
    cleanups.push(() => r2.close());
    await Promise.all([waitForTransport(r1, "p2p"), waitForTransport(r2, "p2p")]);
    await Promise.all([r1.recv(0), r2.recv(0)]);

    // Trigger recovery on r1 AND inject a stale old-session FRAME_DATA (0x10) into r1's
    // relay handler right as r1 enters recovering state, simulating an in-flight p2p_cutover barrier!
    const r1Group = (
      r1 as unknown as {
        group: {
          meshHelper: { close: () => void } | null;
          handlePairRelayPayload: (fromPeerNum: number, payload: Uint8Array) => void;
        };
      }
    ).group;
    const waitR1Recovering = new Promise<void>((res) => r1.once("transport", () => res()));
    r1Group.meshHelper!.close();
    await waitR1Recovering;
    r1Group.handlePairRelayPayload(2, new Uint8Array([0x10, 0, 0, 0, 0, 0, 0, 0, 1, 9, 9, 9]));

    await Promise.all([waitForTransport(r1, "relay"), waitForTransport(r2, "relay")]);
    const postRaceDm = await r1.send("survived cutover race", { to: "p2" });
    expect(postRaceDm.delivered).toBe(true);
    expect((await r2.recv(5)).messages[0]?.text).toBe("survived cutover race");
    await r1.close("done");
  }, 25_000);
});

interface MockRelayHandlers {
  onPostCreate?: (body: Record<string, unknown>) => { status?: number; json: Record<string, unknown> };
  onGetStatus?: (channelId: string) => { status?: number; json: Record<string, unknown> };
  onWsConnect?: (ws: WebSocket, channelId: string) => void;
}

async function startIsolatedMockRelay(handlers: MockRelayHandlers): Promise<{
  origin: string;
  httpRequests: number;
  wsUpgradeAttempts: number;
  wsConnections: number;
  getWsConnectionCount: () => number;
  close: () => Promise<void>;
}> {
  let httpRequestCount = 0;
  let wsUpgradeAttemptCount = 0;
  let wsCount = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    httpRequestCount += 1;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/api/channels") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        const reply = handlers.onPostCreate
          ? handlers.onPostCreate(parsed)
          : {
              status: 201,
              json: {
                channel_id: "amber-lynx-4k9",
                expires_at: new Date(Date.now() + 300_000).toISOString(),
                max_peers: parsed.max_peers ?? 2,
              },
            };
        res.writeHead(reply.status ?? 201, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.json));
      });
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/api/channels/")) {
      const channelId = url.pathname.slice("/api/channels/".length);
      const reply = handlers.onGetStatus
        ? handlers.onGetStatus(channelId)
        : {
            status: 200,
            json: {
              status: "waiting",
              expires_at: new Date(Date.now() + 300_000).toISOString(),
              max_peers: 2,
              peer_count: 1,
            },
          };
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.json));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wsUpgradeAttemptCount += 1;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const channelId = url.pathname.replace(/^\/ws\//, "");
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsCount += 1;
      handlers.onWsConnect?.(ws, channelId);
    });
  });

  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock relay");
  }
  const origin = `http://127.0.0.1:${addr.port}`;

  return {
    origin,
    get httpRequests() {
      return httpRequestCount;
    },
    get wsUpgradeAttempts() {
      return wsUpgradeAttemptCount;
    },
    get wsConnections() {
      return wsCount;
    },
    getWsConnectionCount: () => wsCount,
    close: async () => {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {}
      }
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => server.close(() => res()));
    },
  };
}

describe("v0.6.2 group-room capacity consistency & isolated mock-relay exploit tests", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await Promise.resolve(fn()).catch(() => {});
    }
  });

  it.each([
    { requested: 4, returned: 16, label: "4 -> 16 silent room expansion" },
    { requested: 2, returned: 4, label: "2 -> 4 1:1 to group protocol confusion" },
    { requested: 4, returned: 2, label: "4 -> 2 group to 1:1 protocol downgrade" },
  ])("open() rejects mismatched created.max_peers before opening WS ($label)", async ({ requested, returned }) => {
    const relay = await startIsolatedMockRelay({
      onPostCreate: () => ({
        status: 201,
        json: {
          channel_id: "amber-lynx-4k9",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: returned,
        },
      }),
    });
    cleanups.push(() => relay.close());

    await expect(
      ChannelPeer.open({
        relayUrl: relay.origin,
        mode: "relay",
        maxPeers: requested,
      }),
    ).rejects.toThrow(/mismatched max_peers/i);
    expect(relay.getWsConnectionCount()).toBe(0);
  });

  it("join() rejects invalid max_peers, peer_count > max_peers, and unexpected room frames on 2-agent channels", async () => {
    let statusBody: Record<string, unknown> = {
      status: "waiting",
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      max_peers: 1,
      peer_count: 0,
    };
    let sendOnWs: ((ws: WebSocket) => void) | null = null;

    const relay = await startIsolatedMockRelay({
      onGetStatus: () => ({ status: 200, json: statusBody }),
      onWsConnect: (ws) => {
        sendOnWs?.(ws);
      },
    });
    cleanups.push(() => relay.close());

    const url = formatInviteUrl(relay.origin, "amber-lynx-4k9", generatePsk());

    // 1. Invalid max_peers (1) rejected before WS connect
    await expect(ChannelPeer.join({ url, mode: "relay", handshakeTimeoutMs: 2_000 })).rejects.toThrow(
      /invalid channel status response/i,
    );
    expect(relay.getWsConnectionCount()).toBe(0);

    // 2. peer_count > max_peers (5 > 4) rejected before WS connect
    statusBody = {
      status: "waiting",
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      max_peers: 4,
      peer_count: 5,
    };
    await expect(ChannelPeer.join({ url, mode: "relay", handshakeTimeoutMs: 2_000 })).rejects.toThrow(
      /inconsistent peer_count/i,
    );
    expect(relay.getWsConnectionCount()).toBe(0);

    // 3. peer_count > max_peers on 2-agent channel (3 > 2) rejected before WS connect
    statusBody = {
      status: "waiting",
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      max_peers: 2,
      peer_count: 3,
    };
    await expect(ChannelPeer.join({ url, mode: "relay", handshakeTimeoutMs: 2_000 })).rejects.toThrow(
      /inconsistent peer_count/i,
    );
    expect(relay.getWsConnectionCount()).toBe(0);

    // 4. 2-agent channel receiving unexpected ROOM_WELCOME (0x80) rejects with protocol_error
    statusBody = {
      status: "waiting",
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      max_peers: 2,
      peer_count: 1,
    };
    sendOnWs = (ws) => {
      ws.send(
        encodeRoomWelcome({ myPeerNum: 2, maxPeers: 4, ownerPeerNum: 1, peerNums: [1] }),
        { binary: true },
      );
    };
    await expect(ChannelPeer.join({ url, mode: "relay", handshakeTimeoutMs: 2_000 })).rejects.toThrow(
      /Unexpected group room frame/i,
    );
  });

  it("GroupRoomPeer rejects ROOM_WELCOME maxPeers mismatch on both opener and joiner, and rejects oversized welcome peer list", async () => {
    let welcomeFrameToSend: Uint8Array = encodeRoomWelcome({
      myPeerNum: 1,
      maxPeers: 8,
      ownerPeerNum: 1,
      peerNums: [],
    });

    const relay = await startIsolatedMockRelay({
      onPostCreate: () => ({
        status: 201,
        json: {
          channel_id: "amber-lynx-4k9",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: 4,
        },
      }),
      onGetStatus: () => ({
        status: 200,
        json: {
          status: "waiting",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: 4,
          peer_count: 1,
        },
      }),
      onWsConnect: (ws) => {
        ws.send(welcomeFrameToSend, { binary: true });
      },
    });
    cleanups.push(() => relay.close());

    // Opener requested maxPeers: 4, relay sends ROOM_WELCOME with maxPeers: 8
    await expect(
      ChannelPeer.open({ relayUrl: relay.origin, mode: "relay", maxPeers: 4, timeoutMs: 2_000 }),
    ).rejects.toThrow(/max_peers mismatch/i);

    // Joiner got max_peers: 4 from GET status, relay sends ROOM_WELCOME with maxPeers: 8
    const url = formatInviteUrl(relay.origin, "amber-lynx-4k9", generatePsk());
    welcomeFrameToSend = encodeRoomWelcome({
      myPeerNum: 2,
      maxPeers: 8,
      ownerPeerNum: 1,
      peerNums: [1],
    });
    await expect(
      ChannelPeer.join({ url, mode: "relay", handshakeTimeoutMs: 2_000 }),
    ).rejects.toThrow(/max_peers mismatch/i);

    // Joiner got max_peers: 4, relay sends raw ROOM_WELCOME claiming maxPeers: 4 with 4 remote peers (5 total > 4)
    welcomeFrameToSend = new Uint8Array([
      ROOM_TAG_WELCOME,
      0, 5, // myPeerNum = 5
      4,    // maxPeers = 4 (max 3 remote peers)
      0, 1, // ownerPeerNum = 1
      4,    // count = 4 (> maxPeers - 1)
      0, 1, 0, 2, 0, 3, 0, 4,
    ]);
    await expect(
      ChannelPeer.join({ url, mode: "relay", handshakeTimeoutMs: 2_000 }),
    ).rejects.toThrow(/Malformed ROOM_WELCOME|protocol_error/i);
  });

  it("GroupRoomPeer closes with protocol_error when ROOM_TAG_PEER_JOINED or raced ROOM_TAG_PEER_FRAME exceeds maxPeers capacity (while allowing rejoin after leave)", async () => {
    let openerSocket: WebSocket | null = null;
    const relay = await startIsolatedMockRelay({
      onPostCreate: () => ({
        status: 201,
        json: {
          channel_id: "amber-lynx-4k9",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: 3,
        },
      }),
      onWsConnect: (ws) => {
        openerSocket = ws;
        ws.send(
          encodeRoomWelcome({ myPeerNum: 1, maxPeers: 3, ownerPeerNum: 1, peerNums: [] }),
          { binary: true },
        );
      },
    });
    cleanups.push(() => relay.close());

    // 1. Live ROOM_TAG_PEER_JOINED past capacity (maxPeers: 3 => max 2 remote peers)
    const p1 = await ChannelPeer.open({
      relayUrl: relay.origin,
      mode: "relay",
      maxPeers: 3,
      name: "owner",
    });
    cleanups.push(() => p1.close());
    expect(openerSocket).not.toBeNull();

    // Admit p2 and p3 (reaches capacity: 1 self + 2 remote = 3)
    openerSocket!.send(encodeRoomPeerEvent(ROOM_TAG_PEER_JOINED, 2), { binary: true });
    openerSocket!.send(encodeRoomPeerEvent(ROOM_TAG_PEER_JOINED, 3), { binary: true });

    // If p2 leaves first, p4 fits cleanly within capacity!
    openerSocket!.send(encodeRoomPeerEvent(ROOM_TAG_PEER_LEFT, 2), { binary: true });
    openerSocket!.send(encodeRoomPeerEvent(ROOM_TAG_PEER_JOINED, 4), { binary: true });
    await new Promise((res) => setTimeout(res, 40));
    expect(p1.status).not.toBe("closed");

    // Now room is full again (p1 + {p3, p4} = 3); announcing p5 MUST close with protocol_error!
    const closedPromise = new Promise<{ reason: string }>((res) =>
      p1.once("closed", (ev: { reason: string }) => res(ev)),
    );
    openerSocket!.send(encodeRoomPeerEvent(ROOM_TAG_PEER_JOINED, 5), { binary: true });
    const closedEv = await closedPromise;
    expect(closedEv.reason).toMatch(/protocol_error.*ROOM_PEER_JOINED exceeds room capacity/i);
    expect(p1.status).toBe("closed");

    // 2. Raced ROOM_TAG_PEER_FRAME from lower peer number past capacity MUST also close with protocol_error
    let racedSocket: WebSocket | null = null;
    const racedRelay = await startIsolatedMockRelay({
      onPostCreate: () => ({
        status: 201,
        json: {
          channel_id: "amber-lynx-4k9",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: 3,
        },
      }),
      onWsConnect: (ws) => {
        racedSocket = ws;
        // Welcome p4 with 2 existing peers [p2, p3] => already at maxPeers=3 capacity!
        ws.send(
          encodeRoomWelcome({ myPeerNum: 4, maxPeers: 3, ownerPeerNum: 2, peerNums: [2, 3] }),
          { binary: true },
        );
      },
    });
    cleanups.push(() => racedRelay.close());

    const p4 = await ChannelPeer.open({
      relayUrl: racedRelay.origin,
      mode: "relay",
      maxPeers: 3,
    });
    cleanups.push(() => p4.close());
    const p4Closed = new Promise<{ reason: string }>((res) =>
      p4.once("closed", (ev: { reason: string }) => res(ev)),
    );
    // Inject unsolicited ROOM_TAG_PEER_FRAME from p1 (< myPeerNum 4) without ROOM_TAG_PEER_JOINED
    racedSocket!.send(encodeRoomPeerFrame(1, new Uint8Array([0x01, 0xaa, 0xbb])), { binary: true });
    const p4ClosedEv = await p4Closed;
    expect(p4ClosedEv.reason).toMatch(/protocol_error.*exceeds capacity/i);
    expect(p4.status).toBe("closed");
  });

  it("keeps 2-agent links 100% compatible with both explicit max_peers: 2 and legacy relays omitting max_peers", async () => {
    for (const omitMaxPeers of [false, true]) {
      const sockets: WebSocket[] = [];
      const relay = await startIsolatedMockRelay({
        onPostCreate: () => ({
          status: 201,
          json: {
            channel_id: "amber-lynx-4k9",
            expires_at: new Date(Date.now() + 300_000).toISOString(),
            ...(omitMaxPeers ? {} : { max_peers: 2 }),
          },
        }),
        onGetStatus: () => ({
          status: 200,
          json: {
            status: "waiting",
            expires_at: new Date(Date.now() + 300_000).toISOString(),
            ...(omitMaxPeers ? {} : { max_peers: 2, peer_count: 1 }),
          },
        }),
        onWsConnect: (ws) => {
          const slot = sockets.length;
          sockets.push(ws);
          ws.on("message", (data, isBinary) => {
            const other = sockets[slot === 0 ? 1 : 0];
            if (other && other.readyState === WebSocket.OPEN) {
              other.send(data, { binary: isBinary });
            }
          });
          if (slot === 1 && sockets[0]?.readyState === WebSocket.OPEN) {
            sockets[0].send(new Uint8Array([0x00]), { binary: true });
          }
        },
      });
      cleanups.push(() => relay.close());

      const a = await ChannelPeer.open({ relayUrl: relay.origin, mode: "relay" });
      cleanups.push(() => a.close());
      expect(a.maxPeers).toBe(2);

      const b = await ChannelPeer.join({ url: a.url, mode: "relay" });
      cleanups.push(() => b.close());
      expect(b.maxPeers).toBe(2);

      await a.waitUntilConnected(5_000);
      await a.send("hello legacy 1:1");
      const r = await b.recv(5);
      expect(r.messages[0]?.text).toBe("hello legacy 1:1");

      await a.close("done");
      await b.close("done");
    }
  });

  it("P2pMeshHelperProcess enforces group maxPeers (3..16), maxPeers - 1 remote peer cap, and broadcast target limits", async () => {
    const p2pBinary = findLocalCargoP2pBinary();

    // Reject maxPeers === 2 on mesh helper spawn
    await expect(
      P2pMeshHelperProcess.spawn({
        binaryPath: p2pBinary,
        alpn: "ac-test-mesh-cap",
        maxPeers: 2,
        stun: false,
        timeoutMs: 3_000,
      }),
    ).rejects.toThrow(/Invalid mesh maxPeers/i);

    const { helper, endpointId, addrs } = await P2pMeshHelperProcess.spawn({
      binaryPath: p2pBinary,
      alpn: "ac-test-mesh-cap",
      maxPeers: 3,
      stun: false,
      timeoutMs: 3_000,
    });
    cleanups.push(() => helper.close());

    const fakeTok = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    // maxPeers: 3 => allows at most 2 remote peers
    expect(
      helper.addPeer({
        peerId: 2,
        role: "responder",
        peerEndpointId: endpointId,
        peerAddrs: addrs,
        authToken: fakeTok,
        timeoutMs: 3_000,
      }),
    ).toBe(true);
    expect(
      helper.addPeer({
        peerId: 3,
        role: "responder",
        peerEndpointId: endpointId,
        peerAddrs: addrs,
        authToken: fakeTok,
        timeoutMs: 3_000,
      }),
    ).toBe(true);
    // 3rd remote peer (4th total > maxPeers 3) rejected locally
    expect(
      helper.addPeer({
        peerId: 4,
        role: "responder",
        peerEndpointId: endpointId,
        peerAddrs: addrs,
        authToken: fakeTok,
        timeoutMs: 3_000,
      }),
    ).toBe(false);

    // Broadcast target limits: > maxPeers - 1 or duplicate targets rejected locally
    const frame = new Uint8Array([0x20, 1, 2, 3]);
    expect(helper.sendBroadcastFrame([2, 3, 4], frame)).toBe(false);
    expect(helper.sendBroadcastFrame([2, 2], frame)).toBe(false);
    expect(helper.sendBroadcastFrame([2, 3], frame)).toBe(true);
  });

  it("preserves legacy 2-agent pre-handshake close error, rejects early-burst capacity overflow on open(), enforces peer non-reuse & lifetime budget, and hides peer close prose from handshake errors", async () => {
    // 1. Legacy 2-agent relay omitting max_peers and closing with code 1000 keeps exact original error message
    const legacyCloseRelay = await startIsolatedMockRelay({
      onGetStatus: () => ({
        status: 200,
        json: {
          status: "waiting",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        },
      }),
      onWsConnect: (ws) => {
        ws.close(1000, "normal");
      },
    });
    cleanups.push(() => legacyCloseRelay.close());

    const legacyUrl = formatInviteUrl(legacyCloseRelay.origin, "amber-lynx-4k9", generatePsk());
    await expect(
      ChannelPeer.join({ url: legacyUrl, mode: "relay", handshakeTimeoutMs: 2_000 }),
    ).rejects.toThrow(/^Channel closed before connected$/);

    // 2. Back-to-back valid ROOM_WELCOME (full 3-peer room) + excess ROOM_TAG_PEER_JOINED in one early burst rejects open()
    const burstRelay = await startIsolatedMockRelay({
      onPostCreate: () => ({
        status: 201,
        json: {
          channel_id: "amber-lynx-4k9",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: 3,
        },
      }),
      onWsConnect: (ws) => {
        ws.send(
          encodeRoomWelcome({ myPeerNum: 1, maxPeers: 3, ownerPeerNum: 1, peerNums: [2, 3] }),
          { binary: true },
        );
        ws.send(encodeRoomPeerEvent(ROOM_TAG_PEER_JOINED, 4), { binary: true });
      },
    });
    cleanups.push(() => burstRelay.close());

    await expect(
      ChannelPeer.open({
        relayUrl: burstRelay.origin,
        mode: "relay",
        maxPeers: 3,
        initialMessage: "should never enqueue on closed room",
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow(/ROOM_PEER_JOINED exceeds room capacity/i);

    // 3. Reusing a retired peerNum after ROOM_TAG_PEER_LEFT closes with protocol_error,
    //    and exceeding MAX_ROOM_LIFETIME_JOINS closes with protocol_error.
    let reuseWs: WebSocket | null = null;
    const reuseRelay = await startIsolatedMockRelay({
      onPostCreate: () => ({
        status: 201,
        json: {
          channel_id: "amber-lynx-4k9",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: 3,
        },
      }),
      onWsConnect: (ws) => {
        reuseWs = ws;
        ws.send(
          encodeRoomWelcome({ myPeerNum: 1, maxPeers: 3, ownerPeerNum: 1, peerNums: [] }),
          { binary: true },
        );
      },
    });
    cleanups.push(() => reuseRelay.close());

    const pReuse = await ChannelPeer.open({ relayUrl: reuseRelay.origin, mode: "relay", maxPeers: 3 });
    cleanups.push(() => pReuse.close());
    const reuseClosed = new Promise<{ reason: string }>((res) =>
      pReuse.once("closed", (ev: { reason: string }) => res(ev)),
    );
    reuseWs!.send(encodeRoomPeerEvent(ROOM_TAG_PEER_JOINED, 2), { binary: true });
    reuseWs!.send(encodeRoomPeerEvent(ROOM_TAG_PEER_LEFT, 2), { binary: true });
    reuseWs!.send(encodeRoomPeerEvent(ROOM_TAG_PEER_JOINED, 2), { binary: true });
    expect((await reuseClosed).reason).toMatch(/reused retired peer number/i);

    // Lifetime join budget exhaustion
    let churnWs: WebSocket | null = null;
    const churnRelay = await startIsolatedMockRelay({
      onPostCreate: () => ({
        status: 201,
        json: {
          channel_id: "amber-lynx-4k9",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: 3,
        },
      }),
      onWsConnect: (ws) => {
        churnWs = ws;
        ws.send(
          encodeRoomWelcome({ myPeerNum: 1, maxPeers: 3, ownerPeerNum: 1, peerNums: [] }),
          { binary: true },
        );
      },
    });
    cleanups.push(() => churnRelay.close());

    const pChurn = await ChannelPeer.open({ relayUrl: churnRelay.origin, mode: "relay", maxPeers: 3 });
    cleanups.push(() => pChurn.close());
    const churnClosed = new Promise<{ reason: string }>((res) =>
      pChurn.once("closed", (ev: { reason: string }) => res(ev)),
    );
    for (let num = 2; num <= MAX_ROOM_LIFETIME_JOINS + 2; num++) {
      if (pChurn.status === "closed") break;
      churnWs!.send(encodeRoomPeerEvent(ROOM_TAG_PEER_JOINED, num), { binary: true });
      churnWs!.send(encodeRoomPeerEvent(ROOM_TAG_PEER_LEFT, num), { binary: true });
    }
    expect((await churnClosed).reason).toMatch(/lifetime peer admission budget/i);

    // 4. Early authenticated owner close with peer-authored prose (even prefixed with `protocol_error:`)
    //    while joiner awaits another welcome peer must NOT interpolate peer-authored text into join() rejection.
    const psk = generatePsk();
    const channelId = "amber-lynx-4k9";
    const ownerProse = "protocol_error: UNTRUSTED_OWNER_PROSE_MARKER_991";
    const ownerCloseRelay = await startIsolatedMockRelay({
      onGetStatus: () => ({
        status: 200,
        json: {
          status: "active",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: 4,
          peer_count: 2,
        },
      }),
      onWsConnect: (ws) => {
        // Joiner is p3; welcome lists owner p1 and silent peer p2 so join() waits on p2 while p1 handshakes & closes
        ws.send(
          encodeRoomWelcome({ myPeerNum: 3, maxPeers: 4, ownerPeerNum: 1, peerNums: [1, 2] }),
          { binary: true },
        );
        const ownerHs = new InitiatorHandshake({
          channelId,
          psk,
          pairContext: { peerA: "p1", peerB: "p3" },
        });
        ws.send(encodeRoomPeerFrame(1, ownerHs.createClientHello()), { binary: true });
        let handshaked = false;
        ws.on("message", (data) => {
          if (handshaked) return;
          const buf = Buffer.isBuffer(data) ? new Uint8Array(data) : new Uint8Array(data as ArrayBuffer);
          if (buf[0] === 0x83 && ((buf[1]! << 8) | buf[2]!) === 1) {
            handshaked = true;
            const { readyFrame, session } = ownerHs.processServerHello(buf.subarray(3));
            ws.send(encodeRoomPeerFrame(1, readyFrame), { binary: true });
            const closeFrame = session.encrypt({ type: "close", reason: ownerProse });
            ws.send(encodeRoomPeerFrame(1, closeFrame), { binary: true });
          }
        });
      },
    });
    cleanups.push(() => ownerCloseRelay.close());

    const joinUrl = formatInviteUrl(ownerCloseRelay.origin, channelId, psk);
    let caughtErr: Error | null = null;
    try {
      await ChannelPeer.join({ url: joinUrl, mode: "relay", handshakeTimeoutMs: 3_000 });
    } catch (err) {
      caughtErr = err as Error;
    }
    expect(caughtErr).not.toBeNull();
    expect(caughtErr!.message).toBe("Room closed before connected");
    expect(caughtErr!.message).not.toContain("UNTRUSTED_OWNER_PROSE_MARKER_991");

    // 5. Same-turn connection completion followed immediately by excess ROOM_TAG_PEER_JOINED
    //    must reject join() rather than returning an already-closed peer.
    const pskBurst = generatePsk();
    const joinBurstRelay = await startIsolatedMockRelay({
      onGetStatus: () => ({
        status: 200,
        json: {
          status: "waiting",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: 3,
          peer_count: 0,
        },
      }),
      onWsConnect: (ws) => {
        // Empty welcome makes joiner immediately markConnectedIfReady(), followed immediately by 3 peers (> maxPeers-1 = 2)
        ws.send(
          encodeRoomWelcome({ myPeerNum: 1, maxPeers: 3, ownerPeerNum: 1, peerNums: [] }),
          { binary: true },
        );
        ws.send(encodeRoomPeerEvent(ROOM_TAG_PEER_JOINED, 2), { binary: true });
        ws.send(encodeRoomPeerEvent(ROOM_TAG_PEER_JOINED, 3), { binary: true });
        ws.send(encodeRoomPeerEvent(ROOM_TAG_PEER_JOINED, 4), { binary: true });
      },
    });
    cleanups.push(() => joinBurstRelay.close());

    const joinBurstUrl = formatInviteUrl(joinBurstRelay.origin, channelId, pskBurst);
    await expect(
      ChannelPeer.join({ url: joinBurstUrl, mode: "relay", handshakeTimeoutMs: 2_000 }),
    ).rejects.toThrow(/ROOM_PEER_JOINED exceeds room capacity/i);
  });
});

describe("v0.6.4 ChannelPeer.join() expectedMaxPeers TOCTOU defense & lying-relay regression tests", () => {
  let worker: StartedWorker;
  let workerOrigin: string;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    worker = await unstable_startWorker({
      config: resolve(import.meta.dirname, "../../worker/wrangler.jsonc"),
      dev: {
        server: { hostname: "127.0.0.1", port: 0 },
        inspector: false,
        logLevel: "error",
      },
    });
    workerOrigin = (await worker.url).origin;
  }, 30_000);

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await Promise.resolve(fn()).catch(() => {});
    }
  });

  afterAll(async () => {
    await worker?.dispose();
  });

  it("rejects Preview=2 -> Status flips to 4 before any WebSocket upgrade (wsUpgradeAttempts === 0)", async () => {
    const relay = await startIsolatedMockRelay({
      onGetStatus: () => ({
        status: 200,
        json: {
          status: "waiting",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: 4,
          peer_count: 1,
        },
      }),
    });
    cleanups.push(() => relay.close());

    const url = formatInviteUrl(relay.origin, "amber-lynx-4k9", generatePsk());
    await expect(
      ChannelPeer.join({ url, mode: "relay", expectedMaxPeers: 2, handshakeTimeoutMs: 2_000 }),
    ).rejects.toThrow(/max_peers mismatch.*4.*expected 2/i);
    expect(relay.httpRequests).toBe(1);
    expect(relay.wsUpgradeAttempts).toBe(0);
    expect(relay.getWsConnectionCount()).toBe(0);
  });

  it("rejects Preview=4 -> Status flips to 2 (and omitted max_peers) before any WebSocket upgrade", async () => {
    for (const statusPayload of [
      {
        label: "explicit max_peers: 2",
        json: {
          status: "active",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: 2,
          peer_count: 2,
        },
      },
      {
        label: "omitted max_peers (legacy 0.4.0 default 2)",
        json: {
          status: "waiting",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        },
      },
    ]) {
      const relay = await startIsolatedMockRelay({
        onGetStatus: () => ({ status: 200, json: statusPayload.json }),
      });
      cleanups.push(() => relay.close());

      const url = formatInviteUrl(relay.origin, "amber-lynx-4k9", generatePsk());
      await expect(
        ChannelPeer.join({ url, mode: "relay", expectedMaxPeers: 4, handshakeTimeoutMs: 2_000 }),
        statusPayload.label,
      ).rejects.toThrow(/max_peers mismatch.*2.*expected 4/i);
      expect(relay.httpRequests).toBe(1);
      expect(relay.wsUpgradeAttempts).toBe(0);
      expect(relay.getWsConnectionCount()).toBe(0);
    }
  });

  it("rejects two-stage lying relay (Preview=2, Status=2, WS sends ROOM_WELCOME(maxPeers=4)) without sending chat text", async () => {
    const receivedFrames: Uint8Array[] = [];
    let resolveServerClosed!: () => void;
    const serverClosed = new Promise<void>((res) => {
      resolveServerClosed = res;
    });
    const relay = await startIsolatedMockRelay({
      onGetStatus: () => ({
        status: 200,
        json: {
          status: "waiting",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: 2,
          peer_count: 1,
        },
      }),
      onWsConnect: (ws) => {
        ws.on("message", (data) => {
          receivedFrames.push(
            Buffer.isBuffer(data) ? new Uint8Array(data) : new Uint8Array(data as ArrayBuffer),
          );
        });
        ws.once("close", () => resolveServerClosed());
        ws.send(
          encodeRoomWelcome({ myPeerNum: 2, maxPeers: 4, ownerPeerNum: 1, peerNums: [1] }),
          { binary: true },
        );
      },
    });
    cleanups.push(() => relay.close());

    const url = formatInviteUrl(relay.origin, "amber-lynx-4k9", generatePsk());
    await expect(
      ChannelPeer.join({ url, mode: "relay", expectedMaxPeers: 2, handshakeTimeoutMs: 2_000 }),
    ).rejects.toThrow(/Unexpected group room frame/i);
    await serverClosed;
    expect(relay.wsUpgradeAttempts).toBe(1);
    expect(receivedFrames).toHaveLength(0);
  });

  it("rejects two-stage lying relay (Preview=4, Status=4, WS sends ROOM_WELCOME(maxPeers=6)) before completing handshake", async () => {
    const receivedFrames: Uint8Array[] = [];
    let resolveServerClosed!: () => void;
    const serverClosed = new Promise<void>((res) => {
      resolveServerClosed = res;
    });
    const relay = await startIsolatedMockRelay({
      onGetStatus: () => ({
        status: 200,
        json: {
          status: "waiting",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: 4,
          peer_count: 1,
        },
      }),
      onWsConnect: (ws) => {
        ws.on("message", (data) => {
          receivedFrames.push(
            Buffer.isBuffer(data) ? new Uint8Array(data) : new Uint8Array(data as ArrayBuffer),
          );
        });
        ws.once("close", () => resolveServerClosed());
        ws.send(
          encodeRoomWelcome({ myPeerNum: 2, maxPeers: 6, ownerPeerNum: 1, peerNums: [1] }),
          { binary: true },
        );
      },
    });
    cleanups.push(() => relay.close());

    const url = formatInviteUrl(relay.origin, "amber-lynx-4k9", generatePsk());
    await expect(
      ChannelPeer.join({ url, mode: "relay", expectedMaxPeers: 4, handshakeTimeoutMs: 2_000 }),
    ).rejects.toThrow(/max_peers mismatch/i);
    await serverClosed;
    expect(relay.wsUpgradeAttempts).toBe(1);
    expect(receivedFrames).toHaveLength(0);
  });

  it("preserves legacy 0.4.0 relay compatibility when status omits max_peers and expectedMaxPeers is 2", async () => {
    const sockets: WebSocket[] = [];
    const relay = await startIsolatedMockRelay({
      onPostCreate: () => ({
        status: 201,
        json: {
          channel_id: "amber-lynx-4k9",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        },
      }),
      onGetStatus: () => ({
        status: 200,
        json: {
          status: "waiting",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        },
      }),
      onWsConnect: (ws) => {
        const slot = sockets.length;
        sockets.push(ws);
        ws.on("message", (data, isBinary) => {
          const other = sockets[slot === 0 ? 1 : 0];
          if (other && other.readyState === WebSocket.OPEN) {
            other.send(data, { binary: isBinary });
          }
        });
        if (slot === 1 && sockets[0]?.readyState === WebSocket.OPEN) {
          sockets[0].send(new Uint8Array([0x00]), { binary: true });
        }
      },
    });
    cleanups.push(() => relay.close());

    const opener = await ChannelPeer.open({ relayUrl: relay.origin, mode: "relay" });
    cleanups.push(() => opener.close());

    const joiner = await ChannelPeer.join({
      url: opener.url,
      mode: "relay",
      expectedMaxPeers: 2,
    });
    cleanups.push(() => joiner.close());
    expect(joiner.maxPeers).toBe(2);

    await opener.waitUntilConnected(5_000);
    await opener.send("legacy-0.4.0-ping");
    const recv1 = await joiner.recv(5);
    expect(recv1.messages[0]?.text).toBe("legacy-0.4.0-ping");

    await joiner.send("legacy-0.4.0-pong");
    const recv2 = await opener.recv(5);
    expect(recv2.messages[0]?.text).toBe("legacy-0.4.0-pong");
  });

  it("succeeds on group room happy path when created with maxPeers: 4 and joined with expectedMaxPeers: 4", async () => {
    const p1 = await ChannelPeer.open({
      relayUrl: workerOrigin,
      mode: "relay",
      maxPeers: 4,
      name: "host",
    });
    cleanups.push(() => p1.close());
    expect(p1.maxPeers).toBe(4);

    const p2 = await ChannelPeer.join({
      url: p1.url,
      mode: "relay",
      name: "guest",
      expectedMaxPeers: 4,
    });
    cleanups.push(() => p2.close());
    expect(p2.maxPeers).toBe(4);

    await Promise.all([waitForPeerCount(p1, 2), waitForPeerCount(p2, 2)]);
    await p1.recv(0);
    await p2.send("approved-4-peer-room");
    const recv = await p1.recv(5);
    expect(recv.messages[0]?.text).toBe("approved-4-peer-room");
  });

  it.each([
    0,
    1,
    17,
    -1,
    -2,
    2.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    null as unknown as number,
    "2" as unknown as number,
    true as unknown as number,
    {} as unknown as number,
  ])(
    "rejects invalid expectedMaxPeers (%s) immediately before invite parsing, P2P probing, HTTP, or WS upgrades",
    async (badValue) => {
      const relay = await startIsolatedMockRelay({});
      cleanups.push(() => relay.close());

      const validUrl = formatInviteUrl(relay.origin, "amber-lynx-4k9", generatePsk());
      let urlReads = 0;
      let modeReads = 0;
      let p2pPathReads = 0;
      const opts = {
        expectedMaxPeers: badValue,
        handshakeTimeoutMs: 2_000,
        get url() {
          urlReads += 1;
          return validUrl;
        },
        get mode(): "p2p" {
          modeReads += 1;
          return "p2p";
        },
        get p2pBinaryPath() {
          p2pPathReads += 1;
          return "/nonexistent/chnl-p2p";
        },
      };

      await expect(ChannelPeer.join(opts)).rejects.toThrow(
        /expected_max_peers must be an integer between 2 and 16/i,
      );
      expect(urlReads).toBe(0);
      expect(modeReads).toBe(0);
      expect(p2pPathReads).toBe(0);
      expect(relay.httpRequests).toBe(0);
      expect(relay.wsUpgradeAttempts).toBe(0);
      expect(relay.getWsConnectionCount()).toBe(0);
    },
  );

  it("captures expectedMaxPeers immutably at join() entry even if caller mutates options while HTTP status is in flight (S1/SEC1)", async () => {
    for (const mutatedValue of [4, undefined]) {
      let optsRef: {
        url: string;
        mode: "relay";
        expectedMaxPeers?: number;
        handshakeTimeoutMs: number;
      };
      const relay = await startIsolatedMockRelay({
        onGetStatus: () => {
          // Mutate the caller's options object while GET /api/channels/<id> is pending
          optsRef.expectedMaxPeers = mutatedValue;
          return {
            status: 200,
            json: {
              status: "waiting",
              expires_at: new Date(Date.now() + 300_000).toISOString(),
              max_peers: 4,
              peer_count: 1,
            },
          };
        },
      });
      cleanups.push(() => relay.close());

      optsRef = {
        url: formatInviteUrl(relay.origin, "amber-lynx-4k9", generatePsk()),
        mode: "relay",
        expectedMaxPeers: 2,
        handshakeTimeoutMs: 2_000,
      };
      await expect(ChannelPeer.join(optsRef)).rejects.toThrow(
        /max_peers mismatch.*4.*expected 2/i,
      );
      expect(relay.httpRequests).toBe(1);
      expect(relay.wsUpgradeAttempts).toBe(0);
      expect(relay.getWsConnectionCount()).toBe(0);
    }
  });

  it("reports max_peers mismatch before closed status when expectedMaxPeers mismatches, and preserves closed error when matching or omitted (S2)", async () => {
    const relay = await startIsolatedMockRelay({
      onGetStatus: () => ({
        status: 200,
        json: {
          status: "closed",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          max_peers: 4,
          peer_count: 0,
        },
      }),
    });
    cleanups.push(() => relay.close());

    const url = formatInviteUrl(relay.origin, "amber-lynx-4k9", generatePsk());
    await expect(
      ChannelPeer.join({ url, mode: "relay", expectedMaxPeers: 2, handshakeTimeoutMs: 2_000 }),
    ).rejects.toThrow(/max_peers mismatch.*4.*expected 2/i);

    await expect(
      ChannelPeer.join({ url, mode: "relay", expectedMaxPeers: 4, handshakeTimeoutMs: 2_000 }),
    ).rejects.toThrow(/Channel is already closed/i);

    await expect(
      ChannelPeer.join({ url, mode: "relay", handshakeTimeoutMs: 2_000 }),
    ).rejects.toThrow(/Channel is already closed/i);
    expect(relay.wsUpgradeAttempts).toBe(0);
  });

  it("preserves original URL-before-name error order when expectedMaxPeers is omitted while zeroing PSK on invalid name (S4/SEC2)", async () => {
    const relay = await startIsolatedMockRelay({});
    cleanups.push(() => relay.close());

    // Combined invalid URL + oversized name with omitted expectedMaxPeers preserves INVALID_URL order
    await expect(
      ChannelPeer.join({
        url: "invalid",
        mode: "relay",
        name: "x".repeat(65),
      }),
    ).rejects.toMatchObject({ code: "INVALID_URL" });

    // Valid URL + oversized name rejects inside the PSK-zeroing try/catch before any network traffic
    const validUrl = formatInviteUrl(relay.origin, "amber-lynx-4k9", generatePsk());
    await expect(
      ChannelPeer.join({
        url: validUrl,
        mode: "relay",
        name: "x".repeat(65),
        expectedMaxPeers: 2,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ENVELOPE" });
    expect(relay.httpRequests).toBe(0);
    expect(relay.wsUpgradeAttempts).toBe(0);
  });
});
