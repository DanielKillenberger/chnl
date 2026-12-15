import { isValidGroupMaxPeers, isValidPeerNum } from "@agentchannel/protocol";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";

export const P2P_IPC_TAG_CONTROL = 0x01;
export const P2P_IPC_TAG_DATA = 0x02;
export const P2P_IPC_TAG_PEER_DATA = 0x03;
export const P2P_IPC_TAG_BROADCAST_DATA = 0x04;
export const P2P_MAX_FRAME_BYTES = 1_048_576;
export const P2P_MAX_CONTROL_BYTES = 16_384;
export const DEFAULT_P2P_TIMEOUT_MS = 4_000;

type OutboundHelperControl =
  | { type: "ready"; endpoint_id: string; addrs: string[] }
  | { type: "connected"; remote_addr?: string }
  | { type: "peer_connected"; peer_id: number; remote_addr?: string }
  | { type: "peer_failed"; peer_id: number; message: string }
  | { type: "peer_disconnected"; peer_id: number; reason: string }
  | { type: "closed"; reason: string }
  | { type: "error"; message: string };

export interface SpawnP2pHelperOptions {
  readonly binaryPath: string;
  readonly role: "initiator" | "responder";
  readonly alpn: string;
  readonly stun?: boolean;
  readonly timeoutMs?: number;
}

export interface ReadyP2pHelper {
  readonly helper: P2pHelperProcess;
  readonly endpointId: string;
  readonly addrs: string[];
}

function encodeIpcFrame(tag: number, payload: Uint8Array): Buffer {
  const totalLen = 1 + payload.byteLength;
  const out = Buffer.allocUnsafe(4 + totalLen);
  out.writeUInt32BE(totalLen, 0);
  out[4] = tag;
  out.set(payload, 5);
  return out;
}

function buildMinimalHelperEnv(): NodeJS.ProcessEnv {
  // Never inherit arbitrary parent environment variables (which may hold invite URLs,
  // #key fragments, or message plaintexts). Keep only minimal OS-required vars.
  if (process.platform === "win32") {
    const minimal: NodeJS.ProcessEnv = {};
    for (const key of ["SYSTEMROOT", "SystemRoot", "WINDIR", "TEMP", "TMP"]) {
      const val = process.env[key];
      if (val !== undefined) {
        minimal[key] = val;
      }
    }
    return minimal;
  }
  return {};
}

export class P2pHelperProcess extends EventEmitter {
  private readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  private closed = false;
  private readBuf: Buffer = Buffer.alloc(0);
  private pendingControlWaiter:
    | ((msg: OutboundHelperControl | Error) => void)
    | null = null;
  private killTimer: NodeJS.Timeout | null = null;

  private constructor(child: ChildProcessByStdio<Writable, Readable, Readable>) {
    super();
    this.child = child;
    this.attachListeners();
  }

