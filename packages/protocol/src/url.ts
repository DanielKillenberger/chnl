import { fromBase64Url, randomBytes, toBase64Url } from "./encoding.js";
import { ProtocolError } from "./errors.js";

// Security invariant:
// - Messages use an ephemeral hybrid X25519 + ML-KEM-768 key exchange authenticated
//   by a random 128-bit (16-byte, 22-char base64url) #key invitation secret.
// - Optional metadata (sealed_meta) is encrypted separately with AES-256-GCM using an
//   HKDF-SHA256 key derived from the invitation secret (no forward secrecy).
// - Legacy v0.1.x 256-bit (32-byte, 43-char) PSKs and 16-char base64url channel IDs
//   remain accepted by v0.2+ clients (one-way backward compatibility).

export const CHANNEL_ID_BYTES = 12;
export const CHANNEL_ID_LENGTH = 16;
export const PSK_BYTES = 16;
export const PSK_ENCODED_LENGTH = 22;
export const LEGACY_PSK_BYTES = 32;
export const LEGACY_PSK_ENCODED_LENGTH = 43;

export const FRIENDLY_CHANNEL_ID_RE = /^[a-z]{3,12}-[a-z]{3,12}-[0-9a-hjkmnp-tv-z]{3}$/;
export const LEGACY_CHANNEL_ID_RE = /^[A-Za-z0-9_-]{16}$/;
export const CHANNEL_ID_RE =
  /^(?:[a-z]{3,12}-[a-z]{3,12}-[0-9a-hjkmnp-tv-z]{3}|[A-Za-z0-9_-]{16})$/;

// Exact power-of-two lists (128 adjectives x 128 nouns x 32^3 Crockford base32 = 2^29 = 536,870,912)
// so CSPRNG bitmasks sample uniformly with zero modulo bias.
export const CHANNEL_ADJECTIVES = [
  "amber", "april", "ashen", "azure", "balsa", "basil", "berry", "birch",
  "bliss", "bold", "brave", "breezy", "bright", "brisk", "bronze", "calm",
  "candid", "cedar", "chalk", "cider", "citrus", "civic", "clean", "clear",
  "clever", "clover", "cobalt", "copper", "coral", "cozy", "crisp", "cyan",
  "dapper", "dawn", "deft", "delta", "dusk", "eager", "early", "earth",
  "ebony", "ember", "fair", "fern", "fiery", "fine", "firm", "fleet",
  "flint", "floral", "fond", "frank", "fresh", "frost", "gentle", "gilded",
  "glad", "gleam", "glint", "golden", "good", "grand", "green", "hale",
  "happy", "hardy", "hazel", "honey", "indigo", "ivory", "jade", "jaunty",
  "jolly", "jovial", "keen", "kind", "lapis", "lemon", "light", "lilac",
  "linden", "lively", "lofty", "lucid", "lucky", "lunar", "lush", "maple",
  "marine", "meadow", "mellow", "merry", "mint", "misty", "modern", "mossy",
  "neat", "nimble", "noble", "north", "oaken", "ochre", "olive", "opal",
  "orange", "orchid", "pacific", "pastel", "pearl", "peppy", "perky", "placid",
  "plucky", "plum", "polar", "polite", "prime", "prism", "proud", "quartz",
  "quick", "quiet", "radiant", "rapid", "ruby", "russet", "saffron", "solar",
] as const;

export const CHANNEL_NOUNS = [
  "acorn", "alder", "alpaca", "anchor", "anise", "apple", "arbor", "aspen",
  "atlas", "aurora", "badger", "bamboo", "beacon", "beaver", "beetle", "bison",
  "bloom", "bobcat", "breeze", "bridge", "brook", "canopy", "canyon", "caribou",
  "castle", "cavern", "chime", "compass", "comet", "condor", "cove", "crane",
  "creek", "crest", "cricket", "crocus", "cypress", "dahlia", "dolphin", "dove",
  "dragon", "drift", "eagle", "echo", "egret", "elk", "elm", "falcon",
  "fawn", "ferret", "field", "finch", "fjord", "flame", "flute", "forest",
  "fox", "garden", "garnet", "gazelle", "gecko", "geyser", "glacier", "glade",
  "grove", "harbor", "hare", "harp", "hawk", "heath", "heron", "hill",
  "ibis", "iguana", "iris", "island", "jackal", "jaguar", "jasper", "jay",
  "juniper", "kayak", "kestrel", "kinglet", "kiwi", "koala", "lagoon", "lake",
  "lantern", "lark", "laurel", "lemur", "leopard", "lichen", "lily", "llama",
  "lotus", "lynx", "magpie", "manta", "marmot", "marten", "mesa", "meteor",
  "mink", "moose", "myrtle", "narwhal", "nebula", "newt", "oasis", "ocelot",
  "oriole", "osprey", "otter", "owl", "panda", "panther", "parrot", "pebble",
  "pelican", "penguin", "petrel", "phoenix", "pine", "plover", "puffin", "puma",
] as const;

const CROCKFORD_BASE32 = "0123456789abcdefghjkmnpqrstvwxyz";

export interface ParsedInviteUrl {
  readonly origin: string;
  readonly channelId: string;
  readonly psk: Uint8Array;
  readonly pskEncoded: string;
  readonly publicUrl: string;
}

export interface RelayEndpoints {
  readonly origin: string;
  readonly publicUrl: string;
  readonly apiChannelUrl: string;
  readonly wsUrl: string;
}

export function isValidChannelId(channelId: string): boolean {
  return FRIENDLY_CHANNEL_ID_RE.test(channelId) || LEGACY_CHANNEL_ID_RE.test(channelId);
}

