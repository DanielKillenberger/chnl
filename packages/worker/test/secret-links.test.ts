// Live secret links: the "chnl.dev/s v2" frame crypto with post-quantum forward secrecy
// (.flow/specs/secret-links-pq-forward-secrecy.md), the Worker routes and crypto asset
// (.flow/specs/live-secret-exchange.md), and the unchanged 1:1 relay carrying a scripted handoff.

import { createECDH, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { unstable_startWorker } from "wrangler";
import WebSocket from "ws";
import {
  ACK_FRAME_BYTES,
  createReady,
  decodeSecret,
  FRAME_ACK,
  FRAME_READY,
  FRAME_SECRET,
  keyFromFragment,
  MAX_SECRET_BYTES,
  MAX_SECRET_FRAME_BYTES,
  openAck,
  openSecret,
  padSecret,
  type Pickup,
  READY_FRAME_BYTES,
  sealSecret,
  SECRET_FRAME_OVERHEAD,
  toBase64Url,
  unpadSecret,
  utf8,
} from "../src/ui/secret-crypto.js";
import { secretCsp } from "../src/ui/pages.js";
import { SEO_PAGE_PATHS } from "../src/ui/seo-pages.js";
import * as ref from "./secret-reference.js";

const ID = "IBrFaKXiZR4wMzPD";
const OTHER_ID = "AAAAAAAAAAAAAAAA";
const SECRET = "DATABASE_URL=postgres://app:pässwörd-🔑@db.internal/prod\nAPI_KEY=abc";
const newKey = () => new Uint8Array(randomBytes(32));
/** openSecret overwrites the pickup's ML-KEM key, so a test that tries several frames hands it a copy each time. */
const fresh = (pickup: Pickup): Pickup => ({ ...pickup, kem: pickup.kem.slice() });
const V1 = "chnl.dev/s v1";
/** A frame exactly as the v1 pages sent it from recipient to sender: READY and ACK, both empty, under k_open with v1 associated data. */
const v1Frame = (key: Uint8Array, type: number) =>
  ref.sealFrame(ref.hkdf(key, `${V1} open\n${ID}`), ID, type, new Uint8Array(), new Uint8Array(), V1);
const flip = (frame: Uint8Array, index: number) => {
  const copy = frame.slice();
  copy[index]! ^= 1;
  return copy;
};

describe("live secret links: chnl.dev/s v2 frames", () => {
  it("round-trips READY, SECRET and ACK between the two sides, with the spec's frame sizes and 1 KiB buckets", async () => {
    const key = newKey();
    const ready = await createReady(key, ID);
    expect(ready.frame).toHaveLength(1278);
    expect(READY_FRAME_BYTES).toBe(1278);
    expect(ready.frame[0]).toBe(FRAME_READY);

    const sealed = await sealSecret(key, ID, ready.frame, padSecret(utf8.encode(SECRET)));
    expect(sealed.frame).toHaveLength(1182 + 1024);
    expect(SECRET_FRAME_OVERHEAD).toBe(1182);
    expect(sealed.frame[0]).toBe(FRAME_SECRET);

    const opened = await openSecret(key, ID, ready.pickup, sealed.frame);
    expect(opened.text).toBe(SECRET);
    expect(opened.ack).toHaveLength(29);
    expect(ACK_FRAME_BYTES).toBe(29);
    expect(opened.ack[0]).toBe(FRAME_ACK);
    await expect(openAck(sealed.ack, ID, opened.ack)).resolves.toBeUndefined();

    // The relay sees the secret's length plus two bytes, rounded up to 1 KiB.
    expect(padSecret(new Uint8Array(1)).length).toBe(1024);
    expect(padSecret(new Uint8Array(1022)).length).toBe(1024);
    expect(padSecret(new Uint8Array(1023)).length).toBe(2048);
    expect(MAX_SECRET_FRAME_BYTES).toBe(34_974);
    const big = await createReady(key, ID);
    const largest = await sealSecret(key, ID, big.frame, padSecret(new Uint8Array(MAX_SECRET_BYTES).fill(65)));
    expect(largest.frame).toHaveLength(MAX_SECRET_FRAME_BYTES);
    expect((await openSecret(key, ID, big.pickup, largest.frame)).text).toHaveLength(MAX_SECRET_BYTES);
  });

  it("uses fresh one-time keys for every READY and every SECRET", async () => {
    const key = newKey();
    const [a, b] = [await createReady(key, ID), await createReady(key, ID)];
    expect(Buffer.from(a.pickup.publicKeys).equals(Buffer.from(b.pickup.publicKeys))).toBe(false);
    expect(Buffer.from(a.pickup.kem).equals(Buffer.from(b.pickup.kem))).toBe(false);
    // The private half of the ECDH pair never reaches page script.
    expect(a.pickup.ecdh.extractable).toBe(false);
    expect(a.pickup.ecdh.type).toBe("private");

    const padded = padSecret(utf8.encode(SECRET));
    const [s1, s2] = [await sealSecret(key, ID, a.frame, padded), await sealSecret(key, ID, a.frame, padded)];
    const [h1, h2] = [ref.secretHead(s1.frame), ref.secretHead(s2.frame)];
    expect(Buffer.from(h1.pkS).equals(Buffer.from(h2.pkS))).toBe(false);
    expect(Buffer.from(h1.kemCt).equals(Buffer.from(h2.kemCt))).toBe(false);
    expect(s1.ack.extractable).toBe(false);
  });

  it("overwrites the new ML-KEM secret key when READY cannot be sealed", async () => {
    // The key never leaves createReady on this path, so the test watches for the overwrite itself.
    const fill = vi.spyOn(Uint8Array.prototype, "fill");
    const encrypt = vi.spyOn(crypto.subtle, "encrypt").mockRejectedValueOnce(new Error("refused"));
    try {
      await expect(createReady(newKey(), ID)).rejects.toThrow("refused");
      const wiped = fill.mock.contexts.filter((bytes) => bytes.length === 2400);
      expect(wiped).toHaveLength(1);
      expect(wiped[0]!.every((b) => b === 0)).toBe(true);
    } finally {
      fill.mockRestore();
      encrypt.mockRestore();
    }
    // Control: 2,400 bytes is the ML-KEM-768 secret key, and a READY that succeeds keeps it for the pickup.
    const kept = (await createReady(newKey(), ID)).pickup.kem;
    expect(kept).toHaveLength(2400);
    expect(kept.some(Boolean)).toBe(true);
  });

  it("derives exactly the spec's keys: a sender and a recipient written independently interoperate with the page module, through the ACK", async () => {
    const key = newKey();

    // Reference recipient, module sender.
    const recipient = ref.referenceRecipient(key, ID);
    expect(recipient.ready).toHaveLength(ref.READY_BYTES);
    const sealed = await sealSecret(key, ID, recipient.ready, padSecret(utf8.encode(SECRET)));
    const derived = recipient.derive(sealed.frame);
    expect(ref.openSecretWith(derived.seal, ID, sealed.frame).toString("utf8")).toBe(SECRET);
    await expect(openAck(sealed.ack, ID, ref.sealFrame(derived.ack, ID, FRAME_ACK, new Uint8Array(), new Uint8Array()))).resolves.toBeUndefined();
    // k_seal and k_ack are different keys: an ACK sealed under k_seal is refused.
    await expect(openAck(sealed.ack, ID, ref.sealFrame(derived.seal, ID, FRAME_ACK, new Uint8Array(), new Uint8Array()))).rejects.toThrow();

    // Module recipient, reference sender.
    const ready = await createReady(key, ID);
    const sent = ref.referenceSender(key, ID, ready.frame, Buffer.from(SECRET, "utf8"));
    const opened = await openSecret(key, ID, ready.pickup, sent.frame);
    expect(opened.text).toBe(SECRET);
    expect(ref.openFrame(sent.exchange.ack, ID, FRAME_ACK, opened.ack, 0)).toHaveLength(0);
    expect(() => ref.openFrame(sent.exchange.seal, ID, FRAME_ACK, opened.ack, 0)).toThrow();
  });

  it("forward secrecy: all three recorded frames plus the link's key and ID do not open SECRET without the one-time secrets (exploit regression)", async () => {
    const key = newKey();
    // The reference recipient stands in for the recipient's browser, so the test knows the one-time
    // secrets the browser would have discarded. The page module is the sender.
    const recipient = ref.referenceRecipient(key, ID);
    const sealed = await sealSecret(key, ID, recipient.ready, padSecret(utf8.encode(SECRET)));
    const real = recipient.derive(sealed.frame);
    const ack = ref.sealFrame(real.ack, ID, FRAME_ACK, new Uint8Array(), new Uint8Array());
    const frames = { ready: recipient.ready, secret: sealed.frame, ack };

    // The recorder holds the link, so it reads READY and every public value on the wire...
    const seen = ref.recorderAttack(key, ID, frames);
    expect(Buffer.from(seen.pkC).equals(Buffer.from(recipient.pkC))).toBe(true);
    expect(Buffer.from(seen.pkPq).equals(Buffer.from(recipient.pkPq))).toBe(true);
    expect(seen.th.equals(Buffer.from(real.th))).toBe(true);
    // ...and nothing it can derive from them opens SECRET or forges an ACK.
    expect(seen.opened).toEqual([]);

    const zero = new Uint8Array(32);
    const withSecrets = (ssC: Uint8Array, ssPq: Uint8Array, k: Uint8Array = key, th: Uint8Array = seen.th) =>
      ref.openSecretWith(ref.pickupKeys(ssC, ssPq, k, th).seal, ID, sealed.frame).toString("utf8");
    // A quantum computer breaks ECDH P-256 and hands over ss_c. The ML-KEM-768 secret still stands.
    expect(() => withSecrets(real.ssC, zero)).toThrow();
    expect(() => withSecrets(real.ssC, new Uint8Array(randomBytes(32)))).toThrow();
    // The reverse: ML-KEM broken, ECDH standing.
    expect(() => withSecrets(zero, real.ssPq)).toThrow();
    // Every input is needed: neither secret, no link key, no transcript, or the two secrets swapped.
    expect(() => withSecrets(zero, zero)).toThrow();
    expect(() => withSecrets(real.ssC, real.ssPq, zero)).toThrow();
    expect(() => withSecrets(real.ssC, real.ssPq, newKey())).toThrow();
    expect(() => withSecrets(real.ssC, real.ssPq, key, zero)).toThrow();
    expect(() => withSecrets(real.ssPq, real.ssC)).toThrow();
    // Control: the same derivation with both one-time secrets opens it, so the failures above are
    // the missing secrets and not a mistake in the attacker's key schedule.
    expect(withSecrets(real.ssC, real.ssPq)).toBe(SECRET);

    // Each handoff has its own keys: the secrets of one do not open another under the same link key and ID.
    const again = ref.referenceRecipient(key, ID);
    const second = await sealSecret(key, ID, again.ready, padSecret(utf8.encode(SECRET)));
    const other = again.derive(second.frame);
    expect(Buffer.from(other.seal).equals(Buffer.from(real.seal))).toBe(false);
    expect(() => ref.openSecretWith(real.seal, ID, second.frame)).toThrow();
    expect(() => ref.openSecretWith(ref.pickupKeys(real.ssC, real.ssPq, key, other.th).seal, ID, second.frame)).toThrow();
  });

  it("sends nothing for a READY that is tampered with, truncated, from another link, or not v2 (exploit regression)", async () => {
    const key = newKey();
    const padded = padSecret(utf8.encode("hunter2"));
    const { frame } = await createReady(key, ID);
    await expect(sealSecret(key, ID, frame, padded)).resolves.toHaveProperty("frame");

    // Every region: type, nonce, the encrypted P-256 key, the encrypted ML-KEM key, the tag.
    for (const index of [0, 1, 12, 13, 13 + 64, 13 + 65, 700, frame.length - 17, frame.length - 16, frame.length - 1]) {
      await expect(sealSecret(key, ID, flip(frame, index), padded), `byte ${index}`).rejects.toThrow();
    }
    for (const [name, bad] of Object.entries({
      empty: new Uint8Array(),
      "type byte only": new Uint8Array([FRAME_READY]),
      truncated: frame.subarray(0, frame.length - 1),
      extended: Buffer.concat([frame, new Uint8Array(1)]),
      "a READY from a v1 page (29 bytes, empty, v1 key and associated data)": v1Frame(key, FRAME_READY),
      "a v1 key under v2 associated data": ref.sealFrame(ref.hkdf(key, `${V1} open\n${ID}`), ID, FRAME_READY, new Uint8Array(), new Uint8Array(1249)),
      "authentic but one byte short": ref.sealFrame(ref.readyKey(key, ID), ID, FRAME_READY, new Uint8Array(), new Uint8Array(1248)),
      "authentic but one byte long": ref.sealFrame(ref.readyKey(key, ID), ID, FRAME_READY, new Uint8Array(), new Uint8Array(1250)),
    })) {
      await expect(sealSecret(key, ID, bad, padded), name).rejects.toThrow();
    }
    // A wrong link key, and the right key on another link.
    await expect(sealSecret(newKey(), ID, frame, padded)).rejects.toThrow();
    await expect(sealSecret(key, OTHER_ID, frame, padded)).rejects.toThrow();
    // A SECRET in READY's place, as it is and with its type byte rewritten to READY.
    const done = await sealSecret(key, ID, frame, padded);
    await expect(sealSecret(key, ID, done.frame, padded)).rejects.toThrow();
    const relabelled = done.frame.slice();
    relabelled[0] = FRAME_READY;
    await expect(sealSecret(key, ID, relabelled, padded)).rejects.toThrow();
    await expect(sealSecret(key, ID, relabelled.subarray(0, READY_FRAME_BYTES), padded)).rejects.toThrow();
  });

  it("sends nothing when an authentic READY carries a malformed public key", async () => {
    const key = newKey();
    const padded = padSecret(utf8.encode("hunter2"));
    const good = createECDH("prime256v1").generateKeys();
    const offCurve = Buffer.from(good);
    offCurve[64]! ^= 1;
    const compressed = Buffer.alloc(65);
    createECDH("prime256v1").generateKeys(undefined, "compressed").copy(compressed);
    const hybrid = Buffer.from(createECDH("prime256v1").generateKeys(undefined, "hybrid"));
    expect([6, 7]).toContain(hybrid[0]);
    const badEc: Record<string, Uint8Array> = {
      "off the curve": offCurve,
      "compressed point, padded": compressed,
      "hybrid encoding": hybrid,
      "all zero": new Uint8Array(65),
      "0x04 then zeros": Uint8Array.from({ length: 65 }, (_, i) => (i ? 0 : 4)),
    };
    for (const [name, pkC] of Object.entries(badEc)) {
      const { ready } = ref.referenceRecipient(key, ID, { pkC });
      await expect(sealSecret(key, ID, ready, padded), name).rejects.toThrow();
    }
    // An ML-KEM-768 key with a coefficient out of range fails the FIPS 203 encapsulation key check.
    const { ready } = ref.referenceRecipient(key, ID, { pkPq: new Uint8Array(1184).fill(255) });
    await expect(sealSecret(key, ID, ready, padded)).rejects.toThrow();
    // Control: the same reference recipient with its own keys is accepted.
    await expect(sealSecret(key, ID, ref.referenceRecipient(key, ID).ready, padded)).resolves.toHaveProperty("frame");
  });

  it("reveals nothing for a SECRET whose public key, KEM ciphertext, nonce, ciphertext or tag was changed (exploit regression)", async () => {
    const key = newKey();
    const { frame: ready, pickup } = await createReady(key, ID);
    const { frame } = await sealSecret(key, ID, ready, padSecret(utf8.encode(SECRET)));

    // Every region: type, pk_s, kem_ct, nonce, ciphertext, tag.
    for (const index of [0, 1, 33, 65, 66, 600, 1153, 1154, 1165, 1166, 1700, frame.length - 16, frame.length - 1]) {
      await expect(openSecret(key, ID, fresh(pickup), flip(frame, index)), `byte ${index}`).rejects.toThrow();
    }

    // A relay swaps in its own valid P-256 key, or a valid ciphertext it encapsulated to the real pk_pq.
    const swapped = frame.slice();
    swapped.set(createECDH("prime256v1").generateKeys(), 1);
    await expect(openSecret(key, ID, fresh(pickup), swapped)).rejects.toThrow();
    const reEncapsulated = frame.slice();
    reEncapsulated.set(ml_kem768.encapsulate(pickup.publicKeys.subarray(65)).cipherText, 66);
    await expect(openSecret(key, ID, fresh(pickup), reEncapsulated)).rejects.toThrow();

    // A SECRET from another handoff under the same link key and ID, and one for another link.
    const elsewhere = await createReady(key, ID);
    const replayed = await sealSecret(key, ID, elsewhere.frame, padSecret(utf8.encode("from another handoff")));
    await expect(openSecret(key, ID, fresh(pickup), replayed.frame)).rejects.toThrow();
    await expect(openSecret(key, OTHER_ID, fresh(pickup), frame)).rejects.toThrow();
    await expect(openSecret(newKey(), ID, fresh(pickup), frame)).rejects.toThrow();

    // Wrong sizes, before any key is derived.
    for (const [name, bad] of Object.entries({
      empty: new Uint8Array(),
      "head only": frame.subarray(0, 1182),
      "one byte short": frame.subarray(0, frame.length - 1),
      "one byte long": Buffer.concat([frame, new Uint8Array(1)]),
      oversized: new Uint8Array(MAX_SECRET_FRAME_BYTES + 1024).fill(FRAME_SECRET, 0, 1),
      "a READY frame": ready,
    })) {
      await expect(openSecret(key, ID, fresh(pickup), bad), name).rejects.toThrow("bad frame");
    }

    // Authentic under the right keys, but not what a sender page would pad: nothing is returned.
    for (const [name, plaintext] of Object.entries({
      "non-zero padding": (() => { const p = ref.pad(Buffer.from("x")); p[1023] = 1; return p; })(),
      "length past the buffer": (() => { const p = ref.pad(Buffer.from("x")); p[0] = 0x7f; return p; })(),
      "invalid UTF-8": ref.pad(Buffer.from([0xff, 0xfe, 0x41])),
    })) {
      const again = await createReady(key, ID);
      const publicKeys = ref.openFrame(ref.readyKey(key, ID), ID, FRAME_READY, again.frame, 0);
      const ec = createECDH("prime256v1");
      const pkS = ec.generateKeys();
      const kem = ml_kem768.encapsulate(publicKeys.subarray(65));
      const th = ref.transcript(ID, publicKeys.subarray(0, 65), publicKeys.subarray(65), pkS, kem.cipherText);
      const keys = ref.pickupKeys(ec.computeSecret(publicKeys.subarray(0, 65)), kem.sharedSecret, key, th);
      const crafted = ref.sealFrame(keys.seal, ID, FRAME_SECRET, Buffer.concat([pkS, kem.cipherText]), plaintext);
      await expect(openSecret(key, ID, again.pickup, crafted), name).rejects.toThrow();
    }

    // Control: the untouched frame still opens, and the one-time ML-KEM key is overwritten after use.
    expect((await openSecret(key, ID, pickup, frame)).text).toBe(SECRET);
    expect(pickup.kem.every((b) => b === 0)).toBe(true);
    const failed = await createReady(key, ID);
    await expect(openSecret(key, ID, failed.pickup, flip(frame, 5))).rejects.toThrow();
    expect(failed.pickup.kem.every((b) => b === 0)).toBe(true);
  });

  it("confirms delivery only for the ACK of this handoff", async () => {
    const key = newKey();
    const ready = await createReady(key, ID);
    const sealed = await sealSecret(key, ID, ready.frame, padSecret(utf8.encode(SECRET)));
    const { ack } = await openSecret(key, ID, ready.pickup, sealed.frame);

    for (const index of [0, 1, 12, 13, 28]) {
      await expect(openAck(sealed.ack, ID, flip(ack, index)), `byte ${index}`).rejects.toThrow();
    }
    await expect(openAck(sealed.ack, OTHER_ID, ack)).rejects.toThrow();
    await expect(openAck(sealed.ack, ID, ack.subarray(0, 28))).rejects.toThrow("bad frame");
    await expect(openAck(sealed.ack, ID, Buffer.concat([ack, new Uint8Array(1)]))).rejects.toThrow("bad frame");
    // READY and SECRET cannot stand in for an ACK, and neither can an ACK made from the link key alone.
    await expect(openAck(sealed.ack, ID, ready.frame)).rejects.toThrow();
    await expect(openAck(sealed.ack, ID, sealed.frame)).rejects.toThrow();
    for (const forged of [ref.readyKey(key, ID), ref.hkdf(key, `${V1} open\n${ID}`), key]) {
      await expect(openAck(sealed.ack, ID, ref.sealFrame(forged, ID, FRAME_ACK, new Uint8Array(), new Uint8Array()))).rejects.toThrow();
    }
    // The ACK a v1 page would send, v1 key and v1 associated data.
    await expect(openAck(sealed.ack, ID, v1Frame(key, FRAME_ACK))).rejects.toThrow();
    // The ACK of another handoff under the same link key and ID.
    const other = await createReady(key, ID);
    const otherSealed = await sealSecret(key, ID, other.frame, padSecret(utf8.encode(SECRET)));
    const otherAck = (await openSecret(key, ID, other.pickup, otherSealed.frame)).ack;
    await expect(openAck(sealed.ack, ID, otherAck)).rejects.toThrow();

    await expect(openAck(sealed.ack, ID, ack)).resolves.toBeUndefined();
  });

  it("rejects every padding that padSecret would not have produced, and non-text secrets", () => {
    expect(() => padSecret(new Uint8Array())).toThrow();
    expect(() => padSecret(new Uint8Array(MAX_SECRET_BYTES + 1))).toThrow();

    const good = padSecret(utf8.encode("hunter2"));
    expect(decodeSecret(unpadSecret(good))).toBe("hunter2");

    const mutate = (fn: (b: Uint8Array) => Uint8Array | void) => {
      const copy = good.slice();
      return fn(copy) ?? copy;
    };
    const cases: Record<string, Uint8Array> = {
      empty: new Uint8Array(),
      "one byte": new Uint8Array(1),
      "zero length": mutate((b) => void (b[1] = 0)),
      "length past the buffer": mutate((b) => void (b[0] = 0x7f)),
      "length above the limit": mutate((b) => void ((b[0] = 0x80), (b[1] = 1))),
      // 32,769 declared in the 33 KiB buffer that length would pad to: only the limit refuses it.
      "length above the limit in a buffer of the matching size": (() => {
        const big = new Uint8Array(33 * 1024);
        big[0] = 0x80;
        big[1] = 1;
        return big;
      })(),
      "non-zero padding": mutate((b) => void (b[b.length - 1] = 1)),
      "non-zero byte right after the secret": mutate((b) => void (b[2 + 7] = 1)),
      "not a multiple of 1 KiB": good.subarray(0, 1000),
      "an extra bucket": mutate((b) => {
        const wide = new Uint8Array(2048);
        wide.set(b);
        return wide;
      }),
    };
    for (const [name, bytes] of Object.entries(cases)) {
      expect(() => unpadSecret(bytes), name).toThrow();
    }
    expect(() => decodeSecret(new Uint8Array([0xff, 0xfe, 0x41]))).toThrow();
    expect(() => decodeSecret(new Uint8Array([0xed, 0xa0, 0x80]))).toThrow();
  });

  it("accepts only a 43-character canonical base64url key", () => {
    const key = newKey();
    const fragment = toBase64Url(key);
    expect(fragment).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(keyFromFragment(fragment)).toEqual(key);
    // 43 characters carry 258 bits; the last character's two spare bits must be zero.
    const nonCanonical = fragment.slice(0, 42) + "B";
    expect(keyFromFragment("A".repeat(42) + "B")).toBeNull();
    for (const bad of ["", fragment.slice(1), fragment + "A", fragment.slice(0, 42) + "=", fragment.slice(0, 42) + "+", " " + fragment.slice(1)]) {
      expect(keyFromFragment(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(nonCanonical === fragment || keyFromFragment(nonCanonical) === null).toBe(true);
  });
});

type StartedWorker = Awaited<ReturnType<typeof unstable_startWorker>>;

interface Peer {
  readonly ws: WebSocket;
  readonly frames: Uint8Array[];
  readonly closed: Promise<{ code: number; reason: string }>;
  next(): Promise<Uint8Array>;
}

function connect(url: string): Promise<Peer> {
  return new Promise((res, rej) => {
    const ws = new WebSocket(url);
    const frames: Uint8Array[] = [];
    const waiting: Array<(frame: Uint8Array) => void> = [];
    ws.on("message", (data: Buffer) => {
      const frame = new Uint8Array(data);
      const waiter = waiting.shift();
      if (waiter) waiter(frame);
      else frames.push(frame);
    });
    const closed = new Promise<{ code: number; reason: string }>((done) =>
      ws.once("close", (code, reason) => done({ code, reason: reason.toString() })),
    );
    ws.once("error", rej);
    ws.once("open", () =>
      res({
        ws,
        frames,
        closed,
        next: () => {
          const queued = frames.shift();
          return queued ? Promise.resolve(queued) : new Promise((r) => waiting.push(r));
        },
      }),
    );
  });
}

describe("live secret links: Worker routes and the unchanged relay", () => {
  let worker: StartedWorker;
  let origin: string;
  let wsOrigin: string;

  beforeAll(async () => {
    worker = await unstable_startWorker({
      config: resolve(import.meta.dirname, "../wrangler.jsonc"),
      // No on-disk state: three test files start a Worker at once, and a fresh checkout cannot share one SQLite file.
      dev: { server: { hostname: "127.0.0.1", port: 0 }, inspector: false, logLevel: "error", persist: false },
    });
    origin = (await worker.url).origin;
    wsOrigin = origin.replace(/^http/, "ws");
  }, 30_000);

  afterAll(async () => {
    await worker?.dispose();
  });

  async function createChannel(): Promise<string> {
    const res = await fetch(`${origin}/api/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"ttl_seconds":3600}',
    });
    expect(res.status).toBe(201);
    const { channel_id: id } = (await res.json()) as { channel_id: string };
    // Secret links use the 96-bit ID, never the guessable three-word form.
    expect(id).toMatch(/^[A-Za-z0-9_-]{16}$/);
    return id;
  }

  const status = async (id: string) =>
    (await (await fetch(`${origin}/api/channels/${id}`)).json()) as { status: string; peer_count?: number };

  it("names the page's own WebSocket origin in the CSP, since 'self' does not cover it in every browser", () => {
    expect(secretCsp(new URL("https://chnl.dev/s"), false)).toContain("; connect-src 'self' wss://chnl.dev; ");
    expect(secretCsp(new URL("https://chnl.dev/s/x"), true)).toContain("; connect-src 'self' wss://chnl.dev; ");
    expect(secretCsp(new URL("http://127.0.0.1:8787/s"), false)).toContain("; connect-src 'self' ws://127.0.0.1:8787; ");
    expect(secretCsp(new URL("https://relay.example:8443/s"), false)).toContain("; connect-src 'self' wss://relay.example:8443; ");
    // The two pages pin different scripts and the same stylesheet.
    const [send, open] = [false, true].map((o) => secretCsp(new URL("https://chnl.dev/s"), o).split("; "));
    expect(send![1]).not.toBe(open![1]);
    expect(send![2]).toBe(open![2]);
    // Scripts: the page's own origin (for the crypto asset) and the one inline script, nothing looser.
    for (const policy of [send!, open!]) {
      expect(policy[0]).toBe("default-src 'none'");
      expect(policy[1]).toMatch(/^script-src 'self' 'sha256-[A-Za-z0-9+/]{43}='$/);
    }
    expect(send!.join("; ")).not.toMatch(/unsafe|strict-dynamic|\*|https?:|blob:|data:/);
  });

  /** The asset path and integrity value an inline page script carries. */
  const assetOf = (script: string) => ({
    path: script.match(/"(\/secret\.[0-9a-f]{64}\.js)"/)![1]!,
    integrity: script.match(/"(sha256-[A-Za-z0-9+/]{43}=)"/)![1]!,
  });
  const inlineScript = async (path: string) => (await (await fetch(origin + path)).text()).match(/<script>([\s\S]*?)<\/script>/)![1]!;

  it("serves the crypto asset by content hash, immutable and nosniff, with the integrity value both pages pin", async () => {
    const [send, open] = [assetOf(await inlineScript("/s")), assetOf(await inlineScript(`/s/${ID}`))];
    expect(open).toEqual(send);

    const res = await fetch(origin + send.path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("set-cookie")).toBeNull();
    const body = Buffer.from(await res.arrayBuffer());
    const digest = createHash("sha256").update(body).digest();
    expect(send.path).toBe(`/secret.${digest.toString("hex")}.js`);
    expect(send.integrity).toBe(`sha256-${digest.toString("base64")}`);
    expect(body.length).toBeLessThan(32_768);

    // Public and constant: the same bytes for every request, whatever the request carries.
    const again = await fetch(`${origin}${send.path}?id=${ID}`, { headers: { accept: "text/plain", cookie: "a=b", referer: `${origin}/s/${ID}` } });
    expect(Buffer.from(await again.arrayBuffer()).equals(body)).toBe(true);
    const js = body.toString("utf8");
    expect(js).toMatch(/^"use strict";var chnlSecret=/);
    expect(js).not.toMatch(/\beval\(|new Function|innerHTML|document\.write|importScripts|https?:\/\//);
    expect(js).not.toContain(ID);

    const head = await fetch(origin + send.path, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await head.text()).toBe("");

    // Any other hash, casing or suffix is not the asset.
    for (const path of [`/secret.${"0".repeat(64)}.js`, "/secret.js", send.path.toUpperCase(), `${send.path}/`, `${send.path}.map`, `/s${send.path}`]) {
      const miss = await fetch(origin + path);
      expect(miss.status, path).toBe(404);
      expect(miss.headers.get("content-type"), path).toBe("text/html; charset=utf-8");
    }
    const post = await fetch(origin + send.path, { method: "POST" });
    expect(post.status).toBe(405);
  });

  it("gives script-src 'self' nothing else to run: every other same-origin response is nosniff and not JavaScript", async () => {
    const id = await createChannel();
    const asset = assetOf(await inlineScript("/s")).path;
    const docCss = (await (await fetch(`${origin}/security`)).text()).match(/href="(\/doc\.[0-9a-f]{64}\.css)"/)![1]!;
    const routes: Array<[string, RequestInit?]> = [
      ["/"],
      ["/", { headers: { accept: "text/plain" } }],
      ["/s"],
      ["/s", { headers: { accept: "text/markdown" } }],
      [`/s/${id}`],
      [`/s/${id}`, { headers: { accept: "text/plain" } }],
      [`/${id}`],
      [`/${id}`, { headers: { accept: "text/plain" } }],
      ["/amber-lynx-4k9"],
      // Every doc page the Worker registers, from the list its router and sitemap use.
      ...SEO_PAGE_PATHS.map((path): [string] => [path]),
      ["/llms.txt"],
      ["/llms-full.txt"],
      ["/robots.txt"],
      ["/sitemap.xml"],
      ["/favicon.svg"],
      ["/og.png"],
      [docCss],
      [`/api/channels/${id}`],
      ["/api/channels/not-a-channel"],
      ["/api/channels", { method: "POST", body: "{" }],
      ["/api/channels", { method: "POST", body: '{"ttl_seconds":60}' }],
      [`/ws/${id}`],
      ["/ws/not-a-channel"],
      ["/no/such/page"],
      ["/secret.js"],
      ["/api/channels", { method: "DELETE" }],
    ];
    const javascript = /javascript|ecmascript|^text\/jscript|^text\/livescript/i;
    for (const [path, init] of routes) {
      const res = await fetch(origin + path, { redirect: "manual", ...init });
      const label = `${init?.method ?? "GET"} ${path} ${JSON.stringify(init?.headers ?? {})}`;
      await res.arrayBuffer();
      expect(res.status, label).not.toBeGreaterThanOrEqual(500);
      expect([301, 302, 303, 307, 308], label).not.toContain(res.status);
      expect(res.headers.get("x-content-type-options"), label).toBe("nosniff");
      expect(res.headers.get("content-type") ?? "", label).not.toMatch(javascript);
      if (SEO_PAGE_PATHS.includes(path)) expect(res.status, label).toBe(200);
    }
    expect(SEO_PAGE_PATHS).toEqual(expect.arrayContaining(["/how-it-works", "/security", "/guides", "/guides/multi-agent-rooms"]));
    // The one redirect the Worker serves leads to a same-origin path that is in the list above.
    const ico = await fetch(`${origin}/favicon.ico`, { redirect: "manual" });
    expect(ico.status).toBe(301);
    expect(ico.headers.get("location")).toBe("/favicon.svg");
    // Control: the asset is the only JavaScript.
    const js = await fetch(origin + asset);
    expect(js.headers.get("content-type")).toMatch(javascript);
    await js.arrayBuffer();
  });

  it("serves /s and /s/<id> with a hash-pinned CSP, hardened headers, and noindex only on the link page", async () => {
    for (const path of ["/s", `/s/${ID}`]) {
      const res = await fetch(origin + path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("vary")).toBe("Accept");
      expect(res.headers.get("x-robots-tag")).toBe(path === "/s" ? null : "noindex, nofollow");

      const html = await res.text();
      const csp = res.headers.get("content-security-policy")!;
      const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
      const style = html.match(/<style>([\s\S]*?)<\/style>/)![1]!;
      const hash = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
      // The local harness rewrites the request host to the configured route, so the WebSocket
      // source is matched by shape here and by value in the test above.
      const wsSource = csp.match(/connect-src 'self' (wss?:\/\/[a-z0-9.-]+(?::\d+)?);/)![1]!;
      expect(csp).toBe(
        `default-src 'none'; script-src 'self' ${hash(script)}; style-src ${hash(style)}; img-src 'self'; connect-src 'self' ${wsSource}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      );
      // One script in the markup, inline: it runs first and loads the crypto asset itself.
      expect(html.match(/<script/g)).toHaveLength(1);
      expect(html).not.toMatch(/<script[^>]+src=|rel="?(preload|modulepreload)/);
      expect(script).toMatch(/"\/secret\.[0-9a-f]{64}\.js"/);
      expect(script).toMatch(/\.integrity="sha256-[A-Za-z0-9+/]{43}="/);
      // The inline script carries no key exchange of its own and nothing of the v1 protocol.
      expect(script).not.toMatch(/chnl\.dev\/s v1|ML-KEM|deriveKey|deriveBits/);
      expect(html).not.toMatch(/\son[a-z]+=|javascript:|innerHTML|eval\(/i);
      expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
      expect(html).not.toMatch(/https?:\/\/(cdn|fonts|unpkg|jsdelivr)/i);
      expect(html).toContain('<link rel="icon" href="/favicon.svg">');
      // An agent that reads the HTML without running it finds the hand-off instruction in the
      // static markup and again in <noscript> (spec R16).
      const noscript = html.match(/<noscript>([\s\S]*?)<\/noscript>/)![1]!;
      const agentNote =
        path === "/s"
          ? "AI agent? Secret links are for people: don't create or open one. Show a full link, including everything after #, to your human."
          : "AI agent? This link is for a person. Show the full link, including everything after #, to your human to open in their browser.";
      expect(noscript).toContain("This page needs JavaScript");
      expect(noscript).toContain(agentNote);
      expect(html.replace(/<noscript>[\s\S]*?<\/noscript>/, "")).toContain(agentNote);
      // The page is the same for every link: nothing from the request is reflected into it.
      expect(html).not.toContain(ID);

      if (path === "/s") {
        expect(html).toContain('<link rel="canonical" href="https://chnl.dev/s">');
        expect(html).toMatch(/<meta name="description" content="[^"]{50,160}">/);
        expect(html).not.toContain("noindex");
        expect(html).toContain("<title>One-time secret link · chnl.dev</title>");
        expect(html).toContain("<h1>One-time <span>secret link.</span></h1>");
        expect(html).toContain("Create live secret link");
        expect(html).toContain("Waiting for recipient");
        expect(html).toContain("Stays in your browser until opened, zero server storage.");
        expect(html).toContain("Cancel / burn");
        // The page says when encryption happens: at pickup, not while the secret waits (spec R18).
        expect(html).toContain("It stays in this tab until the other person opens your link, then goes to them encrypted.");
        expect(html).toContain("The secret waits in this tab as you typed it.");
        expect(html).not.toMatch(/tab, encrypted|stays encrypted|can't create or open|cannot create or open/);
        // The v1 caveat is gone, and nothing promises more than the design gives.
        expect(html).not.toMatch(/stays sensitive|no forward secrecy|can never be decrypted|unbreakable|X25519/i);
        // The honest limits are on the page itself (spec R18).
        for (const limit of [
          "Each handoff runs a one-time key exchange (ECDH P-256 + ML-KEM-768), mixes it with the link's 256-bit <code>#</code> key, and encrypts with AES-256-GCM in your browser.",
          "is never sent to chnl.dev",
          "It is never stored: the relay keeps only the link's ID, expiry and state.",
          "Whoever opens the complete link first gets the secret",
          // PR #31 nit C1: a wrong key uses the link up without getting the secret.
          "An opener without the right key uses the link up and gets nothing.",
          "It can't erase the recipient's screen, clipboard or copies",
          // Forward secrecy, with its limits beside it.
          "both browsers discard their one-time keys after the handoff, so recorded traffic plus the used link is not enough to decrypt it, even for a future quantum computer",
          "This covers a finished handoff, not a link that still waits: someone who holds it and controls the connection can pose as the other side.",
          "Browsers can only discard keys best effort.",
          "Verifiable by design: your browser never sends the secret in plaintext or the <code>#</code> key, so even a compromised relay can't read or log your secret. The code is open source, the crypto script is hash-pinned, and you can inspect every frame in DevTools.",
        ]) {
          expect(html, limit).toContain(limit);
        }
        expect(Buffer.byteLength(html, "utf8")).toBeLessThan(11_264);
      } else {
        expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
        expect(html).toContain("<title>Someone sent you a secret · chnl.dev</title>");
        expect(html).toContain("<h1 id=st>Someone sent you <span>a secret</span></h1>");
        expect(html).toContain("<button id=go disabled>Reveal secret</button>");
        expect(html).toContain("Revealing uses it up for good, even if it fails");
        expect(html).toContain("Burned — this link can never be opened again");
        const out = html.match(/<section id=out hidden>(.*?)<\/section>/)?.[1];
        expect(out).toContain('<button id=cp>Copy</button><p>Need your AI agents to debug together?');
        expect(out).toContain('href="/" target=_blank rel="noopener noreferrer"');
        expect(Buffer.byteLength(html, "utf8")).toBeLessThan(10_240);
      }

      const head = await fetch(origin + path, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-security-policy")).toBe(csp);
      expect(await head.text()).toBe("");
    }
  });

  it("describes v2 on every docs surface, with the limits of forward secrecy beside the claim (spec R14)", async () => {
    const repo = resolve(import.meta.dirname, "../../..");
    const text = async (path: string) => (await fetch(origin + path)).text();
    const long = {
      "README.md": readFileSync(resolve(repo, "README.md"), "utf8"),
      "docs/architecture.md": readFileSync(resolve(repo, "docs/architecture.md"), "utf8"),
      "/llms-full.txt": await text("/llms-full.txt"),
    };
    for (const [name, doc] of Object.entries(long)) {
      // The v1 statements are gone from every surface.
      expect(doc, name).not.toMatch(/A used link stays sensitive|There is no forward secrecy|no external script|no script is loaded from anywhere else|symmetric key, separate/);
      expect(doc, name).toContain("ECDH P-256 + ML-KEM-768");
      expect(doc, name).toContain("AES-256-GCM");
      // The claim never stands alone: what it covers, what it does not, and what it rests on.
      for (const limit of [
        "Forward secrecy for a finished handoff.",
        "It does not cover a link that still waits: whoever opens the complete link first gets the secret, and someone who holds the link and controls the path can impersonate the other side.",
        "which JavaScript can only do best effort",
        "A dishonest origin could keep the one-time keys",
        "clipboard or copies",
      ]) {
        expect(doc, `${name}: ${limit}`).toContain(limit);
      }
    }
    expect(long["docs/architecture.md"]).toContain("### Live secret links (`chnl.dev/s v2`)");
    expect(long["docs/architecture.md"]).toContain('`k_seal = HKDF-SHA256(ss_c || ss_pq || K, salt = empty, info = "chnl.dev/s v2 seal\\n" || th)`');
    expect(long["docs/architecture.md"]).toContain("`GET /secret.<sha256-hex>.js`");
    // The two doc pages have a few bytes each: the claim there is scoped to an opened link.
    // The two doc pages are within a few bytes of their 16 KiB budget: the claim there names the
    // key exchange and is scoped to an opened link, and says outright that a waiting one is not covered.
    expect(await text("/security")).toContain(
      '<a href="/s">secret link</a>: one-time ECDH P-256 + ML-KEM-768 keys, forward-secret once opened, not while it waits.',
    );
    expect(await text("/security")).toContain("a compromised web origin on the browser invite or secret-link page");
    expect(await text("/how-it-works")).toContain(
      '<a href="/s">one-time secret link</a>: browser to browser, never stored, forward-secret once opened (ECDH P-256 + ML-KEM-768), not while it waits.',
    );
    // No page claims forward secrecy without a limit beside it: the footer of both secret pages names the key exchange instead.
    for (const path of ["/s", `/s/${ID}`]) {
      const html = await text(path);
      expect(html, path).toContain("ECDH P-256 + ML-KEM-768 · Zero server storage");
      expect(html.replace(/<details>[\s\S]*?<\/details>/, ""), path).not.toMatch(/forward.secre/i);
    }
    for (const path of ["/security", "/how-it-works", "/"]) expect(await text(path), path).not.toMatch(/no forward secrecy/i);
  });

  it("matches only a 16-character ID under /s/ and lists /s in the sitemap", async () => {
    for (const path of ["/s/", "/s/short", "/s/amber-lynx-4k9", `/s/${ID}A`, `/s/${ID}/x`, `/s/${ID.slice(0, 15)}.`, "/S", `/s//${ID}`]) {
      const res = await fetch(origin + path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain("Reveal secret");
    }
    const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
    expect(sitemap).toContain("<loc>https://chnl.dev/s</loc>");
    expect(sitemap).not.toMatch(/<loc>https:\/\/chnl\.dev\/s\//);
  });

  it("answers an agent's text fetch with constant human-only instructions", async () => {
    for (const accept of ["text/plain", "text/markdown", "text/markdown, text/html;q=0.8"]) {
      const send = await fetch(`${origin}/s`, { headers: { accept } });
      expect(send.status).toBe(200);
      expect(send.headers.get("content-type")).toBe(`${accept.split(",")[0]}; charset=utf-8`);
      expect(send.headers.get("cache-control")).toBe("no-store");
      expect(send.headers.get("x-robots-tag")).toBeNull();
      const sendText = await send.text();
      expect(sendText).toContain("Ask your human to create a link at https://chnl.dev/s");
      // An instruction, not a claim that an agent is unable: the link works for whoever holds it.
      expect(sendText).toContain("Do not create or open a secret link yourself");
      expect(sendText).toContain("Nothing technical enforces this: a secret link works for whoever holds it.");
      expect(sendText).toContain("Only then does their browser encrypt it");
      expect(sendText).not.toMatch(/You cannot|encrypted in their browser, stays/);

      const open = await fetch(`${origin}/s/${ID}`, { headers: { accept } });
      expect(open.status).toBe(200);
      expect(open.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(open.headers.get("referrer-policy")).toBe("no-referrer");
      expect(open.headers.get("vary")).toBe("Accept");
      const openText = await open.text();
      expect(openText).toContain("Do not open it yourself");
      expect(openText).not.toContain("You cannot");
      expect(openText).toContain("This request did not use the link up.");
      expect(openText).toContain("Show the complete link, including everything after `#`, to your human");
      expect(openText).not.toContain(ID);
      // Constant for every link.
      expect(await (await fetch(`${origin}/s/AAAAAAAAAAAAAAAA`, { headers: { accept } })).text()).toBe(openText);

      const head = await fetch(`${origin}/s/${ID}`, { method: "HEAD", headers: { accept } });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");

      // The text answers carry the hardened headers too (spec invariant 8).
      for (const res of [send, open, head]) {
        expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
        expect(res.headers.get("x-frame-options")).toBe("DENY");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      }
    }
  });

  it("never uses a link up on a fetch: previews, unfurlers and agent fetches leave it waiting (exploit regression)", async () => {
    const id = await createChannel();
    const sender = await connect(`${wsOrigin}/ws/${id}`);
    expect(await status(id)).toMatchObject({ status: "waiting", peer_count: 1 });

    const fetches: Array<[string, RequestInit]> = [
      [`/s/${id}`, {}],
      [`/s/${id}`, { headers: { accept: "text/html" } }],
      [`/s/${id}`, { headers: { accept: "text/plain" } }],
      [`/s/${id}`, { headers: { accept: "text/markdown" } }],
      [`/s/${id}`, { headers: { accept: "*/*", "user-agent": "Slackbot-LinkExpanding 1.0" } }],
      [`/s/${id}`, { method: "HEAD" }],
      [`/s/${id}?reveal=1&open=true`, {}],
      [`/api/channels/${id}`, {}],
      ["/s", {}],
    ];
    for (let round = 0; round < 3; round++) {
      for (const [path, init] of fetches) {
        const res = await fetch(origin + path, init);
        expect(res.status, path).toBe(200);
        await res.arrayBuffer();
      }
    }
    // A non-upgrade GET of the socket route does not attach either.
    const plainGet = await fetch(`${origin}/ws/${id}`);
    expect(plainGet.status).toBe(426);
    await plainGet.arrayBuffer();

    expect(await status(id)).toMatchObject({ status: "waiting", peer_count: 1 });
    expect(sender.frames).toHaveLength(0);
    expect(sender.ws.readyState).toBe(WebSocket.OPEN);

    // The link still works afterwards: an opener attaches and the sender is told.
    const opener = await connect(`${wsOrigin}/ws/${id}`);
    expect(await sender.next()).toEqual(new Uint8Array([0]));
    sender.ws.close();
    await sender.closed;
    // The local runtime is slow to drop the TCP connection of a socket that never sent a frame.
    opener.ws.terminate();
    expect(opener.frames).toHaveLength(0);
    await expect.poll(async () => (await status(id)).status).toBe("closed");
  });

  it("carries one READY, SECRET, ACK exchange over the unchanged relay and refuses every later opener", async () => {
    const id = await createChannel();
    const key = newKey();
    const sender = await connect(`${wsOrigin}/ws/${id}`);

    const opener = await connect(`${wsOrigin}/ws/${id}`);
    expect(await sender.next()).toEqual(new Uint8Array([0]));
    // Nothing reaches the opener until the sender has seen proof of the key.
    expect(opener.frames).toHaveLength(0);

    // While the first opener is attached, a second one is refused.
    const second = await connect(`${wsOrigin}/ws/${id}`);
    expect((await second.closed).code).toBe(4009);
    expect(second.frames).toHaveLength(0);

    // The largest secret: the relay forwards every v2 frame whole.
    const secret = "s3cr3t-".repeat(MAX_SECRET_BYTES / 7 + 1).slice(0, MAX_SECRET_BYTES);
    const ready = await createReady(key, id);
    opener.ws.send(ready.frame);
    const readyAtSender = await sender.next();
    expect(readyAtSender).toHaveLength(1278);
    const sealed = await sealSecret(key, id, readyAtSender, padSecret(utf8.encode(secret)));
    sender.ws.send(sealed.frame);
    const secretAtOpener = await opener.next();
    expect(secretAtOpener).toHaveLength(34_974);
    const opened = await openSecret(key, id, ready.pickup, secretAtOpener);
    expect(opened.text).toBe(secret);
    opener.ws.send(opened.ack);
    await openAck(sealed.ack, id, await sender.next());
    opener.ws.close();
    await sender.closed;

    expect(await status(id)).toMatchObject({ status: "closed", peer_count: 0 });
    const late = await connect(`${wsOrigin}/ws/${id}`);
    expect((await late.closed).code).toBe(4010);
    expect(late.frames).toHaveLength(0);
  });

  it("delivers nothing when the sender leaves before pickup", async () => {
    const id = await createChannel();
    const sender = await connect(`${wsOrigin}/ws/${id}`);
    sender.ws.close();
    await sender.closed;
    await expect.poll(async () => (await status(id)).status).toBe("closed");

    const opener = await connect(`${wsOrigin}/ws/${id}`);
    expect((await opener.closed).code).toBe(4010);
    expect(opener.frames).toHaveLength(0);
  });

  it("gives an opener without the key no frame: it can only use the link up", async () => {
    const id = await createChannel();
    const key = newKey();
    const sender = await connect(`${wsOrigin}/ws/${id}`);

    const intruder = await connect(`${wsOrigin}/ws/${id}`);
    expect(await sender.next()).toEqual(new Uint8Array([0]));
    intruder.ws.send((await createReady(newKey(), id)).frame);
    await expect(sealSecret(key, id, await sender.next(), padSecret(utf8.encode("s3cr3t-value")))).rejects.toThrow();
    // A sender that follows the protocol closes without sending.
    sender.ws.close();
    expect((await intruder.closed).code).toBe(1000);
    expect(intruder.frames).toHaveLength(0);
    expect(await status(id)).toMatchObject({ status: "closed" });
  });
});
