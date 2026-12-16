// An independent implementation of the "chnl.dev/s v2" key schedule and frames, written from
// .flow/specs/secret-links-pq-forward-secrecy.md with node:crypto and @noble/post-quantum. It
// shares no code with src/ui/secret-crypto.ts, so an exchange between the two proves the page
// module derives exactly the keys the spec defines, and a recorder's attack can be replayed
// with or without each one-time secret.

import { createCipheriv, createDecipheriv, createECDH, createHash, hkdfSync, randomBytes } from "node:crypto";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

const V2 = "chnl.dev/s v2";
export const EC_KEY = 65;
export const KEM_KEY = 1184;
export const KEM_CT = 1088;
export const READY_BYTES = 1 + 12 + EC_KEY + KEM_KEY + 16;
export const SECRET_HEAD = EC_KEY + KEM_CT;
export const SECRET_OVERHEAD = 1 + SECRET_HEAD + 12 + 16;
export const ACK_BYTES = 29;

export type Bytes = Uint8Array;
const cat = (...parts: Array<Bytes | string>) => Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "utf8") : p)));

/** HKDF-SHA256 with an empty salt, 32 bytes out. */
export const hkdf = (ikm: Bytes, info: Bytes | string): Buffer =>
  Buffer.from(hkdfSync("sha256", ikm, Buffer.alloc(0), typeof info === "string" ? Buffer.from(info, "utf8") : info, 32));

const aad = (protocol: string, id: string, type: number) => Buffer.from(`${protocol}\n${id}\n${type}`, "utf8");

/** type || head || nonce || AES-256-GCM ciphertext || tag. `protocol` lets a test build a frame as the v1 pages did. */
export function sealFrame(key: Bytes, id: string, type: number, head: Bytes, plaintext: Bytes, protocol = V2): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad(protocol, id, type));
  return cat(new Uint8Array([type]), head, nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag());
}

/** Throws unless the frame's tag verifies under `key`. `protocol` lets an attacker try the v1 associated data too. */
export function openFrame(key: Bytes, id: string, type: number, frame: Bytes, headBytes: number, protocol = V2): Buffer {
  const at = 1 + headBytes;
  if (frame[0] !== type || frame.length < at + 28) throw new Error("bad frame");
  const decipher = createDecipheriv("aes-256-gcm", key, frame.subarray(at, at + 12));
  decipher.setAAD(aad(protocol, id, type));
  decipher.setAuthTag(frame.subarray(frame.length - 16));
  return Buffer.concat([decipher.update(frame.subarray(at + 12, frame.length - 16)), decipher.final()]);
}

export const readyKey = (K: Bytes, id: string) => hkdf(K, `${V2} ready\n${id}`);

export const transcript = (id: string, pkC: Bytes, pkPq: Bytes, pkS: Bytes, kemCt: Bytes) =>
  createHash("sha256").update(cat(`${V2} transcript\n${id}\n`, pkC, pkPq, pkS, kemCt)).digest();

/** k_seal and k_ack = HKDF(ss_c || ss_pq || K, info = label || th). */
export function pickupKeys(ssC: Bytes, ssPq: Bytes, K: Bytes, th: Bytes): { seal: Buffer; ack: Buffer } {
  const ikm = cat(ssC, ssPq, K);
  return { seal: hkdf(ikm, cat(`${V2} seal\n`, th)), ack: hkdf(ikm, cat(`${V2} ack\n`, th)) };
}

/** u16be(length) || secret || zeros to a multiple of 1024. */
export function pad(secret: Bytes): Buffer {
  const padded = Buffer.alloc(Math.ceil((2 + secret.length) / 1024) * 1024);
  padded.writeUInt16BE(secret.length, 0);
  padded.set(secret, 2);
  return padded;
}

export function unpad(padded: Bytes): Buffer {
  const n = Buffer.from(padded).readUInt16BE(0);
  return Buffer.from(padded.subarray(2, 2 + n));
}

export interface Exchange {
  readonly pkC: Bytes;
  readonly pkPq: Bytes;
  readonly pkS: Bytes;
  readonly kemCt: Bytes;
  readonly ssC: Bytes;
  readonly ssPq: Bytes;
  readonly th: Bytes;
  readonly seal: Bytes;
  readonly ack: Bytes;
}

/** Splits a SECRET frame into its public head: pk_s and kem_ct. */
export const secretHead = (frame: Bytes) => ({ pkS: frame.subarray(1, 1 + EC_KEY), kemCt: frame.subarray(1 + EC_KEY, 1 + SECRET_HEAD) });

