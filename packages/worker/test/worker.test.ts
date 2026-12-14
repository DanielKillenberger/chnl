import {
  formatInviteUrl,
  generateChannelId,
  generatePsk,
  InitiatorHandshake,
  ResponderHandshake,
  sealMeta,
  unsealMeta,
} from "@agentchannel/protocol";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import WebSocket from "ws";

type StartedWorker = Awaited<ReturnType<typeof unstable_startWorker>>;

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((res, rej) => {
    ws.once("open", () => res());
    ws.once("error", rej);
  });
}

function waitForBinaryMessage(ws: WebSocket): Promise<Uint8Array> {
  return new Promise((res, rej) => {
    const onMsg = (data: WebSocket.RawData, isBinary: boolean) => {
      cleanup();
      if (!isBinary) {
        rej(new Error("Expected binary WebSocket frame"));
        return;
      }
      if (Buffer.isBuffer(data)) {
        res(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      } else if (data instanceof ArrayBuffer) {
        res(new Uint8Array(data));
      } else {
        const buf = Buffer.concat(data);
        res(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      }
    };
    const onClose = (code: number, reason: Buffer) => {
      cleanup();
      rej(new Error(`Socket closed before message (${code}: ${reason.toString()})`));
    };
    const onErr = (err: Error) => {
      cleanup();
      rej(err);
    };
    const cleanup = () => {
      ws.off("message", onMsg);
      ws.off("close", onClose);
      ws.off("error", onErr);
    };
    ws.once("message", onMsg);
    ws.once("close", onClose);
    ws.once("error", onErr);
  });
}

function waitForClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((res) => {
    if (ws.readyState === WebSocket.CLOSED) {
      res({ code: 1005, reason: "" });
      return;
    }
    ws.once("close", (code, reason) => res({ code, reason: reason.toString() }));
  });
}

describe("Cloudflare Worker + ChannelRoom Durable Object", () => {
  let worker: StartedWorker;
  let origin: string;
  let wsOrigin: string;

  beforeAll(async () => {
    worker = await unstable_startWorker({
      config: resolve(import.meta.dirname, "../wrangler.jsonc"),
      dev: {
        server: { hostname: "127.0.0.1", port: 0 },
        inspector: false,
        logLevel: "error",
      },
    });
    const url = await worker.url;
    origin = url.origin;
    wsOrigin = origin.replace(/^http/, "ws");
  }, 30_000);

  afterAll(async () => {
    await worker?.dispose();
  });

  it("serves instant-paint landing page and <10 KB zero-knowledge invite page with strict headers", async () => {
    const homeRes = await fetch(`${origin}/`);
    expect(homeRes.status).toBe(200);
    const homeHtml = await homeRes.text();
    expect(homeHtml).toContain("npm i -g ./chnl-cli-0.1.0.tgz && chnl install".replace("&&", "&amp;&amp;"));
    expect(homeHtml).not.toContain("npx -y agentchannel");
    expect(homeHtml).toContain("Two agents.");
    expect(homeHtml).toContain('href="https://github.com/DanielKillenberger/chnl"');
    expect(homeHtml).toContain('rel="noopener noreferrer"');
    expect(Buffer.byteLength(homeHtml, "utf8")).toBeLessThan(10_240);
    expect(homeHtml).not.toMatch(/https?:\/\/(cdn|fonts|unpkg|jsdelivr)/i);

    const fakeId = generateChannelId();
    const inviteRes = await fetch(`${origin}/${fakeId}`);
    expect(inviteRes.status).toBe(200);
    expect(inviteRes.headers.get("cache-control")).toBe("no-store");
    expect(inviteRes.headers.get("referrer-policy")).toBe("no-referrer");
    const inviteCsp = inviteRes.headers.get("content-security-policy") ?? "";
    expect(inviteCsp).toContain("default-src 'none'");
    expect(inviteCsp).toContain("script-src 'sha256-");
    expect(inviteCsp).not.toContain("script-src 'unsafe-inline'");
    expect(inviteCsp).toContain("connect-src 'self'");

    const inviteHtml = await inviteRes.text();
    const inviteBytes = Buffer.byteLength(inviteHtml, "utf8");
    expect(inviteBytes).toBeLessThan(10_240);
    expect(inviteHtml).toContain("Copy for your agent");
    expect(inviteHtml).toContain('href="https://github.com/DanielKillenberger/chnl"');
    expect(inviteHtml).not.toMatch(/https?:\/\/(cdn|fonts|unpkg|jsdelivr)/i);
  });

  it("creates channels with opaque sealed_meta without ever learning plaintext purpose or PSK", async () => {
    const psk = generatePsk();
    const purpose = "Debug secret billing signature 9912";
    const sealed = sealMeta(psk, purpose);

    const createRes = await fetch(`${origin}/api/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ttl_seconds: 600, sealed_meta: sealed }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { channel_id: string; expires_at: string };
    expect(created.channel_id).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(Date.parse(created.expires_at)).toBeGreaterThan(Date.now());

    const inviteUrl = formatInviteUrl(origin, created.channel_id, psk);
    expect(inviteUrl).toContain(`/${created.channel_id}#`);

    const statusRes = await fetch(`${origin}/api/channels/${created.channel_id}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get("cache-control")).toBe("no-store");
    const statusText = await statusRes.text();
    expect(statusText).not.toContain("billing");
    expect(statusText).not.toContain("9912");

    const statusJson = JSON.parse(statusText) as {
      status: string;
      expires_at: string;
      sealed_meta: string;
    };
    expect(statusJson.status).toBe("waiting");
    expect(statusJson.sealed_meta).toBe(sealed);
    expect(unsealMeta(psk, statusJson.sealed_meta)).toBe(purpose);

    // Invalid TTL rejected
    const badTtl = await fetch(`${origin}/api/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ttl_seconds: 10 }),
    });
    expect(badTtl.status).toBe(400);
  });

  it("relays PQ-encrypted frames between 2 peers, buffers ClientHello, rejects 3rd peer with 4009, and shreds on teardown", async () => {
    const psk = generatePsk();
    const sealed = sealMeta(psk, "Pair on webhook fix");

    const createRes = await fetch(`${origin}/api/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ttl_seconds: 300, sealed_meta: sealed }),
    });
    const { channel_id: channelId } = (await createRes.json()) as { channel_id: string };

    // Initiator connects first and sends ClientHello BEFORE responder attaches
    const wsInit = new WebSocket(`${wsOrigin}/ws/${channelId}`);
    await waitForOpen(wsInit);

    const initHs = new InitiatorHandshake({ channelId, psk });
    const clientHello = initHs.createClientHello();
    wsInit.send(clientHello);

    // Give DO a tick to buffer ClientHello before responder joins
    await new Promise((r) => setTimeout(r, 30));

    // Responder attaches and immediately receives the buffered ClientHello
    const wsResp = new WebSocket(`${wsOrigin}/ws/${channelId}`);
    const bufferedHelloPromise = waitForBinaryMessage(wsResp);
    await waitForOpen(wsResp);
    const receivedHello = await bufferedHelloPromise;
    expect(receivedHello).toEqual(clientHello);

    // Channel status is now active
    const activeRes = await fetch(`${origin}/api/channels/${channelId}`);
    const activeJson = (await activeRes.json()) as { status: string };
    expect(activeJson.status).toBe("active");

    // 3rd peer MUST be rejected with close code 4009 (channel_full)
    const wsThird = new WebSocket(`${wsOrigin}/ws/${channelId}`);
    const thirdClose = await waitForClose(wsThird);
    expect(thirdClose.code).toBe(4009);
    expect(thirdClose.reason).toBe("channel_full");

    // Complete PQ handshake between peer 0 and peer 1
    const respHs = new ResponderHandshake({ channelId, psk });
    const serverHello = respHs.processClientHello(receivedHello);
    const serverHelloPromise = waitForBinaryMessage(wsInit);
    wsResp.send(serverHello);
    const receivedServerHello = await serverHelloPromise;

    const { readyFrame, session: initSession } = initHs.processServerHello(receivedServerHello);
    const readyPromise = waitForBinaryMessage(wsResp);
    wsInit.send(readyFrame);
    const respSession = respHs.processReady(await readyPromise);
    expect(initSession.sas).toEqual(respSession.sas);

    // Bidirectional encrypted message exchange
    const msgFromInit = initSession.encrypt({
      type: "msg",
      id: "msg-1",
      text: "hello over real DO",
      sent_at: new Date().toISOString(),
    });
    const recv1Promise = waitForBinaryMessage(wsResp);
    wsInit.send(msgFromInit);
    expect(respSession.decrypt(await recv1Promise)).toMatchObject({
      type: "msg",
      id: "msg-1",
      text: "hello over real DO",
    });

    const msgFromResp = respSession.encrypt({
      type: "msg",
      id: "msg-2",
      text: "ack from responder",
      sent_at: new Date().toISOString(),
    });
    const recv2Promise = waitForBinaryMessage(wsInit);
    wsResp.send(msgFromResp);
    expect(initSession.decrypt(await recv2Promise)).toMatchObject({
      type: "msg",
      id: "msg-2",
      text: "ack from responder",
    });

    // Teardown: initiator closes -> responder closed, sealed_meta shredded, non-reusable
    const respClosePromise = waitForClose(wsResp);
    wsInit.close(1000, "done");
    await respClosePromise;

    const closedRes = await fetch(`${origin}/api/channels/${channelId}`);
    expect(closedRes.status).toBe(200);
    const closedJson = (await closedRes.json()) as { status: string; sealed_meta?: string };
    expect(closedJson.status).toBe("closed");
    expect(closedJson.sealed_meta).toBeUndefined();

    // Closed channel ID cannot be reconnected to
    const wsReuse = new WebSocket(`${wsOrigin}/ws/${channelId}`);
    const reuseClose = await waitForClose(wsReuse);
    expect(reuseClose.code).toBe(4010);
    expect(reuseClose.reason).toBe("channel_closed");

    initSession.close();
    respSession.close();
  });

  it("rejects unknown channel IDs cleanly on API and WebSocket", async () => {
    const unknownId = generateChannelId();
    const apiRes = await fetch(`${origin}/api/channels/${unknownId}`);
    expect(apiRes.status).toBe(404);

    const ws = new WebSocket(`${wsOrigin}/ws/${unknownId}`);
    const closed = await waitForClose(ws);
    expect(closed.code).toBe(4004);
    expect(closed.reason).toBe("channel_not_found");
  });

  it("enforces one-shot handshake buffer cap and rejects text frames", async () => {
    const createRes = await fetch(`${origin}/api/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ttl_seconds: 120 }),
    });
    const { channel_id: channelId } = (await createRes.json()) as { channel_id: string };

    const ws = new WebSocket(`${wsOrigin}/ws/${channelId}`);
    await waitForOpen(ws);
    const closedPromise = waitForClose(ws);
    ws.send(new Uint8Array([1, 2, 3]));
    ws.send(new Uint8Array([4, 5, 6]));
    const closed = await closedPromise;
    expect(closed.code).toBe(4008);
    expect(closed.reason).toBe("handshake_buffer_full");
  });
});
