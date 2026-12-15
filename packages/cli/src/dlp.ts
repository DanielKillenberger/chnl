export type DlpCategory =
  | "cloud"
  | "saas"
  | "private_key"
  | "credential_uri"
  | "auth_header"
  | "jwt"
  | "env_secret"
  | "oversized";

export interface DlpFinding {
  readonly rule_id: string;
  readonly category: DlpCategory;
  readonly label: string;
  readonly start: number;
  readonly end: number;
  readonly masked_preview: string;
}

export interface DlpScanResult {
  readonly detected: boolean;
  readonly findings: readonly DlpFinding[];
  readonly redacted_preview: string;
}

/**
 * Maximum character span scanned per message.
 * Valid chnl.dev messages are capped at 128 KiB (131,072 UTF-8 bytes), so 262,144 chars
 * covers 100% of valid messages; any tail past this cap is explicitly flagged and redacted
 * rather than returned unscanned.
 */
export const MAX_DLP_SCAN_CHARS = 262_144;
const MAX_PEM_BLOCK_CHARS = 131_072;

const BASE62_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

// Precomputed IEEE 802.3 CRC32 lookup table (polynomial 0xedb88320).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Ascii(input: string): number {
  let crc = 0xffffffff;
  for (let i = 0; i < input.length; i++) {
    const byte = input.charCodeAt(i) & 0xff;
    crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeBase62Padded(value: number, width: number): string {
  let v = value >>> 0;
  let out = "";
  while (v > 0) {
    out = BASE62_ALPHABET[v % 62]! + out;
    v = Math.floor(v / 62);
  }
  return out.padStart(width, "0");
}

/**
 * Compute GitHub's 6-character Base62 CRC32 checksum for a 30-character token payload.
 */
export function computeGithubTokenChecksum(payload30: string): string {
  return encodeBase62Padded(crc32Ascii(payload30), 6);
}

/**
 * Verify a 40-character classic GitHub token (ghp_, gho_, ghu_, ghs_, ghr_).
 */
export function verifyGithubTokenChecksum(token: string): boolean {
  if (token.length !== 40) return false;
  if (!/^gh[pousr]_[0-9A-Za-z]{36}$/.test(token)) return false;
  const payload = token.slice(4, 34);
  const checksum = token.slice(34, 40);
  return computeGithubTokenChecksum(payload) === checksum;
}

/**
 * Compute Shannon entropy in bits per character.
 */
export function shannonEntropy(input: string): number {
  if (input.length === 0) return 0;
  const counts = new Map<number, number>();
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  let entropy = 0;
  const len = input.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const PLACEHOLDER_EXACT = new Set([
  "changeme",
  "change_me",
  "change-me",
  "password",
  "passwd",
  "pass",
  "secret",
  "token",
  "apikey",
  "api_key",
  "api-key",
  "placeholder",
  "example",
  "sample",
  "dummy",
  "fake",
  "test",
  "testing",
  "redacted",
  "todo",
  "fixme",
  "replace_me",
  "replaceme",
  "none",
  "null",
  "undefined",
  "true",
  "false",
  "admin",
  "root",
  "postgres",
  "postgresql",
  "mysql",
  "guest",
  "user",
  "default",
  "local",
  "localhost",
  "development",
  "production",
  "staging",
]);

const PLACEHOLDER_SUBSTRINGS = [
  "your_api_key",
  "your-api-key",
  "your_secret",
  "your-secret",
  "your_token",
  "your-token",
  "your_password",
  "your-password",
  "insert_your",
  "insert-your",
  "replace_with",
  "replace-with",
  "replace_me",
  "changeme",
  "placeholder",
  "redacted",
  "<redacted",
  "[redacted",
  "example_key",
  "example-key",
  "examplekey",
  "example_token",
  "example_secret",
  "dummy_key",
  "dummy_secret",
  "fake_key",
  "fake_secret",
  "test_key",
  "test_secret",
  "not_a_secret",
  "not-a-secret",
  "xxxxxx",
  "000000",
  "111111",
  "12345678",
  "abcdefgh",
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPEATED_CHAR_RE = /^(.)\1{5,}$/;
const TEMPLATE_VAR_RE = /^(?:\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\{\{[^}]+\}\}|<[^>]+>|\[REDACTED[^\]]*\]|process\.env\.[A-Za-z0-9_]+|os\.environ\[[^\]]+\])$/;

