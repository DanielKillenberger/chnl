import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import {
  concatBytes,
  constantTimeEqual,
  isAllZero,
  randomBytes,
  utf8Encode,
  zeroBytes,
} from "./encoding.js";
import { ProtocolError } from "./errors.js";
import { formatSas, type SasFingerprint } from "./sas.js";
import { ChannelSession } from "./session.js";
import { formatPeerId, parsePeerId } from "./room-wire.js";
import { isValidChannelId, isValidPskBytes, LEGACY_PSK_BYTES, PSK_BYTES } from "./url.js";

export const FRAME_CLIENT_HELLO = 0x01;
export const FRAME_SERVER_HELLO = 0x02;
export const FRAME_READY = 0x03;

export const X25519_KEY_BYTES = 32;
export const MLKEM768_PK_BYTES = 1184;
export const MLKEM768_CT_BYTES = 1088;
export const NONCE_BYTES = 32;
export const MAC_BYTES = 32;

export const CLIENT_HELLO_BYTES = 1 + X25519_KEY_BYTES + MLKEM768_PK_BYTES + NONCE_BYTES + MAC_BYTES;
export const SERVER_HELLO_BYTES = 1 + X25519_KEY_BYTES + MLKEM768_CT_BYTES + NONCE_BYTES + MAC_BYTES;
export const READY_BYTES = 1 + MAC_BYTES;

const INIT_LABEL = utf8Encode("ac-v1-init");
const TRANSCRIPT_LABEL = utf8Encode("ac-v1-transcript");
const INFO_I2R = utf8Encode("ac-v1-i2r");
const INFO_R2I = utf8Encode("ac-v1-r2i");
const INFO_CONFIRM_R = utf8Encode("ac-v1-confirm-r");
const INFO_CONFIRM_I = utf8Encode("ac-v1-confirm-i");
const INFO_SAS = utf8Encode("ac-v1-sas");
const INFO_P2P_ALPN = utf8Encode("ac-v1-p2p-alpn");

export interface HandshakePairContext {
  readonly peerA: string;
  readonly peerB: string;
}

interface DerivedHandshakeKeys {
  kI2r: Uint8Array;
  kR2i: Uint8Array;
  kConfirmR: Uint8Array;
  kConfirmI: Uint8Array;
  p2pKey: Uint8Array;
  sas: SasFingerprint;
}

function buildBindingContext(channelId: string, pairContext?: HandshakePairContext): string {
  if (!pairContext) {
    return channelId;
  }
  const numA = parsePeerId(pairContext.peerA);
  const numB = parsePeerId(pairContext.peerB);
  if (numA === numB) {
    throw new ProtocolError("INVALID_PEER_ID", "Pairwise handshake requires distinct peer IDs");
  }
  const minPeer = formatPeerId(Math.min(numA, numB));
  const maxPeer = formatPeerId(Math.max(numA, numB));
  return `${channelId}\0${minPeer}\0${maxPeer}`;
}

function validateHandshakeParams(channelId: string, psk: Uint8Array): void {
  if (!isValidChannelId(channelId)) {
    throw new ProtocolError("INVALID_CHANNEL_ID", "Invalid channel ID");
  }
  // Security invariant: ephemeral X25519 + ML-KEM-768 provides NIST Level 3 PQ confidentiality
  // independent of PSK length; the 16-byte (or legacy 32-byte) PSK authenticates and binds the
  // single-use channel via HMAC-SHA256 + HKDF-SHA256 (both natively support arbitrary-length keys).
  if (!isValidPskBytes(psk)) {
    throw new ProtocolError(
      "INVALID_PSK",
      `PSK must be ${PSK_BYTES} bytes (or legacy ${LEGACY_PSK_BYTES} bytes)`,
    );
  }
}

function computeInitAuth(
  psk: Uint8Array,
  channelIdBytes: Uint8Array,
  xIPk: Uint8Array,
  pqIPk: Uint8Array,
  nonceI: Uint8Array,
): Uint8Array {
  return hmac(sha256, psk, concatBytes(INIT_LABEL, channelIdBytes, xIPk, pqIPk, nonceI));
}

