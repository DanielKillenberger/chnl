// Wire format and crypto for live secret links: protocol "chnl.dev/s v2"
// (.flow/specs/secret-links-pq-forward-secrecy.md). Each pickup runs a one-time ECDH P-256 +
// ML-KEM-768 exchange and mixes both shared secrets with the link's #key, so the used link alone
// decrypts nothing. Served to both /s pages as one content-hashed script (global `chnlSecret`).
//
//   READY  = 1  recipient -> sender   1 || nonce(12) || GCM(k_ready, pk_c(65) || pk_pq(1184))
//   SECRET = 2  sender -> recipient   2 || pk_s(65) || kem_ct(1088) || nonce(12) || GCM(k_seal, padded)
//   ACK    = 3  recipient -> sender   3 || nonce(12) || GCM(k_ack, empty)
//
//   k_ready        = HKDF(K, info = "chnl.dev/s v2 ready\n" + id)
//   th             = SHA-256("chnl.dev/s v2 transcript\n" + id + "\n" || pk_c || pk_pq || pk_s || kem_ct)
//   k_seal, k_ack  = HKDF(ss_c || ss_pq || K, info = "chnl.dev/s v2 seal\n" | "… ack\n" || th)

import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { MAX_SECRET_BYTES, utf8 } from "./secret-link.js";

export { keyFromFragment, MAX_SECRET_BYTES, SECRET_KEY_BYTES, toBase64Url, utf8 } from "./secret-link.js";

export const FRAME_READY = 1;
export const FRAME_SECRET = 2;
export const FRAME_ACK = 3;

const PROTOCOL = "chnl.dev/s v2";
const PAD = 1024;
const SEALED = 28; // nonce + 16-byte GCM tag
const EC_KEY = 65; // uncompressed P-256 point
const KEM_KEY = 1184;
const KEM_CT = 1088;
const PUBLIC_KEYS = EC_KEY + KEM_KEY;
const SECRET_HEAD = EC_KEY + KEM_CT;
const paddedLength = (secretBytes: number) => Math.ceil((2 + secretBytes) / PAD) * PAD;

export const ACK_FRAME_BYTES = 1 + SEALED;
export const READY_FRAME_BYTES = 1 + SEALED + PUBLIC_KEYS;
export const SECRET_FRAME_OVERHEAD = 1 + SECRET_HEAD + SEALED;
export const MAX_SECRET_FRAME_BYTES = SECRET_FRAME_OVERHEAD + paddedLength(MAX_SECRET_BYTES);

const AES = "AES-GCM";
const HKDF = "HKDF";
const EC = { name: "ECDH", namedCurve: "P-256" };
const NONE = new Uint8Array();

/** The recipient's one-time keys for one Reveal click. */
export interface Pickup {
  /** ECDH P-256 private key, non-extractable. */
  readonly ecdh: CryptoKey;
  /** ML-KEM-768 secret key; overwritten by openSecret. */
  readonly kem: Uint8Array;
  /** pk_c || pk_pq as sent in READY. */
  readonly publicKeys: Uint8Array;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A non-extractable AES-256-GCM key from HKDF-SHA256 with an empty salt. */
async function deriveKey(ikm: Uint8Array, info: Uint8Array): Promise<CryptoKey> {
  const subtle = crypto.subtle;
  return subtle.deriveKey(
    { name: HKDF, hash: "SHA-256", salt: NONE, info },
    await subtle.importKey("raw", ikm, HKDF, false, ["deriveKey"]),
    { name: AES, length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const readyKey = (key: Uint8Array, channelId: string) => deriveKey(key, utf8.encode(`${PROTOCOL} ready\n${channelId}`));

/** k_seal and k_ack for one pickup. Overwrites the input key material it assembles. */
async function pickupKeys(
  ssC: Uint8Array,
  ssPq: Uint8Array,
  key: Uint8Array,
  channelId: string,
  publicKeys: Uint8Array,
  head: Uint8Array,
): Promise<{ seal: CryptoKey; ack: CryptoKey }> {
  const transcript = new Uint8Array(
    await crypto.subtle.digest("SHA-256", concat(utf8.encode(`${PROTOCOL} transcript\n${channelId}\n`), publicKeys, head)),
  );
  const ikm = concat(ssC, ssPq, key);
  try {
    const info = (label: string) => concat(utf8.encode(`${PROTOCOL} ${label}\n`), transcript);
    return { seal: await deriveKey(ikm, info("seal")), ack: await deriveKey(ikm, info("ack")) };
  } finally {
    ikm.fill(0);
  }
}

async function newEcdh(): Promise<{ privateKey: CryptoKey; publicKey: Uint8Array }> {
  const pair = (await crypto.subtle.generateKey(EC, false, ["deriveBits"])) as CryptoKeyPair;
  return { privateKey: pair.privateKey, publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey) as ArrayBuffer) };
}

/** Throws unless `peer` is an uncompressed point on P-256. */
async function ecdh(privateKey: CryptoKey, peer: Uint8Array): Promise<Uint8Array> {
  if (peer.length !== EC_KEY || peer[0] !== 4) throw new Error("bad key");
  // WebCrypto names the peer key `public`; the Workers types this file is checked with call it `$public`.
  const params: object = { name: "ECDH", public: await crypto.subtle.importKey("raw", peer, EC, false, []) };
  return new Uint8Array(await crypto.subtle.deriveBits(params as SubtleCryptoDeriveKeyAlgorithm, privateKey, 256));
}

const aad = (channelId: string, type: number) => utf8.encode(`${PROTOCOL}\n${channelId}\n${type}`);

/** type || head || nonce || AES-256-GCM(key, nonce, plaintext). `head` is authenticated through the key it feeds. */
async function seal(key: CryptoKey, channelId: string, type: number, head: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: AES, iv: nonce, additionalData: aad(channelId, type) }, key, plaintext);
  return concat(new Uint8Array([type]), head, nonce, new Uint8Array(sealed));
}

