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
import { ChannelPeer } from "../src/index.js";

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
        "channel_open",
        "channel_recv",
        "channel_send",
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
        url: string;
        expires_at: string;
        share_text: string;
      }>(
        await clientA.callTool({
          name: "channel_open",
          arguments: { purpose: "Debug webhook 401 signature", ttl_minutes: 15 },
        }),
      );
      expect(openRes.channel_id).toMatch(/^[A-Za-z0-9_-]{16}$/);
      expect(openRes.url).toMatch(new RegExp(`^${origin.replace(/\./g, "\\.")}/${openRes.channel_id}#[A-Za-z0-9_-]{43}$`));
      expect(openRes.share_text).toContain(openRes.url);

      // 2. Agent B joins via invite URL -> decrypts purpose locally & completes PQ handshake
      const joinRes = parseToolJson<{
        channel_id: string;
        purpose: string | null;
        fingerprint: string;
        status: string;
      }>(
        await clientB.callTool({
          name: "channel_join",
          arguments: { url: openRes.url },
        }),
      );
      expect(joinRes.channel_id).toBe(openRes.channel_id);
      expect(joinRes.purpose).toBe("Debug webhook 401 signature");
      expect(joinRes.status).toBe("connected");
      expect(joinRes.fingerprint).toBeTruthy();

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
        fingerprint: string;
        messages: Array<{ id: string; text: string }>;
        timed_out: boolean;
      }>(
        await clientA.callTool({
          name: "channel_recv",
          arguments: { channel_id: openRes.channel_id, timeout_seconds: 5 },
        }),
      );
      expect(recvA.status).toBe("connected");
      expect(recvA.fingerprint).toBe(joinRes.fingerprint);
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