  static async spawn(options: SpawnP2pHelperOptions): Promise<ReadyP2pHelper> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_P2P_TIMEOUT_MS;
    const child = spawn(options.binaryPath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildMinimalHelperEnv(),
      shell: false,
      windowsHide: true,
    });

    const helper = new P2pHelperProcess(child);
    try {
      const readyPromise = helper.waitForNextControl(timeoutMs);
      helper.sendControl({
        type: "init",
        role: options.role,
        alpn: options.alpn,
        stun: options.stun ?? true,
        timeout_ms: timeoutMs,
      });

      const msg = await readyPromise;
      if (msg.type !== "ready") {
        throw new Error(
          msg.type === "error"
            ? `p2p helper error: ${msg.message}`
            : `unexpected p2p helper message: ${msg.type}`,
        );
      }
      return {
        helper,
        endpointId: msg.endpoint_id,
        addrs: msg.addrs,
      };
    } catch (err) {
      helper.close();
      throw err;
    }
  }

  async connect(params: {
    peerEndpointId: string;
    peerAddrs: readonly string[];
    timeoutMs?: number;
  }): Promise<void> {
    if (this.closed) {
      throw new Error("p2p helper is closed");
    }
    const timeoutMs = params.timeoutMs ?? DEFAULT_P2P_TIMEOUT_MS;
    const waitPromise = this.waitForNextControl(timeoutMs + 1_000);
    this.sendControl({
      type: "connect",
      peer_endpoint_id: params.peerEndpointId,
      peer_addrs: params.peerAddrs,
      timeout_ms: timeoutMs,
    });

    const msg = await waitPromise;
    if (msg.type !== "connected") {
      throw new Error(
        msg.type === "error"
          ? `p2p connect failed: ${msg.message}`
          : `p2p helper closed before connected (${msg.type})`,
      );
    }
  }

  sendFrame(frame: Uint8Array): boolean {
    if (
      this.closed ||
      frame.byteLength === 0 ||
      frame.byteLength > P2P_MAX_FRAME_BYTES ||
      this.child.stdin.destroyed
    ) {
      return false;
    }
    try {
      this.child.stdin.write(encodeIpcFrame(P2P_IPC_TAG_DATA, frame));
      return true;
    } catch {
      return false;
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.failControlWaiter(new Error("p2p helper closed"));

    try {
      if (!this.child.stdin.destroyed) {
        const closePayload = Buffer.from(JSON.stringify({ type: "close" }), "utf8");
        this.child.stdin.write(encodeIpcFrame(P2P_IPC_TAG_CONTROL, closePayload));
        this.child.stdin.end();
      }
    } catch {
      // Ignore write errors during shutdown
    }

    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.killTimer = setTimeout(() => {
        if (this.child.exitCode === null && this.child.signalCode === null) {
          try {
            this.child.kill("SIGKILL");
          } catch {
            // Ignore kill error
          }
        }
      }, 500);
      this.killTimer.unref();
    }
  }

  private sendControl(payload: Record<string, unknown>): void {
    if (this.closed || this.child.stdin.destroyed) {
      throw new Error("p2p helper stdin closed");
    }
    const bytes = Buffer.from(JSON.stringify(payload), "utf8");
    this.child.stdin.write(encodeIpcFrame(P2P_IPC_TAG_CONTROL, bytes));
  }

  private waitForNextControl(timeoutMs: number): Promise<OutboundHelperControl> {
    if (this.closed) {
      return Promise.reject(new Error("p2p helper is closed"));
    }
    return new Promise<OutboundHelperControl>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingControlWaiter === onResult) {
          this.pendingControlWaiter = null;
        }
        reject(new Error("p2p helper timed out"));
      }, timeoutMs);
      timer.unref();

      const onResult = (msg: OutboundHelperControl | Error) => {
        clearTimeout(timer);
        if (msg instanceof Error) {
          reject(msg);
        } else {
          resolve(msg);
        }
      };

      this.pendingControlWaiter = onResult;
    });
  }

  private failControlWaiter(err: Error): void {
    const waiter = this.pendingControlWaiter;
    if (waiter) {
      this.pendingControlWaiter = null;
      waiter(err);
    }
  }

  private attachListeners(): void {
    // Prevent unhandled error events on child pipes
    this.child.stdin.on("error", () => {});
    this.child.stderr.resume();

    this.child.stdout.on("data", (chunk: Buffer) => {
      if (this.closed) {
        return;
      }
      this.readBuf = this.readBuf.length === 0 ? chunk : Buffer.concat([this.readBuf, chunk]);
      this.drainReadBuffer();
    });

    this.child.on("error", (err) => {
      this.handleUnexpectedClose(`p2p_spawn_error: ${err.message}`);
    });

    this.child.on("exit", (code, signal) => {
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = null;
      }
      this.handleUnexpectedClose(
        signal ? `p2p_signal_${signal}` : `p2p_exit_${code ?? "unknown"}`,
      );
    });
  }

  private drainReadBuffer(): void {
    while (this.readBuf.length >= 4 && !this.closed) {
      const totalLen = this.readBuf.readUInt32BE(0);
      if (totalLen < 1 || totalLen > 1 + P2P_MAX_FRAME_BYTES) {
        this.handleUnexpectedClose("p2p_ipc_frame_out_of_bounds");
        return;
      }
      if (this.readBuf.length < 4 + totalLen) {
        return;
      }

      const tag = this.readBuf[4]!;
      const payload = this.readBuf.subarray(5, 4 + totalLen);
      // Copy payload out before advancing buffer slice so callers get a detached Uint8Array
      const copy = new Uint8Array(payload.byteLength);
      copy.set(payload);
      this.readBuf = this.readBuf.subarray(4 + totalLen);

      if (tag === P2P_IPC_TAG_CONTROL) {
        if (copy.byteLength > P2P_MAX_CONTROL_BYTES) {
          this.handleUnexpectedClose("p2p_ipc_control_too_large");
          return;
        }
        let parsed: OutboundHelperControl;
        try {
          parsed = JSON.parse(Buffer.from(copy).toString("utf8")) as OutboundHelperControl;
        } catch {
          this.handleUnexpectedClose("p2p_ipc_invalid_json");
          return;
        }

        const waiter = this.pendingControlWaiter;
        if (waiter) {
          this.pendingControlWaiter = null;
          waiter(parsed);
          continue;
        }

        if (parsed.type === "closed") {
          this.handleUnexpectedClose(parsed.reason || "p2p_closed");
          return;
        }
        if (parsed.type === "error") {
          this.handleUnexpectedClose(`p2p_error: ${parsed.message}`);
          return;
        }
      } else if (tag === P2P_IPC_TAG_DATA) {
        this.emit("frame", copy);
      } else {
        this.handleUnexpectedClose(`p2p_ipc_unknown_tag_${tag}`);
        return;
      }
    }
  }

  private handleUnexpectedClose(reason: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.failControlWaiter(new Error(reason));
    try {
      if (!this.child.stdin.destroyed) {
        this.child.stdin.end();
      }
    } catch {
      // Ignore
    }
    this.emit("closed", { reason });
  }
}

