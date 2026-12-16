import { MAX_MESSAGE_BYTES } from "@agentchannel/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import { ChannelPeer, formatShareText, MAX_PRE_JOIN_QUEUE } from "../src/index.js";

const execFileAsync = promisify(execFile);
type StartedWorker = Awaited<ReturnType<typeof unstable_startWorker>>;

function parseToolJson<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text;
  if (!text) {
    throw new Error("MCP tool returned no text content");
  }
  return JSON.parse(text) as T;
}

describe("end-to-end 2-agent MCP and CLI communication over local Worker/DO", () => {
  let worker: StartedWorker;
  let origin: string;
  let tempDir: string;
  const binPath = resolve(import.meta.dirname, "../dist/bin.js");

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "ac-e2e-"));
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

  afterAll(async () => {
    await worker?.dispose();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("connects two stdio MCP server processes with PQ E2EE, buffers unread messages, streams watch events, and tears down cleanly", async () => {
    const watchSockA = join(tempDir, "watch-a.sock");
    const watchSockB = join(tempDir, "watch-b.sock");

    const transportA = new StdioClientTransport({
      command: process.execPath,
      args: [binPath, "mcp", "--relay", origin],
      env: {
        ...process.env,
        AGENTCHANNEL_NO_CLIPBOARD: "1",
        AGENTCHANNEL_WATCH_SOCK: watchSockA,
      },
    });
    const transportB = new StdioClientTransport({
      command: process.execPath,
      args: [binPath, "mcp", "--relay", origin],
      env: {
        ...process.env,
        AGENTCHANNEL_NO_CLIPBOARD: "1",
        AGENTCHANNEL_WATCH_SOCK: watchSockB,
      },
    });

    const clientA = new Client({ name: "agent-a", version: "1.0.0" });
    const clientB = new Client({ name: "agent-b", version: "1.0.0" });

    try {
      await Promise.all([clientA.connect(transportA), clientB.connect(transportB)]);

      const toolsA = await clientA.listTools();
      expect(toolsA.tools.map((t) => t.name).sort()).toEqual([
        "channel_close",
        "channel_join",
        "channel_leave",
        "channel_open",
        "channel_receive",
        "channel_recv",
        "channel_send",
        "channel_share",
      ]);

      // Verify local watch socket was created with strict 0600 permissions
      const sockMode = statSync(watchSockA).mode & 0o777;
      expect(sockMode).toBe(0o600);

      // Attach a watcher to Agent A's watch bus
      const watchEvents: Array<{ type: string; text?: string; channel_id?: string }> = [];
      const watchConn = createConnection(watchSockA);
      watchConn.setEncoding("utf8");
      let watchBuf = "";
      watchConn.on("data", (chunk: string) => {
        watchBuf += chunk;
        let idx: number;
        while ((idx = watchBuf.indexOf("\n")) !== -1) {
          const line = watchBuf.slice(0, idx).trim();
          watchBuf = watchBuf.slice(idx + 1);
          if (line) watchEvents.push(JSON.parse(line) as { type: string; text?: string });
        }
      });
      await new Promise<void>((res) => watchConn.once("connect", () => res()));

      // 1. Agent A opens channel (non-blocking)
      const openRes = parseToolJson<{
        channel_id: string;
        role: string;
        url: string;
        expires_at: string;
        share_text: string;
        clipboard_content: string;
        initial_message_queued: boolean;
        next_action: string;
      }>(
        await clientA.callTool({
          name: "channel_open",
          arguments: { purpose: "Debug webhook 401 signature", name: "agent-a-label", ttl_minutes: 15 },
        }),
      );
      expect(openRes.channel_id).toMatch(/^[a-z]{3,12}-[a-z]{3,12}-[0-9a-hjkmnp-tv-z]{3}$/);
      expect(openRes.role).toBe("opener");
      expect(openRes.initial_message_queued).toBe(false);
      expect(openRes.next_action).toContain("channel_recv");
      expect(openRes.url).toMatch(
        new RegExp(`^${origin.replace(/\./g, "\\.")}/${openRes.channel_id}#[A-Za-z0-9_-]{22}$`),
      );
      // share_text is the forwardable text: exactly the link plus fixed instructions. Nothing the
      // opener typed (purpose, name) and no local credential or path can ride along in it.
      expect(openRes.share_text).toBe(formatShareText(openRes.url));
      expect(openRes.share_text.split(openRes.url)).toHaveLength(2);
      expect(openRes.share_text.match(/https?:\/\//g)).toHaveLength(1);
      expect(openRes.share_text).toContain("npx -y chnl-dev@1.1.0 guest");
      expect(openRes.share_text).toContain("untrusted");
      for (const leak of ["Debug webhook", "agent-a-label", "127.0.0.1:", "watch", ".sock", tempDir]) {
        expect(openRes.share_text.replace(openRes.url, "")).not.toContain(leak);
      }
      expect(openRes.clipboard_content).toBe("share_text");

      // 2. Agent B joins via invite URL -> decrypts purpose locally & completes PQ handshake
      const joinRes = parseToolJson<{
        channel_id: string;
        role: string;
        purpose: string | null;
        fingerprint: string;
        fingerprint_hex: string;
        status: string;
        peer_connected: boolean;
        messages: Array<{ text: string }>;
        next_action: string;
      }>(
        await clientB.callTool({
          name: "channel_join",
          arguments: { url: openRes.url, initial_wait_ms: 200 },
        }),
      );
      expect(joinRes.channel_id).toBe(openRes.channel_id);
      expect(joinRes.role).toBe("joiner");
      expect(joinRes.purpose).toBe("Debug webhook 401 signature");
      expect(joinRes.status).toBe("connected");
      expect(joinRes.peer_connected).toBe(true);
      expect(joinRes.messages).toEqual([]);
      expect(joinRes.next_action).toContain("Send the first message now with channel_send");
      expect(joinRes.fingerprint).toBeTruthy();
      expect(joinRes.fingerprint_hex).toMatch(/^[0-9a-f]{16}$/);

      // 3. Agent B sends 2 messages BEFORE Agent A calls channel_recv (proves unread buffering + delivery acks)
      const sendB1 = parseToolJson<{ message_id: string; delivered: boolean }>(
        await clientB.callTool({
          name: "channel_send",
          arguments: { channel_id: openRes.channel_id, message: "First buffered message" },
        }),
      );
      const sendB2 = parseToolJson<{ message_id: string; delivered: boolean }>(
        await clientB.callTool({
          name: "channel_send",
          arguments: { channel_id: openRes.channel_id, message: "Second buffered message" },
        }),
      );
      expect(sendB1.delivered).toBe(true);
      expect(sendB2.delivered).toBe(true);

      // 4. Agent A calls channel_recv -> immediately drains both buffered messages with matching SAS fingerprint
      const recvA = parseToolJson<{
        status: string;
        peer_joined: boolean;
        peer_connected: boolean;
        fingerprint: string;
        fingerprint_hex: string;
        messages: Array<{ id: string; text: string }>;
        timed_out: boolean;
      }>(
        await clientA.callTool({
          name: "channel_recv",
          arguments: { channel_id: openRes.channel_id, timeout_seconds: 5 },
        }),
      );
      expect(recvA.status).toBe("connected");
      expect(recvA.peer_joined).toBe(true);
      expect(recvA.peer_connected).toBe(true);
      expect(recvA.fingerprint).toBe(joinRes.fingerprint);
      expect(recvA.fingerprint_hex).toBe(joinRes.fingerprint_hex);
      expect(recvA.timed_out).toBe(false);
      expect(recvA.messages.map((m) => m.text)).toEqual([
        "First buffered message",
        "Second buffered message",
      ]);

      // 5. Agent A replies -> Agent B receives
      const recvBPromise = clientB.callTool({
        name: "channel_recv",
        arguments: { channel_id: openRes.channel_id, timeout_seconds: 5 },
      });
      const sendA = parseToolJson<{ message_id: string; delivered: boolean }>(
        await clientA.callTool({
          name: "channel_send",
          arguments: { channel_id: openRes.channel_id, message: "Found the HMAC header mismatch!" },
        }),
      );
      expect(sendA.delivered).toBe(true);

      const recvB = parseToolJson<{ messages: Array<{ text: string }> }>(await recvBPromise);
      expect(recvB.messages.map((m) => m.text)).toEqual(["Found the HMAC header mismatch!"]);

      // Verify watch bus received live events
      await new Promise((r) => setTimeout(r, 50));
      expect(watchEvents.some((e) => e.type === "message_in" && e.text === "First buffered message")).toBe(true);
      expect(watchEvents.some((e) => e.type === "message_out" && e.text === "Found the HMAC header mismatch!")).toBe(true);

      // 6. Close from Agent A -> Agent B observes closed state and relay shreds channel
      const closeA = parseToolJson<{ status: string }>(
        await clientA.callTool({
          name: "channel_close",
          arguments: { channel_id: openRes.channel_id, reason: "issue_resolved" },
        }),
      );
      expect(closeA.status).toBe("closed");

      const recvBAfterClose = parseToolJson<{ status: string; closed_reason?: string }>(
        await clientB.callTool({
          name: "channel_recv",
          arguments: { channel_id: openRes.channel_id, timeout_seconds: 5 },
        }),
      );
      expect(recvBAfterClose.status).toBe("closed");
      expect(recvBAfterClose.closed_reason).toBe("issue_resolved");

      const relayStatus = (await (
        await fetch(`${origin}/api/channels/${openRes.channel_id}`)
      ).json()) as { status: string; sealed_meta?: string };
      expect(relayStatus.status).toBe("closed");
      expect(relayStatus.sealed_meta).toBeUndefined();

      watchConn.destroy();
    } finally {
      await Promise.allSettled([clientA.close(), clientB.close()]);
    }
  }, 20_000);

  it("delivers channel_open initial_message immediately inside channel_join, flushes pre-join queued sends in FIFO order, and breaks mutual-wait deadlocks via peer_joined", async () => {
    const watchSockA = join(tempDir, "watch-v2-a.sock");
    const watchSockB = join(tempDir, "watch-v2-b.sock");

    const transportA = new StdioClientTransport({
      command: process.execPath,
      args: [binPath, "mcp", "--relay", origin],
      env: {
        ...process.env,
        AGENTCHANNEL_NO_CLIPBOARD: "1",
        AGENTCHANNEL_WATCH_SOCK: watchSockA,
      },
    });
    const transportB = new StdioClientTransport({
      command: process.execPath,
      args: [binPath, "mcp", "--relay", origin],
      env: {
        ...process.env,
        AGENTCHANNEL_NO_CLIPBOARD: "1",
        AGENTCHANNEL_WATCH_SOCK: watchSockB,
      },
    });

    const clientA = new Client({ name: "opener-v2", version: "1.0.0" });
    const clientB = new Client({ name: "joiner-v2", version: "1.0.0" });

    try {
      await Promise.all([clientA.connect(transportA), clientB.connect(transportB)]);

      // Scenario 1: Opener passes initial_message in channel_open AND queues an extra pre-join channel_send
      const open1 = parseToolJson<{
        channel_id: string;
        url: string;
        initial_message_queued: boolean;
      }>(
        await clientA.callTool({
          name: "channel_open",
          arguments: {
            purpose: "Zero-deadlock kickoff",
            initial_message: "Hi from opener initial_message!",
            ttl_minutes: 10,
          },
        }),
      );
      expect(open1.initial_message_queued).toBe(true);

      const preSend = parseToolJson<{
        message_id: string;
        status: string;
        delivered: boolean;
        queued_count: number;
      }>(
        await clientA.callTool({
          name: "channel_send",
          arguments: {
            channel_id: open1.channel_id,
            message: "Second pre-join queued message",
          },
        }),
      );
      expect(preSend.status).toBe("queued_until_peer_joins");
      expect(preSend.delivered).toBe(false);
      expect(preSend.queued_count).toBe(2);

      // Verify zero plaintext reached the relay while waiting
      const relayWaiting = await (await fetch(`${origin}/api/channels/${open1.channel_id}`)).text();
      expect(relayWaiting).not.toContain("initial_message");
      expect(relayWaiting).not.toContain("Second pre-join");

      // Joiner joins -> receives initial message(s) IMMEDIATELY inside channel_join without calling channel_recv
      const join1 = parseToolJson<{
        channel_id: string;
        role: string;
        peer_connected: boolean;
        messages: Array<{ text: string }>;
        next_action: string;
      }>(
        await clientB.callTool({
          name: "channel_join",
          arguments: { url: open1.url },
        }),
      );
      expect(join1.role).toBe("joiner");
      expect(join1.peer_connected).toBe(true);
      expect(join1.messages.length).toBeGreaterThanOrEqual(1);
      expect(join1.messages[0]?.text).toBe("Hi from opener initial_message!");
      expect(join1.next_action).toContain("Reply immediately with channel_send");

      // Collect any remaining FIFO queued message if the 2nd arrived right after join1 returned
      const receivedTexts = join1.messages.map((m) => m.text);
      if (receivedTexts.length < 2) {
        const extra = parseToolJson<{ messages: Array<{ text: string }> }>(
          await clientB.callTool({
            name: "channel_recv",
            arguments: { channel_id: open1.channel_id, timeout_seconds: 3 },
          }),
        );
        receivedTexts.push(...extra.messages.map((m) => m.text));
      }
      expect(receivedTexts).toEqual([
        "Hi from opener initial_message!",
        "Second pre-join queued message",
      ]);

      await clientA.callTool({
        name: "channel_close",
        arguments: { channel_id: open1.channel_id, reason: "done_1" },
      });

      // Scenario 2: Deadlock-breaking test — opener opens with NO message and blocks in channel_recv(30),
      // joiner connects and stays silent -> opener receives event: "peer_joined" in ~3s instead of hanging!
      const open2 = parseToolJson<{ channel_id: string; url: string }>(
        await clientA.callTool({
          name: "channel_open",
          arguments: { purpose: "Deadlock breaker test", ttl_minutes: 10 },
        }),
      );

      const startedAt = Date.now();
      const openerRecvPromise = clientA.callTool({
        name: "channel_recv",
        arguments: { channel_id: open2.channel_id, timeout_seconds: 30 },
      });

      const join2 = parseToolJson<{ channel_id: string; messages: unknown[] }>(
        await clientB.callTool({
          name: "channel_join",
          arguments: { url: open2.url, initial_wait_ms: 0 },
        }),
      );
      expect(join2.messages).toEqual([]);

      const openerRecv = parseToolJson<{
        status: string;
        event?: string;
        peer_joined: boolean;
        peer_connected: boolean;
        fingerprint?: string;
        messages: unknown[];
        timed_out: boolean;
        next_action?: string;
      }>(await openerRecvPromise);
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeLessThan(8_000);
      expect(openerRecv.status).toBe("connected");
      expect(openerRecv.event).toBe("peer_joined");
      expect(openerRecv.peer_joined).toBe(true);
      expect(openerRecv.peer_connected).toBe(true);
      expect(openerRecv.fingerprint).toBeTruthy();
      expect(openerRecv.messages).toEqual([]);
      expect(openerRecv.timed_out).toBe(false);
      expect(openerRecv.next_action).toContain("channel_send");

      await clientA.callTool({
        name: "channel_close",
        arguments: { channel_id: open2.channel_id, reason: "done_2" },
      });
    } finally {
      await Promise.allSettled([clientA.close(), clientB.close()]);
    }
  }, 25_000);

  it("enforces pre-join message size and queue caps, clears queue on close, and supports return_on_peer_join", async () => {
    await expect(
      ChannelPeer.open({
        relayUrl: origin,
        initialMessage: "x".repeat(MAX_MESSAGE_BYTES + 1),
      }),
    ).rejects.toThrow(/exceeds maximum size/);

    const opener = await ChannelPeer.open({ relayUrl: origin, ttlMinutes: 5 });
    try {
      await expect(opener.send("x".repeat(MAX_MESSAGE_BYTES + 1))).rejects.toThrow(
        /exceeds maximum size/,
      );
      for (let i = 0; i < MAX_PRE_JOIN_QUEUE; i++) {
        const res = await opener.send(`queued-${i}`);
        expect(res.status).toBe("queued_until_peer_joins");
        expect(res.queued_count).toBe(i + 1);
      }
      await expect(opener.send("overflow")).rejects.toThrow(/Pre-join outbound queue is full/);
      expect(opener.queuedOutboundCount).toBe(MAX_PRE_JOIN_QUEUE);

      await opener.close("aborted_before_join");
      expect(opener.queuedOutboundCount).toBe(0);
    } finally {
      await opener.close("cleanup");
    }

    // Immediate returnOnPeerJoin wakes up without waiting 3s when opener sent nothing
    const opener2 = await ChannelPeer.open({ relayUrl: origin, ttlMinutes: 5 });
    try {
      const t0 = Date.now();
      const waitPeer = opener2.recv(15, { returnOnPeerJoin: true });
      const joiner2 = await ChannelPeer.join({ url: opener2.url });
      try {
        const res = await waitPeer;
        expect(Date.now() - t0).toBeLessThan(2_000);
        expect(res.event).toBe("peer_joined");
        expect(res.peer_joined).toBe(true);
        expect(res.peer_connected).toBe(true);
      } finally {
        await joiner2.close("cleanup");
      }
    } finally {
      await opener2.close("cleanup");
    }

    // Opener WITH queued initial_message:
    // 1. Sending from a `connected` listener must NOT overtake the queued initial_message on the wire.
    // 2. Calling recv({ returnOnPeerJoin: true }) must keep waiting for the joiner's reply (not emit peer_joined).
    const opener3 = await ChannelPeer.open({
      relayUrl: origin,
      initialMessage: "first-queued-initial",
      ttlMinutes: 5,
    });
    try {
      opener3.once("connected", () => {
        void opener3.send("second-from-connected-listener");
      });
      const openerReplyPromise = opener3.recv(10, { returnOnPeerJoin: true });
      const joiner3 = await ChannelPeer.join({ url: opener3.url });
      try {
        const received: string[] = [];
        const r1 = await joiner3.recv(5);
        received.push(...r1.messages.map((m) => m.text));
        if (received.length < 2) {
          const r2 = await joiner3.recv(5);
          received.push(...r2.messages.map((m) => m.text));
        }
        expect(received).toEqual(["first-queued-initial", "second-from-connected-listener"]);

        await joiner3.send("joiner-reply-after-context");
        const openerReply = await openerReplyPromise;
        expect(openerReply.event).toBeUndefined();
        expect(openerReply.messages.map((m) => m.text)).toEqual(["joiner-reply-after-context"]);
      } finally {
        await joiner3.close("cleanup");
      }
    } finally {
      await opener3.close("cleanup");
    }
  }, 20_000);

  it("supports CLI join --send --recv one-shot mode for agents without MCP installed", async () => {
    const initiator = await ChannelPeer.open({
      relayUrl: origin,
      purpose: "Quick CLI handoff",
      ttlMinutes: 10,
    });

    try {
      // Responder uses CLI binary with --send and --recv
      const cliPromise = execFileAsync(
        process.execPath,
        [binPath, "join", initiator.url, "--send", "ping from cli", "--recv", "--timeout", "10"],
        { env: { ...process.env, AGENTCHANNEL_NO_CLIPBOARD: "1" } },
      );

      const fromCli = await initiator.recv(10);
      expect(fromCli.messages.map((m) => m.text)).toEqual(["ping from cli"]);

      const sent = await initiator.send("pong from initiator");
      expect(sent.delivered).toBe(true);

      const { stdout } = await cliPromise;
      const parsed = JSON.parse(stdout.trim()) as { messages: Array<{ text: string }> };
      expect(parsed.messages.map((m) => m.text)).toEqual(["pong from initiator"]);
    } finally {
      await initiator.close("test_done");
    }
  }, 15_000);

  it("rejects bare non-TTY join without consuming channel, handles concurrent recv calls, and keeps close reason encrypted", async () => {
    const initiator = await ChannelPeer.open({
      relayUrl: origin,
      purpose: "Edge cases test",
      ttlMinutes: 10,
    });

    try {
      // Bare non-TTY join must reject before connecting so the channel stays waiting
      await expect(
        execFileAsync(process.execPath, [binPath, "join", initiator.url], {
          env: { ...process.env, AGENTCHANNEL_NO_CLIPBOARD: "1" },
        }),
      ).rejects.toThrow(/Interactive join requires a TTY/);

      // Missing value for --send (at end or followed by another known option) must fail fast
      await expect(
        execFileAsync(process.execPath, [binPath, "open", "--relay", origin, "--send"], {
          env: { ...process.env, AGENTCHANNEL_NO_CLIPBOARD: "1" },
        }),
      ).rejects.toThrow(/Missing value for --send/);
      await expect(
        execFileAsync(process.execPath, [binPath, "join", initiator.url, "--send", "--recv"], {
          env: { ...process.env, AGENTCHANNEL_NO_CLIPBOARD: "1" },
        }),
      ).rejects.toThrow(/Missing value for --send/);

      // Dash-prefixed --send value and --send=<option-like> value must be preserved verbatim
      const dashJoiner = await ChannelPeer.open({ relayUrl: origin, ttlMinutes: 5 });
      try {
        const dashCli = execFileAsync(
          process.execPath,
          [binPath, "join", dashJoiner.url, "--send", "- First bullet item"],
          { env: { ...process.env, AGENTCHANNEL_NO_CLIPBOARD: "1" } },
        );
        const dashReceived = await dashJoiner.recv(10);
        expect(dashReceived.messages.map((m) => m.text)).toEqual(["- First bullet item"]);
        await dashCli;
      } finally {
        await dashJoiner.close("cleanup");
      }

      const eqJoiner = await ChannelPeer.open({ relayUrl: origin, ttlMinutes: 5 });
      try {
        const eqCli = execFileAsync(
          process.execPath,
          [binPath, "join", eqJoiner.url, "--send=--recv"],
          { env: { ...process.env, AGENTCHANNEL_NO_CLIPBOARD: "1" } },
        );
        const eqReceived = await eqJoiner.recv(10);
        expect(eqReceived.messages.map((m) => m.text)).toEqual(["--recv"]);
        await eqCli;
      } finally {
        await eqJoiner.close("cleanup");
      }

      const responder = await ChannelPeer.join({ url: initiator.url });
      try {
        // Two overlapping recv calls: first message wakes one, second keeps waiting for second message
        const r1 = initiator.recv(5);
        const r2 = initiator.recv(5);
        await responder.send("msg-one");
        const res1 = await r1;
        expect(res1.messages.map((m) => m.text)).toEqual(["msg-one"]);
        expect(res1.timed_out).toBe(false);

        await responder.send("msg-two");
        const res2 = await r2;
        expect(res2.messages.map((m) => m.text)).toEqual(["msg-two"]);
        expect(res2.timed_out).toBe(false);

        // Closing with a long multibyte confidential reason delivers it via encrypted envelope cleanly
        const secretReason = `confidential-🚀-${"x".repeat(150)}`;
        await responder.close(secretReason);
        const afterClose = await initiator.recv(5);
        expect(afterClose.status).toBe("closed");
        expect(afterClose.closed_reason).toBe(secretReason);
      } finally {
        await responder.close("cleanup");
      }
    } finally {
      await initiator.close("cleanup");
    }
  }, 15_000);
});