function computeTranscriptHash(
  channelIdBytes: Uint8Array,
  clientHelloBytes: Uint8Array,
  xRPk: Uint8Array,
  pqCt: Uint8Array,
  nonceR: Uint8Array,
): Uint8Array {
  return sha256(
    concatBytes(TRANSCRIPT_LABEL, channelIdBytes, clientHelloBytes, xRPk, pqCt, nonceR),
  );
}

function deriveHandshakeKeys(
  ssX: Uint8Array,
  ssPq: Uint8Array,
  psk: Uint8Array,
  transcriptHash: Uint8Array,
): DerivedHandshakeKeys {
  const ikm = concatBytes(ssX, ssPq, psk);
  try {
    const kI2r = hkdf(sha256, ikm, transcriptHash, INFO_I2R, 32);
    const kR2i = hkdf(sha256, ikm, transcriptHash, INFO_R2I, 32);
    const kConfirmR = hkdf(sha256, ikm, transcriptHash, INFO_CONFIRM_R, 32);
    const kConfirmI = hkdf(sha256, ikm, transcriptHash, INFO_CONFIRM_I, 32);
    const p2pKey = hkdf(sha256, ikm, transcriptHash, INFO_P2P_ALPN, 32);
    const sasBytes = hkdf(sha256, ikm, transcriptHash, INFO_SAS, 8);
    const sas = formatSas(sasBytes);
    zeroBytes(sasBytes);
    return { kI2r, kR2i, kConfirmR, kConfirmI, p2pKey, sas };
  } finally {
    zeroBytes(ikm);
  }
}

export class InitiatorHandshake {
  private readonly channelId: string;
  private readonly bindingContext: string;
  private readonly bindingContextBytes: Uint8Array;
  private psk: Uint8Array | null;
  private xISk: Uint8Array | null = null;
  private pqISk: Uint8Array | null = null;
  private clientHelloBytes: Uint8Array | null = null;
  private state: "initial" | "hello_sent" | "done" = "initial";

  constructor(params: { channelId: string; psk: Uint8Array; pairContext?: HandshakePairContext }) {
    validateHandshakeParams(params.channelId, params.psk);
    this.channelId = params.channelId;
    this.bindingContext = buildBindingContext(params.channelId, params.pairContext);
    this.bindingContextBytes = utf8Encode(this.bindingContext);
    this.psk = new Uint8Array(params.psk);
  }

  createClientHello(): Uint8Array {
    if (this.state !== "initial" || !this.psk) {
      throw new ProtocolError("HANDSHAKE_STATE", "ClientHello already created or handshake destroyed");
    }
    const xKp = x25519.keygen();
    const pqKp = ml_kem768.keygen();
    const nonceI = randomBytes(NONCE_BYTES);
    const authI = computeInitAuth(
      this.psk,
      this.bindingContextBytes,
      xKp.publicKey,
      pqKp.publicKey,
      nonceI,
    );

    const frame = concatBytes(
      new Uint8Array([FRAME_CLIENT_HELLO]),
      xKp.publicKey,
      pqKp.publicKey,
      nonceI,
      authI,
    );

    this.xISk = xKp.secretKey;
    this.pqISk = pqKp.secretKey;
    this.clientHelloBytes = frame;
    this.state = "hello_sent";
    return new Uint8Array(frame);
  }