export interface SpawnP2pMeshHelperOptions {
  readonly binaryPath: string;
  readonly alpn: string;
  readonly maxPeers: number;
  readonly stun?: boolean;
  readonly timeoutMs?: number;
}

export interface ReadyP2pMeshHelper {
  readonly helper: P2pMeshHelperProcess;
  readonly endpointId: string;
  readonly addrs: string[];
}

export class P2pMeshHelperProcess extends EventEmitter {
  private readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  private readonly maxPeers: number;
  private readonly trackedPeerIds = new Set<number>();
  private closed = false;
  private readBuf: Buffer = Buffer.alloc(0);
  private readyWaiter: ((msg: OutboundHelperControl | Error) => void) | null = null;
  private killTimer: NodeJS.Timeout | null = null;

  private constructor(child: ChildProcessByStdio<Writable, Readable, Readable>, maxPeers: number) {
    super();
    this.child = child;
    this.maxPeers = maxPeers;
    this.attachListeners();
  }

  static async spawn(options: SpawnP2pMeshHelperOptions): Promise<ReadyP2pMeshHelper> {
    if (!isValidGroupMaxPeers(options.maxPeers)) {
      throw new Error(`Invalid mesh maxPeers: ${String(options.maxPeers)}`);
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_P2P_TIMEOUT_MS;
    const child = spawn(options.binaryPath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildMinimalHelperEnv(),
      shell: false,
      windowsHide: true,
    });

    const helper = new P2pMeshHelperProcess(child, options.maxPeers);
    try {
      const readyPromise = helper.waitForReady(timeoutMs);
      helper.sendControl({
        type: "init_mesh",
        alpn: options.alpn,
        stun: options.stun ?? true,
        timeout_ms: timeoutMs,
        max_peers: options.maxPeers,
      });

      const msg = await readyPromise;
      if (msg.type !== "ready") {
        throw new Error(
          msg.type === "error"
            ? `p2p mesh helper error: ${msg.message}`
            : `unexpected p2p mesh helper message: ${msg.type}`,
        );
      }
      return {
        helper,
        endpointId: msg.endpoint_id,
        addrs: msg.addrs,
      };
    } catch (err) {
      helper.close();
      throw err;
    }
  }

