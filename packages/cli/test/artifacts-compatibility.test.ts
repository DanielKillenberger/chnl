// File transfer next to clients that predate it, in rooms of every size, and on both transports.
// Runs against the real Worker relay (Miniflare) and the locally built chnl-p2p helper.

import {
  ARTIFACT_CAP_ACK_ID,
  type ChannelSession,
  deriveRelayEndpoints,
  parseInviteUrl,
  ResponderHandshake,
  toBase64Url,
} from "@agentchannel/protocol";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { unstable_startWorker } from "wrangler";
import { type ArtifactEvent, ChannelPeer, setP2pBinaryOverrideForTests } from "../src/index.js";
import { choose, makeRoots, openWatchStream, startAgent, type TestAgent, until } from "./harness.js";

type StartedWorker = Awaited<ReturnType<typeof unstable_startWorker>>;

interface View {
  artifact_id: string;
  state: string;
  name: string;
  size: number;
  reason?: string;
  blocked?: boolean;
  error?: string;
  path?: string;
  from?: { peer_id: string; name?: string };
  to?: { peer_id: string; name?: string };
}

interface Opened {
  channel_id: string;
  url: string;
}

function findP2pBinary(): string {
  const exe = process.platform === "win32" ? "chnl-p2p.exe" : "chnl-p2p";
  for (const profile of ["release", "debug"]) {
    const candidate = resolve(import.meta.dirname, "../../../crates/chnl-p2p/target", profile, exe);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("chnl-p2p binary not found. Run cargo build --manifest-path crates/chnl-p2p/Cargo.toml first.");
}

describe("file transfer compatibility: older peers, room sizes, relay and P2P", () => {
  let worker: StartedWorker;
  let origin: string;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    worker = await unstable_startWorker({
      config: resolve(import.meta.dirname, "../../worker/wrangler.jsonc"),
      dev: { server: { hostname: "127.0.0.1", port: 0 }, inspector: false, logLevel: "error" },
    });
    origin = (await worker.url).origin;
  }, 30_000);

  afterEach(async () => {
    setP2pBinaryOverrideForTests(null);
    while (cleanups.length > 0) {
      await Promise.resolve(cleanups.pop()!()).catch(() => {});
    }
  });

  afterAll(async () => {
    await worker?.dispose();
  });

  /** An MCP agent with both roots, whose human approves everything. */
  async function agent(name: string, options: Parameters<typeof startAgent>[0] = {}) {
    const roots = makeRoots();
    const mcp = await startAgent({ relayUrl: origin, name, ...roots, ...options });
    mcp.respond(choose("approve"));
    cleanups.push(() => mcp.close(), roots.cleanup);
    return { mcp, ...roots };
  }

  /** `channel_share`, retried only while the peer's capability advertisement is still in flight. */
  function share(sender: TestAgent, args: Record<string, unknown>): Promise<View> {
    return until(async () => {
      const res = await sender.call<View>("channel_share", args);
      return res.reason === "artifact_unsupported" ? undefined : res;
    });
  }

  async function nextOffer(receiver: TestAgent, channelId: string): Promise<View> {
    return until(async () => {
      const res = await receiver.call<{ artifacts?: View[] }>("channel_recv", { channel_id: channelId, timeout_seconds: 0 });
      return (res.artifacts ?? []).find((a) => a.state === "offered");
    });
  }

  /** Full round trip: share, see the offer, save it, and compare the bytes on disk. */
  async function transfer(
    sender: { mcp: TestAgent; exportDir: string },
    receiver: { mcp: TestAgent; importDir: string },
    channelId: string,
    body: string,
    to?: string,
  ): Promise<View> {
    const file = `note-${readdirSync(sender.exportDir).length}.md`;
    writeFileSync(join(sender.exportDir, file), body);
    const offered = await share(sender.mcp, { channel_id: channelId, path: file, ...(to ? { to } : {}) });
    expect(offered).toMatchObject({ state: "offered", size: Buffer.byteLength(body) });
    const incoming = await nextOffer(receiver.mcp, channelId);
    const saved = await receiver.mcp.call<View>("channel_receive", {
      channel_id: channelId,
      artifact_id: incoming.artifact_id,
      action: "save",
    });
    expect(saved.state).toBe("saved");
    expect(readFileSync(saved.path!, "utf8")).toBe(body);
    return incoming;
  }

  /** Waits until the agent's room roster lists `others` remote peers. */
  async function rosterSize(mcp: TestAgent, channelId: string, others: number): Promise<void> {
    await until(async () => {
      const res = await mcp.call<{ peers?: unknown[] }>("channel_recv", { channel_id: channelId, timeout_seconds: 0 });
      return res.peers?.length === others;
    }, 20_000);
  }

  async function waitTransport(mcp: TestAgent, channelId: string, transport: string): Promise<void> {
    await until(async () => {
      const res = await mcp.call<{ transport?: string }>("channel_recv", { channel_id: channelId, timeout_seconds: 0 });
      return res.transport === transport;
    }, 15_000);
  }

  it("a 1:1 peer without file transfer ignores the capability ACK, is never sent an artifact envelope, and keeps chatting", async () => {
    const a = await agent("new-client");
    const open = await a.mcp.call<Opened>("channel_open", {});

    // A strict responder that only knows the v0.2–v0.6 relay envelopes: msg, ack, close.
    const parsed = parseInviteUrl(open.url);
    const ws = new WebSocket(deriveRelayEndpoints(parsed.origin, parsed.channelId).wsUrl, { perMessageDeflate: false });
    cleanups.push(() => ws.close());
    await new Promise<void>((res, rej) => {
      ws.once("open", res);
      ws.once("error", rej);
    });
    const handshake = new ResponderHandshake({ channelId: parsed.channelId, psk: parsed.psk });
    let session: ChannelSession | null = null;
    let stage: "hello" | "ready" | "open" = "hello";
    const seen: Array<{ type: string; id?: string; text?: string }> = [];
    let violation: string | null = null;
    const connected = new Promise<void>((res, rej) => {
      ws.on("message", (data) => {
        const buf = new Uint8Array(data as Buffer);
        try {
          if (stage === "hello") {
            ws.send(handshake.processClientHello(buf), { binary: true });
            stage = "ready";
          } else if (stage === "ready") {
            session = handshake.processReady(buf);
            stage = "open";
            res();
          } else if (session) {
            const env = session.decrypt(buf) as { type: string; id?: string; text?: string };
            if (env.type !== "msg" && env.type !== "ack" && env.type !== "close") {
              violation = env.type;
              ws.close(1002, "protocol_error");
              return;
            }
            seen.push(env);
            if (env.type === "msg") ws.send(session.encrypt({ type: "ack", id: env.id! }), { binary: true });
          }
        } catch (err) {
          violation = String(err);
          rej(err as Error);
        }
      });
    });
    await connected;
    await a.mcp.call("channel_recv", { channel_id: open.channel_id, timeout_seconds: 5, return_on_peer_join: true });

    // The advertisement arrives as an ACK for an id the old client never sent, which it ignores.
    await until(() => seen.some((e) => e.type === "ack" && e.id === ARTIFACT_CAP_ACK_ID));

    writeFileSync(join(a.exportDir, "plan.md"), "# plan\n");
    a.mcp.prompts.length = 0;
    const refused = await a.mcp.call<View>("channel_share", { channel_id: open.channel_id, path: "plan.md" });
    expect(refused).toMatchObject({ blocked: true, reason: "artifact_unsupported" });
    expect(a.mcp.prompts).toHaveLength(0);
    expect(a.mcp.runtime.getRetainedArtifactBytes()).toBe(0);

    // Chat is unaffected in both directions.
    expect(await a.mcp.call("channel_send", { channel_id: open.channel_id, message: "hello old client" })).toMatchObject({
      delivered: true,
    });
    ws.send(
      session!.encrypt({ type: "msg", id: "old-1", text: "hello new client", sent_at: new Date().toISOString() }),
      { binary: true },
    );
    const got = await a.mcp.call<{ messages: Array<{ text: string }>; artifacts?: unknown }>("channel_recv", {
      channel_id: open.channel_id,
      timeout_seconds: 5,
    });
    expect(got.messages.map((m) => m.text)).toEqual(["hello new client"]);
    expect(got.artifacts).toBeUndefined();

    expect(violation).toBeNull();
    expect(seen.some((e) => e.type === "msg" && e.text === "hello old client")).toBe(true);
    expect(new Set(seen.map((e) => e.type))).toEqual(new Set(["ack", "msg"]));
  }, 20_000);

  it("v1.0.0 review: an offer kept for a late listener does not outlive its sender", async () => {
    const host = await ChannelPeer.open({ relayUrl: origin, ttlMinutes: 5, mode: "relay", maxPeers: 3, name: "host" });
    // A receiver whose runtime has not attached its file-transfer listener yet.
    const receiver = await ChannelPeer.join({ url: host.url, mode: "relay", expectedMaxPeers: 3, artifactReceive: true });
    const sender = await ChannelPeer.join({ url: host.url, mode: "relay", expectedMaxPeers: 3 });
    cleanups.push(() => host.close().catch(() => {}), () => receiver.close().catch(() => {}), () => sender.close().catch(() => {}));
    await until(() => sender.artifactCapablePeerIds.includes(receiver.peerId));
    let synced = 0;
    const offerAndSync = async (id: string, from: ChannelPeer = sender) => {
      const sha = "ab".repeat(32);
      expect(from.sendArtifact(receiver.peerId, { type: "artifact_offer", id, name: `file-${sha.slice(0, 8)}.txt`, size: 3, sha256: sha })).toBe(true);
      // Frames are ordered: once this message is in, the offer before it has been handled.
      await from.send("sync", { to: receiver.peerId });
      synced += 1;
      await until(() => receiver.unreadCount >= synced);
    };
    /** How many offers the receiver is keeping, without taking them. */
    const kept = () => (receiver as unknown as { earlyArtifactOffers: unknown[] }).earlyArtifactOffers.length;

    // Control: the offer is really kept while nobody listens.
    const first = toBase64Url(randomBytes(16));
    await offerAndSync(first);
    expect(receiver.takeEarlyArtifactOffers().map((ev) => ev.envelope.id)).toEqual([first]);

    await offerAndSync(toBase64Url(randomBytes(16)));
    expect(kept()).toBe(1);
    await sender.leave("bye");
    await until(() => !receiver.peers.some((p) => p.peer_id === sender.peerId));
    expect(kept()).toBe(0);
    expect(receiver.takeEarlyArtifactOffers()).toEqual([]);

    // A replaced session drops that peer's kept offer and nobody else's.
    const second = await ChannelPeer.join({ url: host.url, mode: "relay", expectedMaxPeers: 3 });
    cleanups.push(() => second.close().catch(() => {}));
    await until(() => second.artifactCapablePeerIds.includes(receiver.peerId));
    await offerAndSync(toBase64Url(randomBytes(16)), second);
    expect(kept()).toBe(1);
    receiver.emit("artifact_peer_reset", { peer_id: host.peerId });
    expect(kept()).toBe(1);
    receiver.emit("artifact_peer_reset", { peer_id: second.peerId });
    expect(kept()).toBe(0);

    // A closed channel keeps nothing either: start from a kept offer, then close.
    await offerAndSync(toBase64Url(randomBytes(16)), second);
    expect(kept()).toBe(1);
    await receiver.close();
    expect(kept()).toBe(0);
    expect(receiver.takeEarlyArtifactOffers()).toEqual([]);
  }, 30_000);

  it("mixed-version 3-agent room over relay: `to` is mandatory, only the named peer is offered the file, older peers are refused", async () => {
    const a = await agent("alice");
    const b = await agent("bob", { enableWatchHttp: true });
    const open = await a.mcp.call<Opened>("channel_open", { max_peers: 3, name: "alice" });
    const joined = await b.mcp.call<{ watch_url?: string }>("channel_join", {
      url: open.url,
      name: "bob",
      expected_max_peers: 3,
    });
    const watch = await openWatchStream(joined.watch_url!);
    cleanups.push(() => watch.close());
    // A room member that never advertises the capability, as any pre-1.0 client would not.
    const old = await ChannelPeer.join({ url: open.url, mode: "relay", name: "carol", expectedMaxPeers: 3 });
    const oldArtifacts: ArtifactEvent[] = [];
    old.on("artifact", (ev: ArtifactEvent) => oldArtifacts.push(ev));
    cleanups.push(() => old.close().catch(() => {}));
    await rosterSize(a.mcp, open.channel_id, 2);

    writeFileSync(join(a.exportDir, "room.md"), "# room notes\n");
    const noTarget = await a.mcp.call<View>("channel_share", { channel_id: open.channel_id, path: "room.md" });
    expect(noTarget.error).toContain("`to` is required");
    const unknown = await a.mcp.call<View>("channel_share", { channel_id: open.channel_id, path: "room.md", to: "mallory" });
    expect(unknown.state).toBeUndefined();
    expect(a.mcp.runtime.getRetainedArtifactBytes()).toBe(0);

    const incoming = await transfer(a, b, open.channel_id, "# for bob only\n", "bob");
    // v1.0.0 review (invariant 16): an offer names its sender by peer id only. The display name is
    // peer-chosen text and reaches neither the agent, the save prompt, nor the Watch card.
    expect(incoming.from).toEqual({ peer_id: "p1" });
    expect(b.mcp.prompts.at(-1)?.message).toContain("From: p1");
    expect(b.mcp.prompts.at(-1)?.message).not.toContain("alice");
    const cards = watch.all.filter((e) => e.type === "artifact");
    expect(cards.length).toBeGreaterThan(0);
    expect(JSON.stringify(cards)).not.toContain("alice");
    expect(cards.every((card) => card.sender === "p1")).toBe(true);

    // The sending human's two prompts (read, then content) name the recipient by id as well.
    writeFileSync(join(a.exportDir, "reviewed.md"), "# reviewed notes\n");
    a.mcp.prompts.length = 0;
    const reviewed = await share(a.mcp, { channel_id: open.channel_id, path: "reviewed.md", to: "bob", review: true });
    expect(reviewed).toMatchObject({ state: "offered", to: { peer_id: "p2" } });
    expect(a.mcp.prompts).toHaveLength(2);
    for (const prompt of a.mcp.prompts) {
      expect(prompt.message).toContain("Recipient: p2\n");
      expect(prompt.message).not.toContain("bob");
    }
    const second = await nextOffer(b.mcp, open.channel_id);
    await b.mcp.call("channel_receive", { channel_id: open.channel_id, artifact_id: second.artifact_id, action: "decline" });

    // Carol has spoken on her pairwise session, so her (absent) advertisement cannot still be in flight.
    await old.send("carol here", { to: "alice" });
    await until(async () => {
      const res = await a.mcp.call<{ messages: Array<{ text: string }> }>("channel_recv", {
        channel_id: open.channel_id,
        timeout_seconds: 1,
      });
      return res.messages.some((m) => m.text === "carol here");
    });
    a.mcp.prompts.length = 0;
    expect(await a.mcp.call<View>("channel_share", { channel_id: open.channel_id, path: "room.md", to: "carol" })).toMatchObject({
      blocked: true,
      reason: "artifact_unsupported",
    });
    expect(a.mcp.prompts).toHaveLength(0);
    expect(oldArtifacts).toEqual([]);

    // Broadcast chat still reaches every member, including the older one.
    await a.mcp.call("channel_send", { channel_id: open.channel_id, message: "to everyone" });
    await until(() => old.drainUnread().some((m) => m.text === "to everyone"));
    expect(oldArtifacts).toEqual([]);
    expect(readdirSync(b.importDir)).toHaveLength(1);
  }, 30_000);

  it("16-agent room: a file reaches exactly the one named peer and no other member sees any artifact frame", async () => {
    const a = await agent("owner");
    const open = await a.mcp.call<Opened>("channel_open", { max_peers: 16, name: "owner" });
    const bystanders: ChannelPeer[] = [];
    const leaked: ArtifactEvent[] = [];
    for (let i = 0; i < 14; i++) {
      const peer = await ChannelPeer.join({ url: open.url, mode: "relay", artifactReceive: true, expectedMaxPeers: 16 });
      peer.on("artifact", (ev: ArtifactEvent) => leaked.push(ev));
      bystanders.push(peer);
      cleanups.push(() => peer.close().catch(() => {}));
    }
    const z = await agent("zed");
    const joined = await z.mcp.call<{ peer_id: string; peer_count: number }>("channel_join", {
      url: open.url,
      name: "zed",
      expected_max_peers: 16,
    });
    expect(joined.peer_id).toBe("p16");
    await rosterSize(a.mcp, open.channel_id, 15);

    const incoming = await transfer(a, z, open.channel_id, "sixteen agents, one recipient\n", "p16");
    expect(incoming.from?.peer_id).toBe("p1");
    await a.mcp.call("channel_send", { channel_id: open.channel_id, message: "sync point" });
    await until(() => bystanders.every((p) => p.unreadCount > 0), 10_000);
    expect(leaked).toEqual([]);
    for (const peer of bystanders) {
      expect(peer.drainUnread().map((m) => m.text)).toEqual(["sync point"]);
    }
    expect(a.mcp.runtime.getRetainedArtifactBytes()).toBe(0);
  }, 60_000);

  it("1:1 over direct P2P QUIC: the capability survives the transport upgrade and the file is saved intact", async () => {
    setP2pBinaryOverrideForTests(findP2pBinary());
    const a = await agent("p2p-a", { defaultMode: "p2p" });
    const b = await agent("p2p-b", { defaultMode: "p2p" });
    const open = await a.mcp.call<Opened>("channel_open", { mode: "p2p" });
    await b.mcp.call("channel_join", { url: open.url, mode: "p2p" });
    await Promise.all([waitTransport(a.mcp, open.channel_id, "p2p"), waitTransport(b.mcp, open.channel_id, "p2p")]);

    await transfer(a, b, open.channel_id, `${"direct quic line\n".repeat(3_000)}`);
    await transfer(b, a, open.channel_id, "and back again\n");
    const after = await a.mcp.call<{ transport: string; delivered: boolean }>("channel_send", {
      channel_id: open.channel_id,
      message: "still direct",
    });
    expect(after).toMatchObject({ transport: "p2p", delivered: true });
  }, 45_000);

  it("3-agent room over a direct P2P mesh: pairwise file transfer stays pairwise", async () => {
    setP2pBinaryOverrideForTests(findP2pBinary());
    const a = await agent("mesh-a", { defaultMode: "p2p" });
    const b = await agent("mesh-b", { defaultMode: "p2p" });
    const c = await agent("mesh-c", { defaultMode: "p2p" });
    const open = await a.mcp.call<Opened>("channel_open", { mode: "p2p", max_peers: 3, name: "a" });
    await b.mcp.call("channel_join", { url: open.url, mode: "p2p", name: "b", expected_max_peers: 3 });
    await c.mcp.call("channel_join", { url: open.url, mode: "p2p", name: "c", expected_max_peers: 3 });
    await Promise.all([a, b, c].map((p) => waitTransport(p.mcp, open.channel_id, "p2p")));

    await transfer(a, c, open.channel_id, "mesh file for c\n", "c");
    await transfer(c, b, open.channel_id, "mesh file for b\n", "b");
    expect(readdirSync(a.importDir)).toEqual([]);
    expect(readdirSync(b.importDir)).toHaveLength(1);
    expect(readdirSync(c.importDir)).toHaveLength(1);
    const bSaw = await b.mcp.call<{ artifacts?: View[] }>("channel_recv", { channel_id: open.channel_id, timeout_seconds: 0 });
    expect((bSaw.artifacts ?? []).every((v) => v.from?.peer_id !== "p1")).toBe(true);
  }, 60_000);
});
