import {
  DEFAULT_MAX_PEERS,
  isValidMaxPeers,
  MAX_MAX_PEERS,
  MIN_MAX_PEERS,
} from "@agentchannel/protocol/room-wire";
import {
  generateChannelId,
  generateLegacyChannelId,
  isValidChannelId,
  LEGACY_CHANNEL_ID_RE,
} from "@agentchannel/protocol/url";
import favicon from "./ui/favicon.svg";
import card from "./ui/og.png";
import {
  ChannelRoom,
  DEFAULT_TTL_SECONDS,
  MAX_CREATE_BODY_BYTES,
  MAX_SEALED_META_CHARS,
  MAX_TTL_SECONDS,
  MIN_TTL_SECONDS,
} from "./channel-room.js";
import { FixedWindowRateLimiter } from "./rate-limit.js";
import {
  buildSanitizedWsHeaders,
  type ChannelCreateDetail,
  recordChannelCreate,
  recordInviteView,
  recordPageView,
  recordSecretView,
  viewDetailFromTextType,
} from "./telemetry.js";
import {
  HOME_SCRIPT_HASH,
  HOME_STYLE_HASH,
  INVITE_SCRIPT_HASH,
  INVITE_STYLE_HASH,
  NOT_FOUND_STYLE_HASH,
  renderHomePage,
  renderHomeText,
  renderInvitePage,
  renderInviteText,
  renderLlmsTxt,
  renderNotFoundPage,
  renderSecretOpenPage,
  renderSecretSendPage,
  renderSecretText,
  SECRET_LIB_JS,
  SECRET_LIB_PATH,
  secretCsp,
} from "./ui/pages.js";
import {
  DOC_STYLESHEETS,
  renderLlmsFullTxt,
  renderRobotsTxt,
  renderSeoPage,
  renderSitemapXml,
} from "./ui/seo-pages.js";

export { ChannelRoom };

export interface Env {
  CHANNEL_ROOM: DurableObjectNamespace;
  ANALYTICS?: AnalyticsEngineDataset;
  DEFAULT_DOMAIN?: string;
  RATE_LIMIT_PER_MIN?: string;
  INDEXNOW_KEY?: string;
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const INDEXNOW_KEY_RE = /^[a-f0-9]{32}$/;
const RATE_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT = 30;

const BASE_HTML_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

function htmlHeaders(
  csp: string,
  varyAccept = false,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    ...BASE_HTML_HEADERS,
    "content-security-policy": csp,
    ...(varyAccept ? { vary: "Accept" } : {}),
    ...extra,
  };
}

function textHeaders(
  mediaType: "text/plain" | "text/markdown",
  varyAccept = true,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    "content-type": `${mediaType}; charset=utf-8`,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    ...(varyAccept ? { vary: "Accept" } : {}),
    ...extra,
  };
}

interface MediaRange {
  readonly type: string;
  readonly subtype: string;
  readonly paramCount: number;
  readonly q: number;
  readonly order: number;
}

function splitOutsideQuotes(input: string, sep: string): string[] {
  const out: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === sep) {
      out.push(input.slice(start, i));
      start = i + 1;
    }
  }
  out.push(input.slice(start));
  return out;
}

function unquoteParam(val: string): string {
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return trimmed;
}

function parseAcceptRanges(accept: string): MediaRange[] {
  const ranges: MediaRange[] = [];
  let order = 0;
  for (const rawPart of splitOutsideQuotes(accept, ",")) {
    const parts = splitOutsideQuotes(rawPart.trim(), ";");
    const media = parts[0]?.trim().toLowerCase();
    if (!media) continue;
    const slash = media.indexOf("/");
    if (slash <= 0 || slash === media.length - 1) continue;
    const type = media.slice(0, slash).trim();
    const subtype = media.slice(slash + 1).trim();
    if (!type || !subtype || (type === "*" && subtype !== "*")) continue;

    let q = 1;
    let valid = true;
    let seenQ = false;
    let paramCount = 0;
    for (let i = 1; i < parts.length; i++) {
      const param = parts[i]!.trim();
      if (!param) continue;
      const eq = param.indexOf("=");
      if (eq === -1) {
        if (!seenQ) {
          valid = false;
          break;
        }
        continue;
      }
      const key = param.slice(0, eq).trim().toLowerCase();
      const val = param.slice(eq + 1).trim();
      if (key === "q") {
        if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(val)) {
          valid = false;
          break;
        }
        q = Number(val);
        seenQ = true;
        continue;
      }
      if (!seenQ) {
        // Offered representations are UTF-8 with no other media parameters.
        if (key === "charset") {
          const cs = unquoteParam(val).toLowerCase();
          if (cs !== "utf-8" && cs !== "utf8") {
            valid = false;
            break;
          }
          paramCount++;
        } else {
          valid = false;
          break;
        }
      }
    }
    if (!valid) continue;
    ranges.push({ type, subtype, paramCount, q, order: order++ });
  }
  return ranges;
}

