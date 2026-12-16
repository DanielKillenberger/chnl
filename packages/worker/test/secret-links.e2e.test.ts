// Live secret links in a real headless browser against a locally started Worker
// (.flow/specs/live-secret-exchange.md R23, .flow/specs/secret-links-pq-forward-secrecy.md R19). It drives the system Chrome or Chromium through
// playwright-core, so nothing is downloaded. CI must have a browser; a machine without one skips.
//
// Set CHNL_E2E_SCREENSHOTS=<dir> to save desktop and mobile screenshots of every state.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page, type Request } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import WebSocket from "ws";
import { createReady, FRAME_SECRET, keyFromFragment, MAX_SECRET_BYTES, openSecret, toBase64Url } from "../src/ui/secret-crypto.js";
import { recorderAttack } from "./secret-reference.js";

const CHROME = [
  process.env.CHNL_E2E_CHROME,
  process.env.CHROME_BIN,
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/sbin/chromium",
  "/usr/sbin/google-chrome-stable",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((path) => path && existsSync(path));
const SHOTS = process.env.CHNL_E2E_SCREENSHOTS;
const SECRET = "API_TOKEN=example-not-a-real-token-1234\nDB_PASSWORD=correct-horse-battery-staple-é🔑";
const UNCONFIRMED = "The secret was sent, but its delivery was never confirmed. The link is used up.";

if (!CHROME && !process.env.CI) {
  console.warn("secret-links e2e: no Chrome or Chromium found, skipping (set CHNL_E2E_CHROME to run it)");
}

interface Profile {
  readonly name: string;
  readonly viewport: { width: number; height: number };
  readonly mobile: boolean;
}
const DESKTOP: Profile = { name: "desktop", viewport: { width: 1280, height: 900 }, mobile: false };
const MOBILE: Profile = { name: "mobile", viewport: { width: 390, height: 844 }, mobile: true };

interface Traffic {
  readonly requests: Request[];
  readonly sockets: string[];
  /** Binary frames the page sent and received on its WebSockets. */
  readonly sent: Buffer[];
  readonly received: Buffer[];
  /** Console errors and warnings, uncaught page errors, CSP violations and failed requests. */
  readonly problems: string[];
}

describe.skipIf(!CHROME && !process.env.CI)("live secret links in a browser", () => {
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let browser: Browser;
  let origin: string;
  const contexts: BrowserContext[] = [];
  const rawSockets: WebSocket[] = [];

  beforeAll(async () => {
    if (!CHROME) throw new Error("CI needs Chrome or Chromium for the secret-link browser test");
    worker = await unstable_startWorker({
      config: resolve(import.meta.dirname, "../wrangler.jsonc"),
      // No on-disk state: three test files start a Worker at once, and a fresh checkout cannot share one SQLite file.
      dev: { server: { hostname: "127.0.0.1", port: 0 }, inspector: false, logLevel: "error", persist: false },
    });
    origin = (await worker.url).origin;
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  }, 60_000);

  afterEach(async () => {
    for (const ws of rawSockets.splice(0)) ws.terminate();
    await Promise.all(contexts.splice(0).map((context) => context.close()));
  });

  afterAll(async () => {
    await browser?.close();
    await worker?.dispose();
  });

  /** One person's browser: its own context, with every request and socket frame recorded. */
  async function person(profile: Profile = DESKTOP): Promise<{ context: BrowserContext; traffic: Traffic; open(): Promise<Page> }> {
    const context = await browser.newContext({
      viewport: profile.viewport,
      isMobile: profile.mobile,
      hasTouch: profile.mobile,
      deviceScaleFactor: profile.mobile ? 2 : 1,
      permissions: ["clipboard-read", "clipboard-write"],
    });
    contexts.push(context);
    const traffic: Traffic = { requests: [], sockets: [], sent: [], received: [], problems: [] };
    context.on("request", (request) => traffic.requests.push(request));
    context.on("requestfailed", (request) => {
      // A reload or a second navigation in a test cancels the icon fetch of the page it leaves.
      if (request.url().endsWith("/favicon.svg") && request.failure()?.errorText === "net::ERR_ABORTED") return;
      traffic.problems.push(`request failed: ${request.url()} ${request.failure()?.errorText}`);
    });
    context.on("weberror", (error) => traffic.problems.push(`page error: ${error.error().message}`));
    context.on("console", (message) => {
      if (/error|warning/.test(message.type())) traffic.problems.push(`console ${message.type()}: ${message.text()}`);
    });
    // A CSP violation is reported to the page whether or not the browser also logs it.
    await context.exposeBinding("cspViolation", (_source, detail: string) => traffic.problems.push(`csp: ${detail}`));
    await context.addInitScript(() => {
      addEventListener("securitypolicyviolation", (ev) =>
        (window as unknown as { cspViolation(detail: string): void }).cspViolation(`${ev.violatedDirective} blocked ${ev.blockedURI}`),
      );
    });
    const open = async () => {
      const page = await context.newPage();
      page.on("websocket", (ws) => {
        traffic.sockets.push(ws.url());
        ws.on("framesent", (frame) => traffic.sent.push(Buffer.from(frame.payload)));
        ws.on("framereceived", (frame) => traffic.received.push(Buffer.from(frame.payload)));
      });
      return page;
    };
    return { context, traffic, open };
  }

  async function shot(page: Page, profile: Profile, name: string, fullPage = false): Promise<void> {
    if (!SHOTS) return;
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.screenshot({ path: join(SHOTS, `${profile.name}-${scheme}-${name}.jpg`), type: "jpeg", quality: 85, fullPage });
    }
    await page.emulateMedia({ colorScheme: "light" });
  }

  /** The sender pastes a secret and creates a link. Returns the link shown on the page. */
  async function createLink(page: Page, secret = SECRET): Promise<{ link: string; id: string; fragment: string }> {
    await page.goto(`${origin}/s`);
    await page.fill("#t", secret);
    await page.click("#go");
    await page.locator("#live").waitFor({ state: "visible" });
    const link = await page.inputValue("#u");
    const match = /^http:\/\/127\.0\.0\.1:\d+\/s\/([A-Za-z0-9_-]{16})#([A-Za-z0-9_-]{43})$/.exec(link);
    expect(match, link).not.toBeNull();
    return { link, id: match![1]!, fragment: match![2]! };
  }

  const status = async (id: string) =>
    (await (await fetch(`${origin}/api/channels/${id}`)).json()) as { status: string; peer_count: number };

  const heading = (page: Page) => page.locator("#st");
  const fragmentOf = (link: string) => link.slice(link.indexOf("#") + 1);
  /** The crypto asset, as a pattern over a whole URL (what a route and a response are matched by). */
  const ASSET = /^http:\/\/127\.0\.0\.1:\d+\/secret\.[0-9a-f]{64}\.js$/;
  const isAsset = (request: Request) => ASSET.test(request.url());

  /** A scripted opener that holds the link: sends READY and opens the SECRET frame it gets back. */
  async function keyedOpener(id: string, fragment: string) {
    const key = keyFromFragment(fragment)!;
    const opener = await rawOpener(id);
    const ready = await createReady(key, id);
    opener.ws.send(ready.frame);
    return { ...opener, take: async () => openSecret(key, id, ready.pickup, await opener.next()) };
  }

  /** A scripted opener on a raw WebSocket, standing in for anything that is not the recipient page. */
  function rawOpener(id: string): Promise<{ ws: WebSocket; frames: Uint8Array[]; next(): Promise<Uint8Array> }> {
    return new Promise((res, rej) => {
      const ws = new WebSocket(`${origin.replace(/^http/, "ws")}/ws/${id}`);
      rawSockets.push(ws);
      const frames: Uint8Array[] = [];
      const waiting: Array<(frame: Uint8Array) => void> = [];
      ws.on("message", (data: Buffer) => {
        const frame = new Uint8Array(data);
        frames.push(frame);
        waiting.shift()?.(frame);
      });
      ws.once("error", rej);
      ws.once("open", () =>
        res({ ws, frames, next: () => (frames.length > 0 ? Promise.resolve(frames[0]!) : new Promise((r) => waiting.push(r))) }),
      );
    });
  }

  /** Everything a browser put on the network: URLs, headers and bodies of requests, and socket URLs. */
  async function wireText(traffic: Traffic): Promise<string> {
    const parts = [...traffic.sockets];
    for (const request of traffic.requests) {
      parts.push(request.url(), request.postData() ?? "", JSON.stringify(await request.allHeaders().catch(() => ({}))));
    }
    return parts.join("\n");
  }

  for (const profile of [DESKTOP, MOBILE]) {
    it(
      `hands a secret from one person's tab to another's and burns the link (${profile.name})`,
      async () => {
        const alice = await person(profile);
        const bob = await person(profile);
        const sender = await alice.open();

        await sender.goto(`${origin}/s`);
        await expect.poll(() => sender.isDisabled("#go")).toBe(true);
        await sender.fill("#t", SECRET);
        expect(await sender.textContent("#n")).toBe(`${Buffer.byteLength(SECRET)} B / 32 KiB`);
        await shot(sender, profile, "1-sender-edit");
        // The limits foldout is the page's own statement of what this does and does not protect.
        // The space just below the divider is part of the disclosure's tap target.
        await sender.click("details", { position: { x: 40, y: 10 } });
        expect(await sender.isVisible("details ul")).toBe(true);
        const limits = await sender.innerText("details ul");
        expect(limits).toContain("ECDH P-256 + ML-KEM-768");
        expect(limits).toContain("An opener without the right key uses the link up and gets nothing.");
        expect(limits).toContain("not a link that still waits");
        expect(await sender.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await shot(sender, profile, "0-sender-limits", true);
        await sender.click("summary");
        await sender.click("#m");
        expect(await sender.getAttribute("#t", "class")).toBe("mask");
        await sender.click("#m");

        const { link, id, fragment } = await createLink(sender);
        expect(await sender.textContent("#live b")).toBe("Waiting for recipient");
        expect(await sender.textContent("#live p")).toContain("Stays in your browser until opened, zero server storage.");
        expect(await sender.inputValue("#t")).toBe("");
        await shot(sender, profile, "2-sender-waiting");
        await sender.click("#cp");
        expect(await sender.evaluate(() => navigator.clipboard.readText())).toBe(link);
        expect(await sender.textContent("#cp")).toBe("✓ Copied");
        // Leaving now would lose the secret, so the browser is asked to warn.
        const warns = () =>
          sender.evaluate(() => {
            const ev = new Event("beforeunload", { cancelable: true });
            dispatchEvent(ev);
            return ev.defaultPrevented;
          });
        expect(await warns()).toBe(true);
        expect(await status(id)).toMatchObject({ status: "waiting", peer_count: 1 });

        // The recipient opens the link. Loading the page connects nothing and uses nothing up.
        const recipient = await bob.open();
        await recipient.goto(link);
        await expect.poll(() => recipient.isEnabled("#go")).toBe(true);
        expect(await recipient.evaluate(() => location.href)).toBe(`${origin}/s/${id}`);
        expect(await heading(recipient).textContent()).toBe("Someone sent you a secret");
        expect(await recipient.textContent("#sub")).toContain("Revealing uses it up for good, even if it fails");
        expect(await recipient.isHidden("#out")).toBe(true);
        const discovery = recipient.getByText("Try chnl.dev →", { exact: true });
        expect(await discovery.isHidden()).toBe(true);
        await recipient.reload();
        await expect.poll(() => heading(recipient).textContent()).toBe("This link is incomplete");
        await recipient.goto(link);
        await expect.poll(() => recipient.isEnabled("#go")).toBe(true);
        await shot(recipient, profile, "3-recipient-gate");
        expect(bob.traffic.sockets).toEqual([]);
        expect(alice.traffic.sent).toEqual([]);
        expect(alice.traffic.received).toEqual([]);
        expect(await status(id)).toMatchObject({ status: "waiting", peer_count: 1 });

        await recipient.click("#go");
        await recipient.locator("#out").waitFor({ state: "visible" });
        expect(await recipient.inputValue("#t")).toBe(SECRET);
        expect(await heading(recipient).textContent()).toBe("Here's your secret");
        expect(await recipient.textContent("#out span")).toBe("Burned — this link can never be opened again");
        expect(await recipient.isHidden("#go")).toBe(true);
        expect(await recipient.isHidden("small")).toBe(true);
        expect(await discovery.isVisible()).toBe(true);
        expect(await recipient.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await shot(recipient, profile, "4-recipient-revealed");
        await recipient.click("#m");
        expect(await recipient.getAttribute("#t", "class")).toBe("mask");
        expect(await recipient.textContent("#m")).toBe("Show");
        await recipient.click("#m");
        await recipient.click("#cp");
        expect(await recipient.evaluate(() => navigator.clipboard.readText())).toBe(SECRET);

        await sender.locator("#end").waitFor({ state: "visible" });
        expect(await heading(sender).textContent()).toBe("Delivered & burned");
        expect(await sender.inputValue("#u")).toBe("");
        expect(await warns()).toBe(false);
        await shot(sender, profile, "5-sender-delivered");

        // The sender sent exactly one frame, and only after the recipient proved the key.
        // v2 sizes: READY 1,278 (the two one-time public keys, encrypted), SECRET 1,182 + one 1 KiB bucket, ACK 29.
        expect(alice.traffic.sent.map((f) => [f[0], f.length])).toEqual([[FRAME_SECRET, 1182 + 1024]]);
        expect(alice.traffic.received.map((f) => f.length)).toEqual([1, 1278, 29]);
        expect(bob.traffic.sent.map((f) => f.length)).toEqual([1278, 29]);
        expect(bob.traffic.received.map((f) => f.length)).toEqual([1182 + 1024]);
        for (const frame of [...alice.traffic.sent, ...alice.traffic.received]) {
          expect(frame.includes(Buffer.from("correct-horse"))).toBe(false);
        }

        // Forward secrecy against the frames these two browsers really exchanged: a recorder who
        // has all three and the complete link opens READY (so the recording and the key are the
        // real ones) and still cannot open SECRET or forge the ACK. The one-time private keys
        // never left the two pages, which have dropped them.
        const [ready, ack] = bob.traffic.sent;
        const recorded = { ready: ready!, secret: alice.traffic.sent[0]!, ack: ack! };
        expect(recorded.ready.equals(alice.traffic.received[1]!)).toBe(true);
        expect(recorded.secret.equals(bob.traffic.received[0]!)).toBe(true);
        const seen = recorderAttack(keyFromFragment(fragment)!, id, recorded);
        expect(seen.pkC).toHaveLength(65);
        expect(seen.pkC[0]).toBe(4);
        expect(seen.pkPq).toHaveLength(1184);
        expect(seen.opened).toEqual([]);

        // A later visitor, with the complete link, gets nothing.
        await expect.poll(async () => (await status(id)).status).toBe("closed");
        const socketsBefore = bob.traffic.sockets.length;
        const late = await bob.open();
        await late.goto(link);
        await expect.poll(() => heading(late).textContent()).toBe("Already opened or expired");
        expect(await late.isHidden("#go")).toBe(true);
        expect(await late.isHidden("#out")).toBe(true);
        expect(bob.traffic.sockets).toHaveLength(socketsBefore);
        await shot(late, profile, "6-recipient-already-opened");

        // The key lived only in the two pages: it is in no URL, header, body or socket address.
        for (const traffic of [alice.traffic, bob.traffic]) {
          const wire = await wireText(traffic);
          expect(wire).toContain(`/ws/${id}`);
          expect(wire).not.toContain(fragment);
          expect(wire).not.toContain("correct-horse");
        }

        // Each page talked to its own origin only, on exactly the routes the spec lists (invariant 1).
        const paths = (traffic: Traffic) => [...new Set(traffic.requests.map((r) => new URL(r.url()).pathname))].sort();
        expect(alice.traffic.requests.every((r) => new URL(r.url()).origin === origin)).toBe(true);
        expect(bob.traffic.requests.every((r) => new URL(r.url()).origin === origin)).toBe(true);
        const asset = alice.traffic.requests.find(isAsset)!;
        const assetPath = new URL(asset.url()).pathname;
        expect(paths(alice.traffic)).toEqual(["/api/channels", "/favicon.svg", "/s", assetPath]);
        expect(paths(bob.traffic)).toEqual([`/api/channels/${id}`, "/favicon.svg", `/s/${id}`, assetPath]);
        // The crypto asset: served as an immutable script, and each page asked for it once per load.
        const assetResponse = (await asset.response())!;
        expect(assetResponse.status()).toBe(200);
        expect(assetResponse.headers()["cache-control"]).toBe("public, max-age=31536000, immutable");
        expect(alice.traffic.requests.filter(isAsset)).toHaveLength(alice.traffic.requests.filter((r) => r.url() === `${origin}/s`).length);
        expect(bob.traffic.requests.filter(isAsset).every((r) => r.url() === asset.url())).toBe(true);
        expect(alice.traffic.sockets).toEqual([`${origin.replace(/^http/, "ws")}/ws/${id}`]);
        expect(bob.traffic.sockets).toEqual([`${origin.replace(/^http/, "ws")}/ws/${id}`]);

        // Only explicit navigation may fetch the homepage. Keep the one-time result open.
        const [home] = await Promise.all([recipient.waitForEvent("popup"), discovery.click()]);
        await home.waitForLoadState();
        expect(home.url()).toBe(`${origin}/`);
        expect(await home.evaluate(() => window.opener === null && document.referrer === "")).toBe(true);
        expect(await recipient.inputValue("#t")).toBe(SECRET);

        // Leaving the page clears what was shown.
        await recipient.evaluate(() => dispatchEvent(new Event("pagehide")));
        expect(await recipient.inputValue("#t")).toBe("");
        expect(await heading(recipient).textContent()).toBe("Closed");

        // Nothing went wrong on the way: no console error or warning, no uncaught error, no CSP
        // violation and no failed request in any page of either browser.
        expect(alice.traffic.problems).toEqual([]);
        expect(bob.traffic.problems).toEqual([]);
      },
      90_000,
    );
  }

  it("says 'Used up, nothing sent' and sends no frame when the link is opened without the key", async () => {
    const alice = await person();
    const sender = await alice.open();
    const { id } = await createLink(sender);

    const opener = await keyedOpener(id, toBase64Url(new Uint8Array(randomBytes(32))));

    await sender.locator("#end").waitFor({ state: "visible" });
    expect(await heading(sender).textContent()).toBe("Used up, nothing sent");
    expect(await sender.textContent("#sub")).toBe("Someone opened the link but failed the key check. Nothing was sent. Create a new link.");
    expect(alice.traffic.sent).toEqual([]);
    expect(opener.frames).toEqual([]);
    await shot(sender, DESKTOP, "7-sender-used-up");
    await expect.poll(async () => (await status(id)).status).toBe("closed");
  }, 60_000);

  it("says 'Sent, not confirmed', never 'Delivered & burned', when the opener takes the secret and leaves without an ACK", async () => {
    const alice = await person();
    const sender = await alice.open();
    const { id, fragment } = await createLink(sender);
    await sender.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { seen: string[] }).seen = seen;
      const st = document.getElementById("st")!;
      new MutationObserver(() => seen.push(st.textContent ?? "")).observe(st, { childList: true, characterData: true, subtree: true });
    });

    const opener = await keyedOpener(id, fragment);
    expect((await opener.take()).text).toBe(SECRET);
    opener.ws.close();

    await sender.locator("#end").waitFor({ state: "visible" });
    expect(await heading(sender).textContent()).toBe("Sent, not confirmed");
    // PR #31 nit C2: the page does not know who disconnected, so it does not say.
    expect(await sender.textContent("#sub")).toBe(UNCONFIRMED);
    expect(await sender.evaluate(() => (window as unknown as { seen: string[] }).seen)).toEqual(["Sent, not confirmed"]);
    expect(alice.traffic.sent).toHaveLength(1);
    await shot(sender, DESKTOP, "8-sender-not-confirmed");
  }, 60_000);

  /**
   * Holds every frame check in the sender page until release() is called. With the socket's
   * close recorded by watchClose, a test can prove the close arrived while a check was pending.
   */
  const holdChecks = (page: Page) =>
    page.evaluate(() => {
      const w = window as unknown as { held: Promise<void>; release(): void };
      const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
      w.held = new Promise((done) => (w.release = done));
      crypto.subtle.decrypt = (...args: Parameters<SubtleCrypto["decrypt"]>) => w.held.then(() => decrypt(...args));
    });
  const releaseChecks = (page: Page) => page.evaluate(() => (window as unknown as { release(): void }).release());
  const sawClose = (page: Page) => page.evaluate(() => (window as unknown as { closes?: number }).closes ?? 0);
  /** Counts close events of every socket the page opens, before the page's own handler sees them. */
  const watchClose = (context: BrowserContext) =>
    context.addInitScript(() => {
      // `window.WebSocket`, spelled out: a bare WebSocket here would be this file's `ws` import.
      const Native = window.WebSocket;
      window.WebSocket = class extends Native {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          this.addEventListener("close", () => {
            const w = window as unknown as { closes?: number };
            w.closes = (w.closes ?? 0) + 1;
          });
        }
      };
    });

  it("says 'Delivered & burned' when the recipient's close arrives while its ACK is still being checked", async () => {
    // The recipient page closes its socket straight after the ACK, so the close can reach the
    // sender before the ACK is verified. The verified ACK decides the outcome, not the close.
    const alice = await person();
    await watchClose(alice.context);
    const sender = await alice.open();
    const { id, fragment } = await createLink(sender);

    const opener = await keyedOpener(id, fragment);
    const { ack } = await opener.take();
    await holdChecks(sender);
    opener.ws.send(ack);
    opener.ws.close();

    // The close has reached the page and the ACK check is still held: no outcome yet.
    await expect.poll(() => sawClose(sender), { timeout: 20_000 }).toBe(1);
    expect(await sender.isVisible("#live")).toBe(true);
    expect(await sender.isHidden("#end")).toBe(true);

    await releaseChecks(sender);
    await sender.locator("#end").waitFor({ state: "visible" });
    expect(await heading(sender).textContent()).toBe("Delivered & burned");
  }, 60_000);

  it("sends nothing, and says so, when the opener leaves while its READY is still being checked", async () => {
    const alice = await person();
    await watchClose(alice.context);
    const sender = await alice.open();
    const { id, fragment } = await createLink(sender);
    await holdChecks(sender);

    const opener = await keyedOpener(id, fragment);
    opener.ws.close();

    // The local runtime takes a second or two to finish closing a socket that has sent nothing.
    await expect.poll(() => sawClose(sender), { timeout: 20_000 }).toBe(1);
    expect(await sender.isVisible("#live")).toBe(true);
    expect(await sender.isHidden("#end")).toBe(true);

    await releaseChecks(sender);
    await sender.locator("#end").waitFor({ state: "visible" });
    expect(await heading(sender).textContent()).toBe("Connection lost");
    expect(await sender.textContent("#sub")).toContain("Nothing was sent");
    expect(alice.traffic.sent).toEqual([]);
    expect(opener.frames).toEqual([]);
  }, 60_000);

  it("says 'Sent, not confirmed' for an ACK that does not verify, and for the sender's own Cancel after the secret went out", async () => {
    // PR #31 nit C2: neither of these is the recipient disconnecting, and the page must not say so.
    for (const how of ["invalid ACK", "cancel"] as const) {
      const alice = await person();
      const sender = await alice.open();
      const { id, fragment } = await createLink(sender);
      const opener = await keyedOpener(id, fragment);
      const { ack } = await opener.take();
      if (how === "invalid ACK") {
        ack[ack.length - 1]! ^= 1;
        opener.ws.send(ack);
      } else {
        await expect.poll(() => alice.traffic.sent.length).toBe(1);
        await sender.click("#x");
      }
      await sender.locator("#end").waitFor({ state: "visible" });
      expect(await heading(sender).textContent(), how).toBe("Sent, not confirmed");
      expect(await sender.textContent("#sub"), how).toBe(UNCONFIRMED);
      expect(alice.traffic.sent, how).toHaveLength(1);
    }
  }, 60_000);

  const leave = (page: Page) => page.evaluate(() => dispatchEvent(new Event("pagehide")));
  const settle = (page: Page) => page.evaluate(() => new Promise((done) => setTimeout(done, 300)));

  it("burns the link and keeps nothing when the sender's page is leaving, and holds no link once the secret went out", async () => {
    // Editing: a draft that never became a link is cleared too, and nothing was requested for it.
    const erin = await person();
    const draft = await erin.open();
    await draft.goto(`${origin}/s`);
    await draft.fill("#t", SECRET);
    await expect.poll(() => draft.isEnabled("#go")).toBe(true);
    await leave(draft);
    expect(await draft.inputValue("#t")).toBe("");
    expect(await draft.isDisabled("#go")).toBe(true);
    expect(await draft.isVisible("#edit")).toBe(true);
    expect(erin.traffic.requests.filter((r) => r.method() === "POST")).toEqual([]);
    expect(erin.traffic.sockets).toEqual([]);

    // Waiting: leaving burns the link and clears the field that showed it.
    const alice = await person();
    const sender = await alice.open();
    const { link, id } = await createLink(sender);
    await leave(sender);
    expect(await heading(sender).textContent()).toBe("Cancelled");
    expect(await sender.inputValue("#u")).toBe("");
    expect(await sender.inputValue("#t")).toBe("");
    expect(alice.traffic.sent).toEqual([]);
    const late = await (await person()).open();
    await late.goto(link);
    await expect.poll(() => heading(late).textContent()).toBe("Already opened or expired");
    expect(id).toHaveLength(16);

    // Creating: a page that left while the relay was still answering opens no socket afterwards.
    const carol = await person();
    let answer = () => {};
    await carol.context.route("**/api/channels", async (route) => {
      await new Promise<void>((done) => (answer = done));
      await route.continue();
    });
    const creating = await carol.open();
    await creating.goto(`${origin}/s`);
    await creating.fill("#t", SECRET);
    await creating.click("#go");
    await expect.poll(() => carol.traffic.requests.filter((r) => r.method() === "POST").length).toBe(1);
    await leave(creating);
    expect(await heading(creating).textContent()).toBe("Cancelled");
    answer();
    await creating.waitForResponse((res) => res.url().endsWith("/api/channels"));
    await settle(creating);
    expect(carol.traffic.sockets).toEqual([]);
    // The interrupted creation stopped cleanly, not on an error.
    expect(carol.traffic.problems).toEqual([]);
    expect(await heading(creating).textContent()).toBe("Cancelled");
    expect(await creating.isVisible("#end")).toBe(true);

    // Sent, ACK outstanding: the page already holds no link (spec R5), and leaving says what is true.
    const dave = await person();
    const sent = await dave.open();
    const made = await createLink(sent);
    const opener = await keyedOpener(made.id, made.fragment);
    expect((await opener.take()).text).toBe(SECRET);
    await expect.poll(() => dave.traffic.sent.length).toBe(1);
    expect(await sent.isVisible("#live")).toBe(true);
    expect(await sent.inputValue("#u")).toBe("");
    // With no link left, "Copy link" is off: it can neither empty the clipboard nor claim a copy.
    expect(await sent.isDisabled("#cp")).toBe(true);
    await sent.evaluate(() => (document.getElementById("cp") as HTMLButtonElement).click());
    await settle(sent);
    expect(await sent.textContent("#cp")).toBe("Copy link");
    await leave(sent);
    expect(await heading(sent).textContent()).toBe("Sent, not confirmed");
    expect(await sent.textContent("#sub")).toBe(UNCONFIRMED);
  }, 60_000);

  it("sends no READY when the recipient's page leaves while its socket is still opening", async () => {
    const alice = await person();
    const bob = await person();
    const sender = await alice.open();
    const { link } = await createLink(sender);

    // Hold the socket's open event back from the page until the test lets it through.
    await bob.context.addInitScript(() => {
      const w = window as unknown as { opened: Promise<void>; sawOpen(): void; letOpen: Promise<void>; releaseOpen(): void };
      w.opened = new Promise((seen) => (w.sawOpen = seen));
      w.letOpen = new Promise((go) => (w.releaseOpen = go));
      const Native = window.WebSocket;
      window.WebSocket = class extends Native {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          // Registered before the page sets onopen, so it runs first.
          this.addEventListener("open", (ev) => {
            if (!ev.isTrusted) return;
            ev.stopImmediatePropagation();
            w.sawOpen();
            void w.letOpen.then(() => this.dispatchEvent(new Event("open")));
          });
        }
      };
    });
    const recipient = await bob.open();
    await recipient.goto(link);
    await expect.poll(() => recipient.isEnabled("#go")).toBe(true);
    await recipient.click("#go");
    await recipient.evaluate(() => (window as unknown as { opened: Promise<void> }).opened);

    await leave(recipient);
    expect(await heading(recipient).textContent()).toBe("Closed");
    await recipient.evaluate(() => (window as unknown as { releaseOpen(): void }).releaseOpen());
    await settle(recipient);

    // The page that dropped its keys asked for nothing, so the sender sent nothing.
    expect(bob.traffic.sent).toEqual([]);
    await sender.locator("#end").waitFor({ state: "visible" });
    expect(await heading(sender).textContent()).toBe("Connection lost");
    expect(await sender.textContent("#sub")).toContain("Nothing was sent");
    expect(alice.traffic.sent).toEqual([]);
  }, 60_000);

  it("gives 'Reveal secret' back, with the link untouched, when the one-time keys cannot be made", async () => {
    const alice = await person();
    const bob = await person();
    const sender = await alice.open();
    const { link, id } = await createLink(sender);
    const recipient = await bob.open();
    await recipient.goto(link);
    await expect.poll(() => recipient.isEnabled("#go")).toBe(true);
    await recipient.evaluate(() => {
      const real = crypto.subtle.generateKey.bind(crypto.subtle);
      let refused = false;
      crypto.subtle.generateKey = ((...args: Parameters<typeof real>) =>
        refused ? real(...args) : ((refused = true), Promise.reject(new Error("refused")))) as typeof crypto.subtle.generateKey;
    });

    await recipient.click("#go");
    await expect.poll(() => heading(recipient).textContent()).toBe("Could not start");
    expect(await recipient.textContent("#go")).toBe("Try again");
    expect(await recipient.isEnabled("#go")).toBe(true);
    expect(await recipient.textContent("#sub")).toContain("the link may still work");
    expect(bob.traffic.sockets).toEqual([]);
    expect(await status(id)).toMatchObject({ status: "waiting", peer_count: 1 });

    await recipient.click("#go");
    await recipient.locator("#out").waitFor({ state: "visible" });
    expect(await recipient.inputValue("#t")).toBe(SECRET);
    await sender.locator("#end").waitFor({ state: "visible" });
    expect(await heading(sender).textContent()).toBe("Delivered & burned");
  }, 60_000);

  it("strips the #key at once and keeps 'Reveal secret' disabled while the crypto asset is still loading", async () => {
    const alice = await person();
    const bob = await person();
    const sender = await alice.open();
    const { link, id, fragment } = await createLink(sender);

    // Hold the asset request open: a cold cache on a slow connection.
    let release = () => {};
    await bob.context.route(ASSET, async (route) => {
      await new Promise<void>((done) => (release = done));
      await route.continue();
    });
    const recipient = await bob.open();
    await recipient.goto(link, { waitUntil: "commit" });
    await expect.poll(() => bob.traffic.requests.filter(isAsset).length).toBe(1);
    // The asset has not arrived, and the key is already out of the address bar and the history entry.
    expect(await recipient.evaluate(() => location.href)).toBe(`${origin}/s/${id}`);
    expect(await recipient.evaluate(() => document.documentElement.outerHTML.includes(location.hash || "#none"))).toBe(false);
    expect(await recipient.isDisabled("#go")).toBe(true);
    expect(await heading(recipient).textContent()).toBe("Someone sent you a secret");
    expect(bob.traffic.sockets).toEqual([]);
    expect(bob.traffic.requests.filter((r) => r.url().includes("/api/"))).toEqual([]);
    expect(await wireText(bob.traffic)).not.toContain(fragment);

    release();
    await expect.poll(() => recipient.isEnabled("#go")).toBe(true);
    await recipient.click("#go");
    await recipient.locator("#out").waitFor({ state: "visible" });
    expect(await recipient.inputValue("#t")).toBe(SECRET);

    // A page closed while the asset is still loading keeps nothing and never asks the relay anything.
    const second = await createLink(await alice.open());
    const closed = await bob.open();
    const requestsBefore = bob.traffic.requests.length;
    await closed.goto(second.link, { waitUntil: "commit" });
    await expect.poll(() => bob.traffic.requests.slice(requestsBefore).filter(isAsset).length).toBe(1);
    await closed.evaluate(() => dispatchEvent(new Event("pagehide")));
    expect(await heading(closed).textContent()).toBe("Closed");
    release();
    await closed.waitForResponse((res) => ASSET.test(res.url()));
    await closed.evaluate(() => new Promise((done) => setTimeout(done, 300)));
    expect(await heading(closed).textContent()).toBe("Closed");
    expect(await closed.isHidden("#go")).toBe(true);
    expect(bob.traffic.requests.slice(requestsBefore).filter((r) => r.url().includes("/api/"))).toEqual([]);
    expect(await status(second.id)).toMatchObject({ status: "waiting", peer_count: 1 });
  }, 60_000);

  it("creates no link and uses none up when the crypto asset fails to load or fails its integrity check", async () => {
    const alice = await person();
    const sender = await alice.open();
    const { link, id } = await createLink(sender);

    for (const how of ["blocked", "tampered"] as const) {
      const eve = await person();
      await eve.context.route(ASSET, async (route) => {
        if (how === "blocked") return route.abort();
        // The right path and headers, the wrong bytes: Subresource Integrity refuses to run it.
        const real = await route.fetch();
        await route.fulfill({ response: real, body: `${await real.text()};document.title="ran"` });
      });

      const page = await eve.open();
      await page.goto(`${origin}/s`);
      await expect.poll(() => page.textContent("#n"), how).toBe("This page didn't load completely. Check your connection and reload.");
      await page.fill("#t", SECRET);
      expect(await page.textContent("#n"), how).toBe("This page didn't load completely. Check your connection and reload.");
      expect(await page.isDisabled("#go"), how).toBe(true);
      expect(await page.title(), how).not.toBe("ran");
      if (how === "blocked") await shot(page, DESKTOP, "15-sender-asset-failed");

      const recipient = await eve.open();
      await recipient.goto(link);
      await expect.poll(() => heading(recipient).textContent(), how).toBe("This page didn't load completely");
      expect(await recipient.textContent("#sub"), how).toContain("the link may still work");
      expect(await recipient.isHidden("#go"), how).toBe(true);
      expect(await recipient.evaluate(() => location.href), how).toBe(`${origin}/s/${id}`);
      expect(await recipient.title(), how).not.toBe("ran");
      if (how === "blocked") await shot(recipient, DESKTOP, "16-recipient-asset-failed");
      expect(eve.traffic.sockets, how).toEqual([]);
      expect(eve.traffic.requests.filter((r) => r.url().includes("/api/")), how).toEqual([]);
    }
    // The link is untouched and still works in a browser that gets the asset.
    expect(await status(id)).toMatchObject({ status: "waiting", peer_count: 1 });
    expect(await sender.isVisible("#live")).toBe(true);
    const bob = await person();
    const recipient = await bob.open();
    await recipient.goto(link);
    await expect.poll(() => recipient.isEnabled("#go")).toBe(true);
    await recipient.click("#go");
    await recipient.locator("#out").waitFor({ state: "visible" });
    expect(await recipient.inputValue("#t")).toBe(SECRET);
  }, 60_000);

  it("keeps 'Reveal secret' when the status check fails, and ends only on the relay's own answer", async () => {
    const alice = await person();
    const bob = await person();
    const sender = await alice.open();
    const { link, id } = await createLink(sender);

    // 202 with a body that says "closed" (PR #31 nit C3): only an exact 200 or 404 is the relay's
    // answer about the link. A check written as `res.ok` would end the page here.
    for (const code of [503, 429, 500, 202]) {
      const context = (await person()).context;
      await context.route(`**/api/channels/${id}`, (route) =>
        route.fulfill({
          status: code,
          contentType: "application/json",
          body: code === 202 ? '{"status":"closed","peer_count":0}' : '{"error":"try later"}',
        }),
      );
      const page = await context.newPage();
      const checked = page.waitForResponse((res) => res.url().endsWith(`/api/channels/${id}`));
      await page.goto(link);
      await checked;
      await expect.poll(() => page.isEnabled("#go"), String(code)).toBe(true);
      expect(await heading(page).textContent(), String(code)).toBe("Someone sent you a secret");
    }
    expect(await status(id)).toMatchObject({ status: "waiting", peer_count: 1 });

    // The same in the tab that goes on to reveal: a failed check does not cost the link.
    await bob.context.route(`**/api/channels/${id}`, (route) =>
      route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"try later"}' }),
    );
    const recipient = await bob.open();
    await recipient.goto(link);
    await expect.poll(() => recipient.isEnabled("#go")).toBe(true);
    await recipient.click("#go");
    await recipient.locator("#out").waitFor({ state: "visible" });
    expect(await recipient.inputValue("#t")).toBe(SECRET);

    // An unknown link is the relay's own answer (404) and does end the page.
    const stranger = await (await person()).open();
    await stranger.goto(`${origin}/s/${"A".repeat(16)}#${fragmentOf(link)}`);
    await expect.poll(() => heading(stranger).textContent()).toBe("Already opened or expired");
  }, 60_000);

  it("sends the secret as it was at the click, and gives the field back when the link cannot be created", async () => {
    const alice = await person();
    const sender = await alice.open();
    let release = () => {};
    let fail = true;
    await alice.context.route("**/api/channels", async (route) => {
      await new Promise<void>((done) => (release = done));
      await (fail ? route.abort() : route.continue());
    });

    await sender.goto(`${origin}/s`);
    await sender.fill("#t", SECRET);
    await sender.click("#go");
    // While the link is being created the field is frozen: typing and clearing change nothing.
    await expect.poll(() => sender.evaluate(() => (document.getElementById("t") as HTMLTextAreaElement).readOnly)).toBe(true);
    await sender.focus("#t");
    await sender.keyboard.press("ControlOrMeta+A");
    await sender.keyboard.press("Backspace");
    await sender.keyboard.type("something else");
    expect(await sender.inputValue("#t")).toBe(SECRET);
    expect(await sender.isDisabled("#go")).toBe(true);

    // A failed creation says so and hands the same text back for another try.
    release();
    await expect.poll(() => sender.textContent("#n")).toContain("Couldn't create a link");
    expect(await sender.evaluate(() => (document.getElementById("t") as HTMLTextAreaElement).readOnly)).toBe(false);
    expect(await sender.inputValue("#t")).toBe(SECRET);
    expect(await sender.isEnabled("#go")).toBe(true);
    expect(alice.traffic.sockets).toEqual([]);

    // Second try: the page-side change made while the request is pending never reaches the link.
    fail = false;
    await sender.click("#go");
    await expect.poll(() => sender.isDisabled("#go")).toBe(true);
    await sender.evaluate(() => {
      (document.getElementById("t") as HTMLTextAreaElement).value = "";
    });
    release();
    await sender.locator("#live").waitFor({ state: "visible" });
    const link = await sender.inputValue("#u");
    const [, id, fragment] = /\/s\/([A-Za-z0-9_-]{16})#([A-Za-z0-9_-]{43})$/.exec(link)!;

    expect((await (await keyedOpener(id!, fragment!)).take()).text).toBe(SECRET);
  }, 60_000);

  it("never says 'Copied' when the copy did not happen, on either page", async () => {
    const alice = await person();
    const bob = await person();
    const sender = await alice.open();
    const { link } = await createLink(sender);
    const denyClipboard = () => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("denied")) } });
      document.execCommand = () => false;
    };

    await sender.evaluate(denyClipboard);
    await sender.click("#cp");
    await expect.poll(() => sender.textContent("#cp")).toBe("Not copied: copy it by hand");
    // The link is left selected, so the person can copy it by hand.
    expect(await sender.evaluate(() => {
      const u = document.getElementById("u") as HTMLInputElement;
      return u.value.slice(u.selectionStart ?? 0, u.selectionEnd ?? 0) === u.value && u.value.length > 0;
    })).toBe(true);
    await shot(sender, DESKTOP, "13-sender-copy-failed");

    const recipient = await bob.open();
    await recipient.goto(link);
    await expect.poll(() => recipient.isEnabled("#go")).toBe(true);
    await recipient.click("#go");
    await recipient.locator("#out").waitFor({ state: "visible" });
    await recipient.evaluate(denyClipboard);
    await recipient.click("#cp");
    await expect.poll(() => recipient.textContent("#cp")).toBe("Not copied: copy it by hand");
    expect(await recipient.inputValue("#t")).toBe(SECRET);
    expect(await recipient.evaluate(() => {
      const t = document.getElementById("t") as HTMLTextAreaElement;
      return t.value.slice(t.selectionStart ?? 0, t.selectionEnd ?? 0) === t.value && t.value.length > 0;
    })).toBe(true);
    await shot(recipient, DESKTOP, "14-recipient-copy-failed");
  }, 60_000);

  it("says 'Reveal failed, link used up' and reveals nothing in a recipient tab with the wrong key", async () => {
    const alice = await person();
    const bob = await person();
    const sender = await alice.open();
    const { id } = await createLink(sender);

    const recipient = await bob.open();
    await recipient.goto(`${origin}/s/${id}#${toBase64Url(new Uint8Array(randomBytes(32)))}`);
    await expect.poll(() => recipient.isEnabled("#go")).toBe(true);
    await recipient.click("#go");

    await expect.poll(() => heading(recipient).textContent()).toBe("Reveal failed, link used up");
    expect(await recipient.textContent("#sub")).toContain("Nothing was revealed");
    expect(await recipient.isHidden("#out")).toBe(true);
    expect(await recipient.isHidden("#go")).toBe(true);
    expect(await recipient.inputValue("#t")).toBe("");
    expect(bob.traffic.received).toEqual([]);
    await shot(recipient, DESKTOP, "9-recipient-reveal-failed");

    await sender.locator("#end").waitFor({ state: "visible" });
    expect(await heading(sender).textContent()).toBe("Used up, nothing sent");
    expect(alice.traffic.sent).toEqual([]);
  }, 60_000);

  it("keeps the link alive when the recipient cannot connect, and 'Try again' then completes the handoff", async () => {
    const alice = await person();
    const bob = await person();
    const sender = await alice.open();
    const { link, id } = await createLink(sender);

    const recipient = await bob.open();
    await recipient.goto(link);
    await expect.poll(() => recipient.isEnabled("#go")).toBe(true);
    await bob.context.setOffline(true);
    await recipient.click("#go");

    await expect.poll(() => heading(recipient).textContent()).toBe("Could not connect");
    expect(await recipient.textContent("#go")).toBe("Try again");
    expect(await recipient.isEnabled("#go")).toBe(true);
    expect(await recipient.textContent("#sub")).toContain("the link may still work");
    expect(await recipient.isHidden("#out")).toBe(true);
    await shot(recipient, DESKTOP, "10-recipient-could-not-connect");
    // Nothing reached the relay: the sender still waits, and nothing was sent.
    expect(await sender.isVisible("#live")).toBe(true);
    expect(alice.traffic.received).toEqual([]);
    expect(alice.traffic.sent).toEqual([]);
    expect(await status(id)).toMatchObject({ status: "waiting", peer_count: 1 });

    await bob.context.setOffline(false);
    await recipient.click("#go");
    await recipient.locator("#out").waitFor({ state: "visible" });
    expect(await recipient.inputValue("#t")).toBe(SECRET);
    await sender.locator("#end").waitFor({ state: "visible" });
    expect(await heading(sender).textContent()).toBe("Delivered & burned");
  }, 60_000);

  it("requests nothing but the page itself for a link whose key is missing or malformed", async () => {
    const alice = await person();
    const bob = await person();
    const sender = await alice.open();
    const { id, fragment } = await createLink(sender);

    for (const bad of ["", "#", `#${fragment.slice(1)}`, `#${fragment}A`, `#${fragment.slice(0, 42)}=`]) {
      const page = await bob.open();
      await page.goto(`${origin}/s/${id}${bad}`);
      await expect.poll(() => heading(page).textContent(), bad).toBe("This link is incomplete");
      expect(await page.isHidden("#go")).toBe(true);
      expect(await page.evaluate(() => location.href)).toBe(`${origin}/s/${id}`);
      await page.close();
    }
    await shot(await bob.open().then(async (p) => (await p.goto(`${origin}/s/${id}`), p)), DESKTOP, "11-recipient-incomplete-link");
    expect(bob.traffic.sockets).toEqual([]);
    // Six loads of the page and its icon, and nothing else.
    expect([...new Set(bob.traffic.requests.map((r) => `${r.method()} ${new URL(r.url()).pathname}`))].sort()).toEqual([
      "GET /favicon.svg",
      `GET /s/${id}`,
    ]);
    // The sender is untouched and the real link still works.
    expect(await sender.isVisible("#live")).toBe(true);
    expect(await status(id)).toMatchObject({ status: "waiting", peer_count: 1 });
  }, 60_000);

  it("burns the link when the sender cancels, and refuses a secret over the size limit", async () => {
    const alice = await person();
    const bob = await person();
    const sender = await alice.open();

    await sender.goto(`${origin}/s`);
    await sender.fill("#t", "x".repeat(MAX_SECRET_BYTES + 1));
    expect(await sender.getAttribute("#n", "class")).toBe("bad");
    expect(await sender.textContent("#n")).toBe("1 B over 32 KiB");
    expect(await sender.isDisabled("#go")).toBe(true);
    await sender.fill("#t", "x".repeat(MAX_SECRET_BYTES));
    expect(await sender.isEnabled("#go")).toBe(true);

    const { link, id } = await createLink(sender);
    await sender.click("#x");
    expect(await heading(sender).textContent()).toBe("Cancelled");
    expect(await sender.textContent("#sub")).toContain("Nothing was sent");
    expect(alice.traffic.sent).toEqual([]);
    await shot(sender, DESKTOP, "12-sender-cancelled");
    await expect.poll(async () => (await status(id)).status).toBe("closed");

    const recipient = await bob.open();
    await recipient.goto(link);
    await expect.poll(() => heading(recipient).textContent()).toBe("Already opened or expired");
    expect(bob.traffic.sockets).toEqual([]);

    // "Send another secret" starts from an empty page.
    await sender.click("#again");
    await expect.poll(() => sender.isVisible("#edit")).toBe(true);
    expect(await sender.inputValue("#t")).toBe("");
  }, 60_000);
});
