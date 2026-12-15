export type ProtocolErrorCode =
  | "INVALID_URL"
  | "INVALID_CHANNEL_ID"
  | "INVALID_PSK"
  | "INVALID_META"
  | "META_DECRYPT_FAILED"
  | "INVALID_FRAME"
  | "HANDSHAKE_STATE"
  | "HANDSHAKE_AUTH_FAILED"
  | "SESSION_CLOSED"
  | "MESSAGE_TOO_LARGE"
  | "REPLAY_OR_OUT_OF_ORDER"
  | "DECRYPT_FAILED"
  | "INVALID_ENVELOPE"
  | "INVALID_PEER_ID"
  | "EPOCH_MISMATCH";

export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;

  constructor(code: ProtocolErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProtocolError";
    this.code = code;
  }
}