export function isPlaceholderSecret(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return true;
  if (TEMPLATE_VAR_RE.test(trimmed)) return true;
  if (REPEATED_CHAR_RE.test(trimmed)) return true;
  if (/^[*•.xX_-]+$/.test(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  if (PLACEHOLDER_EXACT.has(lower)) return true;
  for (const sub of PLACEHOLDER_SUBSTRINGS) {
    if (lower.includes(sub)) return true;
  }
  return false;
}

function charClassCount(value: string): number {
  let mask = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 48 && c <= 57) mask |= 1; // digit
    else if (c >= 65 && c <= 90) mask |= 2; // upper
    else if (c >= 97 && c <= 122) mask |= 4; // lower
    else mask |= 8; // symbol
  }
  return (mask & 1) + ((mask >> 1) & 1) + ((mask >> 2) & 1) + ((mask >> 3) & 1);
}

function decodeBase64UrlToUtf8(segment: string): string | null {
  try {
    const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const buf = Buffer.from(padded + "=".repeat(padLen), "base64");
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

function isValidJwt(headerSeg: string, payloadSeg: string, sigSeg: string): boolean {
  if (sigSeg.length < 16 || shannonEntropy(sigSeg) < 3.0) return false;
  const headerStr = decodeBase64UrlToUtf8(headerSeg);
  const payloadStr = decodeBase64UrlToUtf8(payloadSeg);
  if (!headerStr || !payloadStr) return false;
  try {
    const header = JSON.parse(headerStr) as unknown;
    const payload = JSON.parse(payloadStr) as unknown;
    if (!header || typeof header !== "object" || Array.isArray(header)) return false;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    const alg = (header as Record<string, unknown>).alg;
    if (typeof alg !== "string" || alg.length < 2 || alg.length > 24) return false;
    return true;
  } catch {
    return false;
  }
}

function isValidDiscordSnowflakeSegment(seg1: string): boolean {
  const decoded = decodeBase64UrlToUtf8(seg1);
  if (!decoded) return false;
  return /^\d{17,20}$/.test(decoded);
}

/**
 * Produce a safe masked preview of a matched secret without ever exposing the raw value.
 * Reveals at most a short recognizable prefix + final 4 characters (never more than 25% of total length).
 */
export function maskSecret(raw: string, category?: DlpCategory): string {
  if (category === "oversized") {
    return "[OVERSIZED-UNSCANNED]";
  }
  if (category === "private_key") {
    const firstLineEnd = raw.indexOf("\n");
    const header = (firstLineEnd === -1 ? raw.slice(0, 48) : raw.slice(0, firstLineEnd)).trim();
    if (header.startsWith("-----BEGIN ") && header.endsWith("-----") && header.length <= 64) {
      return `${header}...[PRIVATE KEY]`;
    }
    return "[PRIVATE KEY]";
  }

  const len = raw.length;
  if (len <= 12) {
    return "****";
  }

  const knownPrefixes = [
    "github_pat_",
    "sk-ant-",
    "sk-proj-",
    "sk-svcacct-",
    "sk-admin-",
    "sk_live_",
    "rk_live_",
    "whsec_",
    "lin_api_",
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "xoxb-",
    "xoxa-",
    "xoxp-",
    "xoxr-",
    "xoxs-",
    "xapp-",
    "AKIA",
    "ASIA",
    "AIza",
    "npm_",
    "SG.",
    "hf_",
    "eyJ",
    "sk-",
  ];

  let prefix = "";
  for (const p of knownPrefixes) {
    if (raw.startsWith(p)) {
      prefix = p;
      break;
    }
  }

  const suffixLen = len >= 24 ? 4 : len >= 16 ? 3 : 2;
  const suffix = raw.slice(-suffixLen);

  if (prefix) {
    if (prefix.length + suffixLen >= len - 4) {
      return `${prefix}...`;
    }
    return `${prefix}...${suffix}`;
  }

  if (category === "credential_uri" || len < 20) {
    return len < 16 ? "****" : `****...${suffix}`;
  }
  const headLen = Math.min(4, Math.floor(len * 0.15));
  return `${raw.slice(0, headLen)}...${suffix}`;
}

interface CandidateMatch {
  readonly rule_id: string;
  readonly category: DlpCategory;
  readonly label: string;
  readonly priority: number;
  readonly start: number;
  readonly end: number;
  readonly raw: string;
}

const PEM_TYPES = new Set([
  "PRIVATE KEY",
  "RSA PRIVATE KEY",
  "EC PRIVATE KEY",
  "DSA PRIVATE KEY",
  "OPENSSH PRIVATE KEY",
  "PGP PRIVATE KEY BLOCK",
  "ENCRYPTED PRIVATE KEY",
  "SSH2 ENCRYPTED PRIVATE KEY",
]);

function scanPrivateKeyBlocks(text: string, out: CandidateMatch[]): void {
  const marker = "-----BEGIN ";
  // Track key types whose closing footer does not exist anywhere further in `text`
  // so repeated unmatched headers never rescan the tail (guarantees strict O(N) runtime).
  const missingEndTypes = new Set<string>();
  const lastEndSearch = new Map<string, number>();

  let idx = text.indexOf(marker);
  while (idx !== -1) {
    const headerEnd = text.indexOf("-----", idx + marker.length);
    if (headerEnd === -1 || headerEnd - idx > 64) {
      idx = text.indexOf(marker, idx + marker.length);
      continue;
    }
    const keyType = text.slice(idx + marker.length, headerEnd);
    if (!PEM_TYPES.has(keyType)) {
      idx = text.indexOf(marker, headerEnd + 5);
      continue;
    }
    const bodyStart = headerEnd + 5;
    const endMarker = `-----END ${keyType}-----`;

    let endIdx = -1;
    if (!missingEndTypes.has(keyType)) {
      const cached = lastEndSearch.get(keyType);
      if (cached !== undefined && cached >= bodyStart) {
        endIdx = cached;
      } else {
        endIdx = text.indexOf(endMarker, bodyStart);
        if (endIdx === -1) {
          missingEndTypes.add(keyType);
        } else {
          lastEndSearch.set(keyType, endIdx);
        }
      }
    }

    if (endIdx !== -1 && endIdx - bodyStart <= MAX_PEM_BLOCK_CHARS) {
      const end = endIdx + endMarker.length;
      const body = text.slice(bodyStart, endIdx).replace(/\s+/g, "");
      if (body.length >= 16 && !isPlaceholderSecret(body)) {
        out.push({
          rule_id: "private-key",
          category: "private_key",
          label: "Private Key Block",
          priority: 100,
          start: idx,
          end,
          raw: text.slice(idx, end),
        });
      }
      idx = text.indexOf(marker, end);
      continue;
    }

    // Truncated PEM private key: linearly scan following base64/PEM body lines up to MAX_PEM_BLOCK_CHARS
    let cursor = bodyStart;
    while (cursor < text.length && (text.charCodeAt(cursor) === 32 || text.charCodeAt(cursor) === 9)) {
      cursor++;
    }
    if (cursor < text.length && (text.charCodeAt(cursor) === 10 || text.charCodeAt(cursor) === 13)) {
      if (text.charCodeAt(cursor) === 13 && text.charCodeAt(cursor + 1) === 10) cursor += 2;
      else cursor++;
      const pemBodyStart = cursor;
      const limit = Math.min(text.length, pemBodyStart + MAX_PEM_BLOCK_CHARS);
      let b64Count = 0;
      while (cursor < limit) {
        const ch = text.charCodeAt(cursor);
        const isB64 =
          (ch >= 65 && ch <= 90) ||
          (ch >= 97 && ch <= 122) ||
          (ch >= 48 && ch <= 57) ||
          ch === 43 ||
          ch === 47 ||
          ch === 61;
        if (isB64) {
          b64Count++;
          cursor++;
        } else if (ch === 10 || ch === 13) {
          cursor++;
        } else {
          break;
        }
      }
      if (b64Count >= 24) {
        const rawBlock = text.slice(idx, cursor);
        const bodyClean = text.slice(pemBodyStart, cursor).replace(/\s+/g, "");
        if (!isPlaceholderSecret(bodyClean) && shannonEntropy(bodyClean) >= 3.0) {
          out.push({
            rule_id: "private-key",
            category: "private_key",
            label: "Private Key Block",
            priority: 100,
            start: idx,
            end: cursor,
            raw: rawBlock,
          });
          idx = text.indexOf(marker, cursor);
          continue;
        }
      }
    }

    idx = text.indexOf(marker, bodyStart);
  }
}

interface RegexRule {
  readonly rule_id: string;
  readonly category: DlpCategory;
  readonly label: string;
  readonly priority: number;
  readonly keywords: readonly string[];
  readonly regex: RegExp;
  readonly group?: number;
  readonly validate?: (matched: string, fullMatch: RegExpExecArray, text: string) => boolean;
}

// All rules use `/d` (hasIndices) for exact capture-group byte/char offsets (never `lastIndexOf`).
const REGEX_RULES: readonly RegexRule[] = [
  {
    rule_id: "aws-access-key-id",
    category: "cloud",
    label: "AWS Access Key ID",
    priority: 95,
    keywords: ["akia", "asia"],
    regex: /(?<![A-Za-z0-9])((?:AKIA|ASIA)[A-Z0-9]{16})(?![A-Za-z0-9])/dg,
    group: 1,
    validate: (m) => m !== "AKIAIOSFODNN7EXAMPLE" && !isPlaceholderSecret(m) && shannonEntropy(m.slice(4)) >= 2.5,
  },
  {
    rule_id: "github-token",
    category: "saas",
    label: "GitHub Token",
    priority: 96,
    keywords: ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"],
    regex: /(?<![A-Za-z0-9_])(gh[pousr]_[0-9A-Za-z]{36})(?![A-Za-z0-9_])/dg,
    group: 1,
    validate: (m) => verifyGithubTokenChecksum(m),
  },
  {
    rule_id: "github-pat",
    category: "saas",
    label: "GitHub Fine-Grained PAT",
    priority: 96,
    keywords: ["github_pat_"],
    regex: /(?<![A-Za-z0-9_])(github_pat_[0-9A-Za-z]{22}_[0-9A-Za-z]{59})(?![A-Za-z0-9_])/dg,
    group: 1,
    validate: (m) => !isPlaceholderSecret(m) && shannonEntropy(m.slice("github_pat_".length)) >= 3.4,
  },
  {
    rule_id: "anthropic-api-key",
    category: "saas",
    label: "Anthropic API Key",
    priority: 96,
    keywords: ["sk-ant-"],
    regex: /(?<![A-Za-z0-9_-])(sk-ant-[A-Za-z0-9_-]{32,200})(?![A-Za-z0-9_-])/dg,
    group: 1,
    validate: (m) => !isPlaceholderSecret(m) && shannonEntropy(m.slice("sk-ant-".length)) >= 3.2,
  },
  {
    rule_id: "openai-api-key",
    category: "saas",
    label: "OpenAI API Key",
    priority: 95,
    keywords: ["sk-proj-", "sk-svcacct-", "sk-admin-", "t3blbkfj", "sk-"],
    regex: /(?<![A-Za-z0-9_-])(sk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{32,240}|[A-Za-z0-9]{16,32}T3BlbkFJ[A-Za-z0-9]{16,32}|[A-Za-z0-9]{48}))(?![A-Za-z0-9_-])/dg,
    group: 1,
    validate: (m) => {
      if (m.startsWith("sk-ant-")) return false;
      if (isPlaceholderSecret(m)) return false;
      if (m.includes("T3BlbkFJ")) return true;
      const body = m.startsWith("sk-proj-")
        ? m.slice(8)
        : m.startsWith("sk-svcacct-")
          ? m.slice(11)
          : m.startsWith("sk-admin-")
            ? m.slice(9)
            : m.slice(3);
      return shannonEntropy(body) >= 3.3 && charClassCount(body) >= 2;
    },
  },
  {
    rule_id: "stripe-secret-key",
    category: "saas",
    label: "Stripe Secret Key",
    priority: 96,
    keywords: ["sk_live_", "rk_live_", "whsec_"],
    regex: /(?<![A-Za-z0-9_])((?:sk_live_|rk_live_)[A-Za-z0-9]{16,99}|whsec_[A-Za-z0-9]{24,99})(?![A-Za-z0-9_])/dg,
    group: 1,
    validate: (m) => {
      const idx = m.lastIndexOf("_");
      const body = m.slice(idx + 1);
      return !isPlaceholderSecret(m) && !isPlaceholderSecret(body) && shannonEntropy(body) >= 3.0;
    },
  },
  {
    rule_id: "gcp-api-key",
    category: "cloud",
    label: "Google / GCP API Key",
    priority: 95,
    keywords: ["aiza"],
    regex: /(?<![A-Za-z0-9_-])(AIza[0-9A-Za-z_-]{35})(?![A-Za-z0-9_-])/dg,
    group: 1,
    validate: (m) => !isPlaceholderSecret(m) && shannonEntropy(m.slice(4)) >= 3.2,
  },
  {
    rule_id: "slack-token",
    category: "saas",
    label: "Slack Token",
    priority: 95,
    keywords: ["xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-", "xapp-"],
    regex: /(?<![A-Za-z0-9_-])(xox[baprs]-[0-9]{10,13}-[0-9A-Za-z-]{10,120}|xapp-\d-[A-Z0-9]{6,20}-\d{10,16}-[0-9a-fA-F]{32,64})(?![A-Za-z0-9_-])/dg,
    group: 1,
    validate: (m) => !isPlaceholderSecret(m) && shannonEntropy(m.slice(5)) >= 2.8,
  },
  {
    rule_id: "npm-token",
    category: "saas",
    label: "npm Access Token",
    priority: 95,
    keywords: ["npm_"],
    regex: /(?<![A-Za-z0-9_])(npm_[A-Za-z0-9]{36})(?![A-Za-z0-9_])/dg,
    group: 1,
    validate: (m) => !isPlaceholderSecret(m) && shannonEntropy(m.slice(4)) >= 3.0,
  },
  {
    rule_id: "linear-api-key",
    category: "saas",
    label: "Linear API Key",
    priority: 95,
    keywords: ["lin_api_"],
    regex: /(?<![A-Za-z0-9_])(lin_api_[A-Za-z0-9]{40})(?![A-Za-z0-9_])/dg,
    group: 1,
    validate: (m) => !isPlaceholderSecret(m) && shannonEntropy(m.slice(8)) >= 3.0,
  },
  {
    rule_id: "twilio-api-key",
    category: "saas",
    label: "Twilio API Key",
    priority: 92,
    keywords: ["sk"],
    regex: /(?<![A-Za-z0-9])(SK[0-9a-f]{32})(?![A-Za-z0-9])/dg,
    group: 1,
    validate: (m) => !isPlaceholderSecret(m) && shannonEntropy(m.slice(2)) >= 2.8,
  },
  {
    rule_id: "sendgrid-api-key",
    category: "saas",
    label: "SendGrid API Key",
    priority: 95,
    keywords: ["sg."],
    regex: /(?<![A-Za-z0-9_.-])(SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/dg,
    group: 1,
    validate: (m) => !isPlaceholderSecret(m) && shannonEntropy(m.slice(3)) >= 3.2,
  },
  {
    rule_id: "huggingface-token",
    category: "saas",
    label: "HuggingFace Access Token",
    priority: 95,
    keywords: ["hf_"],
    regex: /(?<![A-Za-z0-9_])(hf_[A-Za-z]{34})(?![A-Za-z0-9_])/dg,
    group: 1,
    validate: (m) => !isPlaceholderSecret(m) && shannonEntropy(m.slice(3)) >= 3.0,
  },
  {
    rule_id: "discord-bot-token",
    category: "saas",
    label: "Discord Bot Token",
    priority: 95,
    keywords: ["."],
    regex: /(?<![A-Za-z0-9_-])([MN][A-Za-z0-9_-]{23,27})\.([A-Za-z0-9_-]{6})\.([A-Za-z0-9_-]{27,40})(?![A-Za-z0-9_-])/dg,
    group: 0,
    validate: (m, full) => {
      if (isPlaceholderSecret(m)) return false;
      const seg1 = full[1] ?? "";
      const seg3 = full[3] ?? "";
      return isValidDiscordSnowflakeSegment(seg1) && shannonEntropy(seg3) >= 3.2;
    },
  },
  {
    rule_id: "telegram-bot-token",
    category: "saas",
    label: "Telegram Bot Token",
    priority: 95,
    keywords: [":aa"],
    regex: /(?<![A-Za-z0-9_-])(\d{8,11}:AA[A-Za-z0-9_-]{33})(?![A-Za-z0-9_-])/dg,
    group: 1,
    validate: (m) => {
      const colon = m.indexOf(":");
      const secret = m.slice(colon + 1);
      return !isPlaceholderSecret(m) && shannonEntropy(secret) >= 3.2;
    },
  },
  {
    rule_id: "credential-uri",
    category: "credential_uri",
    label: "Credentialed Connection URI",
    priority: 92,
    keywords: ["://"],
    // Allow empty username (e.g. redis://:password@host:6379/0) and use `/d` exact group indices
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^/\s:@"'`<>]{0,64}:([^/\s@"'`<>]{4,512})@[^\s"'`<>]{1,256}/dgi,
    group: 1,
    validate: (pass) => {
      if (isPlaceholderSecret(pass)) return false;
      if (pass.length < 6 && /^[a-z0-9]+$/i.test(pass)) return false;
      return shannonEntropy(pass) >= 2.2;
    },
  },
  {
    rule_id: "jwt-token",
    category: "jwt",
    label: "JSON Web Token (JWT)",
    priority: 88,
    keywords: ["eyj"],
    regex: /(?<![A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{8,512})\.(eyJ[A-Za-z0-9_-]{8,2048})\.([A-Za-z0-9_-]{16,512})(?![A-Za-z0-9_-])/dg,
    group: 0,
    validate: (m, full) => {
      if (isPlaceholderSecret(m)) return false;
      return isValidJwt(full[1] ?? "", full[2] ?? "", full[3] ?? "");
    },
  },
  {
    rule_id: "auth-header",
    category: "auth_header",
    label: "Authorization Bearer Token",
    priority: 82,
    keywords: ["bearer"],
    regex: /\bBearer[ \t]+([A-Za-z0-9._~+/=-]{18,4096})(?![A-Za-z0-9._~+/=-])/dgi,
    group: 1,
    validate: (token) => {
      if (isPlaceholderSecret(token)) return false;
      if (UUID_RE.test(token)) return false;
      return shannonEntropy(token) >= 3.3 && (charClassCount(token) >= 2 || token.length >= 32);
    },
  },
  {
    rule_id: "auth-header",
    category: "auth_header",
    label: "Authorization Basic Credential",
    priority: 82,
    keywords: ["basic"],
    regex: /\bAuthorization[ \t]*:[ \t]*Basic[ \t]+([A-Za-z0-9+/]{8,1024}={0,2})(?![A-Za-z0-9+/=])/dgi,
    group: 1,
    validate: (b64) => {
      if (isPlaceholderSecret(b64)) return false;
      try {
        const decoded = Buffer.from(b64, "base64").toString("utf8");
        const colon = decoded.indexOf(":");
        if (colon <= 0 || colon >= decoded.length - 1) return false;
        const pass = decoded.slice(colon + 1);
        return pass.length >= 4 && !isPlaceholderSecret(pass);
      } catch {
        return false;
      }
    },
  },
];

// Contextual AWS Secret Access Key (40 chars), Cloudflare API Token (37-45 chars), Twilio Auth Token
const AWS_SECRET_LINE_RE =
  /(?:aws[_-]?secret(?:[_-]?access)?[_-]?key|secretaccesskey)["']?[ \t]*[:=][ \t]*["']?([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])["']?/dgi;
const CLOUDFLARE_TOKEN_LINE_RE =
  /(?:cloudflare[_-]?(?:api[_-]?)?(?:token|key)|cf[_-]?(?:api[_-]?)?(?:token|key)|wrangler[_-]?api[_-]?token)["']?[ \t]*[:=][ \t]*["']?([A-Za-z0-9_-]{37,45})(?![A-Za-z0-9_-])["']?/dgi;
const TWILIO_AUTH_LINE_RE =
  /(?:twilio[_-]?auth[_-]?token)["']?[ \t]*[:=][ \t]*["']?([0-9a-fA-F]{32})(?![0-9a-fA-F])["']?/dgi;

// Key-prefix matcher on each line; value boundaries are scanned linearly (supports quoted values with spaces/brackets/commas and arbitrarily long secrets up to line end).
const ENV_KEY_PREFIX_RE =
  /(?:^|[\s,{])(?:export[ \t]+)?["']?([A-Za-z][A-Za-z0-9_.-]{1,63})["']?[ \t]*([:=])[ \t]*/dg;

const SECRET_KEY_NAME_RE =
  /(?:^|[_.-])(?:api[_-]?key|api[_-]?secret|secret[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|private[_-]?key|signing[_-]?key|encryption[_-]?key|client[_-]?secret|webhook[_-]?secret|db[_-]?password|database[_-]?url|password|passwd|secret|token)$/i;

const NON_SECRET_KEY_NAME_RE =
  /(?:public[_-]?key|pub[_-]?key|token[_-]?(?:count|limit|len|length|type|id|name|expiry|ttl|budget|usage|rate)|max[_-]?tokens|input[_-]?tokens|output[_-]?tokens|total[_-]?tokens|password[_-]?(?:min|max|len|length|policy|reset|hash_algo|field|label)|secret[_-]?(?:name|id|arn|path|ref|version|count))$/i;

function isLikelyFilePathOrPlainUrl(val: string): boolean {
  if (/^https?:\/\/[^@\s]+$/i.test(val)) return true;
  if (/^(?:\/|\.\.?\/|~\/|[A-Za-z]:\\)/.test(val)) return true;
  return false;
}

function isLikelyPlainIdentifier(val: string): boolean {
  if (!/[0-9]/.test(val) && /^[A-Za-z_.-]+$/.test(val) && shannonEntropy(val) < 4.1) {
    return true;
  }
  return false;
}

function extractEnvValue(
  line: string,
  valPos: number,
): { start: number; end: number; value: string; nextPos: number } | null {
  if (valPos >= line.length) return null;
  const first = line[valPos]!;
  if (first === '"' || first === "'") {
    const start = valPos + 1;
    let i = start;
    while (i < line.length) {
      const ch = line[i]!;
      if (ch === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (ch === first) {
        return { start, end: i, value: line.slice(start, i), nextPos: i + 1 };
      }
      i++;
    }
    return null;
  }

  // Unquoted value: consume until whitespace or structural terminator (comma/semicolon/closing brace)
  const start = valPos;
  let i = start;
  while (i < line.length) {
    const ch = line[i]!;
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\r" ||
      ch === "," ||
      ch === ";" ||
      ch === "}" ||
      ch === ")" ||
      ch === "]" ||
      ch === '"' ||
      ch === "'" ||
      ch === "`"
    ) {
      break;
    }
    i++;
  }
  let end = i;
  // Trim trailing sentence punctuation when an unquoted assignment appears in prose (e.g. "TOKEN=<uuid>.")
  while (end > start && ".,!?;:".includes(line[end - 1]!)) {
    end--;
  }
  if (end <= start) return null;
  return { start, end, value: line.slice(start, end), nextPos: i };
}

function scanContextualAndEnv(text: string, lowerText: string, out: CandidateMatch[]): void {
  if (
    lowerText.includes("secret") &&
    (lowerText.includes("aws") || lowerText.includes("secretaccesskey"))
  ) {
    AWS_SECRET_LINE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = AWS_SECRET_LINE_RE.exec(text)) !== null) {
      const val = m[1]!;
      const span = m.indices?.[1];
      if (
        span &&
        val !== "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" &&
        !isPlaceholderSecret(val) &&
        shannonEntropy(val) >= 3.5 &&
        charClassCount(val) >= 2
      ) {
        out.push({
          rule_id: "aws-secret-access-key",
          category: "cloud",
          label: "AWS Secret Access Key",
          priority: 94,
          start: span[0],
          end: span[1],
          raw: val,
        });
      }
    }
  }

  if (
    lowerText.includes("cloudflare") ||
    lowerText.includes("cf_api") ||
    lowerText.includes("cf_token") ||
    lowerText.includes("wrangler_api_token")
  ) {
    CLOUDFLARE_TOKEN_LINE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = CLOUDFLARE_TOKEN_LINE_RE.exec(text)) !== null) {
      const val = m[1]!;
      const span = m.indices?.[1];
      if (span && !isPlaceholderSecret(val) && shannonEntropy(val) >= 3.3 && charClassCount(val) >= 2) {
        out.push({
          rule_id: "cloudflare-api-token",
          category: "cloud",
          label: "Cloudflare API Token",
          priority: 93,
          start: span[0],
          end: span[1],
          raw: val,
        });
      }
    }
  }

  if (lowerText.includes("twilio")) {
    TWILIO_AUTH_LINE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TWILIO_AUTH_LINE_RE.exec(text)) !== null) {
      const val = m[1]!;
      const span = m.indices?.[1];
      if (span && !isPlaceholderSecret(val) && shannonEntropy(val) >= 2.9) {
        out.push({
          rule_id: "twilio-auth-token",
          category: "saas",
          label: "Twilio Auth Token",
          priority: 93,
          start: span[0],
          end: span[1],
          raw: val,
        });
      }
    }
  }

  if (!text.includes("=") && !text.includes(":")) {
    return;
  }

  let lineOffset = 0;
  const lines = text.split("\n");
  for (const line of lines) {
    if (line.length >= 16 && (line.includes("=") || line.includes(":"))) {
      ENV_KEY_PREFIX_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = ENV_KEY_PREFIX_RE.exec(line)) !== null) {
        const key = m[1]!;
        if (!SECRET_KEY_NAME_RE.test(key) || NON_SECRET_KEY_NAME_RE.test(key)) {
          continue;
        }
        const extracted = extractEnvValue(line, ENV_KEY_PREFIX_RE.lastIndex);
        if (!extracted) continue;
        // Advance regex past the extracted value to keep scanning strictly O(N)
        if (extracted.nextPos > ENV_KEY_PREFIX_RE.lastIndex) {
          ENV_KEY_PREFIX_RE.lastIndex = extracted.nextPos;
        }

        const val = extracted.value;
        if (val.length < 12) continue;
        if (/database[_-]?url$/i.test(key) && !val.includes("@")) continue;
        if (isPlaceholderSecret(val)) continue;
        if (UUID_RE.test(val)) continue;
        if (isLikelyFilePathOrPlainUrl(val)) continue;
        if (isLikelyPlainIdentifier(val)) continue;

        const isHex = /^[0-9a-fA-F]+$/.test(val);
        const entropy = shannonEntropy(val);
        const minEntropy = isHex && val.length >= 32 ? 3.0 : 3.3;
        if (entropy < minEntropy) continue;
        if (!isHex && charClassCount(val) < 2) continue;

        out.push({
          rule_id: "env-secret",
          category: "env_secret",
          label: `Secret Assignment (${key})`,
          priority: 70,
          start: lineOffset + extracted.start,
          end: lineOffset + extracted.end,
          raw: val,
        });
      }
    }
    lineOffset += line.length + 1;
  }
}