  processServerHello(frame: Uint8Array): { readyFrame: Uint8Array; session: ChannelSession } {
    if (
      this.state !== "hello_sent" ||
      !this.xISk ||
      !this.pqISk ||
      !this.clientHelloBytes ||
      !this.psk
    ) {
      throw new ProtocolError("HANDSHAKE_STATE", "Handshake is not awaiting ServerHello");
    }

    if (frame.length !== SERVER_HELLO_BYTES || frame[0] !== FRAME_SERVER_HELLO) {
      this.destroy();
      throw new ProtocolError("INVALID_FRAME", "Invalid ServerHello frame");
    }

    let offset = 1;
    const xRPk = frame.subarray(offset, offset + X25519_KEY_BYTES);
    offset += X25519_KEY_BYTES;
    const pqCt = frame.subarray(offset, offset + MLKEM768_CT_BYTES);
    offset += MLKEM768_CT_BYTES;
    const nonceR = frame.subarray(offset, offset + NONCE_BYTES);
    offset += NONCE_BYTES;
    const confirmR = frame.subarray(offset, offset + MAC_BYTES);

    let ssX: Uint8Array | null = null;
    let ssPq: Uint8Array | null = null;
    let derived: DerivedHandshakeKeys | null = null;

    try {
      ssX = x25519.getSharedSecret(this.xISk, xRPk);
      if (isAllZero(ssX)) {
        throw new ProtocolError("HANDSHAKE_AUTH_FAILED", "Invalid X25519 public key");
      }
      ssPq = ml_kem768.decapsulate(pqCt, this.pqISk);

      const transcriptHash = computeTranscriptHash(
        this.bindingContextBytes,
        this.clientHelloBytes,
        xRPk,
        pqCt,
        nonceR,
      );

      derived = deriveHandshakeKeys(ssX, ssPq, this.psk, transcriptHash);
      const expectedConfirmR = hmac(sha256, derived.kConfirmR, transcriptHash);
      if (!constantTimeEqual(confirmR, expectedConfirmR)) {
        zeroBytes(derived.kI2r, derived.kR2i, derived.p2pKey);
        throw new ProtocolError("HANDSHAKE_AUTH_FAILED", "Responder key confirmation failed");
      }

      const confirmI = hmac(sha256, derived.kConfirmI, transcriptHash);
      const readyFrame = concatBytes(new Uint8Array([FRAME_READY]), confirmI);
      const session = new ChannelSession({
        channelId: this.channelId,
        aadContext: this.bindingContext,
        role: "initiator",
        sendKey: derived.kI2r,
        recvKey: derived.kR2i,
        p2pKey: derived.p2pKey,
        sas: derived.sas,
      });

      this.state = "done";
      return { readyFrame, session };
    } catch (err) {
      if (derived) {
        zeroBytes(derived.kI2r, derived.kR2i, derived.p2pKey);
      }
      if (err instanceof ProtocolError) {
        throw err;
      }
      throw new ProtocolError("HANDSHAKE_AUTH_FAILED", "Failed to process ServerHello", {
        cause: err,
      });
    } finally {
      zeroBytes(ssX, ssPq, derived?.kConfirmR, derived?.kConfirmI);
      this.destroy();
    }
  }

  destroy(): void {
    zeroBytes(this.xISk, this.pqISk, this.psk);
    this.xISk = null;
    this.pqISk = null;
    this.psk = null;
    this.clientHelloBytes = null;
    this.state = "done";
  }
}

export class ResponderHandshake {
  private readonly channelId: string;
  private readonly bindingContext: string;
  private readonly bindingContextBytes: Uint8Array;
  private psk: Uint8Array | null;
  private pendingKI2r: Uint8Array | null = null;
  private pendingKR2i: Uint8Array | null = null;
  private pendingP2pKey: Uint8Array | null = null;
  private pendingExpectedConfirmI: Uint8Array | null = null;
  private pendingSas: SasFingerprint | null = null;
  private state: "initial" | "hello_processed" | "done" = "initial";

  constructor(params: { channelId: string; psk: Uint8Array; pairContext?: HandshakePairContext }) {
    validateHandshakeParams(params.channelId, params.psk);
    this.channelId = params.channelId;
    this.bindingContext = buildBindingContext(params.channelId, params.pairContext);
    this.bindingContextBytes = utf8Encode(this.bindingContext);
    this.psk = new Uint8Array(params.psk);
  }