export function isValidPskBytes(psk: Uint8Array): boolean {
  return psk.length === PSK_BYTES || psk.length === LEGACY_PSK_BYTES;
}

export function generateChannelId(): string {
  const bytes = randomBytes(5);
  const adj = CHANNEL_ADJECTIVES[bytes[0]! & 0x7f]!;
  const noun = CHANNEL_NOUNS[bytes[1]! & 0x7f]!;
  const c0 = CROCKFORD_BASE32[bytes[2]! & 0x1f]!;
  const c1 = CROCKFORD_BASE32[bytes[3]! & 0x1f]!;
  const c2 = CROCKFORD_BASE32[bytes[4]! & 0x1f]!;
  return `${adj}-${noun}-${c0}${c1}${c2}`;
}

export function generateLegacyChannelId(): string {
  return toBase64Url(randomBytes(CHANNEL_ID_BYTES));
}

export function generatePsk(): Uint8Array {
  return randomBytes(PSK_BYTES);
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "[::1]" ||
    normalized === "::1"
  );
}

export function normalizeRelayOrigin(rawOrigin: string): string {
  const trimmed = rawOrigin.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new ProtocolError("INVALID_URL", `Invalid relay origin: ${rawOrigin}`, { cause: err });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ProtocolError("INVALID_URL", `Relay origin must use https (or loopback http): ${rawOrigin}`);
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    throw new ProtocolError(
      "INVALID_URL",
      `Relay origin must use https:// (http:// is only allowed for localhost, 127.0.0.1, or [::1]): ${rawOrigin}`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new ProtocolError("INVALID_URL", "Relay origin must not contain credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new ProtocolError("INVALID_URL", "Relay origin must not contain query or fragment");
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new ProtocolError("INVALID_URL", "Relay origin must not contain a path");
  }
  return parsed.origin;
}

export function formatInviteUrl(origin: string, channelId: string, psk: Uint8Array): string {
  const cleanOrigin = normalizeRelayOrigin(origin);
  if (!isValidChannelId(channelId)) {
    throw new ProtocolError(
      "INVALID_CHANNEL_ID",
      "Channel ID must be a friendly slug (e.g. amber-lynx-4k9) or legacy 16-character ID",
    );
  }
  if (!isValidPskBytes(psk)) {
    throw new ProtocolError(
      "INVALID_PSK",
      `PSK must be ${PSK_BYTES} bytes (or legacy ${LEGACY_PSK_BYTES} bytes)`,
    );
  }
  const pskEncoded = toBase64Url(psk);
  return `${cleanOrigin}/${channelId}#${pskEncoded}`;
}

export function parseInviteUrl(rawUrl: string): ParsedInviteUrl {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new ProtocolError("INVALID_URL", "Invalid invite URL", { cause: err });
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ProtocolError("INVALID_URL", "Invite URL must use https (or loopback http)");
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    throw new ProtocolError(
      "INVALID_URL",
      "Invite URL must use https:// (http:// is only allowed for localhost, 127.0.0.1, or [::1])",
    );
  }
  if (parsed.username || parsed.password) {
    throw new ProtocolError("INVALID_URL", "Invite URL must not contain credentials");
  }
  if (parsed.search) {
    throw new ProtocolError("INVALID_URL", "Invite URL must not contain query parameters");
  }

  const pathname = parsed.pathname.replace(/^\/+/, "");
  if (!isValidChannelId(pathname)) {
    throw new ProtocolError(
      "INVALID_CHANNEL_ID",
      "Invite URL path must be a valid channel ID (e.g. amber-lynx-4k9 or legacy 16-char ID)",
    );
  }

  if (!parsed.hash || parsed.hash.length <= 1) {
    throw new ProtocolError("INVALID_PSK", "Invite URL is missing the #fragment secret key");
  }
  const pskEncoded = parsed.hash.slice(1);
  if (
    pskEncoded.length !== PSK_ENCODED_LENGTH &&
    pskEncoded.length !== LEGACY_PSK_ENCODED_LENGTH
  ) {
    throw new ProtocolError("INVALID_PSK", "Invite URL secret key has invalid length");
  }

  let psk: Uint8Array;
  try {
    psk = fromBase64Url(pskEncoded);
  } catch (err) {
    throw new ProtocolError("INVALID_PSK", "Invite URL secret key is not valid base64url", {
      cause: err,
    });
  }
  if (!isValidPskBytes(psk)) {
    throw new ProtocolError(
      "INVALID_PSK",
      `Invite URL secret key must decode to ${PSK_BYTES} or ${LEGACY_PSK_BYTES} bytes`,
    );
  }

  return {
    origin: parsed.origin,
    channelId: pathname,
    psk,
    pskEncoded,
    publicUrl: `${parsed.origin}/${pathname}`,
  };
}

export function stripFragment(rawUrl: string): string {
  const hashIndex = rawUrl.indexOf("#");
  return hashIndex === -1 ? rawUrl : rawUrl.slice(0, hashIndex);
}

export function deriveRelayEndpoints(origin: string, channelId: string): RelayEndpoints {
  const cleanOrigin = normalizeRelayOrigin(origin);
  if (!isValidChannelId(channelId)) {
    throw new ProtocolError("INVALID_CHANNEL_ID", "Invalid channel ID");
  }
  const wsOrigin = cleanOrigin.replace(/^http/, "ws");
  return {
    origin: cleanOrigin,
    publicUrl: `${cleanOrigin}/${channelId}`,
    apiChannelUrl: `${cleanOrigin}/api/channels/${channelId}`,
    wsUrl: `${wsOrigin}/ws/${channelId}`,
  };
}
