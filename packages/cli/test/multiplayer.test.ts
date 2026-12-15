import {
  formatInviteUrl,
  generatePsk,
  LocalSenderKey,
  parseInviteUrl,
  ProtocolError,
  RemoteSenderKey,
} from "@agentchannel/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { unstable_startWorker } from "wrangler";
import {
  AgentChannelMcpRuntime,
  ChannelPeer,
  formatWatchLine,
  setP2pBinaryOverrideForTests,
  WatchHttpServer,
} from "../src/index.js";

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

  it("exposes all 6 MCP tools, streams multiplayer sender labels & hybrid/direct badges to WatchHttpServer and formatWatchLine", async () => {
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
