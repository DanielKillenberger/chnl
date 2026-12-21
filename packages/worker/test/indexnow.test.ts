import {
  generateChannelId,
  generateLegacyChannelId,
  isValidChannelId,
} from "@agentchannel/protocol/url";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock("../src/ui/favicon.svg", () => ({ default: "<svg></svg>" }));
vi.mock("../src/ui/og.png", () => ({ default: new ArrayBuffer(8) }));

import worker, { type Env } from "../src/index.js";
import { renderSitemapXml, SEO_PAGE_PATHS, SITE_PAGES } from "../src/ui/seo-pages.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PING_SCRIPT = resolve(REPO_ROOT, "scripts/ping-indexnow.mjs");
const TEST_KEY = "88201c715918e2830200c32fe89b7329";

function makeAnalyticsSpy() {
  const points: AnalyticsEngineDataPoint[] = [];
  const dataset: AnalyticsEngineDataset = {
    writeDataPoint(event?: AnalyticsEngineDataPoint) {
      if (event) {
        points.push(structuredClone(event));
      }
    },
  };
  return { dataset, points };
}

function makeEnv(indexNowKey?: string, analytics?: AnalyticsEngineDataset): Env {
  return {
    CHANNEL_ROOM: {
      idFromName() {
        throw new Error("CHANNEL_ROOM should not be invoked for IndexNow requests");
      },
      get() {
        throw new Error("CHANNEL_ROOM should not be invoked for IndexNow requests");
      },
    } as unknown as DurableObjectNamespace,
    ANALYTICS: analytics,
    DEFAULT_DOMAIN: "chnl.dev",
    ...(indexNowKey !== undefined ? { INDEXNOW_KEY: indexNowKey } : {}),
  };
}

