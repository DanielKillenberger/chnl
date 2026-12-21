import { SEO_PAGE_PATHS } from "./ui/seo-pages.js";

export type TelemetryEvent =
  | "page_view"
  | "channel_create"
  | "ws_attach"
  | "invite_view"
  | "secret_view";

export type TelemetryClientKind =
  | "browser_nav"
  | "agent_text"
  | "verified_bot"
  | "bot_or_script"
  | "cli_node"
  | "ws_browser"
  | "ws_client";

export type WsClientKind = "ws_browser" | "ws_client";
export type ViewDetail = "html" | "text" | "markdown";
export type ChannelCreateDetail = "1to1" | "room" | "legacy_secret";
export type WsAttachDetail =
  | "1to1_peer1"
  | "1to1_peer2"
  | "room_peer1"
  | "room_peer2"
  | "room_peer3plus";
export type TelemetryDetail = ViewDetail | ChannelCreateDetail | WsAttachDetail;

export interface TelemetryEnv {
  ANALYTICS?: AnalyticsEngineDataset;
  DEFAULT_DOMAIN?: string;
}

export const INTERNAL_HEADER_PREFIX = "x-chnl-";
export const INTERNAL_HEADER_COUNTRY = "x-chnl-country";
export const INTERNAL_HEADER_COLO = "x-chnl-colo";
export const INTERNAL_HEADER_CLIENT_KIND = "x-chnl-client-kind";

export const ROUTE_INVITE = "/<invite>";
export const ROUTE_SECRET = "/s/<secret>";
export const ROUTE_API_CHANNELS = "/api/channels";
export const ROUTE_WS = "/ws";

const ALLOWED_PUBLIC_ROUTES = new Set<string>([
  "/",
  "/s",
  "/llms.txt",
  "/llms-full.txt",
  ...SEO_PAGE_PATHS,
]);

const COUNTRY_RE = /^[A-Z]{2}$/;
const COLO_RE = /^[A-Z]{3}$/;
const HOSTNAME_RE = /^[a-z0-9.-]+$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const EMBEDDED_IPV4_RE = /(?:^|[.-])\d{1,3}(?:[.-]\d{1,3}){3}(?:[.-]|$)/;
const PRIVATE_OR_IDENTIFYING_SUFFIXES = [
  ".local",
  ".localhost",
  ".localdomain",
  ".internal",
  ".lan",
  ".home",
  ".home.arpa",
  ".corp",
  ".onion",
  ".ts.net",
  ".github.dev",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
];
const MAX_REFERER_URL_LENGTH = 8192;
const MAX_REFERER_HOST_LENGTH = 128;

const VERIFIED_BOT_UA_RE =
  /\b(?:googlebot|google-extended|google-inspectiontool|bingbot|msnbot|duckduckbot|applebot|applebot-extended|yandexbot|baiduspider|slurp|gptbot|oai-searchbot|chatgpt-user|claudebot|claude-searchbot|claude-user|claude-web|anthropic-ai|perplexitybot|perplexity-user|bytespider|ccbot|meta-externalagent|facebookexternalhit|twitterbot|linkedinbot|slackbot|discordbot|telegrambot|whatsapp|ahrefsbot|semrushbot|mj12bot|dotbot|petalbot|amazonbot|cohere-ai|diffbot|omgili|youbot|embedly|quora link preview|redditbot|rogerbot|screaming frog|uptimerobot)\b/i;

const CLI_NODE_UA_RE = /\b(?:node|undici|chnl)\b/i;

const HEADLESS_OR_BOT_UA_RE =
  /headless|playwright|puppeteer|selenium|webdriver|phantomjs|slimerjs|crawler|spider|scraper|bot\b|curl\/|wget\/|python-requests|python-urllib|httpx|aiohttp|axios|go-http-client|scrapy|libwww|okhttp|postman|insomnia/i;

interface RequestCfFields {
  country?: unknown;
  colo?: unknown;
  verifiedBot?: unknown;
  botManagement?: {
    verifiedBot?: unknown;
  };
}

function getRequestCf(request: Request): RequestCfFields | undefined {
  const cf = (request as Request & { cf?: RequestCfFields }).cf;
  return cf && typeof cf === "object" ? cf : undefined;
}

