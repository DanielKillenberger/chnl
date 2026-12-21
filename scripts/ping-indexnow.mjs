#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WRANGLER_PATH = resolve(here, "../packages/worker/wrangler.jsonc");
export const DEFAULT_SITE_PATHS_PATH = resolve(here, "../packages/worker/src/ui/site-paths.json");
export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
export const INDEXNOW_HOST = "chnl.dev";
export const INDEXNOW_ORIGIN = `https://${INDEXNOW_HOST}`;
export const INDEXNOW_KEY_RE = /^[a-f0-9]{32}$/;
export const DEFAULT_TIMEOUT_MS = 10_000;

export function parseArgs(argv) {
  let dryRun = false;
  let help = false;

  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { dryRun, help };
}

export function stripJsonc(raw) {
  let out = "";
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
    } else if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
    } else {
      out += ch;
    }
  }

  // Strip trailing commas before } or ] outside strings.
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) {
        j++;
      }
      if (out[j] === "}" || out[j] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }

  return cleaned;
}

export function resolveIndexNowKey(options = {}) {
  const env = options.env ?? process.env;
  const wranglerPath = options.wranglerPath ?? DEFAULT_WRANGLER_PATH;

  if (Object.prototype.hasOwnProperty.call(env, "INDEXNOW_KEY") && env.INDEXNOW_KEY !== undefined) {
    if (env.INDEXNOW_KEY === "") {
      return { key: null, source: "env" };
    }
    if (typeof env.INDEXNOW_KEY !== "string" || !INDEXNOW_KEY_RE.test(env.INDEXNOW_KEY)) {
      throw new Error("Invalid INDEXNOW_KEY in environment: expected 32 lowercase hex characters");
    }
    return { key: env.INDEXNOW_KEY, source: "env" };
  }

  const raw = readFileSync(wranglerPath, "utf8");
  const parsed = JSON.parse(stripJsonc(raw));
  const configured = parsed?.vars?.INDEXNOW_KEY;

  if (configured === undefined || configured === null || configured === "") {
    return { key: null, source: "wrangler" };
  }
  if (typeof configured !== "string" || !INDEXNOW_KEY_RE.test(configured)) {
    throw new Error("Invalid vars.INDEXNOW_KEY in wrangler.jsonc: expected 32 lowercase hex characters");
  }
  return { key: configured, source: "wrangler" };
}

export function loadCanonicalUrls(sitePathsPath = DEFAULT_SITE_PATHS_PATH) {
  const parsed = JSON.parse(readFileSync(sitePathsPath, "utf8"));
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("site-paths.json must contain a non-empty array of public paths");
  }

  const seen = new Set();
  const urls = [];
  for (const entry of parsed) {
    if (
      typeof entry !== "string" ||
      !entry.startsWith("/") ||
      /[?#\s\u0000-\u001f\u007f]/.test(entry)
    ) {
      throw new Error(`Invalid canonical path in site-paths.json: ${String(entry)}`);
    }
    if (seen.has(entry)) {
      throw new Error(`Duplicate canonical path in site-paths.json: ${entry}`);
    }
    seen.add(entry);
    urls.push(`${INDEXNOW_ORIGIN}${entry}`);
  }
  return urls;
}

export function buildIndexNowPayload(key, urlList) {
  if (typeof key !== "string" || !INDEXNOW_KEY_RE.test(key)) {
    throw new Error("Invalid IndexNow key: expected 32 lowercase hex characters");
  }
  if (!Array.isArray(urlList) || urlList.length === 0) {
    throw new Error("IndexNow urlList must be a non-empty array");
  }
  return {
    host: INDEXNOW_HOST,
    key,
    keyLocation: `${INDEXNOW_ORIGIN}/${key}.txt`,
    urlList: [...urlList],
  };
}

export async function pingIndexNow(options = {}) {
  const dryRun = options.dryRun ?? false;
  const endpoint = options.endpoint ?? INDEXNOW_ENDPOINT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const { key } = resolveIndexNowKey({
    env: options.env,
    wranglerPath: options.wranglerPath,
  });

  if (!key) {
    return { status: "skipped", reason: "missing_key" };
  }

  const urlList = loadCanonicalUrls(options.sitePathsPath);
  const payload = buildIndexNowPayload(key, urlList);

  if (dryRun) {
    return { status: "dry_run", payload };
  }

  if (typeof fetchImpl !== "function") {
    throw new Error("Fetch API is unavailable in this Node.js runtime");
  }

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    let snippet = "";
    try {
      snippet = (await response.text()).replace(/\s+/g, " ").trim().slice(0, 200);
    } catch {
      // Ignore body read error on failed response.
    }
    throw new Error(
      `IndexNow ping failed with HTTP ${response.status}${snippet ? `: ${snippet}` : ""}`,
    );
  }

  return { status: "ok", httpStatus: response.status, payload };
}

function usage() {
  return [
    "Usage: node scripts/ping-indexnow.mjs [--dry-run] [--help]",
    "",
    "Notifies IndexNow (https://api.indexnow.org/indexnow) of chnl.dev's canonical public URLs.",
    "Reads INDEXNOW_KEY from process.env.INDEXNOW_KEY, falling back to vars.INDEXNOW_KEY in packages/worker/wrangler.jsonc.",
  ].join("\n");
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(usage());
    return 0;
  }

  const result = await pingIndexNow({ dryRun: args.dryRun });
  if (result.status === "skipped") {
    console.log("Skipping IndexNow ping: INDEXNOW_KEY is not configured.");
    return 0;
  }
  if (result.status === "dry_run") {
    console.log(JSON.stringify(result.payload, null, 2));
    return 0;
  }

  console.log(
    `IndexNow ping succeeded (HTTP ${result.httpStatus}) for ${result.payload.urlList.length} URLs on ${result.payload.host}.`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
