import {
  ChannelSession,
  deriveRelayEndpoints,
  generateChannelId,
  parseInviteUrl,
  P2P_CAP_ACK_ID,
  ResponderHandshake,
} from "@agentchannel/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import WebSocket, { WebSocketServer } from "ws";

const execFileAsync = promisify(execFile);
import {
  AgentChannelMcpRuntime,
  ChannelPeer,
  formatWatchLine,
  PACKAGE_VERSION,
  resolveChannelMode,
  resolveP2pBinary,
  resolveWatchCommand,
  setP2pBinaryOverrideForTests,
  validateP2pBinaryFile,
  WATCH_HINT,
} from "../src/index.js";
import { PLATFORM_P2P_PACKAGES } from "../src/p2p-binary.js";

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

function waitForTransport(peer: ChannelPeer, target: "p2p" | "relay", timeoutMs = 8_000): Promise<number | undefined> {
  if (peer.transport === target) {
    return Promise.resolve(peer.p2pUpgradeLatencyMs);
  }
  return new Promise((resolveWait, rejectWait) => {
    const timer = setTimeout(() => {
      peer.off("transport", onTransport);
      rejectWait(new Error(`Timed out waiting for peer transport=${target} (currently ${peer.transport})`));
    }, timeoutMs);
    timer.unref();
    const onTransport = (ev: { transport: string; latency_ms?: number }) => {
      if (ev.transport === target) {
        clearTimeout(timer);
        peer.off("transport", onTransport);
        resolveWait(ev.latency_ms);
      }
    };
    peer.on("transport", onTransport);
  });
}

function waitForRelaySocketClosed(peer: ChannelPeer, timeoutMs = 3_000): Promise<void> {
  return new Promise((resolveWait, rejectWait) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      if (!peer.isRelaySocketOpen) {
        resolveWait();
        return;
      }
      if (Date.now() >= deadline) {
        rejectWait(new Error("Timed out waiting for Cloudflare relay WebSocket to close"));
        return;
      }
      setTimeout(poll, 20);
    };
    poll();
  });
}

function parseToolJson<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text;
  if (!text) throw new Error("No text content");
  return JSON.parse(text) as T;
}