export function sanitizeCountry(value: unknown): string {
  if (typeof value !== "string") return "XX";
  const norm = value.trim().toUpperCase();
  return COUNTRY_RE.test(norm) ? norm : "XX";
}

export function sanitizeColo(value: unknown): string {
  if (typeof value !== "string") return "UNK";
  const norm = value.trim().toUpperCase();
  return COLO_RE.test(norm) ? norm : "UNK";
}

export function sanitizeWsClientKind(value: unknown): WsClientKind {
  return value === "ws_browser" ? "ws_browser" : "ws_client";
}

export function extractCountry(request: Request): string {
  return sanitizeCountry(getRequestCf(request)?.country);
}

export function extractColo(request: Request): string {
  return sanitizeColo(getRequestCf(request)?.colo);
}

export function viewDetailFromTextType(
  textType: "text/markdown" | "text/plain" | null,
): ViewDetail {
  if (textType === "text/markdown") return "markdown";
  if (textType === "text/plain") return "text";
  return "html";
}

export function classifyHttpClientKind(
  request: Request,
  negotiatedText: "text/markdown" | "text/plain" | null,
): TelemetryClientKind {
  if (negotiatedText === "text/markdown" || negotiatedText === "text/plain") {
    return "agent_text";
  }

  const cf = getRequestCf(request);
  const ua = request.headers.get("user-agent") ?? "";

  if (
    cf?.verifiedBot === true ||
    cf?.botManagement?.verifiedBot === true ||
    VERIFIED_BOT_UA_RE.test(ua)
  ) {
    return "verified_bot";
  }

  if (CLI_NODE_UA_RE.test(ua)) {
    return "cli_node";
  }

  const secFetchMode = request.headers.get("sec-fetch-mode")?.trim().toLowerCase();
  const secFetchDest = request.headers.get("sec-fetch-dest")?.trim().toLowerCase();
  if (
    secFetchMode === "navigate" &&
    secFetchDest === "document" &&
    !HEADLESS_OR_BOT_UA_RE.test(ua)
  ) {
    return "browser_nav";
  }

  return "bot_or_script";
}

export function classifyWsClientKind(request: Request): WsClientKind {
  const ua = request.headers.get("user-agent") ?? "";
  if (CLI_NODE_UA_RE.test(ua) || VERIFIED_BOT_UA_RE.test(ua) || HEADLESS_OR_BOT_UA_RE.test(ua)) {
    return "ws_client";
  }
  const secFetchMode = request.headers.get("sec-fetch-mode")?.trim().toLowerCase();
  const origin = request.headers.get("origin")?.trim();
  if (secFetchMode === "websocket" || (origin !== undefined && origin.length > 0)) {
    return "ws_browser";
  }
  return "ws_client";
}

function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.$/, "");
}

export function sanitizeRefererHost(
  refererHeader: string | null,
  selfHosts: readonly string[] = ["chnl.dev"],
): string {
  if (!refererHeader || refererHeader.length > MAX_REFERER_URL_LENGTH) {
    return "";
  }
  let parsed: URL;
  try {
    parsed = new URL(refererHeader.trim());
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "";
  }
  const host = normalizeHost(parsed.hostname);
  if (
    host.length === 0 ||
    host.length > MAX_REFERER_HOST_LENGTH ||
    !HOSTNAME_RE.test(host) ||
    !host.includes(".") ||
    host.startsWith(".") ||
    host.endsWith(".") ||
    host.includes("..") ||
    IPV4_RE.test(host) ||
    EMBEDDED_IPV4_RE.test(host) ||
    PRIVATE_OR_IDENTIFYING_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return "";
  }

  const normalizedSelf = new Set<string>(["chnl.dev", "www.chnl.dev"]);
  for (const h of selfHosts) {
    const clean = normalizeHost(h);
    if (clean) {
      normalizedSelf.add(clean);
      if (clean.startsWith("www.")) {
        normalizedSelf.add(clean.slice(4));
      } else {
        normalizedSelf.add(`www.${clean}`);
      }
    }
  }
  if (normalizedSelf.has(host)) {
    return "";
  }
  return host;
}

