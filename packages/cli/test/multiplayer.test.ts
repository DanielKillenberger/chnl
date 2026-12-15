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
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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

    // Leave via channel_leave keeps room open for remaining peers
    const leaveRes = parseToolJson<{ status: string; room_kept_alive: boolean }>(
      await client3.callTool({ name: "channel_leave", arguments: { channel_id: open.channel_id } }),
    );
    expect(leaveRes).toMatchObject({ status: "left", room_kept_alive: true });

    // Non-owner channel_close leaves locally without closing room
    const close2 = parseToolJson<{ status: string; room_closed: boolean }>(
      await client2.callTool({ name: "channel_close", arguments: { channel_id: open.channel_id } }),
    );
    expect(close2).toMatchObject({ status: "left", room_closed: false });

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
});