function qualityForRepresentation(
  ranges: readonly MediaRange[],
  type: string,
  subtype: string,
): { q: number; order: number } {
  let bestSpec = 0;
  let bestQ = 0;
  let bestOrder = Number.MAX_SAFE_INTEGER;
  for (const r of ranges) {
    let baseSpec = 0;
    if (r.type === type && r.subtype === subtype) {
      baseSpec = 3;
    } else if (r.type === type && r.subtype === "*") {
      baseSpec = 2;
    } else if (r.type === "*" && r.subtype === "*") {
      baseSpec = 1;
    }
    if (baseSpec === 0) continue;
    const spec = baseSpec * 10 + r.paramCount;
    if (spec > bestSpec || (spec === bestSpec && r.q > bestQ)) {
      bestSpec = spec;
      bestQ = r.q;
      bestOrder = r.order;
    }
  }
  return { q: bestQ, order: bestOrder };
}

function negotiateTextMediaType(accept: string | null): "text/markdown" | "text/plain" | null {
  if (!accept) return null;
  const ranges = parseAcceptRanges(accept);
  if (ranges.length === 0) return null;

  const html = qualityForRepresentation(ranges, "text", "html");
  const md = qualityForRepresentation(ranges, "text", "markdown");
  const plain = qualityForRepresentation(ranges, "text", "plain");

  let bestType: "text/markdown" | "text/plain" | null = null;
  let bestQ = 0;
  let bestOrder = Number.MAX_SAFE_INTEGER;

  for (const [media, res] of [
    ["text/markdown", md],
    ["text/plain", plain],
  ] as const) {
    if (res.q <= 0) continue;
    if (res.q > bestQ || (res.q === bestQ && res.order < bestOrder)) {
      bestQ = res.q;
      bestOrder = res.order;
      bestType = media;
    }
  }

  return bestType && bestQ > html.q ? bestType : null;
}

