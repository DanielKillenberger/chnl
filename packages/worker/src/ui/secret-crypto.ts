// Wire format and crypto for live secret links: protocol "chnl.dev/s v1"
// (.flow/specs/live-secret-exchange.md). WebCrypto only; bundled inline into both /s pages.
//
//   frame  = type(1) || nonce(12) || AES-256-GCM(key, nonce, plaintext, aad)
//   READY  = 1  recipient -> sender, key `open`, empty plaintext (proves the #key)
//   SECRET = 2  sender -> recipient, key `seal`, padded secret
//   ACK    = 3  recipient -> sender, key `open`, empty plaintext

export const FRAME_READY = 1;
export const FRAME_SECRET = 2;
export const FRAME_ACK = 3;
export const SECRET_KEY_BYTES = 32;
export const MAX_SECRET_BYTES = 32 * 1024;

const PROTOCOL = "chnl.dev/s v1";
const PAD = 1024;
const OVERHEAD = 29; // type + nonce + 16-byte GCM tag
const paddedLength = (secretBytes: number) => Math.ceil((2 + secretBytes) / PAD) * PAD;
export const MAX_SECRET_FRAME_BYTES = OVERHEAD + paddedLength(MAX_SECRET_BYTES);

export const utf8 = new TextEncoder();
const AES = "AES-GCM";
const HKDF = "HKDF";

export interface SecretKeys {
  /** recipient -> sender (READY, ACK) */
  readonly open: CryptoKey;
  /** sender -> recipient (SECRET) */
  readonly seal: CryptoKey;
}

export function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** The 32 key bytes of a link fragment, or null unless it is exactly 43 canonical base64url characters. */
export function keyFromFragment(fragment: string): Uint8Array | null {
  if (!/^[\w-]{43}$/.test(fragment)) return null;
  const bytes = Uint8Array.from(atob(fragment.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  return toBase64Url(bytes) === fragment ? bytes : null;
}

/** One non-extractable AES-256-GCM key per direction, bound to the protocol version and channel ID. */
export async function deriveSecretKeys(key: Uint8Array, channelId: string): Promise<SecretKeys> {
  const subtle = crypto.subtle;
  const ikm = await subtle.importKey("raw", key, HKDF, false, ["deriveKey"]);
  const derive = (direction: string) =>
    subtle.deriveKey(
      { name: HKDF, hash: "SHA-256", salt: new Uint8Array(), info: utf8.encode(`${PROTOCOL} ${direction}\n${channelId}`) },
      ikm,
      { name: AES, length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  return { open: await derive("open"), seal: await derive("seal") };
}

const aad = (channelId: string, type: number) => utf8.encode(`${PROTOCOL}\n${channelId}\n${type}`);

export async function sealFrame(
  key: CryptoKey,
  channelId: string,
  type: number,
  plaintext: Uint8Array = new Uint8Array(),
): Promise<Uint8Array> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: AES, iv: nonce, additionalData: aad(channelId, type) }, key, plaintext);
  const frame = new Uint8Array(13 + sealed.byteLength);
  frame[0] = type;
  frame.set(nonce, 1);
  frame.set(new Uint8Array(sealed), 13);
  return frame;
}

/** Throws unless `frame` is an authentic frame of exactly this type, for this channel, under this key. */
export async function openFrame(key: CryptoKey, channelId: string, type: number, frame: Uint8Array): Promise<Uint8Array> {
  if (
    frame[0] !== type ||
    frame.length < OVERHEAD ||
    frame.length > MAX_SECRET_FRAME_BYTES ||
    (type !== FRAME_SECRET && frame.length !== OVERHEAD)
  ) {
    throw new Error("bad frame");
  }
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: AES, iv: frame.subarray(1, 13), additionalData: aad(channelId, type) },
      key,
      frame.subarray(13),
    ),
  );
}

/** u16be(length) || secret || zeros up to a multiple of 1 KiB, so the relay sees a size bucket only. */
export function padSecret(secret: Uint8Array): Uint8Array {
  const n = secret.length;
  if (n < 1 || n > MAX_SECRET_BYTES) throw new Error("bad size");
  const padded = new Uint8Array(paddedLength(n));
  padded[0] = n >> 8;
  padded[1] = n & 255;
  padded.set(secret, 2);
  return padded;
}

/** Throws unless `padded` is exactly what padSecret produces for its declared length. */
export function unpadSecret(padded: Uint8Array): Uint8Array {
  const n = (padded[0]! << 8) | padded[1]!;
  if (padded.length < PAD || n < 1 || n > MAX_SECRET_BYTES || padded.length !== paddedLength(n) || padded.subarray(2 + n).some(Boolean)) {
    throw new Error("bad padding");
  }
  return padded.subarray(2, 2 + n);
}

/** Strict UTF-8: a secret that is not valid text is refused, never shown with replacement characters. */
export function decodeSecret(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}