/**
 * O(N log N) sweep-line overlap resolution.
 * Merges overlapping spans so an inner high-priority token inside a wider secret assignment
 * never leaves outer secret bytes exposed, while preserving the highest-priority rule metadata.
 * Exception: a `credential-uri` password span inside a `DATABASE_URL=...` `env-secret` keeps
 * the tight password span so host/database context remains debuggable while password is removed.
 */
function resolveOverlaps(candidates: CandidateMatch[], text: string): CandidateMatch[] {
  if (candidates.length <= 1) return candidates;
  const sorted = [...candidates].sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    if (b.end !== a.end) return b.end - a.end;
    return b.priority - a.priority;
  });

  const merged: CandidateMatch[] = [];
  for (const cand of sorted) {
    if (merged.length === 0) {
      merged.push(cand);
      continue;
    }
    const prev = merged[merged.length - 1]!;
    if (cand.start >= prev.end) {
      merged.push(cand);
      continue;
    }

    // Special case: `credential-uri` password sits strictly inside `DATABASE_URL=...` (`env-secret`).
    // Keep only the tight `credential-uri` password span so non-secret host/db stay visible.
    if (
      prev.rule_id === "env-secret" &&
      cand.rule_id === "credential-uri" &&
      cand.start >= prev.start &&
      cand.end <= prev.end
    ) {
      merged[merged.length - 1] = cand;
      continue;
    }
    if (
      cand.rule_id === "env-secret" &&
      prev.rule_id === "credential-uri" &&
      prev.start >= cand.start &&
      prev.end <= cand.end
    ) {
      continue;
    }

    // Otherwise merge to full union [min(start), max(end)] using the higher-priority rule metadata
    const winner = cand.priority > prev.priority ? cand : prev;
    const unionStart = prev.start;
    const unionEnd = Math.max(prev.end, cand.end);
    merged[merged.length - 1] = {
      rule_id: winner.rule_id,
      category: winner.category,
      label: winner.label,
      priority: winner.priority,
      start: unionStart,
      end: unionEnd,
      raw: text.slice(unionStart, unionEnd),
    };
  }
  return merged;
}

