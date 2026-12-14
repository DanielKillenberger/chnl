import { fromBase64Url, randomBytes, toBase64Url } from "./encoding.js";
import { ProtocolError } from "./errors.js";

export const CHANNEL_ID_BYTES = 12;
export const CHANNEL_ID_LENGTH = 16;
export const PSK_BYTES = 32;
export const PSK_ENCODED_LENGTH = 43;

export const CHANNEL_ID_RE = /^[A-Za-z0-9_-]{16}$/;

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
  return CHANNEL_ID_RE.test(channelId);
}

export function generateChannelId(): string {
  return toBase64Url(randomBytes(CHANNEL_ID_BYTES));
}

export function generatePsk(): Uint8Array {
  return randomBytes(PSK_BYTES);
}

export function normalizeRelayOrigin(rawOrigin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch (err) {
    throw new ProtocolError("INVALID_URL", `Invalid relay origin: ${rawOrigin}`, { cause: err });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ProtocolError("INVALID_URL", `Relay origin must use http or https: ${rawOrigin}`);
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
    throw new ProtocolError("INVALID_CHANNEL_ID", "Channel ID must be 16 URL-safe characters");
  }
  if (psk.length !== PSK_BYTES) {
    throw new ProtocolError("INVALID_PSK", `PSK must be ${PSK_BYTES} bytes`);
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
    throw new ProtocolError("INVALID_URL", "Invite URL must use https or http");
  }
  if (parsed.username || parsed.password) {
    throw new ProtocolError("INVALID_URL", "Invite URL must not contain credentials");
  }
  if (parsed.search) {
    throw new ProtocolError("INVALID_URL", "Invite URL must not contain query parameters");
  }

  const pathname = parsed.pathname.replace(/^\/+/, "");
  if (!isValidChannelId(pathname)) {
    throw new ProtocolError("INVALID_CHANNEL_ID", "Invite URL path must be a 16-character channel ID");
  }

  if (!parsed.hash || parsed.hash.length <= 1) {
    throw new ProtocolError("INVALID_PSK", "Invite URL is missing the #fragment secret key");
  }
  const pskEncoded = parsed.hash.slice(1);
  if (pskEncoded.length !== PSK_ENCODED_LENGTH) {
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
  if (psk.length !== PSK_BYTES) {
    throw new ProtocolError("INVALID_PSK", `Invite URL secret key must decode to ${PSK_BYTES} bytes`);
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