export function buildSanitizedWsHeaders(request: Request): Headers {
  const headers = new Headers(request.headers);
  for (const key of [...headers.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith(INTERNAL_HEADER_PREFIX) || lower === "referer") {
      headers.delete(key);
    }
  }
  headers.set(INTERNAL_HEADER_COUNTRY, extractCountry(request));
  headers.set(INTERNAL_HEADER_COLO, extractColo(request));
  headers.set(INTERNAL_HEADER_CLIENT_KIND, classifyWsClientKind(request));
  return headers;
}

function writePoint(
  analytics: AnalyticsEngineDataset | undefined,
  point: {
    event: TelemetryEvent;
    route: string;
    clientKind: TelemetryClientKind;
    refererHost: string;
    country: string;
    colo: string;
    detail: TelemetryDetail;
    numericDetail: number;
  },
): void {
  if (!analytics) return;
  const safeNumeric = Number.isFinite(point.numericDetail) ? point.numericDetail : 0;
  try {
    analytics.writeDataPoint({
      indexes: [point.event],
      blobs: [
        point.event,
        point.route,
        point.clientKind,
        point.refererHost,
        point.country,
        point.colo,
        point.detail,
      ],
      doubles: [1, safeNumeric],
    });
  } catch {
    // Strictly fail-open: telemetry must never break or delay a request or WebSocket.
  }
}

export function recordPageView(
  env: TelemetryEnv,
  request: Request,
  url: URL,
  route: string,
  detail: ViewDetail,
  negotiatedText: "text/markdown" | "text/plain" | null,
): void {
  if (!ALLOWED_PUBLIC_ROUTES.has(route)) {
    return;
  }
  const selfHosts = [url.hostname];
  if (env.DEFAULT_DOMAIN) {
    selfHosts.push(env.DEFAULT_DOMAIN);
  }
  writePoint(env.ANALYTICS, {
    event: "page_view",
    route,
    clientKind: classifyHttpClientKind(request, negotiatedText),
    refererHost: sanitizeRefererHost(request.headers.get("referer"), selfHosts),
    country: extractCountry(request),
    colo: extractColo(request),
    detail,
    numericDetail: 0,
  });
}

export function recordInviteView(
  env: TelemetryEnv,
  request: Request,
  detail: ViewDetail,
  negotiatedText: "text/markdown" | "text/plain" | null,
): void {
  writePoint(env.ANALYTICS, {
    event: "invite_view",
    route: ROUTE_INVITE,
    clientKind: classifyHttpClientKind(request, negotiatedText),
    refererHost: "",
    country: extractCountry(request),
    colo: extractColo(request),
    detail,
    numericDetail: 0,
  });
}

export function recordSecretView(
  env: TelemetryEnv,
  request: Request,
  detail: ViewDetail,
  negotiatedText: "text/markdown" | "text/plain" | null,
): void {
  writePoint(env.ANALYTICS, {
    event: "secret_view",
    route: ROUTE_SECRET,
    clientKind: classifyHttpClientKind(request, negotiatedText),
    refererHost: "",
    country: extractCountry(request),
    colo: extractColo(request),
    detail,
    numericDetail: 0,
  });
}

export function recordChannelCreate(
  env: TelemetryEnv,
  request: Request,
  detail: ChannelCreateDetail,
  maxPeers: number,
): void {
  writePoint(env.ANALYTICS, {
    event: "channel_create",
    route: ROUTE_API_CHANNELS,
    clientKind: classifyHttpClientKind(request, null),
    refererHost: "",
    country: extractCountry(request),
    colo: extractColo(request),
    detail,
    numericDetail: maxPeers,
  });
}

export function recordWsAttach(
  analytics: AnalyticsEngineDataset | undefined,
  request: Request,
  detail: WsAttachDetail,
  activePeerCount: number,
): void {
  writePoint(analytics, {
    event: "ws_attach",
    route: ROUTE_WS,
    clientKind: sanitizeWsClientKind(request.headers.get(INTERNAL_HEADER_CLIENT_KIND)),
    refererHost: "",
    country: sanitizeCountry(request.headers.get(INTERNAL_HEADER_COUNTRY)),
    colo: sanitizeColo(request.headers.get(INTERNAL_HEADER_COLO)),
    detail,
    numericDetail: activePeerCount,
  });
}