  addPeer(params: {
    peerId: number;
    role: "initiator" | "responder";
    peerEndpointId: string;
    peerAddrs: readonly string[];
    authToken: string;
    timeoutMs?: number;
  }): boolean {
    if (
      this.closed ||
      this.child.stdin.destroyed ||
      !isValidPeerNum(params.peerId) ||
      this.trackedPeerIds.has(params.peerId) ||
      this.trackedPeerIds.size >= this.maxPeers - 1
    ) {
      return false;
    }
    try {
      this.sendControl({
        type: "add_peer",
        peer_id: params.peerId,
        role: params.role,
        peer_endpoint_id: params.peerEndpointId,
        peer_addrs: params.peerAddrs,
        auth_token: params.authToken,
        timeout_ms: params.timeoutMs ?? DEFAULT_P2P_TIMEOUT_MS,
      });
      this.trackedPeerIds.add(params.peerId);
      return true;
    } catch {
      return false;
    }
  }

  removePeer(peerId: number): void {
    this.trackedPeerIds.delete(peerId);
    if (this.closed || this.child.stdin.destroyed) {
      return;
    }
    try {
      this.sendControl({ type: "remove_peer", peer_id: peerId });
    } catch {
      // Ignore write errors during cleanup
    }
  }

  sendPeerFrame(peerId: number, frame: Uint8Array): boolean {
    if (
      this.closed ||
      peerId < 1 ||
      peerId > 65535 ||
      frame.byteLength === 0 ||
      frame.byteLength > P2P_MAX_FRAME_BYTES ||
      this.child.stdin.destroyed
    ) {
      return false;
    }
    const payload = Buffer.allocUnsafe(2 + frame.byteLength);
    payload.writeUInt16BE(peerId, 0);
    payload.set(frame, 2);
    try {
      this.child.stdin.write(encodeIpcFrame(P2P_IPC_TAG_PEER_DATA, payload));
      return true;
    } catch {
      return false;
    }
  }