/** A recipient written from the spec: makes READY, then derives the keys for a SECRET frame it is handed. */
export function referenceRecipient(K: Bytes, id: string, overrides: { pkC?: Bytes; pkPq?: Bytes } = {}) {
  const ec = createECDH("prime256v1");
  const kem = ml_kem768.keygen();
  const own = ec.generateKeys();
  const pkC = overrides.pkC ?? own;
  const pkPq = overrides.pkPq ?? kem.publicKey;
  return {
    pkC,
    pkPq,
    ready: sealFrame(readyKey(K, id), id, 1, new Uint8Array(), cat(pkC, pkPq)),
    /** The one-time secrets and keys this recipient derives for `frame`. */
    derive(frame: Bytes): Exchange {
      const { pkS, kemCt } = secretHead(frame);
      const ssC = ec.computeSecret(pkS);
      const ssPq = ml_kem768.decapsulate(kemCt, kem.secretKey);
      const th = transcript(id, pkC, pkPq, pkS, kemCt);
      return { pkC, pkPq, pkS, kemCt, ssC, ssPq, th, ...pickupKeys(ssC, ssPq, K, th) };
    },
  };
}

/** A sender written from the spec: opens READY and seals `secret`. Returns the frame and everything it derived. */
export function referenceSender(K: Bytes, id: string, ready: Bytes, secret: Bytes): { frame: Buffer; exchange: Exchange } {
  const publicKeys = openFrame(readyKey(K, id), id, 1, ready, 0);
  const pkC = publicKeys.subarray(0, EC_KEY);
  const pkPq = publicKeys.subarray(EC_KEY);
  const ec = createECDH("prime256v1");
  const pkS = ec.generateKeys();
  const ssC = ec.computeSecret(pkC);
  const { cipherText: kemCt, sharedSecret: ssPq } = ml_kem768.encapsulate(pkPq);
  const th = transcript(id, pkC, pkPq, pkS, kemCt);
  const keys = pickupKeys(ssC, ssPq, K, th);
  return {
    frame: sealFrame(keys.seal, id, 2, cat(pkS, kemCt), pad(secret)),
    exchange: { pkC, pkPq, pkS, kemCt, ssC, ssPq, th, ...keys },
  };
}

/** Opens a SECRET frame with a candidate k_seal. Throws unless the key is the right one. */
export const openSecretWith = (seal: Bytes, id: string, frame: Bytes) => unpad(openFrame(seal, id, 2, frame, SECRET_HEAD));

/**
 * Everything a recorder can try once it holds all three frames, the link's key and the ID, but none
 * of the one-time secrets. Returns what it read from READY and the label of every attempt that
 * opened SECRET (none, if forward secrecy holds).
 */
export function recorderAttack(K: Bytes, id: string, frames: { ready: Bytes; secret: Bytes; ack: Bytes }) {
  const publicKeys = openFrame(readyKey(K, id), id, 1, frames.ready, 0);
  const pkC = publicKeys.subarray(0, EC_KEY);
  const pkPq = publicKeys.subarray(EC_KEY);
  const { pkS, kemCt } = secretHead(frames.secret);
  const th = transcript(id, pkC, pkPq, pkS, kemCt);
  const zero = new Uint8Array(32);

  const candidates: Array<[string, Bytes]> = [
    ["the link key itself", K],
    ["k_ready", readyKey(K, id)],
    ["v1 k_seal", hkdf(K, `chnl.dev/s v1 seal\n${id}`)],
    ["v1 k_open", hkdf(K, `chnl.dev/s v1 open\n${id}`)],
    ["v2 labels on the link key alone", hkdf(K, cat(`${V2} seal\n`, th))],
    ["v2 with all-zero shared secrets", pickupKeys(zero, zero, K, th).seal],
    ["v2 with the public keys as shared secrets", pickupKeys(pkS.subarray(1, 33), kemCt.subarray(0, 32), K, th).seal],
    // A fresh ML-KEM key pair of the attacker's own decapsulates the recorded ciphertext to garbage.
    ["v2 with a foreign ML-KEM decapsulation", pickupKeys(zero, ml_kem768.decapsulate(kemCt, ml_kem768.keygen().secretKey), K, th).seal],
  ];
  const opened: string[] = [];
  for (const [label, key] of candidates) {
    // Try each candidate on the v2 layout, and on the v1 layout (nonce right after the type byte) with either label.
    for (const [headBytes, protocol] of [[SECRET_HEAD, V2], [0, V2], [0, "chnl.dev/s v1"], [SECRET_HEAD, "chnl.dev/s v1"]] as const) {
      try {
        openFrame(key, id, 2, frames.secret, headBytes, protocol);
        opened.push(`${label} (${protocol}, head ${headBytes})`);
      } catch {
        // Expected: the tag does not verify.
      }
    }
    try {
      openFrame(key, id, 3, frames.ack, 0);
      opened.push(`${label} on ACK`);
    } catch {
      // Expected.
    }
  }
  return { pkC, pkPq, pkS, kemCt, th, opened };
}
