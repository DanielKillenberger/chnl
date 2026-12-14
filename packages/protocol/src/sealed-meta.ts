import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  concatBytes,
  fromBase64Url,
  randomBytes,
  toBase64Url,
  utf8Decode,
  utf8Encode,
  zeroBytes,
} from "./encoding.js";
import { ProtocolError } from "./errors.js";
import { isValidPskBytes, LEGACY_PSK_BYTES, PSK_BYTES } from "./url.js";

export const MAX_PURPOSE_BYTES = 512;
export const MAX_SEALED_META_CHARS = 4200;

const META_INFO = utf8Encode("ac-v1-meta");
const META_AAD = utf8Encode("ac-v1-meta");
const EMPTY_SALT = new Uint8Array(0);
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

function deriveMetaKey(psk: Uint8Array): Uint8Array {
  return hkdf(sha256, psk, EMPTY_SALT, META_INFO, 32);
}

export function sealMeta(psk: Uint8Array, purpose: string): string {
  if (!isValidPskBytes(psk)) {
    throw new ProtocolError(
      "INVALID_PSK",
      `PSK must be ${PSK_BYTES} bytes (or legacy ${LEGACY_PSK_BYTES} bytes)`,
    );
  }
  const trimmed = purpose.trim();
  if (!trimmed) {
    throw new ProtocolError("INVALID_META", "Channel purpose must not be empty");
  }
  const purposeBytes = utf8Encode(trimmed);
  if (purposeBytes.length > MAX_PURPOSE_BYTES) {
    throw new ProtocolError(
      "INVALID_META",
      `Channel purpose exceeds maximum length of ${MAX_PURPOSE_BYTES} UTF-8 bytes`,
    );
  }

  const key = deriveMetaKey(psk);
  try {
    const nonce = randomBytes(NONCE_BYTES);
    const plaintext = utf8Encode(JSON.stringify({ p: trimmed }));
    const ciphertext = gcm(key, nonce, META_AAD).encrypt(plaintext);
    const encoded = toBase64Url(concatBytes(nonce, ciphertext));
    if (encoded.length > MAX_SEALED_META_CHARS) {
      throw new ProtocolError("INVALID_META", "Sealed metadata exceeds maximum wire size");
    }
    return encoded;
  } finally {
    zeroBytes(key);
  }
}

export function unsealMeta(psk: Uint8Array, sealed: string): string {
  if (!isValidPskBytes(psk)) {
    throw new ProtocolError(
      "INVALID_PSK",
      `PSK must be ${PSK_BYTES} bytes (or legacy ${LEGACY_PSK_BYTES} bytes)`,
    );
  }
  if (!sealed || sealed.length > MAX_SEALED_META_CHARS) {
    throw new ProtocolError("INVALID_META", "Sealed metadata has invalid length");
  }

  let raw: Uint8Array;
  try {
    raw = fromBase64Url(sealed);
  } catch (err) {
    throw new ProtocolError("INVALID_META", "Sealed metadata is not valid base64url", {
      cause: err,
    });
  }

  if (raw.length < NONCE_BYTES + TAG_BYTES + 2) {
    throw new ProtocolError("INVALID_META", "Sealed metadata payload is truncated");
  }

  const nonce = raw.subarray(0, NONCE_BYTES);
  const ciphertext = raw.subarray(NONCE_BYTES);
  const key = deriveMetaKey(psk);
  try {
    const plaintext = gcm(key, nonce, META_AAD).decrypt(ciphertext);
    const parsed = JSON.parse(utf8Decode(plaintext)) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("p" in parsed) ||
      typeof (parsed as { p: unknown }).p !== "string"
    ) {
      throw new ProtocolError("INVALID_META", "Decrypted metadata has unexpected shape");
    }
    const purpose = (parsed as { p: string }).p.trim();
    if (!purpose || utf8Encode(purpose).length > MAX_PURPOSE_BYTES) {
      throw new ProtocolError("INVALID_META", "Decrypted purpose is invalid");
    }
    return purpose;
  } catch (err) {
    if (err instanceof ProtocolError) {
      throw err;
    }
    throw new ProtocolError("META_DECRYPT_FAILED", "Failed to decrypt channel metadata", {
      cause: err,
    });
  } finally {
    zeroBytes(key);
  }
}