async function open(key: CryptoKey, channelId: string, type: number, frame: Uint8Array, headBytes: number): Promise<Uint8Array> {
  const at = 1 + headBytes;
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: AES, iv: frame.subarray(at, at + 12), additionalData: aad(channelId, type) },
      key,
      frame.subarray(at + 12),
    ),
  );
}

const isFrame = (frame: Uint8Array, type: number, bytes: number) => frame[0] === type && frame.length === bytes;

/** Recipient, on the Reveal click: fresh one-time keys and the READY frame that carries their public halves. */
export async function createReady(key: Uint8Array, channelId: string): Promise<{ frame: Uint8Array; pickup: Pickup }> {
  const ec = await newEcdh();
  const kem = ml_kem768.keygen();
  const publicKeys = concat(ec.publicKey, kem.publicKey);
  try {
    return {
      frame: await seal(await readyKey(key, channelId), channelId, FRAME_READY, NONE, publicKeys),
      pickup: { ecdh: ec.privateKey, kem: kem.secretKey, publicKeys },
    };
  } catch (error) {
    kem.secretKey.fill(0);
    throw error;
  }
}

/**
 * Sender: throws, having produced nothing, unless `ready` proves the #key and carries two well-formed
 * public keys. Otherwise returns the SECRET frame and the key that will verify the ACK.
 */
export async function sealSecret(
  key: Uint8Array,
  channelId: string,
  ready: Uint8Array,
  padded: Uint8Array,
): Promise<{ frame: Uint8Array; ack: CryptoKey }> {
  if (!isFrame(ready, FRAME_READY, READY_FRAME_BYTES)) throw new Error("bad frame");
  const publicKeys = await open(await readyKey(key, channelId), channelId, FRAME_READY, ready, 0);
  const ec = await newEcdh();
  let ssC: Uint8Array | undefined;
  let ssPq: Uint8Array | undefined;
  try {
    ssC = await ecdh(ec.privateKey, publicKeys.subarray(0, EC_KEY));
    const kem = ml_kem768.encapsulate(publicKeys.subarray(EC_KEY));
    ssPq = kem.sharedSecret;
    const head = concat(ec.publicKey, kem.cipherText);
    const keys = await pickupKeys(ssC, ssPq, key, channelId, publicKeys, head);
    return { frame: await seal(keys.seal, channelId, FRAME_SECRET, head, padded), ack: keys.ack };
  } finally {
    ssC?.fill(0);
    ssPq?.fill(0);
  }
}

/**
 * Recipient: throws, revealing nothing, unless `frame` opens under the key this pickup derives.
 * Otherwise returns the secret and the ACK frame to send. The pickup's ML-KEM key is overwritten either way.
 */
export async function openSecret(
  key: Uint8Array,
  channelId: string,
  pickup: Pickup,
  frame: Uint8Array,
): Promise<{ text: string; ack: Uint8Array }> {
  let ssC: Uint8Array | undefined;
  let ssPq: Uint8Array | undefined;
  let padded: Uint8Array | undefined;
  try {
    const body = frame.length - SECRET_FRAME_OVERHEAD;
    if (frame[0] !== FRAME_SECRET || body < PAD || body % PAD || frame.length > MAX_SECRET_FRAME_BYTES) throw new Error("bad frame");
    const head = frame.subarray(1, 1 + SECRET_HEAD);
    ssC = await ecdh(pickup.ecdh, head.subarray(0, EC_KEY));
    ssPq = ml_kem768.decapsulate(head.subarray(EC_KEY), pickup.kem);
    const keys = await pickupKeys(ssC, ssPq, key, channelId, pickup.publicKeys, head);
    padded = await open(keys.seal, channelId, FRAME_SECRET, frame, SECRET_HEAD);
    const text = decodeSecret(unpadSecret(padded));
    return { text, ack: await seal(keys.ack, channelId, FRAME_ACK, NONE, NONE) };
  } finally {
    ssC?.fill(0);
    ssPq?.fill(0);
    padded?.fill(0);
    pickup.kem.fill(0);
  }
}

/** Sender: throws unless `frame` is the ACK of this pickup. */
export async function openAck(ack: CryptoKey, channelId: string, frame: Uint8Array): Promise<void> {
  if (!isFrame(frame, FRAME_ACK, ACK_FRAME_BYTES)) throw new Error("bad frame");
  await open(ack, channelId, FRAME_ACK, frame, 0);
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