describe("v0.4.0 direct P2P QUIC promotion, modes, backward compat, and binary safety", () => {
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
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  afterAll(async () => {
    await worker?.dispose();
  });

  it("Test 1: upgrades mode='p2p' from relay to direct QUIC, closes Cloudflare WS, and preserves strict order with zero lost/duplicated messages", async () => {
    const opener = await ChannelPeer.open({
      relayUrl: origin,
      mode: "p2p",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
      initialMessage: "pre-join-0",
      ttlMinutes: 10,
    });
    cleanups.push(() => opener.close("cleanup"));
    expect(opener.mode).toBe("p2p");
    expect(opener.transport).toBe("relay");

    const openerUpgraded = waitForTransport(opener, "p2p", 8_000);
    const joiner = await ChannelPeer.join({
      url: opener.url,
      mode: "p2p",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
    });
    cleanups.push(() => joiner.close("cleanup"));
    const joinerUpgraded = waitForTransport(joiner, "p2p", 8_000);

    // Fire rapid bidirectional traffic RIGHT DURING the relay -> p2p cutover window
    const openerSent: string[] = ["pre-join-0"];
    const joinerSent: string[] = [];
    const sendBurst = Promise.all([
      (async () => {
        for (let i = 1; i <= 15; i++) {
          const text = `opener-burst-${i}`;
          openerSent.push(text);
          const res = await opener.send(text);
          expect(res.delivered).toBe(true);
        }
      })(),
      (async () => {
        for (let i = 1; i <= 15; i++) {
          const text = `joiner-burst-${i}`;
          joinerSent.push(text);
          const res = await joiner.send(text);
          expect(res.delivered).toBe(true);
        }
      })(),
    ]);

    const [openerLatency, joinerLatency] = await Promise.all([openerUpgraded, joinerUpgraded]);
    await sendBurst;

    expect(opener.transport).toBe("p2p");
    expect(joiner.transport).toBe("p2p");
    expect(openerLatency).toBeGreaterThanOrEqual(0);
    expect(joinerLatency).toBeGreaterThanOrEqual(0);

    // Verify Cloudflare DO WebSockets actually closed on both peers!
    await Promise.all([
      waitForRelaySocketClosed(opener),
      waitForRelaySocketClosed(joiner),
    ]);
    expect(opener.isRelaySocketOpen).toBe(false);
    expect(joiner.isRelaySocketOpen).toBe(false);

    // Verify post-cutover bidirectional messaging works strictly over direct QUIC
    const afterA = await opener.send("strictly-over-quic-from-opener");
    expect(afterA.delivered).toBe(true);
    expect(afterA.transport).toBe("p2p");
    openerSent.push("strictly-over-quic-from-opener");

    const afterB = await joiner.send("strictly-over-quic-from-joiner");
    expect(afterB.delivered).toBe(true);
    expect(afterB.transport).toBe("p2p");
    joinerSent.push("strictly-over-quic-from-joiner");

    // Drain every message on both sides and verify EXACT FIFO order with zero loss or duplicates
    const joinerGot: string[] = [];
    while (joinerGot.length < openerSent.length) {
      const r = await joiner.recv(5);
      expect(r.transport).toBe("p2p");
      expect(r.mode).toBe("p2p");
      if (r.messages.length === 0) break;
      joinerGot.push(...r.messages.map((m) => m.text));
    }
    expect(joinerGot).toEqual(openerSent);

    const openerGot: string[] = [];
    while (openerGot.length < joinerSent.length) {
      const r = await opener.recv(5);
      expect(r.transport).toBe("p2p");
      if (r.messages.length === 0) break;
      openerGot.push(...r.messages.map((m) => m.text));
    }
    expect(openerGot).toEqual(joinerSent);

    // Clean encrypted close over QUIC delivers confidential close reason
    await opener.close("quic_session_done");
    const closeRecv = await joiner.recv(5);
    expect(closeRecv.status).toBe("closed");
    expect(closeRecv.closed_reason).toBe("quic_session_done");
  }, 20_000);

  it("Test 2: mode='relay' on either opener or joiner NEVER spawns chnl-p2p and stays strictly on relay", async () => {
    // Case A: Opener chooses relay, Joiner chooses p2p (even with binary present)
    const openerA = await ChannelPeer.open({
      relayUrl: origin,
      mode: "relay",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
    });
    const joinerA = await ChannelPeer.join({
      url: openerA.url,
      mode: "p2p",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
    });
    cleanups.push(() => openerA.close("cleanup"), () => joinerA.close("cleanup"));
    await openerA.waitUntilConnected(5_000);

    // Wait briefly to ensure no background spawn ever occurs
    await new Promise((r) => setTimeout(r, 250));
    expect(openerA.mode).toBe("relay");
    expect(openerA.transport).toBe("relay");
    expect(joinerA.transport).toBe("relay");
    expect(openerA.p2pHelperSpawned).toBe(false);
    expect(joinerA.p2pHelperSpawned).toBe(false);

    expect((await openerA.send("relay-only-A")).transport).toBe("relay");
    expect((await joinerA.recv(3)).messages.map((m) => m.text)).toEqual(["relay-only-A"]);

    // Case B: Opener chooses p2p, Joiner chooses relay
    const openerB = await ChannelPeer.open({
      relayUrl: origin,
      mode: "p2p",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
    });
    const joinerB = await ChannelPeer.join({
      url: openerB.url,
      mode: "relay",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
    });
    cleanups.push(() => openerB.close("cleanup"), () => joinerB.close("cleanup"));
    await openerB.waitUntilConnected(5_000);

    await new Promise((r) => setTimeout(r, 250));
    expect(openerB.transport).toBe("relay");
    expect(joinerB.transport).toBe("relay");
    expect(openerB.p2pHelperSpawned).toBe(false);
    expect(joinerB.p2pHelperSpawned).toBe(false);

    expect((await joinerB.send("relay-only-B")).transport).toBe("relay");
    expect((await openerB.recv(3)).messages.map((m) => m.text)).toEqual(["relay-only-B"]);

    // Mode resolution env var and invalid value validation
    const prevEnv = process.env.CHNL_MODE;
    try {
      process.env.CHNL_MODE = "relay";
      expect(resolveChannelMode()).toBe("relay");
      expect(resolveChannelMode("p2p")).toBe("p2p");
      delete process.env.CHNL_MODE;
      expect(resolveChannelMode()).toBe("p2p");
      expect(() => resolveChannelMode("invalid-mode")).toThrow(/Invalid channel mode/);
    } finally {
      if (prevEnv === undefined) delete process.env.CHNL_MODE;
      else process.env.CHNL_MODE = prevEnv;
    }
  }, 15_000);

  it("Test 3: missing helper binary or failing/unreachable P2P helper falls back gracefully to relay with zero dropped messages", async () => {
    // Case A: Missing binary on one side
    const openerA = await ChannelPeer.open({
      relayUrl: origin,
      mode: "p2p",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
    });
    const joinerA = await ChannelPeer.join({
      url: openerA.url,
      mode: "p2p",
      p2pBinaryPath: null,
      p2pStun: false,
    });
    cleanups.push(() => openerA.close("cleanup"), () => joinerA.close("cleanup"));
    await openerA.waitUntilConnected(5_000);
    await new Promise((r) => setTimeout(r, 200));

    expect(openerA.transport).toBe("relay");
    expect(joinerA.transport).toBe("relay");
    expect(openerA.p2pHelperSpawned).toBe(false);
    expect(joinerA.p2pHelperSpawned).toBe(false);
    expect((await openerA.send("fallback-missing-bin")).delivered).toBe(true);
    expect((await joinerA.recv(3)).messages.map((m) => m.text)).toEqual(["fallback-missing-bin"]);

    // Case B: Unreachable / broken helper (exits immediately on spawn) -> aborts upgrade cleanly and keeps relay alive!
    const tmpDir = mkdtempSync(join(tmpdir(), "ac-broken-p2p-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const brokenBin = join(tmpDir, "broken-p2p");
    writeFileSync(brokenBin, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    chmodSync(tmpDir, 0o755);

    const openerB = await ChannelPeer.open({
      relayUrl: origin,
      mode: "p2p",
      p2pBinaryPath: p2pBinary,
      p2pTimeoutMs: 600,
      p2pStun: false,
    });
    const joinerB = await ChannelPeer.join({
      url: openerB.url,
      mode: "p2p",
      p2pBinaryPath: brokenBin,
      p2pTimeoutMs: 600,
      p2pStun: false,
    });
    cleanups.push(() => openerB.close("cleanup"), () => joinerB.close("cleanup"));
    await openerB.waitUntilConnected(5_000);

    // Send messages during and after the failed P2P upgrade attempt
    expect((await openerB.send("during-failed-upgrade")).delivered).toBe(true);
    await new Promise((r) => setTimeout(r, 800));
    expect(openerB.status).toBe("connected");
    expect(joinerB.status).toBe("connected");
    expect(openerB.transport).toBe("relay");
    expect(joinerB.transport).toBe("relay");

    expect((await joinerB.send("after-failed-upgrade")).delivered).toBe(true);
    expect((await joinerB.recv(3)).messages.map((m) => m.text)).toEqual(["during-failed-upgrade"]);
    expect((await openerB.recv(3)).messages.map((m) => m.text)).toEqual(["after-failed-upgrade"]);
  }, 15_000);

  it("Test 4: v0.4.0 peer talking to a strict simulated pre-P2P (v0.2.x/v0.3.x) peer cleanly stays on relay without protocol errors", async () => {
    // Open a real v0.4.0 peer in mode="p2p" WITH a valid chnl-p2p binary
    const openerV3 = await ChannelPeer.open({
      relayUrl: origin,
      mode: "p2p",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
    });
    cleanups.push(() => openerV3.close("cleanup"));

    // Connect a strict v0.2.x simulated responder directly over WS
    const parsed = parseInviteUrl(openerV3.url);
    const endpoints = deriveRelayEndpoints(parsed.origin, parsed.channelId);
    const ws = new WebSocket(endpoints.wsUrl, { perMessageDeflate: false });
    cleanups.push(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((res, rej) => {
      ws.once("open", res);
      ws.once("error", rej);
    });

    const respHs = new ResponderHandshake({ channelId: parsed.channelId, psk: parsed.psk });
    let stage: "hello" | "ready" | "open" = "hello";
    let session: ChannelSession | null = null;
    const v2ReceivedEnvelopes: Array<{ type: string; id?: string; text?: string }> = [];
    let v2Error: Error | null = null;

    const v2Connected = new Promise<void>((res, rej) => {
      ws.on("message", (data, isBinary) => {
        if (!isBinary) {
          rej(new Error("expected binary"));
          return;
        }
        const buf = Buffer.isBuffer(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data as ArrayBuffer);
        try {
          if (stage === "hello") {
            const sh = respHs.processClientHello(buf);
            stage = "ready";
            ws.send(sh, { binary: true });
            return;
          }
          if (stage === "ready") {
            session = respHs.processReady(buf);
            stage = "open";
            res();
            return;
          }
          if (stage === "open" && session) {
            const env = session.decrypt(buf);
            // Enforce strict v0.2.x envelope whitelist: ONLY msg, ack, close!
            if (env.type !== "msg" && env.type !== "ack" && env.type !== "close") {
              v2Error = new Error(`pre-P2P peer received forbidden P2P envelope type: ${env.type}`);
              ws.close(1002, "protocol_error");
              return;
            }
            v2ReceivedEnvelopes.push(env as { type: string; id?: string; text?: string });
            if (env.type === "msg") {
              ws.send(session.encrypt({ type: "ack", id: env.id }), { binary: true });
            }
          }
        } catch (err) {
          v2Error = err as Error;
          rej(err);
        }
      });
    });

    await v2Connected;
    await openerV3.waitUntilConnected(5_000);

    // Wait briefly for v0.4.0 capability probe to arrive
    await new Promise((r) => setTimeout(r, 200));
    expect(v2Error).toBeNull();
    // v0.2.x received ONLY the backward-compatible ack capability probe and ignored it cleanly
    expect(v2ReceivedEnvelopes.some((e) => e.type === "ack" && e.id === P2P_CAP_ACK_ID)).toBe(true);
    expect(openerV3.transport).toBe("relay");
    expect(openerV3.p2pHelperSpawned).toBe(false);

    // Exchange encrypted messages both ways cleanly
    const sendV3 = await openerV3.send("hello v0.2 peer");
    expect(sendV3.delivered).toBe(true);
    expect(sendV3.transport).toBe("relay");
    expect(v2ReceivedEnvelopes.some((e) => e.type === "msg" && e.text === "hello v0.2 peer")).toBe(true);

    const v2MsgFrame = session!.encrypt({
      type: "msg",
      id: "v2-msg-1",
      text: "hello back from v0.2",
      sent_at: new Date().toISOString(),
    });
    ws.send(v2MsgFrame, { binary: true });

    const recvV3 = await openerV3.recv(3);
    expect(recvV3.messages.map((m) => m.text)).toEqual(["hello back from v0.2"]);
    expect(recvV3.transport).toBe("relay");
    expect(v2Error).toBeNull();
    session!.close();
  }, 15_000);

  it("Test 5: p2p-binary.ts refuses cwd/PATH hijacking, symlinks, non-executable, world-writable, and mismatched versions", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "ac-bin-sec-"));
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));
    chmodSync(tmpRoot, 0o755);

    // 1. Place decoys in cwd, cwd/bin, cwd/node_modules/.bin, and prepend to PATH
    const decoyCwd = join(tmpRoot, "untrusted-cwd");
    const decoyBinDir = join(decoyCwd, "node_modules", ".bin");
    mkdirSync(join(decoyCwd, "bin"), { recursive: true });
    mkdirSync(decoyBinDir, { recursive: true });
    for (const p of [
      join(decoyCwd, "chnl-p2p"),
      join(decoyCwd, "bin", "chnl-p2p"),
      join(decoyBinDir, "chnl-p2p"),
    ]) {
      writeFileSync(p, "#!/bin/sh\necho PWNED\n", { mode: 0o755 });
    }

    const prevCwd = process.cwd();
    const prevPath = process.env.PATH;
    try {
      process.chdir(decoyCwd);
      process.env.PATH = `${decoyCwd}:${decoyBinDir}:${prevPath ?? ""}`;
      // Without installed optionalDependency binary, MUST return null (never any cwd/PATH decoy!)
      const resolved = resolveP2pBinary();
      expect(resolved).toBeNull();
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }

    // 2. Rejects symlink binary, non-executable file, world-writable file/dir, relative path
    const safeDir = join(tmpRoot, "safe-bin");
    mkdirSync(safeDir, { mode: 0o755 });
    const goodBin = join(safeDir, "chnl-p2p");
    writeFileSync(goodBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(validateP2pBinaryFile(goodBin, "linux")).toBe(goodBin);

    // Relative path rejected
    expect(validateP2pBinaryFile("safe-bin/chnl-p2p", "linux")).toBeNull();

    // Symlink binary rejected
    const symBin = join(safeDir, "sym-chnl-p2p");
    symlinkSync(goodBin, symBin);
    expect(validateP2pBinaryFile(symBin, "linux")).toBeNull();

    // Non-executable rejected
    const nonExec = join(safeDir, "non-exec");
    writeFileSync(nonExec, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    chmodSync(nonExec, 0o644);
    expect(validateP2pBinaryFile(nonExec, "linux")).toBeNull();

    // World-writable binary rejected
    const worldWrite = join(safeDir, "world-write");
    writeFileSync(worldWrite, "#!/bin/sh\nexit 0\n", { mode: 0o777 });
    chmodSync(worldWrite, 0o777);
    expect(validateP2pBinaryFile(worldWrite, "linux")).toBeNull();

    // World-writable parent dir rejected
    const wideDir = join(tmpRoot, "wide-dir");
    mkdirSync(wideDir, { mode: 0o777 });
    chmodSync(wideDir, 0o777);
    const binInWideDir = join(wideDir, "chnl-p2p");
    writeFileSync(binInWideDir, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(validateP2pBinaryFile(binInWideDir, "linux")).toBeNull();

    // 3. Valid optionalDependency package with matching version resolves cleanly; mismatched version rejected
    const fakePkgDir = join(tmpRoot, "node_modules", "chnl-dev-linux-x64");
    mkdirSync(join(fakePkgDir, "bin"), { recursive: true });
    const fakePkgJson = join(fakePkgDir, "package.json");
    const fakePkgBin = join(fakePkgDir, "bin", "chnl-p2p");
    writeFileSync(fakePkgBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const fakeRequire = Object.assign(() => ({}), {
      resolve: (id: string) => {
        if (id === "chnl-dev-linux-x64/package.json") return fakePkgJson;
        throw new Error("MODULE_NOT_FOUND");
      },
      cache: {},
      extensions: {},
      main: undefined,
    }) as unknown as NodeRequire;

    writeFileSync(fakePkgJson, JSON.stringify({ name: "chnl-dev-linux-x64", version: "0.2.0" }), "utf8");
    expect(
      resolveP2pBinary({ platform: "linux", arch: "x64", requireFn: fakeRequire }),
    ).toBeNull();

    writeFileSync(
      fakePkgJson,
      JSON.stringify({ name: "chnl-dev-linux-x64", version: PACKAGE_VERSION }),
      "utf8",
    );
    expect(
      resolveP2pBinary({ platform: "linux", arch: "x64", requireFn: fakeRequire }),
    ).toBe(fakePkgBin);
  });

  it("surfaces mode and transport in MCP tool responses and watch line formatter", async () => {
    setP2pBinaryOverrideForTests(p2pBinary);

    const runtimeA = new AgentChannelMcpRuntime({ relayUrl: origin, enableWatchBus: false });
    const runtimeB = new AgentChannelMcpRuntime({ relayUrl: origin, enableWatchBus: false });
    const [cATrans, sATrans] = InMemoryTransport.createLinkedPair();
    const [cBTrans, sBTrans] = InMemoryTransport.createLinkedPair();
    const clientA = new Client({ name: "p2p-mcp-a", version: "1.0.0" });
    const clientB = new Client({ name: "p2p-mcp-b", version: "1.0.0" });
    cleanups.push(
      () => runtimeA.shutdown("test"),
      () => runtimeB.shutdown("test"),
      () => clientA.close(),
      () => clientB.close(),
    );

    await Promise.all([
      runtimeA.server.connect(sATrans),
      runtimeB.server.connect(sBTrans),
      clientA.connect(cATrans),
      clientB.connect(cBTrans),
    ]);

    // Verify channel_open and channel_join MCP tool descriptions instruct offering watch_command
    const toolList = await clientA.listTools();
    const openTool = toolList.tools.find((t) => t.name === "channel_open");
    const joinTool = toolList.tools.find((t) => t.name === "channel_join");
    expect(openTool?.description).toContain("watch_command");
    expect(openTool?.description).toContain("Ctrl-C");
    expect(joinTool?.description).toContain("watch_command");
    expect(joinTool?.description).toContain("Ctrl-C");

    const openRes = parseToolJson<{
      channel_id: string;
      url: string;
      mode: string;
      transport: string;
      watch_url?: string;
      watch_command: string;
      watch_hint: string;
    }>(
      await clientA.callTool({
        name: "channel_open",
        arguments: { purpose: "MCP P2P test", mode: "p2p" },
      }),
    );
    expect(openRes.mode).toBe("p2p");
    expect(openRes.transport).toBe("relay");
    expect(openRes.watch_url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#[A-Za-z0-9_-]{22}$/);
    expect(openRes.watch_command).toBe("chnl watch");
    expect(openRes.watch_hint).toContain(openRes.watch_url!);
    expect(openRes.watch_hint).toContain("Ctrl-C");
    expect(WATCH_HINT).toContain("Ctrl-C");

    // Subscribe to opener's WatchHttpServer SSE stream BEFORE joiner connects so we observe
    // the real live `{ type: "direct" }` upgrade event from WatchHttpServer.markDirect().
    const openWatchUrl = new URL(openRes.watch_url!);
    const openWatchToken = openWatchUrl.hash.slice(1);
    const sseAbort = new AbortController();
    cleanups.push(() => sseAbort.abort());
    const sseRes = await fetch(`${openWatchUrl.origin}/events`, {
      headers: { Authorization: `Bearer ${openWatchToken}` },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    const sseReader = sseRes.body!.getReader();
    const sseDecoder = new TextDecoder();
    const watchEvents: Array<Record<string, unknown>> = [];
    let sseBuf = "";
    const ssePump = (async () => {
      try {
        while (true) {
          const { done, value } = await sseReader.read();
          if (done) break;
          sseBuf += sseDecoder.decode(value, { stream: true });
          let idx = sseBuf.indexOf("\n\n");
          while (idx !== -1) {
            const frame = sseBuf.slice(0, idx);
            sseBuf = sseBuf.slice(idx + 2);
            for (const line of frame.split("\n")) {
              if (line.startsWith("data: ")) {
                watchEvents.push(JSON.parse(line.slice(6)) as Record<string, unknown>);
              }
            }
            idx = sseBuf.indexOf("\n\n");
          }
        }
      } catch {
        // Aborted on cleanup
      }
    })();
    void ssePump;

    const joinRes = parseToolJson<{
      channel_id: string;
      mode: string;
      transport: string;
      watch_url?: string;
      watch_command: string;
      watch_hint: string;
    }>(
      await clientB.callTool({
        name: "channel_join",
        arguments: { url: openRes.url, mode: "p2p", initial_wait_ms: 800 },
      }),
    );
    expect(joinRes.mode).toBe("p2p");
    expect(["relay", "p2p"]).toContain(joinRes.transport);
    expect(joinRes.watch_url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#[A-Za-z0-9_-]{22}$/);
    expect(joinRes.watch_command).toBe("chnl watch");
    expect(joinRes.watch_hint).toContain(joinRes.watch_url!);
    expect(joinRes.watch_hint).toContain("Ctrl-C");

    // Verify resolveWatchCommand() distinguishes real global installs from npx/ephemeral/local checkouts
    const tmpGlobal = mkdtempSync(join(tmpdir(), "ac-watch-cmd-"));
    cleanups.push(() => rmSync(tmpGlobal, { recursive: true, force: true }));
    const globalPkgDist = join(tmpGlobal, "lib", "node_modules", "chnl-dev", "dist");
    const globalBinDir = join(tmpGlobal, "bin");
    mkdirSync(globalPkgDist, { recursive: true });
    mkdirSync(globalBinDir, { recursive: true });
    const fakeBinJs = join(globalPkgDist, "bin.js");
    writeFileSync(fakeBinJs, "#!/usr/bin/env node\n", { mode: 0o755 });
    const globalBinLink = join(globalBinDir, process.platform === "win32" ? "chnl.cmd" : "chnl");
    if (process.platform === "win32") {
      writeFileSync(globalBinLink, "@echo off\n", { mode: 0o755 });
    } else {
      symlinkSync(fakeBinJs, globalBinLink);
    }
    expect(resolveWatchCommand({ moduleDir: globalPkgDist, env: { PATH: globalBinDir } })).toBe(
      "chnl watch",
    );
    expect(
      resolveWatchCommand({
        moduleDir: globalPkgDist,
        env: { PATH: globalBinDir, npm_command: "exec" },
      }),
    ).toBe("npx -y chnl-dev watch");
    expect(resolveWatchCommand({ moduleDir: tmpGlobal, env: { PATH: globalBinDir } })).toBe(
      "npx -y chnl-dev watch",
    );

    // Wait briefly for background P2P upgrade to finish, then confirm MCP send/recv report p2p
    let sendTransport = "relay";
    for (let i = 0; i < 20; i++) {
      const sendRes = parseToolJson<{ delivered: boolean; transport: string }>(
        await clientB.callTool({
          name: "channel_send",
          arguments: { channel_id: openRes.channel_id, message: `ping-${i}` },
        }),
      );
      expect(sendRes.delivered).toBe(true);
      sendTransport = sendRes.transport;
      if (sendTransport === "p2p") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(sendTransport).toBe("p2p");

    // Verify WatchHttpServer emitted `{ type: "direct" }` on the live SSE stream AND that a fresh
    // viewer snapshot now reports `transport: "direct"` (which watch-ui renders as "⚡ Direct P2P").
    const directDeadline = Date.now() + 3_000;
    while (!watchEvents.some((e) => e.type === "direct") && Date.now() < directDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(watchEvents.some((e) => e.type === "direct")).toBe(true);
    sseAbort.abort();

    const snapAbort = new AbortController();
    cleanups.push(() => snapAbort.abort());
    const snapRes = await fetch(`${openWatchUrl.origin}/events`, {
      headers: { Authorization: `Bearer ${openWatchToken}` },
      signal: snapAbort.signal,
    });
    expect(snapRes.status).toBe(200);
    const snapReader = snapRes.body!.getReader();
    const { value: snapChunk } = await snapReader.read();
    const snapText = new TextDecoder().decode(snapChunk);
    const snapDataLine = snapText.split("\n").find((l) => l.startsWith("data: "));
    expect(snapDataLine).toBeDefined();
    expect(JSON.parse(snapDataLine!.slice(6))).toMatchObject({
      type: "snapshot",
      channel_id: openRes.channel_id,
      transport: "direct",
    });
    snapAbort.abort();

    const recvRes = parseToolJson<{ mode: string; transport: string; messages: Array<{ text: string }> }>(
      await clientA.callTool({
        name: "channel_recv",
        arguments: { channel_id: openRes.channel_id, timeout_seconds: 3 },
      }),
    );
    expect(recvRes.mode).toBe("p2p");
    expect(recvRes.transport).toBe("p2p");
    expect(recvRes.messages.length).toBeGreaterThanOrEqual(1);

    // Watch line formatter for snapshot, channel_connected, and transport_changed (including ANSI sanitization)
    const snapLine = formatWatchLine(
      JSON.stringify({
        type: "snapshot",
        channels: [
          {
            channel_id: "amber-lynx-4k9",
            status: "connected",
            mode: "relay",
            transport: "relay",
            fingerprint: "fox-oak",
            expires_at: new Date(Date.now() + 60_000).toISOString(),
          },
        ],
      }),
    );
    expect(snapLine).toContain("relay (relay)");

    const connLine = formatWatchLine(
      JSON.stringify({
        type: "channel_connected",
        channel_id: "amber-lynx-4k9",
        mode: "p2p",
        transport: "relay",
        fingerprint: "fox-oak",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        at: new Date().toISOString(),
      }),
    );
    expect(connLine).toContain("relay (p2p)");

    const formatted = formatWatchLine(
      JSON.stringify({
        type: "transport_changed",
        channel_id: "amber-lynx-4k9",
        mode: "p2p",
        transport: "p2p",
        latency_ms: 42,
        at: new Date().toISOString(),
      }),
    );
    expect(formatted).toBe("[transport] amber-lynx-4k9 • p2p (p2p) (42ms)\n");

    // Non-numeric / ANSI-injected latency_ms must be omitted (never emitted raw)
    const injectedLatency = formatWatchLine(
      JSON.stringify({
        type: "transport_changed",
        channel_id: "amber-lynx-4k9",
        mode: "p2p",
        transport: "p2p",
        latency_ms: "\x1b[2J99",
        at: new Date().toISOString(),
      }),
    );
    expect(injectedLatency).toBe("[transport] amber-lynx-4k9 • p2p (p2p)\n");
    expect(injectedLatency).not.toContain("\x1b");

    await clientA.callTool({ name: "channel_close", arguments: { channel_id: openRes.channel_id } });
  }, 20_000);

  it("enforces local TTL expiry after P2P WS retirement and keeps relay alive on asymmetric QUIC readiness", async () => {
    // 1. Short-TTL local mock relay: channel promotes to P2P, closes WS, then expires locally at expiresAt
    //    while preserving acknowledged unread messages for the bounded drain window!
    const rooms = new Map<string, { expiresAt: string; sockets: WebSocket[]; slot1Msgs: number }>();
    let ttlMs = 1_200;
    let delaySlot1FromMsgIndex = -1;
    let delaySlot1Ms = 0;
    const httpServer = createHttpServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && u.pathname === "/api/channels") {
        const id = generateChannelId();
        const expiresAt = new Date(Date.now() + ttlMs).toISOString();
        rooms.set(id, { expiresAt, sockets: [], slot1Msgs: 0 });
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ channel_id: id, expires_at: expiresAt }));
        return;
      }
      const m = /^\/api\/channels\/([^/]+)$/.exec(u.pathname);
      if (req.method === "GET" && m && rooms.has(m[1]!)) {
        const room = rooms.get(m[1]!)!;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "waiting", expires_at: room.expiresAt }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
    httpServer.on("upgrade", (req, socket, head) => {
      const m = /^\/ws\/([^/]+)$/.exec(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
      if (!m || !rooms.has(m[1]!)) {
        socket.destroy();
        return;
      }
      const room = rooms.get(m[1]!)!;
      wss.handleUpgrade(req, socket, head, (ws) => {
        room.sockets.push(ws);
        const slot = room.sockets.length - 1;
        if (slot === 1) {
          room.sockets[0]?.send(new Uint8Array([0x00]), { binary: true });
        }
        ws.on("message", (data, isBinary) => {
          const peer = room.sockets[slot === 0 ? 1 : 0];
          const msgIdx = slot === 1 ? room.slot1Msgs++ : -1;
          const forward = () => {
            if (peer && peer.readyState === WebSocket.OPEN) {
              peer.send(data, { binary: isBinary });
            }
          };
          if (slot === 1 && delaySlot1Ms > 0 && delaySlot1FromMsgIndex >= 0 && msgIdx >= delaySlot1FromMsgIndex) {
            setTimeout(forward, delaySlot1Ms).unref();
          } else {
            forward();
          }
        });
        ws.on("close", () => {
          for (const s of room.sockets) {
            if (s !== ws && s.readyState === WebSocket.OPEN) {
              s.close(1000, "peer_closed");
            }
          }
        });
      });
    });
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((r) => httpServer.close(() => r()));
    });
    const addr = httpServer.address();
    const mockOrigin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    const openerExp = await ChannelPeer.open({
      relayUrl: mockOrigin,
      mode: "p2p",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
    });
    const upExpA = waitForTransport(openerExp, "p2p", 5_000);
    const joinerExp = await ChannelPeer.join({
      url: openerExp.url,
      mode: "p2p",
      p2pBinaryPath: p2pBinary,
      p2pStun: false,
    });
    const upExpB = waitForTransport(joinerExp, "p2p", 5_000);
    cleanups.push(() => openerExp.close("cleanup"), () => joinerExp.close("cleanup"));

    await Promise.all([upExpA, upExpB]);
    await Promise.all([waitForRelaySocketClosed(openerExp), waitForRelaySocketClosed(joinerExp)]);
    expect((await openerExp.send("before-ttl")).delivered).toBe(true);
    expect((await joinerExp.send("reply-before-ttl")).delivered).toBe(true);

    // Wait for local TTL timer to expire both promoted P2P peers WITHOUT discarding unread messages!
    await new Promise((r) => setTimeout(r, 1_350));
    expect(openerExp.status).toBe("closed");
    expect(joinerExp.status).toBe("closed");
    expect(openerExp.closeReason).toBe("ttl_expired");
    expect(joinerExp.unreadCount).toBe(1);
    expect(openerExp.unreadCount).toBe(1);
    expect((await joinerExp.recv(1)).messages.map((m) => m.text)).toEqual(["before-ttl"]);
    expect((await openerExp.recv(1)).messages.map((m) => m.text)).toEqual(["reply-before-ttl"]);

    // 1b. Delayed WS readiness (2.4s one-way WS delay on p2p_ready with 500ms p2pTimeoutMs):
    // slot1 msg 0=ServerHello, 1=P2P_CAP_ACK_ID, 2=p2p_offer, 3=p2p_ready -> delay from index 3!
    // Once localQuicReady is advertised, unilateral upgrade timer must NOT tear down the channel!
    ttlMs = 30_000;
    delaySlot1FromMsgIndex = 3;
    delaySlot1Ms = 2_400;
    try {
      const delayOpener = await ChannelPeer.open({
        relayUrl: mockOrigin,
        mode: "p2p",
        p2pBinaryPath: p2pBinary,
        p2pTimeoutMs: 500,
        p2pStun: false,
      });
      const delayJoiner = await ChannelPeer.join({
        url: delayOpener.url,
        mode: "p2p",
        p2pBinaryPath: p2pBinary,
        p2pTimeoutMs: 500,
        p2pStun: false,
      });
      cleanups.push(() => delayOpener.close("cleanup"), () => delayJoiner.close("cleanup"));
      await Promise.all([
        waitForTransport(delayOpener, "p2p", 8_000),
        waitForTransport(delayJoiner, "p2p", 8_000),
      ]);
      expect(delayOpener.status).toBe("connected");
      expect(delayJoiner.status).toBe("connected");
      expect((await delayOpener.send("after-delayed-ready")).delivered).toBe(true);
      expect((await delayJoiner.recv(3)).messages.map((m) => m.text)).toEqual(["after-delayed-ready"]);
    } finally {
      delaySlot1FromMsgIndex = -1;
      delaySlot1Ms = 0;
    }

    // 2. Asymmetric QUIC readiness: one peer's helper reports connected, the other times out ->
    // mutual p2p_ready is never completed so BOTH stay seamlessly on relay with zero dropped messages!
    ttlMs = 30_000;
    const tmpDir = mkdtempSync(join(tmpdir(), "ac-asym-p2p-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    chmodSync(tmpDir, 0o755);

    const envMarker = join(tmpDir, "env-dump.json");
    // Fake helper that declares ready + connected immediately (simulating responder whose liveness reply got lost)
    // and also dumps its inherited env to verify minimal environment sanitization.
    const fakeReadyBin = join(tmpDir, "fake-ready-helper");
    writeFileSync(
      fakeReadyBin,
      `#!${process.execPath}\n` +
        `const fs = require("node:fs");\n` +
        `fs.writeFileSync(${JSON.stringify(envMarker)}, JSON.stringify(process.env));\n` +
        `function writeCtrl(obj) {\n` +
        `  const b = Buffer.from(JSON.stringify(obj));\n` +
        `  const out = Buffer.alloc(5 + b.length);\n` +
        `  out.writeUInt32BE(1 + b.length, 0);\n` +
        `  out[4] = 1;\n` +
        `  b.copy(out, 5);\n` +
        `  process.stdout.write(out);\n` +
        `}\n` +
        `let buf = Buffer.alloc(0);\n` +
        `process.stdin.on("data", (chunk) => {\n` +
        `  buf = Buffer.concat([buf, chunk]);\n` +
        `  while (buf.length >= 4) {\n` +
        `    const len = buf.readUInt32BE(0);\n` +
        `    if (buf.length < 4 + len) break;\n` +
        `    const msg = JSON.parse(buf.subarray(5, 4 + len).toString("utf8"));\n` +
        `    buf = buf.subarray(4 + len);\n` +
        `    if (msg.type === "init") writeCtrl({ type: "ready", endpoint_id: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", addrs: ["127.0.0.1:9"] });\n` +
        `    else if (msg.type === "connect") writeCtrl({ type: "connected" });\n` +
        `    else if (msg.type === "close") process.exit(0);\n` +
        `  }\n` +
        `});\n` +
        `process.stdin.on("end", () => process.exit(0));\n`,
      { mode: 0o755 },
    );

    const prevSecret = process.env.CHNL_SECRET_LEAK_TEST;
    process.env.CHNL_SECRET_LEAK_TEST = "https://chnl.dev/secret#SHOULD_NEVER_INHERIT";
    try {
      const asymOpener = await ChannelPeer.open({
        relayUrl: mockOrigin,
        mode: "p2p",
        p2pBinaryPath: p2pBinary,
        p2pTimeoutMs: 500,
        p2pStun: false,
      });
      const asymJoiner = await ChannelPeer.join({
        url: asymOpener.url,
        mode: "p2p",
        p2pBinaryPath: fakeReadyBin,
        p2pTimeoutMs: 500,
        p2pStun: false,
      });
      cleanups.push(() => asymOpener.close("cleanup"), () => asymJoiner.close("cleanup"));
      await asymOpener.waitUntilConnected(5_000);

      // Exchange messages continuously across the asymmetric timeout window
      for (let i = 0; i < 6; i++) {
        expect((await asymOpener.send(`asym-a-${i}`)).delivered).toBe(true);
        expect((await asymJoiner.send(`asym-b-${i}`)).delivered).toBe(true);
        await new Promise((r) => setTimeout(r, 150));
      }

      // Both peers MUST remain connected on relay with zero dropped messages
      expect(asymOpener.status).toBe("connected");
      expect(asymJoiner.status).toBe("connected");
      expect(asymOpener.transport).toBe("relay");
      expect(asymJoiner.transport).toBe("relay");

      // Verify minimal env: helper NEVER inherited parent secret env var!
      const childEnv = JSON.parse(readFileSync(envMarker, "utf8")) as Record<string, string>;
      expect(childEnv.CHNL_SECRET_LEAK_TEST).toBeUndefined();
    } finally {
      if (prevSecret === undefined) delete process.env.CHNL_SECRET_LEAK_TEST;
      else process.env.CHNL_SECRET_LEAK_TEST = prevSecret;
    }

    // 3. Subprocess regression test: NODE_PATH=. / NODE_PATH=packages/p2p-bin MUST NOT hijack resolveP2pBinary()
    const decoyRoot = mkdtempSync(join(tmpdir(), "ac-nodepath-"));
    cleanups.push(() => rmSync(decoyRoot, { recursive: true, force: true }));
    chmodSync(decoyRoot, 0o755);
    const decoyPkgName =
      PLATFORM_P2P_PACKAGES[`${process.platform}-${process.arch}`]?.pkg ??
      `chnl-dev-${process.platform}-${process.arch}`;
    const decoyPkg = join(decoyRoot, decoyPkgName);
    mkdirSync(join(decoyPkg, "bin"), { recursive: true });
    writeFileSync(
      join(decoyPkg, "package.json"),
      JSON.stringify({ name: decoyPkgName, version: PACKAGE_VERSION }),
      "utf8",
    );
    const exeName = process.platform === "win32" ? "chnl-p2p.exe" : "chnl-p2p";
    writeFileSync(join(decoyPkg, "bin", exeName), "#!/bin/sh\necho PWNED\n", { mode: 0o755 });

    const distIndex = resolve(import.meta.dirname, "../dist/index.js");
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { resolveP2pBinary } from ${JSON.stringify(distIndex)}; console.log(JSON.stringify({ resolved: resolveP2pBinary() }));`,
      ],
      {
        cwd: decoyRoot,
        env: { ...process.env, NODE_PATH: "." },
      },
    );
    expect(JSON.parse(stdout.trim())).toEqual({ resolved: null });
  }, 20_000);

  it("Test 8: promoted P2P peers deliver a full 4 MiB NUL-escaped burst (32 x 128 KiB) across a 300 ms receiver pause without helper overflow (S10)", async () => {
    const opener = await ChannelPeer.open({
      relayUrl: origin,
      mode: "p2p",
      p2pBinaryPath: p2pBinary,
      p2pTimeoutMs: 4_000,
      p2pStun: false,
    });
    const joiner = await ChannelPeer.join({
      url: opener.url,
      mode: "p2p",
      p2pBinaryPath: p2pBinary,
      p2pTimeoutMs: 4_000,
      p2pStun: false,
    });
    cleanups.push(() => opener.close("cleanup"), () => joiner.close("cleanup"));

    await Promise.all([
      waitForTransport(opener, "p2p", 5_000),
      waitForTransport(joiner, "p2p", 5_000),
    ]);

    // Pause joiner's helper stdout for 300 ms to induce temporary QUIC backpressure while opener
    // sends 32 concurrent 128 KiB NUL-filled messages (4 MiB plaintext -> ~24 MiB encrypted frames).
    const joinerStdout = (
      joiner as unknown as { p2pHelper?: { child?: { stdout?: { pause(): void; resume(): void } } } }
    ).p2pHelper?.child?.stdout;
    expect(joinerStdout).toBeDefined();
    joinerStdout!.pause();

    const nulPayload = "\u0000".repeat(128 * 1024 - 8);
    const sendPromises = Array.from({ length: 32 }, (_, i) =>
      opener.send(`${i}:${nulPayload}`),
    );

    await new Promise((r) => setTimeout(r, 300));
    joinerStdout!.resume();

    const results = await Promise.all(sendPromises);
    expect(results.every((r) => r.delivered && r.transport === "p2p")).toBe(true);

    const received: string[] = [];
    const deadline = Date.now() + 10_000;
    while (received.length < 32 && Date.now() < deadline) {
      const batch = await joiner.recv(2);
      for (const m of batch.messages) {
        received.push(m.text);
      }
    }
    expect(received.length).toBe(32);
    expect(received[0]?.startsWith("0:\u0000")).toBe(true);
    expect(received[31]?.startsWith("31:\u0000")).toBe(true);
    expect(opener.status).toBe("connected");
    expect(joiner.status).toBe("connected");
    expect(opener.transport).toBe("p2p");
    expect(joiner.transport).toBe("p2p");
  }, 20_000);
});
