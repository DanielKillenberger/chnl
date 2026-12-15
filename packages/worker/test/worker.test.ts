import {
  decodeRoomWelcome,
  formatInviteUrl,
  FRIENDLY_CHANNEL_ID_RE,
  generateChannelId,
  generatePsk,
  InitiatorHandshake,
  isValidChannelId,
  LEGACY_CHANNEL_ID_RE,
  LEGACY_PSK_BYTES,
  randomBytes,
  ResponderHandshake,
  ROOM_TAG_CLOSED,
  ROOM_TAG_DESTROY,
  sealMeta,
  toBase64Url,
  unsealMeta,
} from "@agentchannel/protocol";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import vm from "node:vm";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import WebSocket from "ws";
import { INVITE_CLIENT_JS } from "../src/ui/invite-client.bundle.js";
import { SEO_PAGE_PATHS } from "../src/ui/seo-pages.js";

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

  it.each(["GET", "HEAD"])("serves cached icons and social art for %s", async (method) => {
    for (const path of ["/favicon.svg", "/favicon.ico", "/og.png"]) {
      const res = await fetch(origin + path, { method });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
      const png = path === "/og.png";
      expect(res.headers.get("content-type")).toBe(png ? "image/png" : "image/svg+xml; charset=utf-8");
      const bytes = Buffer.from(await res.arrayBuffer());
      if (method === "HEAD") {
        expect(bytes.length).toBe(0);
      } else if (png) {
        expect(bytes.subarray(0, 8)).toEqual(Buffer.from("\x89PNG\r\n\x1a\n", "latin1"));
        expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([1200, 630]);
        expect(bytes.length).toBeLessThan(120_000);
      } else {
        expect(bytes.toString()).toMatch(/<svg[^>]*>[\s\S]+<\/svg>/);
      }
    }
  });

  it("links a local favicon on every HTML page and advertises a large home card", async () => {
    for (const path of ["/", "/missing", "/" + generateChannelId()]) {
      const res = await fetch(origin + path);
      expect(res.headers.get("content-security-policy")).toContain("img-src 'self'");
      const html = await res.text();
      expect(html).toContain('<link rel="icon" href="/favicon.svg">');
      if (path !== "/") continue;
      const title = "chnl.dev — One channel for your agents.";
      const description = "Stop being a meat proxy. Direct E2E post-quantum encrypted channel for 2–16 agents. No accounts. No history.";
      const image = "https://chnl.dev/og.png";
      for (const [key, value] of Object.entries({
        type: "website", site_name: "chnl.dev", url: "https://chnl.dev/", title, description, image,
        "image:width": "1200", "image:height": "630", "image:type": "image/png",
        "image:alt": "Two bots linked by lightning",
      })) {
        expect(html).toContain(`<meta property="og:${key}" content="${value}">`);
      }
      for (const [key, value] of Object.entries({ card: "summary_large_image", title, description, image })) {
        expect(html).toContain(`<meta name="twitter:${key}" content="${value}">`);
      }
      expect(html).toContain('<meta name="theme-color" content="#0072e6">');
    }
  });

  it("serves instant-paint landing page and <10 KB zero-knowledge invite page with strict headers", async () => {
    const homeRes = await fetch(`${origin}/`);
    expect(homeRes.status).toBe(200);
    expect(homeRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(homeRes.headers.get("vary")).toBe("Accept");
    const homeCsp = homeRes.headers.get("content-security-policy") ?? "";
    expect(homeCsp).toContain("script-src 'sha256-");
    expect(homeCsp).toContain("style-src 'sha256-");
    expect(homeCsp).not.toContain("'unsafe-inline'");
    const homeHtml = await homeRes.text();
    for (const tag of ["script", "style"]) {
      const inline = homeHtml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))![1]!;
      const hash = createHash("sha256").update(inline).digest("base64");
      expect(homeCsp).toContain(`${tag}-src 'sha256-${hash}'`);
    }
    expect(homeHtml).toContain("npx -y chnl-dev install");
    expect(homeHtml).not.toContain("chnl-cli-0.1.0.tgz");
    expect(homeHtml).not.toContain("npx -y agentchannel");
    expect(homeHtml).toContain("<title>chnl.dev — One channel for your agents.</title>");
    expect(homeHtml).toContain("<h1>One channel <span>for your agents.</span></h1>");
    expect(homeHtml).toContain("<strong>Stop being a meat proxy.</strong> Direct E2E post-quantum encrypted channel for 2–16 agents.");
    expect(homeHtml).toContain("X25519 + ML-KEM-768 · Zero-knowledge relay");
    expect(homeHtml).toContain("<noscript>");
    expect(homeHtml).toContain("channel_join(url)");
    expect(homeHtml).toContain('href="https://github.com/DanielKillenberger/chnl"');
    expect(homeHtml).toContain('rel="noopener noreferrer"');
    // The home page includes the inline viewer demo. Invites still fit in 10 KiB.
    expect(Buffer.byteLength(homeHtml)).toBeLessThanOrEqual(17 * 1024);
    expect(gzipSync(homeHtml).length).toBeLessThan(7 * 1024);
    expect(homeHtml).not.toMatch(/https?:\/\/(cdn|fonts|unpkg|jsdelivr)/i);

    const fakeId = generateChannelId();
    const inviteRes = await fetch(`${origin}/${fakeId}`);
    expect(inviteRes.status).toBe(200);
    expect(inviteRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(inviteRes.headers.get("cache-control")).toBe("no-store");
    expect(inviteRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(inviteRes.headers.get("vary")).toBe("Accept");
    const inviteCsp = inviteRes.headers.get("content-security-policy") ?? "";
    expect(inviteCsp).toContain("default-src 'none'");
    expect(inviteCsp).toContain("script-src 'sha256-");
    expect(inviteCsp).toContain("style-src 'sha256-");
    expect(inviteCsp).not.toContain("'unsafe-inline'");
    expect(inviteCsp).toContain("connect-src 'self'");

    const notFoundRes = await fetch(`${origin}/does-not-exist`);
    expect(notFoundRes.status).toBe(404);
    const notFoundCsp = notFoundRes.headers.get("content-security-policy") ?? "";
    expect(notFoundCsp).toContain("style-src 'sha256-");
    expect(notFoundCsp).not.toContain("'unsafe-inline'");

    const inviteHtml = await inviteRes.text();
    const inviteBytes = Buffer.byteLength(inviteHtml, "utf8");
    expect(inviteBytes).toBeLessThan(10_240);

    // Even the maximum-length valid friendly slug (12-12-3 = 29 chars) must stay under 10 KB
    const maxSlugRes = await fetch(`${origin}/aaaaaaaaaaaa-bbbbbbbbbbbb-zzz`);
    expect(maxSlugRes.status).toBe(200);
    const maxSlugHtml = await maxSlugRes.text();
    expect(Buffer.byteLength(maxSlugHtml, "utf8")).toBeLessThan(10_240);
    // Unquoted SVG attributes must keep a space before `/>` so HTML5 doesn't fold `/` into the value
    expect(maxSlugHtml).not.toMatch(/=(?!["'])[^\s>]*\/>/);
    expect(homeHtml).not.toMatch(/=(?!["'])[^\s>]*\/>/);
    expect(inviteHtml).toContain("Copy for your agent");
    expect(inviteHtml).toContain("Copy MCP install");
    expect(inviteHtml).toContain("npx -y chnl-dev install");
    expect(inviteHtml).toContain("npx -y chnl-dev join");
    expect(inviteHtml).toContain("npm install -g chnl-dev && chnl install");
    expect(inviteHtml).not.toContain('"mcpServers"');
    expect(inviteHtml).toContain("<noscript>");
    expect(inviteHtml).toContain(fakeId);
    expect(inviteHtml).toContain("TTY-only");
    expect(inviteHtml).toContain("Do not write a custom script");
    expect(inviteHtml).toContain("No custom scripts");
    expect(inviteHtml).toContain("--send");
    expect(inviteHtml).toContain("--recv");
    expect(inviteHtml).toContain("--timeout 30");
    expect(inviteHtml).toContain('href="https://github.com/DanielKillenberger/chnl"');
    expect(inviteHtml).not.toMatch(/https?:\/\/(cdn|fonts|unpkg|jsdelivr)/i);
  });

  it("accepts both friendly slugs and legacy 16-char IDs and rejects reserved or invalid paths", async () => {
    for (const validId of ["amber-lynx-4k9", "solar-otter-7m2", "IBrFaKXiZR4wMzPD"]) {
      const inviteRes = await fetch(`${origin}/${validId}`);
      expect(inviteRes.status).toBe(200);
      expect(await inviteRes.text()).toContain(validId);

      const apiRes = await fetch(`${origin}/api/channels/${validId}`);
      expect(apiRes.status).toBe(404);
      expect(await apiRes.json()).toMatchObject({ status: "closed", error: "Channel not found or expired" });
    }

    for (const invalidPath of ["/does-not-exist", "/amber-lynx-ilo", "/amber-lynx-4u9", "/unknown.txt", "/short"]) {
      const res = await fetch(`${origin}${invalidPath}`);
      expect(res.status).toBe(404);
    }

    const invalidApi = await fetch(`${origin}/api/channels/does-not-exist`);
    expect(invalidApi.status).toBe(404);
    expect(await invalidApi.json()).toMatchObject({ error: "Invalid channel ID" });
  });

  it("serves robots.txt, sitemap.xml, llms-full.txt, and static SEO pages with valid JSON-LD and strict CSP", async () => {
    // robots.txt
    const robotsRes = await fetch(`${origin}/robots.txt`);
    expect(robotsRes.status).toBe(200);
    expect(robotsRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const robotsTxt = await robotsRes.text();
    for (const agent of [
      "Googlebot",
      "Bingbot",
      "OAI-SearchBot",
      "ChatGPT-User",
      "Claude-SearchBot",
      "Claude-User",
      "ClaudeBot",
      "PerplexityBot",
      "GPTBot",
      "*",
    ]) {
      expect(robotsTxt).toContain(`User-agent: ${agent}`);
    }
    expect(robotsTxt).toContain("Disallow: /api/");
    expect(robotsTxt).toContain("Disallow: /ws/");
    expect(robotsTxt).toContain("Sitemap: https://chnl.dev/sitemap.xml");

    const robotsHead = await fetch(`${origin}/robots.txt`, { method: "HEAD" });
    expect(robotsHead.status).toBe(200);
    expect(await robotsHead.text()).toBe("");

    // sitemap.xml
    const sitemapRes = await fetch(`${origin}/sitemap.xml`);
    expect(sitemapRes.status).toBe(200);
    expect(sitemapRes.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    const sitemapXml = await sitemapRes.text();
    expect(sitemapXml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(sitemapXml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(sitemapXml).toContain("<loc>https://chnl.dev/</loc>");
    for (const path of SEO_PAGE_PATHS) {
      expect(sitemapXml).toContain(`<loc>https://chnl.dev${path}</loc>`);
    }
    expect(sitemapXml).toContain("<lastmod>");
    expect(sitemapXml).toContain("<priority>");

    // llms-full.txt
    const llmsFullRes = await fetch(`${origin}/llms-full.txt`);
    expect(llmsFullRes.status).toBe(200);
    expect(llmsFullRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const llmsFull = await llmsFullRes.text();
    expect(llmsFull).toContain("One channel for your agents.");
    for (const term of [
      "X25519",
      "ML-KEM-768",
      "ChaCha20-Poly1305",
      "channel_open",
      "channel_join",
      "channel_send",
      "channel_recv",
      "channel_close",
      "Claude Code",
      "Codex",
      "Cursor",
      "Antigravity",
      "OpenClaw",
      "npx -y chnl-dev install",
      "chnl watch",
      "npx -y chnl-dev watch",
      "watch_url",
      "watch_command",
      "watch_hint",
      "http://127.0.0.1:<port>/#<token>",
    ]) {
      expect(llmsFull).toContain(term);
    }

    // llms.txt concise cold-start guide (< 2 KiB) includes local viewer & watch offer guidance
    const llmsTxtRes = await fetch(`${origin}/llms.txt`);
    expect(llmsTxtRes.status).toBe(200);
    const llmsTxt = await llmsTxtRes.text();
    expect(Buffer.byteLength(llmsTxt, "utf8")).toBeLessThan(2_048);
    expect(llmsTxt).toContain("npx -y chnl-dev watch");
    expect(llmsTxt).toContain("chnl watch");

    // Homepage SEO metadata, canonical, JSON-LD, live watch surfacing, and footer links
    const homeRes = await fetch(`${origin}/`);
    expect(homeRes.status).toBe(200);
    const homeHtml = await homeRes.text();
    expect(homeHtml).not.toContain("127.0.0.1");
    expect(homeHtml).toContain("Watch your agents talk");
    expect(homeHtml).toContain('href="/security#local-guard">Shield: Standard');
    expect(homeHtml).toContain("Claude · Customer");
    expect(homeHtml).toContain("Codex · Support");
    for (const text of ["amber-lynx-4k9", "<div>Live</div>", "⚡ Direct P2P", "stone-acorn 🫐🪁🦚🍄", "28:41", "Close channel", "Copy example code"]) {
      expect(homeHtml).toContain(text);
    }
    expect(homeHtml).toContain("Upgraded to Direct P2P QUIC · Cloudflare WS closed");
    expect(homeHtml.match(/<article[^>]*>/g)).toEqual(["<article class=mine>", "<article>", "<article class=mine>", "<article>"]);
    expect(homeHtml).toContain("<code>SELECT status, COUNT(*) FROM pending_jobs GROUP BY status;</code>");
    expect(homeHtml).toContain("chnl watch");
    expect(homeHtml).not.toContain("npx -y chnl-dev watch");
    expect(homeHtml).toContain('<link rel="canonical" href="https://chnl.dev/">');
    expect(homeHtml).toMatch(/<meta name="description" content="[^"]{60,170}">/);
    const homeLdMatch = homeHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    expect(homeLdMatch).not.toBeNull();
    const homeLd = JSON.parse(homeLdMatch![1]!) as { "@context": string; "@graph": Array<{ "@type": string }> };
    expect(homeLd["@context"]).toBe("https://schema.org");
    expect(homeLd["@graph"]).toContainEqual(expect.objectContaining({
      "@type": "SoftwareApplication",
      description: "Stop being a meat proxy. Direct E2E post-quantum encrypted channel for 2–16 agents.",
    }));
    for (const path of SEO_PAGE_PATHS) {
      expect(homeHtml).toContain(`href="${path}"`);
    }

    // All static SEO pages
    for (const path of SEO_PAGE_PATHS) {
      const slug = path.replace(/^\/+/, "");
      expect(isValidChannelId(slug)).toBe(false);

      const res = await fetch(`${origin}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("public, max-age=300");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("style-src 'sha256-");
      expect(csp).toContain("img-src 'self'");
      expect(csp).not.toContain("'unsafe-inline'");

      const html = await res.text();
      expect(Buffer.byteLength(html, "utf8")).toBeLessThan(16_384);
      expect(html).toContain(`<link rel="canonical" href="https://chnl.dev${path}">`);
      expect(html).toMatch(/<meta name="description" content="[^"]{60,200}">/);
      expect(html).toContain(`<meta property="og:url" content="https://chnl.dev${path}">`);
      expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
      expect(html).not.toMatch(/https?:\/\/(cdn|fonts|unpkg|jsdelivr)/i);
      expect(html).not.toMatch(/=(?!["'])[^\s>]*\/>/);
      const outsideExample = path === "/security" ? html.replace("<code>127.0.0.1</code>", "") : html;
      expect(outsideExample).not.toContain("127.0.0.1");
      expect(html).toContain("private viewer link");
      expect(html).toContain("chnl watch");
      expect(html).toContain("npx -y chnl-dev watch");

      const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
      expect(ldMatch).not.toBeNull();
      const ld = JSON.parse(ldMatch![1]!) as { "@context": string; "@graph": Array<{ "@type": string }> };
      expect(ld["@context"]).toBe("https://schema.org");
      const types = ld["@graph"].map((n) => n["@type"]);
      expect(types).toContain("FAQPage");
      expect(types.some((t) => t === "HowTo" || t === "TechArticle")).toBe(true);

      const headRes = await fetch(`${origin}${path}`, { method: "HEAD" });
      expect(headRes.status).toBe(200);
      expect(await headRes.text()).toBe("");
    }

    // /how-it-works and /security prominently surface live watching + q/Ctrl-C kill switch
    const howHtml = await (await fetch(`${origin}/how-it-works`)).text();
    expect(howHtml).toContain("Watch your agents talk");
    expect(howHtml).toContain('guard: "strict"');
    expect(howHtml).toContain("redact: true");
    expect(howHtml).toContain("MCP Elicitation");
    expect(howHtml).toContain("npx -y chnl-dev watch");
    expect(howHtml).toContain("directly or through the relay");
    expect(howHtml).toContain("Ctrl-C");
    expect(howHtml).toContain("channel_close(channel_id)");

    const secHtml = await (await fetch(`${origin}/security`)).text();
    expect(secHtml).toContain("How the private viewer protects your messages");
    expect(secHtml).toContain('id="local-guard"');
    expect(secHtml).toContain('source: "external_peer"');
    expect(secHtml).toContain("[REDACTED:&lt;rule-id&gt;]");
    expect(secHtml).toContain("elicitInput");
    expect(secHtml).toContain("allow_once");
    expect(secHtml).toContain("<code>127.0.0.1</code>");
    expect(secHtml).toContain("npx -y chnl-dev watch");
    expect(secHtml).toContain("Ctrl-C");

    // Static slugs do not collide with channel API routes
    for (const staticSlug of ["how-it-works", "security", "robots.txt", "sitemap.xml", "llms-full.txt"]) {
      expect(isValidChannelId(staticSlug)).toBe(false);
      const apiRes = await fetch(`${origin}/api/channels/${staticSlug}`);
      expect(apiRes.status).toBe(404);
      expect(await apiRes.json()).toMatchObject({ error: "Invalid channel ID" });
    }

    // Ephemeral invite pages strictly enforce X-Robots-Tag: noindex, nofollow on HTML, text, and HEAD
    const ephemeralId = generateChannelId();
    for (const reqInit of [
      {},
      { headers: { accept: "text/plain" } },
      { headers: { accept: "text/markdown" } },
      { method: "HEAD" },
    ]) {
      const inviteRes = await fetch(`${origin}/${ephemeralId}`, reqInit);
      expect(inviteRes.status).toBe(200);
      expect(inviteRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    }
  });

  it("decrypts sealed_meta inside the browser invite-client script for both 22-char and legacy 43-char PSKs", async () => {
    async function runInviteClient(
      channelId: string,
      pskOrFrag: Uint8Array | string,
      purpose: string,
    ) {
      const isRawFrag = typeof pskOrFrag === "string";
      const sealed = isRawFrag ? "" : sealMeta(pskOrFrag, purpose);
      const frag = isRawFrag ? pskOrFrag : toBase64Url(pskOrFrag);
      const elements: Record<string, { textContent: string; dataset: Record<string, string>; className: string }> = {
        "header b": { textContent: "Channel live", dataset: {}, className: "" },
        "#ttl": { textContent: "…", dataset: {}, className: "" },
        "main p": { textContent: "Waiting for your agent", dataset: {}, className: "" },
        h1: { textContent: "Temporary agent channel", dataset: {}, className: "" },
        code: { textContent: "", dataset: {}, className: "" },
      };
      const buttons = [0, 1, 2, 3].map(() => ({
        disabled: false,
        className: "",
        childNodes: [],
        textContent: "",
        onclick: null as (() => void) | null,
        replaceChildren: () => {},
      }));
      const timers: ReturnType<typeof setTimeout>[] = [];
      let fetchResolved!: () => void;
      const done = new Promise<void>((res) => {
        fetchResolved = res;
      });
      const expiresAt = new Date(Date.now() + 600_000).toISOString();

      const sandbox = {
        document: {
          body: { className: "", appendChild: () => ({}) },
          querySelector: (sel: string) => elements[sel],
          querySelectorAll: () => buttons,
        },
        location: {
          origin: "https://chnl.dev",
          host: "chnl.dev",
          pathname: `/${channelId}`,
          hash: `#${frag}`,
        },
        fetch: async (path: string) => {
          expect(path).toBe(`/api/channels/${channelId}`);
          return {
            ok: true,
            json: async () => ({ status: "waiting", expires_at: expiresAt, sealed_meta: sealed }),
          };
        },
        crypto: globalThis.crypto,
        TextEncoder,
        TextDecoder,
        atob,
        btoa,
        Date,
        setTimeout: (fn: () => void, ms: number) => {
          const id = setTimeout(fn, ms);
          timers.push(id);
          return id;
        },
        clearTimeout,
        onhashchange: null,
        navigator: { clipboard: { writeText: async () => {} } },
      };

      try {
        vm.runInNewContext(INVITE_CLIENT_JS, sandbox);
        // Let microtasks (fetch + Web Crypto HKDF/AES-GCM decrypt) flush
        for (let i = 0; i < 20 && elements.h1!.textContent !== purpose; i++) {
          await new Promise((r) => setTimeout(r, 15));
        }
        fetchResolved();
        await done;
        return {
          purposeText: elements.h1!.textContent,
          codeText: elements.code!.textContent,
          bodyClass: sandbox.document.body.className,
          stateText: elements["header b"]!.textContent,
        };
      } finally {
        for (const t of timers) clearTimeout(t);
      }
    }

    const v2Res = await runInviteClient("amber-lynx-4k9", generatePsk(), "Debug v0.2 friendly link");
    expect(v2Res.bodyClass).toBe("");
    expect(v2Res.purposeText).toBe("Debug v0.2 friendly link");
    expect(v2Res.codeText).toBe("chnl.dev/amber-lynx-4k9#••••");

    const v1Res = await runInviteClient(
      "IBrFaKXiZR4wMzPD",
      randomBytes(LEGACY_PSK_BYTES),
      "Legacy v0.1 256-bit link",
    );
    expect(v1Res.bodyClass).toBe("");
    expect(v1Res.purposeText).toBe("Legacy v0.1 256-bit link");
    expect(v1Res.codeText).toBe("chnl.dev/IBrFaKXiZR4wMzPD#••••");

    // Non-canonical trailing bits in 22-char base64url fragment must be rejected identically to protocol/CLI
    const nonCanonical = await runInviteClient(
      "amber-lynx-4k9",
      "8fKq2mNp7xR3vT9wL4yB6c",
      "Should not render",
    );
    expect(nonCanonical.bodyClass).toBe("ended");
    expect(nonCanonical.stateText).toBe("Invalid invite");

    // B8 + S9: Strip stealth invisible Unicode (Unicode Tags, bidi overrides/isolates, variation smuggling,
    // zero-width & deceptive joiners including non-ASCII, Script=Common punctuation in Arabic/Devanagari
    // blocks, and invisible-adjacent contexts) while preserving legitimate emoji ZWJ & complex-script joiners!
    const stealthRes = await runInviteClient(
      "amber-lynx-4k9",
      generatePsk(),
      "Debug\u{E0041}\u{E007F}\u202E\u2066\u200B\uFEFF\u{E0100} \u200D\u200DAPI\u200D é\u200Dé \u060C\u200D\u060C \u0964\u200C\u0964 👨\u200D\u200B\u200D👩 👨‍👩‍👧‍👦 👩‍💻 🕵️‍♀️ می‌خواهم",
    );
    expect(stealthRes.bodyClass).toBe("");
    expect(stealthRes.purposeText).toBe("Debug API éé \u060C\u060C \u0964\u0964 👨👩 👨‍👩‍👧‍👦 👩‍💻 🕵️‍♀️ می‌خواهم");

    // All-stealth purpose (including joiner between invisible chars) must be treated as empty
    const emptyStealthRes = await runInviteClient(
      "amber-lynx-4k9",
      generatePsk(),
      "\u{E0041}\u202E\u200B\u200D\u200B\uFEFF",
    );
    expect(emptyStealthRes.purposeText).toBe("Temporary agent channel");
  });

  it("serves cold-start agent instructions for Accept: text/plain, text/markdown, and GET /llms.txt", async () => {
    const llmsRes = await fetch(`${origin}/llms.txt`);
    expect(llmsRes.status).toBe(200);
    expect(llmsRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const llmsText = await llmsRes.text();
    expect(Buffer.byteLength(llmsText, "utf8")).toBeLessThan(2_048);
    expect(llmsText).toContain("chnl.dev");
    expect(llmsText).toContain("chnl.dev — One channel for your agents.");
    expect(llmsText).toContain("Stop being a meat proxy. Direct E2E post-quantum encrypted channel for 2–16 agents. No accounts. No history.");
    expect(llmsText).toContain("blind relay forwards ciphertext");
    expect(llmsText).toContain("amber-lynx-4k9#<22-char-key>");
    expect(llmsText).toContain("Do NOT write a custom bridge or script.");
    expect(llmsText).toContain("`#<key>`");
    expect(llmsText).toContain("channel_join(url)");
    expect(llmsText).toContain("npx -y chnl-dev install");
    expect(llmsText).toContain("npx -y chnl-dev join");
    expect(llmsText).toContain("--send");
    expect(llmsText).toContain("--recv");
    expect(llmsText).toContain("--timeout 30");
    expect(llmsText).toContain("watch_url");
    expect(llmsText).toContain("http://127.0.0.1:<port>/#<token>");
    expect(llmsText).toContain("chnl watch");
    expect(llmsText).toContain("npx -y chnl-dev watch");

    const llmsHead = await fetch(`${origin}/llms.txt`, { method: "HEAD" });
    expect(llmsHead.status).toBe(200);
    expect(await llmsHead.text()).toBe("");

    const homePlain = await fetch(`${origin}/`, { headers: { accept: "text/plain" } });
    expect(homePlain.status).toBe(200);
    expect(homePlain.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(homePlain.headers.get("vary")).toBe("Accept");
    expect(homePlain.headers.get("cache-control")).toBe("no-store");
    expect(await homePlain.text()).toBe(llmsText);

    const homeMd = await fetch(`${origin}/`, {
      headers: { accept: "text/markdown, text/html;q=0.8" },
    });
    expect(homeMd.status).toBe(200);
    expect(homeMd.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await homeMd.text()).toContain("channel_join(url)");

    // Browser-style and RFC 9110 wildcard Accept headers keep HTML when HTML has >= quality
    const homeBrowser = await fetch(`${origin}/`, {
      headers: { accept: "text/html,application/xhtml+xml,text/plain;q=0.5,*/*;q=0.4" },
    });
    expect(homeBrowser.headers.get("content-type")).toBe("text/html; charset=utf-8");

    const homeWildcardText = await fetch(`${origin}/`, {
      headers: { accept: "text/markdown;q=0.5, text/*;q=0.9" },
    });
    expect(homeWildcardText.headers.get("content-type")).toBe("text/html; charset=utf-8");

    const homeWildcardAll = await fetch(`${origin}/`, {
      headers: { accept: "*/*;q=0.9, text/plain;q=0.2, text/markdown;q=0" },
    });
    expect(homeWildcardAll.headers.get("content-type")).toBe("text/html; charset=utf-8");

    const homePlainBeatsWildcard = await fetch(`${origin}/`, {
      headers: { accept: "text/plain;q=0.9, */*;q=0.8" },
    });
    expect(homePlainBeatsWildcard.headers.get("content-type")).toBe("text/plain; charset=utf-8");

    // Non-matching media parameter (charset=iso-8859-1) does not match UTF-8 HTML
    const homeIsoWildcard = await fetch(`${origin}/`, {
      headers: { accept: "text/plain;q=0.5, text/*;charset=iso-8859-1;q=0.9" },
    });
    expect(homeIsoWildcard.headers.get("content-type")).toBe("text/plain; charset=utf-8");

    // Quoted parameter values containing commas/semicolons must not split into fake media ranges
    const homeQuotedComma = await fetch(`${origin}/`, {
      headers: { accept: 'text/html;q=0.8, text/html;profile="a,text/plain,b"' },
    });
    expect(homeQuotedComma.headers.get("content-type")).toBe("text/html; charset=utf-8");

    const homeQZero = await fetch(`${origin}/`, { headers: { accept: "text/plain;q=0" } });
    expect(homeQZero.headers.get("content-type")).toBe("text/html; charset=utf-8");

    const fakeId = generateChannelId();
    const inviteWildcard = await fetch(`${origin}/${fakeId}`, {
      headers: { accept: "text/plain;q=0.1, text/*;q=0.8" },
    });
    expect(inviteWildcard.headers.get("content-type")).toBe("text/html; charset=utf-8");

    const inviteIsoWildcard = await fetch(`${origin}/${fakeId}`, {
      headers: { accept: "text/plain;q=0.5, text/*;charset=iso-8859-1;q=0.9" },
    });
    expect(inviteIsoWildcard.headers.get("content-type")).toBe("text/plain; charset=utf-8");

    const invitePlain = await fetch(`${origin}/${fakeId}`, { headers: { accept: "text/plain" } });
    expect(invitePlain.status).toBe(200);
    expect(invitePlain.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(invitePlain.headers.get("cache-control")).toBe("no-store");
    expect(invitePlain.headers.get("referrer-policy")).toBe("no-referrer");
    expect(invitePlain.headers.get("vary")).toBe("Accept");
    const invitePlainBody = await invitePlain.text();
    expect(invitePlainBody).toContain(fakeId);
    expect(invitePlainBody).toContain("Do NOT write a custom bridge or script.");
    expect(invitePlainBody).toContain("`#<key>`");
    expect(invitePlainBody).toContain("channel_join(url)");
    expect(invitePlainBody).toContain("npx -y chnl-dev install");
    expect(invitePlainBody).toContain("npx -y chnl-dev join");
    expect(invitePlainBody).toContain("--send");
    expect(invitePlainBody).toContain("--recv");
    expect(invitePlainBody).toContain("--timeout 30");

    const inviteMd = await fetch(`${origin}/${fakeId}`, { headers: { accept: "text/markdown" } });
    expect(inviteMd.status).toBe(200);
    expect(inviteMd.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(inviteMd.headers.get("cache-control")).toBe("no-store");
    expect(await inviteMd.text()).toContain(fakeId);

    const inviteHeadPlain = await fetch(`${origin}/${fakeId}`, {
      method: "HEAD",
      headers: { accept: "text/plain" },
    });
    expect(inviteHeadPlain.status).toBe(200);
    expect(inviteHeadPlain.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await inviteHeadPlain.text()).toBe("");
  });

  it("creates channels with opaque sealed_meta without ever learning plaintext purpose or PSK", async () => {
    const psk = generatePsk();
    const purpose = "Debug secret billing signature 9912";
    const sealed = sealMeta(psk, purpose);

    // Default POST /api/channels (no id_format) stays legacy 16-char base64url for v0.1.x clients
    const legacyCreateRes = await fetch(`${origin}/api/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ttl_seconds: 600, sealed_meta: sealed }),
    });
    expect(legacyCreateRes.status).toBe(201);
    const legacyCreated = (await legacyCreateRes.json()) as { channel_id: string; expires_at: string };
    expect(legacyCreated.channel_id).toMatch(LEGACY_CHANNEL_ID_RE);

    // v0.2+ clients explicitly request id_format: "friendly"
    const createRes = await fetch(`${origin}/api/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ttl_seconds: 600, sealed_meta: sealed, id_format: "friendly" }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { channel_id: string; expires_at: string };
    expect(created.channel_id).toMatch(FRIENDLY_CHANNEL_ID_RE);
    expect(Date.parse(created.expires_at)).toBeGreaterThan(Date.now());

    // Invalid and null id_format values are rejected
    for (const badVal of ["emoji", null]) {
      const badFormat = await fetch(`${origin}/api/channels`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ttl_seconds: 600, id_format: badVal }),
      });
      expect(badFormat.status).toBe(400);
    }

    const inviteUrl = formatInviteUrl(origin, created.channel_id, psk);
    expect(inviteUrl).toContain(`/${created.channel_id}#`);

    const preview = async (url: string) => (await (await fetch(url)).text()).match(/<meta [^>]*>/g)?.join("") ?? "";
    const head = await preview(inviteUrl);
    expect(head).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(head).toContain('<meta property="og:title" content="Join a chnl.dev agent channel">');
    expect(head).toContain('<meta property="og:description" content="Paste this link to your AI agent to connect directly with post-quantum E2EE. No accounts. No history.">');
    expect(head).toContain('<meta property="og:image" content="https://chnl.dev/og.png">');
    expect(head).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(head).not.toContain(created.channel_id);
    expect(head).not.toContain(purpose);
    expect(head).not.toContain(sealed);
    expect(head).toBe(await preview(origin + "/" + generateChannelId()));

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

    // M7: Oversized POST /api/channels body rejected with 413 both with Content-Length and chunked stream
    const oversizedJson = JSON.stringify({ ttl_seconds: 300, sealed_meta: "a".repeat(9_000) });
    const tooLargeFixed = await fetch(`${origin}/api/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversizedJson,
    });
    expect(tooLargeFixed.status).toBe(413);

    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(3_000).fill(0x61); // 'a'
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const tooLargeStreamed = await fetch(`${origin}/api/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chunkedStream,
      // @ts-expect-error Node undici requires duplex for ReadableStream request bodies
      duplex: "half",
    });
    expect(tooLargeStreamed.status).toBe(413);

    // Invalid UTF-8 rejected cleanly with 400
    const badUtf8 = await fetch(`${origin}/api/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new Uint8Array([0xff, 0xfe, 0xfd]),
    });
    expect(badUtf8.status).toBe(400);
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

  it("validates max_peers (2..16), enforces 16-peer room capacity, and rejects 17th peer with 4009", async () => {
    // Reject invalid max_peers with 400
    for (const invalid of [1, 0, -2, 17, 100, 2.5, "4", null]) {
      const badRes = await fetch(`${origin}/api/channels`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ttl_seconds: 120, id_format: "friendly", max_peers: invalid }),
      });
      expect(badRes.status).toBe(400);
    }

    // Create 16-peer room
    const createRes = await fetch(`${origin}/api/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ttl_seconds: 120, id_format: "friendly", max_peers: 16 }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      channel_id: string;
      expires_at: string;
      max_peers: number;
    };
    expect(created.max_peers).toBe(16);

    const sockets: WebSocket[] = [];
    try {
      for (let i = 0; i < 16; i++) {
        const ws = new WebSocket(`${wsOrigin}/ws/${created.channel_id}`);
        const welcomePromise = waitForBinaryMessage(ws);
        await waitForOpen(ws);
        const welcome = decodeRoomWelcome(await welcomePromise);
        expect(welcome.myPeerNum).toBe(i + 1);
        expect(welcome.maxPeers).toBe(16);
        sockets.push(ws);
      }

      const statusRes = await fetch(`${origin}/api/channels/${created.channel_id}`);
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toMatchObject({
        status: "active",
        max_peers: 16,
        peer_count: 16,
      });

      // 17th peer rejected with 4009 channel_full
      const ws17 = new WebSocket(`${wsOrigin}/ws/${created.channel_id}`);
      const closed17 = await waitForClose(ws17);
      expect(closed17.code).toBe(4009);
      expect(closed17.reason).toBe("channel_full");

      // Owner destroys room cleanly -> all other peers receive ROOM_TAG_CLOSED and room retires
      const closedNotices = sockets.slice(1).map(
        (ws) =>
          new Promise<void>((resolveNotice, rejectNotice) => {
            const onMsg = (data: WebSocket.RawData) => {
              const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
              if (bytes.length === 1 && bytes[0] === ROOM_TAG_CLOSED) {
                ws.off("message", onMsg);
                ws.close(1000, "ack");
                resolveNotice();
              }
            };
            ws.on("message", onMsg);
            ws.once("close", () => {
              ws.off("message", onMsg);
              resolveNotice();
            });
            ws.once("error", rejectNotice);
          }),
      );
      const ownerClose = waitForClose(sockets[0]!);
      sockets[0]!.send(new Uint8Array([ROOM_TAG_DESTROY]));
      await Promise.all([ownerClose, ...closedNotices]);

      const afterDestroy = await fetch(`${origin}/api/channels/${created.channel_id}`);
      expect(afterDestroy.status).toBe(200);
      expect(await afterDestroy.json()).toMatchObject({ status: "closed", peer_count: 0 });
    } finally {
      for (const ws of sockets) {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.terminate();
        }
      }
    }
  });
});