describe("Worker IndexNow verification endpoint", () => {
  it("serves GET and HEAD at /<INDEXNOW_KEY>.txt with exact headers, body, and zero telemetry", async () => {
    const spy = makeAnalyticsSpy();
    const env = makeEnv(TEST_KEY, spy.dataset);

    const getRes = await worker.fetch(new Request(`https://chnl.dev/${TEST_KEY}.txt`), env);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(getRes.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await getRes.text()).toBe(TEST_KEY);

    const headRes = await worker.fetch(
      new Request(`https://chnl.dev/${TEST_KEY}.txt`, { method: "HEAD" }),
      env,
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(headRes.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(headRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await headRes.text()).toBe("");

    const postRes = await worker.fetch(
      new Request(`https://chnl.dev/${TEST_KEY}.txt`, { method: "POST" }),
      env,
    );
    expect(postRes.status).toBe(405);

    expect(spy.points).toHaveLength(0);
  });

  it("returns 404 for wrong keys, uppercase/malformed paths, and traversal attempts", async () => {
    const spy = makeAnalyticsSpy();
    const env = makeEnv(TEST_KEY, spy.dataset);
    const wrongKey = "0".repeat(32);

    const invalidPaths = [
      `/${wrongKey}.txt`,
      `/${TEST_KEY.toUpperCase()}.txt`,
      `/${TEST_KEY.slice(0, 31)}.txt`,
      `/${TEST_KEY}a.txt`,
      `/${TEST_KEY}`,
      `/${TEST_KEY}.txt.bak`,
      `/${TEST_KEY}.txt/extra`,
      `/sub/${TEST_KEY}.txt`,
      `/../${wrongKey}.txt`,
      `/..%2f${TEST_KEY}.txt`,
      `/%2e%2e%2f${TEST_KEY}.txt`,
      `/${TEST_KEY}%2etxt`,
    ];

    for (const path of invalidPaths) {
      const res = await worker.fetch(new Request(`https://chnl.dev${path}`), env);
      expect(res.status, `expected 404 for ${path}`).toBe(404);
    }

    expect(spy.points).toHaveLength(0);
  });

  it("matches no route when INDEXNOW_KEY is missing or malformed in env", async () => {
    const spy = makeAnalyticsSpy();
    const malformedKeys: Array<string | undefined> = [
      undefined,
      "",
      TEST_KEY.toUpperCase(),
      "a".repeat(31),
      "a".repeat(33),
      "g".repeat(32),
      ` ${TEST_KEY}`,
      `${TEST_KEY}\n`,
      "../secret",
      "a/b/c",
    ];

    for (const badKey of malformedKeys) {
      const env = makeEnv(badKey, spy.dataset);
      const targetPath = badKey ? `/${badKey}.txt` : `/${TEST_KEY}.txt`;
      const res = await worker.fetch(new Request(`https://chnl.dev${targetPath}`), env);
      expect(res.status, `expected 404 when INDEXNOW_KEY=${JSON.stringify(badKey)}`).toBe(404);
    }

    // Even if INDEXNOW_KEY tries to shadow an existing route like "robots", /robots.txt serves robots.txt, not the key.
    for (const shadowKey of ["robots", "../robots"]) {
      const env = makeEnv(shadowKey, spy.dataset);
      const res = await worker.fetch(new Request("https://chnl.dev/robots.txt"), env);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Sitemap: https://chnl.dev/sitemap.xml");
    }

    expect(spy.points).toHaveLength(0);
  });

  it("never collides with /<channelId> invite routing", async () => {
    expect(isValidChannelId(`${TEST_KEY}.txt`)).toBe(false);
    expect(isValidChannelId(TEST_KEY)).toBe(false);

    const env = makeEnv(TEST_KEY);
    for (const id of [generateChannelId(), generateLegacyChannelId()]) {
      const res = await worker.fetch(new Request(`https://chnl.dev/${id}`), env);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    }
  });
});

describe("scripts/ping-indexnow.mjs", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir() {
    const dir = mkdtempSync(join(tmpdir(), "chnl-indexnow-"));
    tempDirs.push(dir);
    return dir;
  }

  it("matches renderSitemapXml() URLs and SITE_PAGES exactly on --dry-run", () => {
    const sitemapXml = renderSitemapXml();
    const sitemapUrls = [
      ...sitemapXml.matchAll(/<url><loc>([^<]+)<\/loc><lastmod>\d{4}-\d{2}-\d{2}<\/lastmod><\/url>/g),
    ].map((m) => m[1]);

    // Ensure site-paths.json / SITE_PAGES covers every canonical public page and nothing else.
    expect(SITE_PAGES.map((p) => p.path).sort()).toEqual(["/", ...SEO_PAGE_PATHS, "/s"].sort());

    // Pass an explicit fixture key so self-hosters who replace or remove vars.INDEXNOW_KEY
    // in wrangler.jsonc still pass pre-deploy tests cleanly.
    const stdout = execFileSync(process.execPath, [PING_SCRIPT, "--dry-run"], {
      cwd: REPO_ROOT,
      env: { ...process.env, INDEXNOW_KEY: TEST_KEY },
      encoding: "utf8",
    });

    const payload = JSON.parse(stdout) as {
      host: string;
      key: string;
      keyLocation: string;
      urlList: string[];
    };

    expect(payload).toEqual({
      host: "chnl.dev",
      key: TEST_KEY,
      keyLocation: `https://chnl.dev/${TEST_KEY}.txt`,
      urlList: sitemapUrls,
    });
    expect(payload.urlList).toHaveLength(10);
    for (const url of payload.urlList) {
      expect(url.startsWith("https://chnl.dev/")).toBe(true);
      expect(url).not.toContain("#");
      expect(url).not.toContain("?");
      expect(url).not.toMatch(/\/s\/./);
    }
  });

  it("prefers process.env.INDEXNOW_KEY and falls back to JSONC wrangler.jsonc", async () => {
    const mod = await import("../../../scripts/ping-indexnow.mjs");
    const envKey = "abcdef0123456789abcdef0123456789";

    expect(mod.resolveIndexNowKey({ env: { INDEXNOW_KEY: envKey } })).toEqual({
      key: envKey,
      source: "env",
    });

    const dir = makeTempDir();
    const wranglerPath = join(dir, "wrangler.jsonc");
    writeFileSync(
      wranglerPath,
      `{
        // line comment with https://chnl.dev inside comment
        "$schema": "https://example.com/schema.json",
        /* block comment */
        "vars": {
          "INDEXNOW_KEY": "${envKey}",
        },
      }`,
      "utf8",
    );

    expect(mod.resolveIndexNowKey({ env: {}, wranglerPath })).toEqual({
      key: envKey,
      source: "wrangler",
    });

    // Real wrangler.jsonc parses cleanly whether INDEXNOW_KEY is set or omitted by a self-hoster.
    const realResolution = mod.resolveIndexNowKey({ env: {} });
    expect(realResolution.source).toBe("wrangler");
    if (realResolution.key !== null) {
      expect(realResolution.key).toMatch(mod.INDEXNOW_KEY_RE);
    }
  });

  it("degrades cleanly when INDEXNOW_KEY is absent and rejects malformed keys without network calls", async () => {
    const mod = await import("../../../scripts/ping-indexnow.mjs");
    const fetchSpy = vi.fn();

    // Explicit empty env disables ping cleanly.
    const envSkip = await mod.pingIndexNow({
      env: { INDEXNOW_KEY: "" },
      fetchImpl: fetchSpy,
    });
    expect(envSkip).toEqual({ status: "skipped", reason: "missing_key" });

    // CLI also exits 0 when INDEXNOW_KEY is empty.
    const cliOut = execFileSync(process.execPath, [PING_SCRIPT], {
      cwd: REPO_ROOT,
      env: { ...process.env, INDEXNOW_KEY: "" },
      encoding: "utf8",
    });
    expect(cliOut).toContain("Skipping IndexNow ping");

    // wrangler.jsonc without INDEXNOW_KEY skips cleanly.
    const dir = makeTempDir();
    const wranglerPath = join(dir, "wrangler.jsonc");
    writeFileSync(wranglerPath, JSON.stringify({ vars: { DEFAULT_DOMAIN: "chnl.dev" } }), "utf8");
    const wranglerSkip = await mod.pingIndexNow({
      env: {},
      wranglerPath,
      fetchImpl: fetchSpy,
    });
    expect(wranglerSkip).toEqual({ status: "skipped", reason: "missing_key" });

    // Malformed keys reject without invoking fetch.
    for (const bad of [TEST_KEY.toUpperCase(), "short", "../traversal", "z".repeat(32)]) {
      await expect(
        mod.pingIndexNow({ env: { INDEXNOW_KEY: bad }, fetchImpl: fetchSpy }),
      ).rejects.toThrow(/Invalid INDEXNOW_KEY/);
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("POSTs expected JSON payload with AbortSignal and handles 200, 202, HTTP errors, and timeouts", async () => {
    const mod = await import("../../../scripts/ping-indexnow.mjs");
    const requests: Array<{ url: string; init: RequestInit }> = [];

    const okFetch = async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return new Response("", { status: 202 });
    };

    const res = await mod.pingIndexNow({
      env: { INDEXNOW_KEY: TEST_KEY },
      fetchImpl: okFetch,
    });
    expect(res.status).toBe("ok");
    expect(res.httpStatus).toBe(202);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://api.indexnow.org/indexnow");
    expect(requests[0]!.init.method).toBe("POST");
    expect(requests[0]!.init.headers).toEqual({
      "content-type": "application/json; charset=utf-8",
    });
    expect(requests[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual(res.payload);

    // Non-2xx response surfaces status + body snippet.
    await expect(
      mod.pingIndexNow({
        env: { INDEXNOW_KEY: TEST_KEY },
        fetchImpl: async () => new Response("Invalid key format", { status: 422 }),
      }),
    ).rejects.toThrow(/HTTP 422: Invalid key format/);

    // Network error rejects.
    await expect(
      mod.pingIndexNow({
        env: { INDEXNOW_KEY: TEST_KEY },
        fetchImpl: async () => {
          throw new Error("network unreachable");
        },
      }),
    ).rejects.toThrow(/network unreachable/);

    // Bounded timeout via AbortSignal.timeout aborts a hung request.
    await expect(
      mod.pingIndexNow({
        env: { INDEXNOW_KEY: TEST_KEY },
        timeoutMs: 25,
        fetchImpl: (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              reject(init.signal?.reason ?? new Error("aborted"));
            });
          }),
      }),
    ).rejects.toThrow(/timed out|TimeoutError|aborted/i);
  });

  it("rejects unknown CLI arguments", async () => {
    const mod = await import("../../../scripts/ping-indexnow.mjs");
    expect(mod.parseArgs([])).toEqual({ dryRun: false, help: false });
    expect(mod.parseArgs(["--dry-run"])).toEqual({ dryRun: true, help: false });
    expect(mod.parseArgs(["--help"])).toEqual({ dryRun: false, help: true });
    expect(() => mod.parseArgs(["--bogus"])).toThrow(/Unknown argument/);
  });
});
