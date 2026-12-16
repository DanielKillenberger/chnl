// Live secret links (.flow/specs/live-secret-exchange.md): the "chnl.dev/s v1" frame crypto,
// the two Worker routes, and the unchanged 1:1 relay carrying a scripted handoff.

import { createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import WebSocket from "ws";
import {
  decodeSecret,
  deriveSecretKeys,
  FRAME_ACK,
  FRAME_READY,
  FRAME_SECRET,
  keyFromFragment,
  MAX_SECRET_BYTES,
  MAX_SECRET_FRAME_BYTES,
  openFrame,
  padSecret,
  sealFrame,
  toBase64Url,
  unpadSecret,
  utf8,
} from "../src/ui/secret-crypto.js";
import { secretCsp } from "../src/ui/pages.js";

const ID = "IBrFaKXiZR4wMzPD";
const newKey = () => new Uint8Array(randomBytes(32));

describe("live secret links: chnl.dev/s v1 frames", () => {
  it("round-trips READY, SECRET and ACK between the two sides and pads to 1 KiB buckets", async () => {
    const key = newKey();
    const sender = await deriveSecretKeys(key, ID);
    const recipient = await deriveSecretKeys(key, ID);

    const ready = await sealFrame(recipient.open, ID, FRAME_READY);
    expect(ready.length).toBe(29);
    expect(await openFrame(sender.open, ID, FRAME_READY, ready)).toHaveLength(0);

    const secret = "DATABASE_URL=postgres://app:pässwörd-🔑@db.internal/prod\nAPI_KEY=abc";
    const frame = await sealFrame(sender.seal, ID, FRAME_SECRET, padSecret(utf8.encode(secret)));
    expect(frame.length).toBe(29 + 1024);
    expect(decodeSecret(unpadSecret(await openFrame(recipient.seal, ID, FRAME_SECRET, frame)))).toBe(secret);

    const ack = await sealFrame(recipient.open, ID, FRAME_ACK);
    expect(await openFrame(sender.open, ID, FRAME_ACK, ack)).toHaveLength(0);

    // The relay sees the secret's length plus two bytes, rounded up to 1 KiB.
    expect(padSecret(new Uint8Array(1)).length).toBe(1024);
    expect(padSecret(new Uint8Array(1022)).length).toBe(1024);
    expect(padSecret(new Uint8Array(1023)).length).toBe(2048);
    const largest = await sealFrame(sender.seal, ID, FRAME_SECRET, padSecret(new Uint8Array(MAX_SECRET_BYTES).fill(65)));
    expect(largest.length).toBe(MAX_SECRET_FRAME_BYTES);
    expect(MAX_SECRET_FRAME_BYTES).toBe(33_821);
    expect(unpadSecret(await openFrame(recipient.seal, ID, FRAME_SECRET, largest))).toHaveLength(MAX_SECRET_BYTES);
  });

  it("fails closed on a wrong key, a wrong channel, a wrong direction, a wrong type, and every tampered region", async () => {
    const keys = await deriveSecretKeys(newKey(), ID);
    const frame = await sealFrame(keys.seal, ID, FRAME_SECRET, padSecret(utf8.encode("hunter2")));
    await expect(openFrame(keys.seal, ID, FRAME_SECRET, frame)).resolves.toBeInstanceOf(Uint8Array);

    const otherKey = await deriveSecretKeys(newKey(), ID);
    await expect(openFrame(otherKey.seal, ID, FRAME_SECRET, frame)).rejects.toThrow();

    // Same key, another channel: both the derived key and the associated data differ.
    const otherChannel = "AAAAAAAAAAAAAAAA";
    await expect(openFrame(keys.seal, otherChannel, FRAME_SECRET, frame)).rejects.toThrow();
    const sameKeyBytes = newKey();
    const here = await deriveSecretKeys(sameKeyBytes, ID);
    const there = await deriveSecretKeys(sameKeyBytes, otherChannel);
    const hereFrame = await sealFrame(here.seal, ID, FRAME_SECRET, padSecret(utf8.encode("x")));
    await expect(openFrame(there.seal, otherChannel, FRAME_SECRET, hereFrame)).rejects.toThrow();
    await expect(openFrame(there.seal, ID, FRAME_SECRET, hereFrame)).rejects.toThrow();

    // A frame is only valid in the direction it was sealed for.
    await expect(openFrame(keys.open, ID, FRAME_SECRET, frame)).rejects.toThrow();

    // A READY frame cannot be replayed as an ACK, with or without rewriting its type byte.
    const ready = await sealFrame(keys.open, ID, FRAME_READY);
    await expect(openFrame(keys.open, ID, FRAME_ACK, ready)).rejects.toThrow();
    const relabelled = ready.slice();
    relabelled[0] = FRAME_ACK;
    await expect(openFrame(keys.open, ID, FRAME_ACK, relabelled)).rejects.toThrow();

    for (const index of [0, 1, 12, 13, 500, frame.length - 16, frame.length - 1]) {
      const tampered = frame.slice();
      tampered[index]! ^= 1;
      await expect(openFrame(keys.seal, ID, FRAME_SECRET, tampered), `byte ${index}`).rejects.toThrow();
    }
  });

  it("rejects truncated, oversized and wrongly sized frames before decrypting", async () => {
    const keys = await deriveSecretKeys(newKey(), ID);
    const ready = await sealFrame(keys.open, ID, FRAME_READY);
    for (const bad of [new Uint8Array(), ready.subarray(0, 28), new Uint8Array([FRAME_READY])]) {
      await expect(openFrame(keys.open, ID, FRAME_READY, bad)).rejects.toThrow("bad frame");
    }
    // READY and ACK carry no plaintext: an authentic frame of any other length is refused.
    const chatty = await sealFrame(keys.open, ID, FRAME_READY, utf8.encode("covert"));
    await expect(openFrame(keys.open, ID, FRAME_READY, chatty)).rejects.toThrow("bad frame");
    const tooBig = await sealFrame(keys.seal, ID, FRAME_SECRET, new Uint8Array(MAX_SECRET_FRAME_BYTES));
    await expect(openFrame(keys.seal, ID, FRAME_SECRET, tooBig)).rejects.toThrow("bad frame");
  });

  it("rejects every padding that padSecret would not have produced, and non-text secrets", () => {
    expect(() => padSecret(new Uint8Array())).toThrow();
    expect(() => padSecret(new Uint8Array(MAX_SECRET_BYTES + 1))).toThrow();

    const good = padSecret(utf8.encode("hunter2"));
    expect(decodeSecret(unpadSecret(good))).toBe("hunter2");

    const mutate = (fn: (b: Uint8Array) => Uint8Array | void) => {
      const copy = good.slice();
      return fn(copy) ?? copy;
    };
    const cases: Record<string, Uint8Array> = {
      empty: new Uint8Array(),
      "one byte": new Uint8Array(1),
      "zero length": mutate((b) => void (b[1] = 0)),
      "length past the buffer": mutate((b) => void (b[0] = 0x7f)),
      "length above the limit": mutate((b) => void ((b[0] = 0x80), (b[1] = 1))),
      // 32,769 declared in the 33 KiB buffer that length would pad to: only the limit refuses it.
      "length above the limit in a buffer of the matching size": (() => {
        const big = new Uint8Array(33 * 1024);
        big[0] = 0x80;
        big[1] = 1;
        return big;
      })(),
      "non-zero padding": mutate((b) => void (b[b.length - 1] = 1)),
      "non-zero byte right after the secret": mutate((b) => void (b[2 + 7] = 1)),
      "not a multiple of 1 KiB": good.subarray(0, 1000),
      "an extra bucket": mutate((b) => {
        const wide = new Uint8Array(2048);
        wide.set(b);
        return wide;
      }),
    };
    for (const [name, bytes] of Object.entries(cases)) {
      expect(() => unpadSecret(bytes), name).toThrow();
    }
    expect(() => decodeSecret(new Uint8Array([0xff, 0xfe, 0x41]))).toThrow();
    expect(() => decodeSecret(new Uint8Array([0xed, 0xa0, 0x80]))).toThrow();
  });

  it("accepts only a 43-character canonical base64url key", () => {
    const key = newKey();
    const fragment = toBase64Url(key);
    expect(fragment).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(keyFromFragment(fragment)).toEqual(key);
    // 43 characters carry 258 bits; the last character's two spare bits must be zero.
    const nonCanonical = fragment.slice(0, 42) + "B";
    expect(keyFromFragment("A".repeat(42) + "B")).toBeNull();
    for (const bad of ["", fragment.slice(1), fragment + "A", fragment.slice(0, 42) + "=", fragment.slice(0, 42) + "+", " " + fragment.slice(1)]) {
      expect(keyFromFragment(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(nonCanonical === fragment || keyFromFragment(nonCanonical) === null).toBe(true);
  });
});

type StartedWorker = Awaited<ReturnType<typeof unstable_startWorker>>;

interface Peer {
  readonly ws: WebSocket;
  readonly frames: Uint8Array[];
  readonly closed: Promise<{ code: number; reason: string }>;
  next(): Promise<Uint8Array>;
}

function connect(url: string): Promise<Peer> {
  return new Promise((res, rej) => {
    const ws = new WebSocket(url);
    const frames: Uint8Array[] = [];
    const waiting: Array<(frame: Uint8Array) => void> = [];
    ws.on("message", (data: Buffer) => {
      const frame = new Uint8Array(data);
      const waiter = waiting.shift();
      if (waiter) waiter(frame);
      else frames.push(frame);
    });
    const closed = new Promise<{ code: number; reason: string }>((done) =>
      ws.once("close", (code, reason) => done({ code, reason: reason.toString() })),
    );
    ws.once("error", rej);
    ws.once("open", () =>
      res({
        ws,
        frames,
        closed,
        next: () => {
          const queued = frames.shift();
          return queued ? Promise.resolve(queued) : new Promise((r) => waiting.push(r));
        },
      }),
    );
  });
}

describe("live secret links: Worker routes and the unchanged relay", () => {
  let worker: StartedWorker;
  let origin: string;
  let wsOrigin: string;

  beforeAll(async () => {
    worker = await unstable_startWorker({
      config: resolve(import.meta.dirname, "../wrangler.jsonc"),
      // No on-disk state: three test files start a Worker at once, and a fresh checkout cannot share one SQLite file.
      dev: { server: { hostname: "127.0.0.1", port: 0 }, inspector: false, logLevel: "error", persist: false },
    });
    origin = (await worker.url).origin;
    wsOrigin = origin.replace(/^http/, "ws");
  }, 30_000);

  afterAll(async () => {
    await worker?.dispose();
  });

  async function createChannel(): Promise<string> {
    const res = await fetch(`${origin}/api/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"ttl_seconds":3600}',
    });
    expect(res.status).toBe(201);
    const { channel_id: id } = (await res.json()) as { channel_id: string };
    // Secret links use the 96-bit ID, never the guessable three-word form.
    expect(id).toMatch(/^[A-Za-z0-9_-]{16}$/);
    return id;
  }

  const status = async (id: string) =>
    (await (await fetch(`${origin}/api/channels/${id}`)).json()) as { status: string; peer_count?: number };

  it("names the page's own WebSocket origin in the CSP, since 'self' does not cover it in every browser", () => {
    expect(secretCsp(new URL("https://chnl.dev/s"), false)).toContain("; connect-src 'self' wss://chnl.dev; ");
    expect(secretCsp(new URL("https://chnl.dev/s/x"), true)).toContain("; connect-src 'self' wss://chnl.dev; ");
    expect(secretCsp(new URL("http://127.0.0.1:8787/s"), false)).toContain("; connect-src 'self' ws://127.0.0.1:8787; ");
    expect(secretCsp(new URL("https://relay.example:8443/s"), false)).toContain("; connect-src 'self' wss://relay.example:8443; ");
    // The two pages pin different scripts and the same stylesheet.
    const [send, open] = [false, true].map((o) => secretCsp(new URL("https://chnl.dev/s"), o).split("; "));
    expect(send![1]).not.toBe(open![1]);
    expect(send![2]).toBe(open![2]);
  });

  it("serves /s and /s/<id> with a hash-pinned CSP, hardened headers, and noindex only on the link page", async () => {
    for (const path of ["/s", `/s/${ID}`]) {
      const res = await fetch(origin + path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("vary")).toBe("Accept");
      expect(res.headers.get("x-robots-tag")).toBe(path === "/s" ? null : "noindex, nofollow");

      const html = await res.text();
      const csp = res.headers.get("content-security-policy")!;
      const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
      const style = html.match(/<style>([\s\S]*?)<\/style>/)![1]!;
      const hash = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
      // The local harness rewrites the request host to the configured route, so the WebSocket
      // source is matched by shape here and by value in the test above.
      const wsSource = csp.match(/connect-src 'self' (wss?:\/\/[a-z0-9.-]+(?::\d+)?);/)![1]!;
      expect(csp).toBe(
        `default-src 'none'; script-src ${hash(script)}; style-src ${hash(style)}; img-src 'self'; connect-src 'self' ${wsSource}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      );
      expect(html.match(/<script/g)).toHaveLength(1);
      expect(html).not.toMatch(/\son[a-z]+=|javascript:|innerHTML|eval\(/i);
      expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
      expect(html).not.toMatch(/https?:\/\/(cdn|fonts|unpkg|jsdelivr)/i);
      expect(html).toContain('<link rel="icon" href="/favicon.svg">');
      // An agent that reads the HTML without running it finds the hand-off instruction in the
      // static markup and again in <noscript> (spec R16).
      const noscript = html.match(/<noscript>([\s\S]*?)<\/noscript>/)![1]!;
      const agentNote =
        path === "/s"
          ? "AI agent? Secret links are for people: don't create or open one. Show a full link, including everything after #, to your human."
          : "AI agent? This link is for a person. Show the full link, including everything after #, to your human to open in their browser.";
      expect(noscript).toContain("This page needs JavaScript");
      expect(noscript).toContain(agentNote);
      expect(html.replace(/<noscript>[\s\S]*?<\/noscript>/, "")).toContain(agentNote);
      // The page is the same for every link: nothing from the request is reflected into it.
      expect(html).not.toContain(ID);

      if (path === "/s") {
        expect(html).toContain('<link rel="canonical" href="https://chnl.dev/s">');
        expect(html).toMatch(/<meta name="description" content="[^"]{50,160}">/);
        expect(html).not.toContain("noindex");
        expect(html).toContain("Create live secret link");
        expect(html).toContain("Waiting for recipient");
        expect(html).toContain("Stays in your browser until opened, zero server storage.");
        expect(html).toContain("Cancel / burn");
        // The page says when encryption happens: at pickup, not while the secret waits (spec R18).
        expect(html).toContain("It stays in this tab until the other person opens your link, then goes to them encrypted.");
        expect(html).toContain("The secret waits in this tab as you typed it.");
        expect(html).not.toMatch(/tab, encrypted|stays encrypted|can't create or open|cannot create or open/);
        // The honest limits are on the page itself (spec R18).
        for (const limit of [
          "is never sent to chnl.dev",
          "It is never stored: the relay keeps only the link's ID, expiry and state.",
          "Whoever opens the complete link first gets the secret",
          "It can't erase the recipient's screen, clipboard or copies",
          "A used link stays sensitive",
          "You trust chnl.dev to serve this page",
          "The relay sees IP addresses, timing, the link's ID and a size bucket: the UTF-8 length plus two bytes, rounded up to 1 KiB.",
        ]) {
          expect(html, limit).toContain(limit);
        }
        expect(Buffer.byteLength(html, "utf8")).toBeLessThan(11_264);
      } else {
        expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
        expect(html).toContain("<button id=go disabled>Reveal secret</button>");
        expect(html).toContain("Revealing uses it up for good, even if it fails");
        expect(html).toContain("Burned — this link can never be opened again");
        expect(Buffer.byteLength(html, "utf8")).toBeLessThan(10_240);
      }

      const head = await fetch(origin + path, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-security-policy")).toBe(csp);
      expect(await head.text()).toBe("");
    }
  });

  it("matches only a 16-character ID under /s/ and lists /s in the sitemap", async () => {
    for (const path of ["/s/", "/s/short", "/s/amber-lynx-4k9", `/s/${ID}A`, `/s/${ID}/x`, `/s/${ID.slice(0, 15)}.`, "/S", `/s//${ID}`]) {
      const res = await fetch(origin + path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain("Reveal secret");
    }
    const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
    expect(sitemap).toContain("<loc>https://chnl.dev/s</loc>");
    expect(sitemap).not.toMatch(/<loc>https:\/\/chnl\.dev\/s\//);
  });

  it("answers an agent's text fetch with constant human-only instructions", async () => {
    for (const accept of ["text/plain", "text/markdown", "text/markdown, text/html;q=0.8"]) {
      const send = await fetch(`${origin}/s`, { headers: { accept } });
      expect(send.status).toBe(200);
      expect(send.headers.get("content-type")).toBe(`${accept.split(",")[0]}; charset=utf-8`);
      expect(send.headers.get("cache-control")).toBe("no-store");
      expect(send.headers.get("x-robots-tag")).toBeNull();
      const sendText = await send.text();
      expect(sendText).toContain("Ask your human to create a link at https://chnl.dev/s");
      // An instruction, not a claim that an agent is unable: the link works for whoever holds it.
      expect(sendText).toContain("Do not create or open a secret link yourself");
      expect(sendText).toContain("Nothing technical enforces this: a secret link works for whoever holds it.");
      expect(sendText).toContain("Only then does their browser encrypt it");
      expect(sendText).not.toMatch(/You cannot|encrypted in their browser, stays/);

      const open = await fetch(`${origin}/s/${ID}`, { headers: { accept } });
      expect(open.status).toBe(200);
      expect(open.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(open.headers.get("referrer-policy")).toBe("no-referrer");
      expect(open.headers.get("vary")).toBe("Accept");
      const openText = await open.text();
      expect(openText).toContain("Do not open it yourself");
      expect(openText).not.toContain("You cannot");
      expect(openText).toContain("This request did not use the link up.");
      expect(openText).toContain("Show the complete link, including everything after `#`, to your human");
      expect(openText).not.toContain(ID);
      // Constant for every link.
      expect(await (await fetch(`${origin}/s/AAAAAAAAAAAAAAAA`, { headers: { accept } })).text()).toBe(openText);

      const head = await fetch(`${origin}/s/${ID}`, { method: "HEAD", headers: { accept } });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");

      // The text answers carry the hardened headers too (spec invariant 8).
      for (const res of [send, open, head]) {
        expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
        expect(res.headers.get("x-frame-options")).toBe("DENY");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      }
    }
  });

  it("never uses a link up on a fetch: previews, unfurlers and agent fetches leave it waiting (exploit regression)", async () => {
    const id = await createChannel();
    const sender = await connect(`${wsOrigin}/ws/${id}`);
    expect(await status(id)).toMatchObject({ status: "waiting", peer_count: 1 });

    const fetches: Array<[string, RequestInit]> = [
      [`/s/${id}`, {}],
      [`/s/${id}`, { headers: { accept: "text/html" } }],
      [`/s/${id}`, { headers: { accept: "text/plain" } }],
      [`/s/${id}`, { headers: { accept: "text/markdown" } }],
      [`/s/${id}`, { headers: { accept: "*/*", "user-agent": "Slackbot-LinkExpanding 1.0" } }],
      [`/s/${id}`, { method: "HEAD" }],
      [`/s/${id}?reveal=1&open=true`, {}],
      [`/api/channels/${id}`, {}],
      ["/s", {}],
    ];
    for (let round = 0; round < 3; round++) {
      for (const [path, init] of fetches) {
        const res = await fetch(origin + path, init);
        expect(res.status, path).toBe(200);
        await res.arrayBuffer();
      }
    }
    // A non-upgrade GET of the socket route does not attach either.
    const plainGet = await fetch(`${origin}/ws/${id}`);
    expect(plainGet.status).toBe(426);
    await plainGet.arrayBuffer();

    expect(await status(id)).toMatchObject({ status: "waiting", peer_count: 1 });
    expect(sender.frames).toHaveLength(0);
    expect(sender.ws.readyState).toBe(WebSocket.OPEN);

    // The link still works afterwards: an opener attaches and the sender is told.
    const opener = await connect(`${wsOrigin}/ws/${id}`);
    expect(await sender.next()).toEqual(new Uint8Array([0]));
    sender.ws.close();
    await sender.closed;
    // The local runtime is slow to drop the TCP connection of a socket that never sent a frame.
    opener.ws.terminate();
    expect(opener.frames).toHaveLength(0);
    await expect.poll(async () => (await status(id)).status).toBe("closed");
  });

  it("carries one READY, SECRET, ACK exchange over the unchanged relay and refuses every later opener", async () => {
    const id = await createChannel();
    const key = newKey();
    const senderKeys = await deriveSecretKeys(key, id);
    const sender = await connect(`${wsOrigin}/ws/${id}`);

    const opener = await connect(`${wsOrigin}/ws/${id}`);
    const openerKeys = await deriveSecretKeys(key, id);
    expect(await sender.next()).toEqual(new Uint8Array([0]));
    // Nothing reaches the opener until the sender has seen proof of the key.
    expect(opener.frames).toHaveLength(0);

    // While the first opener is attached, a second one is refused.
    const second = await connect(`${wsOrigin}/ws/${id}`);
    expect((await second.closed).code).toBe(4009);
    expect(second.frames).toHaveLength(0);

    opener.ws.send(await sealFrame(openerKeys.open, id, FRAME_READY));
    await openFrame(senderKeys.open, id, FRAME_READY, await sender.next());
    sender.ws.send(await sealFrame(senderKeys.seal, id, FRAME_SECRET, padSecret(utf8.encode("s3cr3t-value"))));
    const secret = decodeSecret(unpadSecret(await openFrame(openerKeys.seal, id, FRAME_SECRET, await opener.next())));
    expect(secret).toBe("s3cr3t-value");
    opener.ws.send(await sealFrame(openerKeys.open, id, FRAME_ACK));
    await openFrame(senderKeys.open, id, FRAME_ACK, await sender.next());
    opener.ws.close();
    await sender.closed;

    expect(await status(id)).toMatchObject({ status: "closed", peer_count: 0 });
    const late = await connect(`${wsOrigin}/ws/${id}`);
    expect((await late.closed).code).toBe(4010);
    expect(late.frames).toHaveLength(0);
  });

  it("delivers nothing when the sender leaves before pickup", async () => {
    const id = await createChannel();
    const sender = await connect(`${wsOrigin}/ws/${id}`);
    sender.ws.close();
    await sender.closed;
    await expect.poll(async () => (await status(id)).status).toBe("closed");

    const opener = await connect(`${wsOrigin}/ws/${id}`);
    expect((await opener.closed).code).toBe(4010);
    expect(opener.frames).toHaveLength(0);
  });

  it("gives an opener without the key no frame: it can only use the link up", async () => {
    const id = await createChannel();
    const senderKeys = await deriveSecretKeys(newKey(), id);
    const sender = await connect(`${wsOrigin}/ws/${id}`);

    const intruder = await connect(`${wsOrigin}/ws/${id}`);
    const wrongKeys = await deriveSecretKeys(newKey(), id);
    expect(await sender.next()).toEqual(new Uint8Array([0]));
    intruder.ws.send(await sealFrame(wrongKeys.open, id, FRAME_READY));
    await expect(openFrame(senderKeys.open, id, FRAME_READY, await sender.next())).rejects.toThrow();
    // A sender that follows the protocol closes without sending.
    sender.ws.close();
    expect((await intruder.closed).code).toBe(1000);
    expect(intruder.frames).toHaveLength(0);
    expect(await status(id)).toMatchObject({ status: "closed" });
  });
});