  processClientHello(frame: Uint8Array): Uint8Array {
    if (this.state !== "initial" || !this.psk) {
      throw new ProtocolError("HANDSHAKE_STATE", "Handshake is not awaiting ClientHello");
    }
    if (frame.length !== CLIENT_HELLO_BYTES || frame[0] !== FRAME_CLIENT_HELLO) {
      this.destroy();
      throw new ProtocolError("INVALID_FRAME", "Invalid ClientHello frame");
    }

    let offset = 1;
    const xIPk = frame.subarray(offset, offset + X25519_KEY_BYTES);
    offset += X25519_KEY_BYTES;
    const pqIPk = frame.subarray(offset, offset + MLKEM768_PK_BYTES);
    offset += MLKEM768_PK_BYTES;
    const nonceI = frame.subarray(offset, offset + NONCE_BYTES);
    offset += NONCE_BYTES;
    const authI = frame.subarray(offset, offset + MAC_BYTES);

    const expectedAuthI = computeInitAuth(this.psk, this.bindingContextBytes, xIPk, pqIPk, nonceI);
    if (!constantTimeEqual(authI, expectedAuthI)) {
      this.destroy();
      throw new ProtocolError("HANDSHAKE_AUTH_FAILED", "Initiator PSK authentication failed");
    }

    const xKp = x25519.keygen();
    const nonceR = randomBytes(NONCE_BYTES);
    let ssX: Uint8Array | null = null;
    let ssPq: Uint8Array | null = null;
    let derived: DerivedHandshakeKeys | null = null;

    try {
      ssX = x25519.getSharedSecret(xKp.secretKey, xIPk);
      if (isAllZero(ssX)) {
        throw new ProtocolError("HANDSHAKE_AUTH_FAILED", "Invalid initiator X25519 public key");
      }
      const encap = ml_kem768.encapsulate(pqIPk);
      ssPq = encap.sharedSecret;
      const pqCt = encap.cipherText;

      const transcriptHash = computeTranscriptHash(
        this.bindingContextBytes,
        frame,
        xKp.publicKey,
        pqCt,
        nonceR,
      );

      derived = deriveHandshakeKeys(ssX, ssPq, this.psk, transcriptHash);
      const confirmR = hmac(sha256, derived.kConfirmR, transcriptHash);
      const expectedConfirmI = hmac(sha256, derived.kConfirmI, transcriptHash);

      this.pendingKI2r = derived.kI2r;
      this.pendingKR2i = derived.kR2i;
      this.pendingP2pKey = derived.p2pKey;
      this.pendingExpectedConfirmI = expectedConfirmI;
      this.pendingSas = derived.sas;
      this.state = "hello_processed";

      return concatBytes(
        new Uint8Array([FRAME_SERVER_HELLO]),
        xKp.publicKey,
        pqCt,
        nonceR,
        confirmR,
      );
    } catch (err) {
      if (derived) {
        zeroBytes(derived.kI2r, derived.kR2i, derived.p2pKey);
      }
      this.destroy();
      if (err instanceof ProtocolError) {
        throw err;
      }
      throw new ProtocolError("HANDSHAKE_AUTH_FAILED", "Failed to process ClientHello", {
        cause: err,
      });
    } finally {
      zeroBytes(xKp.secretKey, ssX, ssPq, derived?.kConfirmR, derived?.kConfirmI, this.psk);
      this.psk = null;
    }
  }

  processReady(frame: Uint8Array): ChannelSession {
    if (
      this.state !== "hello_processed" ||
      !this.pendingKI2r ||
      !this.pendingKR2i ||
      !this.pendingP2pKey ||
      !this.pendingExpectedConfirmI ||
      !this.pendingSas
    ) {
      throw new ProtocolError("HANDSHAKE_STATE", "Handshake is not awaiting Ready frame");
    }

    if (frame.length !== READY_BYTES || frame[0] !== FRAME_READY) {
      this.destroy();
      throw new ProtocolError("INVALID_FRAME", "Invalid Ready frame");
    }

    const confirmI = frame.subarray(1, READY_BYTES);
    if (!constantTimeEqual(confirmI, this.pendingExpectedConfirmI)) {
      this.destroy();
      throw new ProtocolError("HANDSHAKE_AUTH_FAILED", "Initiator key confirmation failed");
    }

    const session = new ChannelSession({
      channelId: this.channelId,
      aadContext: this.bindingContext,
      role: "responder",
      sendKey: this.pendingKR2i,
      recvKey: this.pendingKI2r,
      p2pKey: this.pendingP2pKey,
      sas: this.pendingSas,
    });

    zeroBytes(this.pendingExpectedConfirmI);
    this.pendingKI2r = null;
    this.pendingKR2i = null;
    this.pendingP2pKey = null;
    this.pendingExpectedConfirmI = null;
    this.pendingSas = null;
    this.state = "done";
    return session;
  }

  destroy(): void {
    zeroBytes(
      this.psk,
      this.pendingKI2r,
      this.pendingKR2i,
      this.pendingP2pKey,
      this.pendingExpectedConfirmI,
    );
    this.psk = null;
    this.pendingKI2r = null;
    this.pendingKR2i = null;
    this.pendingP2pKey = null;
    this.pendingExpectedConfirmI = null;
    this.pendingSas = null;
    this.state = "done";
  }
}