function applyRedactions(text: string, matches: readonly { rule_id: string; start: number; end: number }[]): string {
  if (matches.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const m of matches) {
    if (m.start < cursor) continue;
    out += text.slice(cursor, m.start);
    out += `[REDACTED:${m.rule_id}]`;
    cursor = m.end;
  }
  out += text.slice(cursor);
  return out;
}

/**
 * Scan text locally for secrets/credentials.
 * Never returns raw secrets in findings; provides safe masked previews and redacted text.
 */
export function scanSecrets(text: string): DlpScanResult {
  if (text.length === 0) {
    return { detected: false, findings: [], redacted_preview: text };
  }

  const isOversized = text.length > MAX_DLP_SCAN_CHARS;
  const bounded = isOversized ? text.slice(0, MAX_DLP_SCAN_CHARS) : text;
  const lower = bounded.toLowerCase();
  const candidates: CandidateMatch[] = [];

  if (bounded.includes("-----BEGIN ")) {
    scanPrivateKeyBlocks(bounded, candidates);
  }

  for (const rule of REGEX_RULES) {
    let hasKeyword = false;
    for (const kw of rule.keywords) {
      if (lower.includes(kw)) {
        hasKeyword = true;
        break;
      }
    }
    if (!hasKeyword) continue;

    rule.regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.regex.exec(bounded)) !== null) {
      const grpIdx = rule.group ?? 0;
      const raw = m[grpIdx];
      const span = m.indices?.[grpIdx];
      if (!raw || !span) continue;
      if (rule.validate && !rule.validate(raw, m, bounded)) continue;

      candidates.push({
        rule_id: rule.rule_id,
        category: rule.category,
        label: rule.label,
        priority: rule.priority,
        start: span[0],
        end: span[1],
        raw,
      });
    }
  }

  scanContextualAndEnv(bounded, lower, candidates);

  if (isOversized) {
    // Never append unscanned plaintext verbatim to redacted_preview.
    candidates.push({
      rule_id: "oversized-unscanned",
      category: "oversized",
      label: "Oversized Unscanned Suffix",
      priority: 100,
      start: MAX_DLP_SCAN_CHARS,
      end: text.length,
      raw: "",
    });
  }

  if (candidates.length === 0) {
    return { detected: false, findings: [], redacted_preview: text };
  }

  const resolved = resolveOverlaps(candidates, text);
  const findings: DlpFinding[] = resolved.map((c) => ({
    rule_id: c.rule_id,
    category: c.category,
    label: c.label,
    start: c.start,
    end: c.end,
    masked_preview: maskSecret(c.raw, c.category),
  }));

  const redactedPreview = applyRedactions(text, resolved);

  return {
    detected: findings.length > 0,
    findings,
    redacted_preview: redactedPreview,
  };
}

/**
 * Deterministically redact all detected secrets with `[REDACTED:<rule-id>]`.
 */
export function redactSecrets(text: string): { text: string; findings: readonly DlpFinding[] } {
  const result = scanSecrets(text);
  return {
    text: result.redacted_preview,
    findings: result.findings,
  };
}