  sendBroadcastFrame(peerIds: readonly number[], frame: Uint8Array): boolean {
    if (
      this.closed ||
      peerIds.length === 0 ||
      peerIds.length > this.maxPeers - 1 ||
      frame.byteLength === 0 ||
      frame.byteLength > P2P_MAX_FRAME_BYTES ||
      this.child.stdin.destroyed
    ) {
      return false;
    }
    const headerLen = 1 + peerIds.length * 2;
    const payload = Buffer.allocUnsafe(headerLen + frame.byteLength);
    payload[0] = peerIds.length;
    const seen = new Set<number>();
    for (let i = 0; i < peerIds.length; i++) {
      const id = peerIds[i]!;
      if (!isValidPeerNum(id) || seen.has(id)) return false;
      seen.add(id);
      payload.writeUInt16BE(id, 1 + i * 2);
    }
    payload.set(frame, headerLen);
    try {
      this.child.stdin.write(encodeIpcFrame(P2P_IPC_TAG_BROADCAST_DATA, payload));
      return true;
    } catch {
      return false;
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.trackedPeerIds.clear();
    this.failReadyWaiter(new Error("p2p mesh helper closed"));
    try {
      if (!this.child.stdin.destroyed) {
        const closePayload = Buffer.from(JSON.stringify({ type: "close" }), "utf8");
        this.child.stdin.write(encodeIpcFrame(P2P_IPC_TAG_CONTROL, closePayload));
        this.child.stdin.end();
      }
    } catch {
      // Ignore write errors during shutdown
    }
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.killTimer = setTimeout(() => {
        if (this.child.exitCode === null && this.child.signalCode === null) {
          try {
            this.child.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }
      }, 500);
      this.killTimer.unref();
    }
  }

  private sendControl(payload: Record<string, unknown>): void {
    if (this.closed || this.child.stdin.destroyed) {
      throw new Error("p2p mesh helper stdin closed");
    }
    const bytes = Buffer.from(JSON.stringify(payload), "utf8");
    this.child.stdin.write(encodeIpcFrame(P2P_IPC_TAG_CONTROL, bytes));
  }

  private waitForReady(timeoutMs: number): Promise<OutboundHelperControl> {
    if (this.closed) {
      return Promise.reject(new Error("p2p mesh helper is closed"));
    }
    return new Promise<OutboundHelperControl>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.readyWaiter === onResult) {
          this.readyWaiter = null;
        }
        reject(new Error("p2p mesh helper timed out"));
      }, timeoutMs);
      timer.unref();
      const onResult = (msg: OutboundHelperControl | Error) => {
        clearTimeout(timer);
        if (msg instanceof Error) reject(msg);
        else resolve(msg);
      };
      this.readyWaiter = onResult;
    });
  }

  private failReadyWaiter(err: Error): void {
    const waiter = this.readyWaiter;
    if (waiter) {
      this.readyWaiter = null;
      waiter(err);
    }
  }

  private attachListeners(): void {
    this.child.stdin.on("error", () => {});
    this.child.stderr.resume();

    this.child.stdout.on("data", (chunk: Buffer) => {
      if (this.closed) return;
      this.readBuf = this.readBuf.length === 0 ? chunk : Buffer.concat([this.readBuf, chunk]);
      this.drainReadBuffer();
    });

    this.child.on("error", (err) => {
      this.handleUnexpectedClose(`p2p_mesh_spawn_error: ${err.message}`);
    });

    this.child.on("exit", (code, signal) => {
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = null;
      }
      this.handleUnexpectedClose(
        signal ? `p2p_mesh_signal_${signal}` : `p2p_mesh_exit_${code ?? "unknown"}`,
      );
    });
  }

  private drainReadBuffer(): void {
    const maxTotal = 1 + 2 + P2P_MAX_FRAME_BYTES;
    while (this.readBuf.length >= 4 && !this.closed) {
      const totalLen = this.readBuf.readUInt32BE(0);
      if (totalLen < 1 || totalLen > maxTotal) {
        this.handleUnexpectedClose("p2p_mesh_ipc_frame_out_of_bounds");
        return;
      }
      if (this.readBuf.length < 4 + totalLen) {
        return;
      }
      const tag = this.readBuf[4]!;
      const payload = this.readBuf.subarray(5, 4 + totalLen);
      const copy = new Uint8Array(payload.byteLength);
      copy.set(payload);
      this.readBuf = this.readBuf.subarray(4 + totalLen);

      if (tag === P2P_IPC_TAG_CONTROL) {
        if (copy.byteLength > P2P_MAX_CONTROL_BYTES) {
          this.handleUnexpectedClose("p2p_mesh_ipc_control_too_large");
          return;
        }
        let parsed: OutboundHelperControl;
        try {
          parsed = JSON.parse(Buffer.from(copy).toString("utf8")) as OutboundHelperControl;
        } catch {
          this.handleUnexpectedClose("p2p_mesh_ipc_invalid_json");
          return;
        }
        const waiter = this.readyWaiter;
        if (waiter) {
          this.readyWaiter = null;
          waiter(parsed);
          continue;
        }
        if (parsed.type === "peer_connected") {
          this.emit("peer_connected", { peerId: parsed.peer_id, remoteAddr: parsed.remote_addr });
        } else if (parsed.type === "peer_failed") {
          this.trackedPeerIds.delete(parsed.peer_id);
          this.emit("peer_failed", { peerId: parsed.peer_id, message: parsed.message });
        } else if (parsed.type === "peer_disconnected") {
          this.trackedPeerIds.delete(parsed.peer_id);
          this.emit("peer_disconnected", { peerId: parsed.peer_id, reason: parsed.reason });
        } else if (parsed.type === "closed") {
          this.handleUnexpectedClose(parsed.reason || "p2p_mesh_closed");
          return;
        } else if (parsed.type === "error") {
          this.handleUnexpectedClose(`p2p_mesh_error: ${parsed.message}`);
          return;
        }
      } else if (tag === P2P_IPC_TAG_PEER_DATA) {
        if (copy.byteLength < 3) {
          this.handleUnexpectedClose("p2p_mesh_peer_data_too_short");
          return;
        }
        const peerId = (copy[0]! << 8) | copy[1]!;
        const frame = copy.subarray(2);
        this.emit("peer_frame", { peerId, frame });
      } else {
        this.handleUnexpectedClose(`p2p_mesh_ipc_unknown_tag_${tag}`);
        return;
      }
    }
  }

  private handleUnexpectedClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.trackedPeerIds.clear();
    this.failReadyWaiter(new Error(reason));
    try {
      if (!this.child.stdin.destroyed) {
        this.child.stdin.end();
      }
    } catch {
      // Ignore
    }
    this.emit("closed", { reason });
  }
}