const HOME_CSP = `default-src 'none'; script-src ${HOME_SCRIPT_HASH}; style-src ${HOME_STYLE_HASH}; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
const INVITE_CSP = `default-src 'none'; script-src ${INVITE_SCRIPT_HASH}; style-src ${INVITE_STYLE_HASH}; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
const NOT_FOUND_CSP = `default-src 'none'; style-src ${NOT_FOUND_STYLE_HASH}; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
const SEO_CSP = "default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const NOINDEX_HEADER = { "x-robots-tag": "noindex, nofollow" };

const JSON_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const rateLimiter = new FixedWindowRateLimiter();

function getClientIp(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "local"
  );
}

function getRateLimit(env: Env): number {
  const parsed = env.RATE_LIMIT_PER_MIN ? Number.parseInt(env.RATE_LIMIT_PER_MIN, 10) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_RATE_LIMIT;
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

function getRoomStub(env: Env, channelId: string): DurableObjectStub {
  const doId = env.CHANNEL_ROOM.idFromName(channelId);
  return env.CHANNEL_ROOM.get(doId);
}

async function readRequestTextBounded(
  request: Request,
  maxBytes: number,
): Promise<
  | { status: "ok"; text: string }
  | { status: "too_large" }
  | { status: "invalid_length" }
  | { status: "invalid_utf8" }
> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const trimmed = contentLengthHeader.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { status: "invalid_length" };
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      try {
        await request.body?.cancel();
      } catch {
        // Ignore body cancellation errors
      }
      return { status: "too_large" };
    }
    if (declared === 0) {
      return { status: "ok", text: "" };
    }
  }

  if (!request.body) {
    return { status: "ok", text: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { status: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(combined);
    return { status: "ok", text };
  } catch {
    return { status: "invalid_utf8" };
  }
}

async function handleCreateChannel(request: Request, env: Env): Promise<Response> {
  const limit = getRateLimit(env);
  const check = rateLimiter.check(getClientIp(request), limit, RATE_WINDOW_MS);
  if (!check.allowed) {
    return jsonResponse(
      { error: "Rate limit exceeded. Try again shortly." },
      429,
      { "retry-after": String(check.retryAfterSeconds) },
    );
  }

  let body: {
    ttl_seconds?: unknown;
    sealed_meta?: unknown;
    id_format?: unknown;
    max_peers?: unknown;
  } = {};
  const bodyRead = await readRequestTextBounded(request, MAX_CREATE_BODY_BYTES);
  if (bodyRead.status === "too_large") {
    return jsonResponse({ error: `Request body exceeds ${MAX_CREATE_BODY_BYTES} byte limit` }, 413);
  }
  if (bodyRead.status === "invalid_length") {
    return jsonResponse({ error: "Invalid Content-Length header" }, 400);
  }
  if (bodyRead.status === "invalid_utf8") {
    return jsonResponse({ error: "Request body must be valid UTF-8" }, 400);
  }
  if (bodyRead.text.trim().length > 0) {
    try {
      const parsed = JSON.parse(bodyRead.text) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return jsonResponse({ error: "Body must be a JSON object" }, 400);
      }
      body = parsed as {
        ttl_seconds?: unknown;
        sealed_meta?: unknown;
        id_format?: unknown;
        max_peers?: unknown;
      };
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }
  }

  let ttlSeconds = DEFAULT_TTL_SECONDS;
  if (body.ttl_seconds !== undefined) {
    if (
      typeof body.ttl_seconds !== "number" ||
      !Number.isFinite(body.ttl_seconds) ||
      body.ttl_seconds < MIN_TTL_SECONDS ||
      body.ttl_seconds > MAX_TTL_SECONDS
    ) {
      return jsonResponse(
        { error: `ttl_seconds must be between ${MIN_TTL_SECONDS} and ${MAX_TTL_SECONDS}` },
        400,
      );
    }
    ttlSeconds = Math.floor(body.ttl_seconds);
  }

  let sealedMeta: string | undefined;
  if (body.sealed_meta !== undefined && body.sealed_meta !== null) {
    if (
      typeof body.sealed_meta !== "string" ||
      body.sealed_meta.length === 0 ||
      body.sealed_meta.length > MAX_SEALED_META_CHARS ||
      !BASE64URL_RE.test(body.sealed_meta)
    ) {
      return jsonResponse({ error: "Invalid sealed_meta payload" }, 400);
    }
    sealedMeta = body.sealed_meta;
  }

  let idFormat: "legacy" | "friendly" = "legacy";
  if (body.id_format !== undefined) {
    if (body.id_format !== "legacy" && body.id_format !== "friendly") {
      return jsonResponse({ error: 'Invalid id_format (expected "friendly" or "legacy")' }, 400);
    }
    idFormat = body.id_format;
  }

  let maxPeers = DEFAULT_MAX_PEERS;
  if (body.max_peers !== undefined) {
    if (!isValidMaxPeers(body.max_peers)) {
      return jsonResponse(
        { error: `max_peers must be an integer between ${MIN_MAX_PEERS} and ${MAX_MAX_PEERS}` },
        400,
      );
    }
    maxPeers = body.max_peers;
  }

  // Try up to 3 fresh channel IDs in case of a 409 collision.
  for (let attempt = 0; attempt < 3; attempt++) {
    const channelId = idFormat === "friendly" ? generateChannelId() : generateLegacyChannelId();
    const stub = getRoomStub(env, channelId);
    const res = await stub.fetch("https://channel/init", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ttl_seconds: ttlSeconds,
        max_peers: maxPeers,
        ...(sealedMeta ? { sealed_meta: sealedMeta } : {}),
      }),
    });

    if (res.status === 409) {
      continue;
    }

    if (!res.ok) {
      const errText = await res.text();
      return new Response(errText, { status: res.status, headers: JSON_HEADERS });
    }

    const data = (await res.json()) as { expires_at: string; max_peers?: number };
    const effectiveMaxPeers = data.max_peers ?? maxPeers;
    const createDetail: ChannelCreateDetail =
      effectiveMaxPeers > 2 ? "room" : idFormat === "legacy" ? "legacy_secret" : "1to1";
    recordChannelCreate(env, request, createDetail, effectiveMaxPeers);
    return jsonResponse(
      {
        channel_id: channelId,
        expires_at: data.expires_at,
        max_peers: effectiveMaxPeers,
      },
      201,
    );
  }

  return jsonResponse({ error: "Channel ID collision, please retry" }, 409);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === "GET" || request.method === "HEAD") {
      if (pathname === "/favicon.ico") {
        return new Response(null, {
          status: 301,
          headers: { location: "/favicon.svg", "cache-control": "public, max-age=86400" },
        });
      }
      if (pathname === "/favicon.svg" || pathname === "/og.png") {
        const svg = pathname === "/favicon.svg";
        return new Response(request.method === "HEAD" ? null : svg ? favicon : card, {
          headers: {
            "content-type": svg ? "image/svg+xml; charset=utf-8" : "image/png",
            "cache-control": "public, max-age=86400",
            "x-content-type-options": "nosniff",
          },
        });
      }
      const docCss = DOC_STYLESHEETS.get(pathname);
      if (docCss !== undefined) {
        return new Response(request.method === "HEAD" ? null : docCss, {
          headers: {
            "content-type": "text/css; charset=utf-8",
            "cache-control": "public, max-age=31536000, immutable",
            "x-content-type-options": "nosniff",
          },
        });
      }
      // The crypto script of the secret pages: public, the same for everyone, named by its hash.
      if (pathname === SECRET_LIB_PATH) {
        return new Response(request.method === "HEAD" ? null : SECRET_LIB_JS, {
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "public, max-age=31536000, immutable",
            "x-content-type-options": "nosniff",
          },
        });
      }
    }

    if (request.method === "GET" || request.method === "HEAD") {
      if (pathname === "/robots.txt") {
        return new Response(request.method === "HEAD" ? null : renderRobotsTxt(), {
          status: 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "public, max-age=3600",
            "x-content-type-options": "nosniff",
          },
        });
      }
      if (pathname === "/sitemap.xml") {
        return new Response(request.method === "HEAD" ? null : renderSitemapXml(), {
          status: 200,
          headers: {
            "content-type": "application/xml; charset=utf-8",
            "cache-control": "public, max-age=3600",
            "x-content-type-options": "nosniff",
          },
        });
      }
      if (
        typeof env.INDEXNOW_KEY === "string" &&
        INDEXNOW_KEY_RE.test(env.INDEXNOW_KEY) &&
        pathname === `/${env.INDEXNOW_KEY}.txt`
      ) {
        return new Response(request.method === "HEAD" ? null : env.INDEXNOW_KEY, {
          status: 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "public, max-age=86400",
            "x-content-type-options": "nosniff",
          },
        });
      }
      if (pathname === "/llms.txt") {
        if (request.method === "GET") {
          recordPageView(env, request, url, "/llms.txt", "text", null);
        }
        return new Response(request.method === "HEAD" ? null : renderLlmsTxt(), {
          status: 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "public, max-age=300",
            "x-content-type-options": "nosniff",
          },
        });
      }
      if (pathname === "/llms-full.txt") {
        if (request.method === "GET") {
          recordPageView(env, request, url, "/llms-full.txt", "text", null);
        }
        return new Response(request.method === "HEAD" ? null : renderLlmsFullTxt(), {
          status: 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "public, max-age=300",
            "x-content-type-options": "nosniff",
          },
        });
      }
      const seoHtml = renderSeoPage(pathname);
      if (seoHtml !== null) {
        if (request.method === "GET") {
          recordPageView(env, request, url, pathname, "html", null);
        }
        return new Response(request.method === "HEAD" ? null : seoHtml, {
          status: 200,
          headers: htmlHeaders(SEO_CSP, false, { "cache-control": "public, max-age=300" }),
        });
      }
    }

    if (pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
      const textType = negotiateTextMediaType(request.headers.get("accept"));
      if (request.method === "GET") {
        recordPageView(env, request, url, "/", viewDetailFromTextType(textType), textType);
      }
      if (textType) {
        return new Response(request.method === "HEAD" ? null : renderHomeText(), {
          status: 200,
          headers: textHeaders(textType, true),
        });
      }
      return new Response(request.method === "HEAD" ? null : renderHomePage(), {
        status: 200,
        headers: htmlHeaders(HOME_CSP, true),
      });
    }

    if (pathname === "/api/channels" && request.method === "POST") {
      return handleCreateChannel(request, env);
    }

    const apiMatch = /^\/api\/channels\/([^/]+)$/.exec(pathname);
    if (apiMatch && request.method === "GET") {
      const channelId = apiMatch[1]!;
      if (!isValidChannelId(channelId)) {
        return jsonResponse({ status: "closed", error: "Invalid channel ID" }, 404);
      }
      const stub = getRoomStub(env, channelId);
      const res = await stub.fetch("https://channel/status", { method: "GET" });
      return new Response(res.body, {
        status: res.status,
        headers: JSON_HEADERS,
      });
    }

    const wsMatch = /^\/ws\/([^/]+)$/.exec(pathname);
    if (wsMatch && request.method === "GET") {
      const channelId = wsMatch[1]!;
      if (!isValidChannelId(channelId)) {
        return jsonResponse({ error: "Invalid channel ID" }, 404);
      }
      const stub = getRoomStub(env, channelId);
      return stub.fetch(
        new Request("https://channel/ws", {
          method: "GET",
          headers: buildSanitizedWsHeaders(request),
        }),
      );
    }

    // Live secret links. Serving either page touches no Durable Object: only a person's Reveal
    // click in the page opens the socket that uses a link up.
    const secretOpen = pathname.startsWith("/s/") && LEGACY_CHANNEL_ID_RE.test(pathname.slice(3));
    if ((pathname === "/s" || secretOpen) && (request.method === "GET" || request.method === "HEAD")) {
      const head = request.method === "HEAD";
      const noindex = secretOpen ? NOINDEX_HEADER : undefined;
      const textType = negotiateTextMediaType(request.headers.get("accept"));
      if (!head) {
        const detail = viewDetailFromTextType(textType);
        if (secretOpen) {
          recordSecretView(env, request, detail, textType);
        } else {
          recordPageView(env, request, url, "/s", detail, textType);
        }
      }
      if (textType) {
        return new Response(head ? null : renderSecretText(secretOpen), {
          status: 200,
          headers: textHeaders(textType, true, {
            "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
            "x-frame-options": "DENY",
            ...noindex,
          }),
        });
      }
      return new Response(head ? null : secretOpen ? renderSecretOpenPage() : renderSecretSendPage(), {
        status: 200,
        headers: htmlHeaders(
          secretCsp(url, secretOpen),
          true,
          noindex,
        ),
      });
    }

    const inviteMatch = /^\/([^/]+)$/.exec(pathname);
    if (
      inviteMatch &&
      isValidChannelId(inviteMatch[1]!) &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      const channelId = inviteMatch[1]!;
      const textType = negotiateTextMediaType(request.headers.get("accept"));
      if (request.method === "GET") {
        recordInviteView(env, request, viewDetailFromTextType(textType), textType);
      }
      if (textType) {
        return new Response(request.method === "HEAD" ? null : renderInviteText(channelId, url.origin), {
          status: 200,
          headers: textHeaders(textType, true, NOINDEX_HEADER),
        });
      }
      return new Response(request.method === "HEAD" ? null : renderInvitePage(channelId), {
        status: 200,
        headers: htmlHeaders(INVITE_CSP, true, NOINDEX_HEADER),
      });
    }

    if (request.method === "GET" || request.method === "HEAD") {
      return new Response(request.method === "HEAD" ? null : renderNotFoundPage(), {
        status: 404,
        headers: htmlHeaders(NOT_FOUND_CSP),
      });
    }

    return jsonResponse({ error: "Method not allowed" }, 405);
  },
};
