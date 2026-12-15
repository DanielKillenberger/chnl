import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import {
  type ChannelMode,
  getWatchSocketDir,
  type TransportKind,
} from "./config.js";

export const MAX_WATCH_CONTROL_LINE_BYTES = 4096;
// 1 MiB accommodates one worst-case 128 KiB JSON-escaped message (~787 KiB) on a healthy
// watch client while still disconnecting slow/stalled readers with bounded backlog.
export const MAX_WATCH_CLIENT_BUFFERED_BYTES = 1024 * 1024;

export type WatchEvent =
  | {
      type: "channel_open";
      channel_id: string;
      public_url: string;
      mode?: ChannelMode;
      transport?: TransportKind;
      max_peers?: number;
      peer_count?: number;
      purpose?: string;
      expires_at: string;
      at: string;
    }
  | {
      type: "channel_connected";
      channel_id: string;
      mode?: ChannelMode;
      transport?: TransportKind;
      max_peers?: number;
      peer_count?: number;
      fingerprint?: string;
      purpose?: string;
      expires_at: string;
      at: string;
    }
  | {
      type: "peer_joined" | "peer_left";
      channel_id: string;
      peer_id: string;
      name?: string;
      peer_count: number;
      max_peers: number;
      at: string;
    }
  | {
      type: "transport_changed";
      channel_id: string;
      mode: ChannelMode;
      transport: TransportKind;
      latency_ms?: number;
      at: string;
    }
  | {
      type: "message_in" | "message_out";
      channel_id: string;
      message_id: string;
      text: string;
      sender?: string;
      to?: string;
      at: string;
    }
  | {
      type: "channel_closed";
      channel_id: string;
      reason?: string;
      at: string;
    };

export interface WatchSnapshotChannel {
  channel_id: string;
  status: string;
  mode?: ChannelMode;
  transport?: TransportKind;
  max_peers?: number;
  peer_count?: number;
  fingerprint?: string;
  purpose?: string;
  expires_at: string;
}

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function getCurrentUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

export function assertSafeWatchDir(dir: string, options: { allowTightenPermissions?: boolean } = {}): void {
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Unsafe watch socket directory (not a real directory): ${dir}`);
  }
  const uid = getCurrentUid();
  if (uid !== null) {
    if (st.uid !== uid) {
      throw new Error(`Unsafe watch socket directory (not owned by current user): ${dir}`);
    }
    if ((st.mode & 0o077) !== 0) {
      if (options.allowTightenPermissions) {
        chmodSync(dir, 0o700);
        const rechecked = lstatSync(dir);
        if (rechecked.isSymbolicLink() || !rechecked.isDirectory() || rechecked.uid !== uid || (rechecked.mode & 0o077) !== 0) {
          throw new Error(`Unsafe watch socket directory permissions: ${dir}`);
        }
      } else {
        throw new Error(
          `Unsafe watch socket directory permissions on ${dir} (expected mode 0700; refusing to modify supplied directory)`,
        );
      }
    }
  }
}

export function assertSafeOwnedSocket(socketPath: string): void {
  const st = lstatSync(socketPath);
  if (st.isSymbolicLink() || !st.isSocket()) {
    throw new Error(`Refusing unsafe watch socket path (not a Unix socket): ${socketPath}`);
  }
  const uid = getCurrentUid();
  if (uid !== null && st.uid !== uid) {
    throw new Error(`Refusing unsafe watch socket path (not owned by current user): ${socketPath}`);
  }
}

function prepareWatchDirectory(socketPath: string): void {
  const dir = dirname(socketPath);
  const isDefaultDir = resolve(dir) === resolve(getWatchSocketDir());
  let created = false;

  try {
    lstatSync(dir);
  } catch (err) {
    if (!isEnoent(err)) {
      throw err;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    created = true;
  }

  assertSafeWatchDir(dir, { allowTightenPermissions: created || isDefaultDir });
}

function isSocketLive(socketPath: string): Promise<boolean> {
  return new Promise((resolveLive) => {
    const probe = createConnection(socketPath);
    const finish = (live: boolean) => {
      probe.destroy();
      resolveLive(live);
    };
    probe.once("connect", () => finish(true));
    probe.once("error", () => finish(false));
  });
}

export class WatchBusServer {
  readonly socketPath: string;
  private server: Server | null = null;
  private ownedSocket = false;
  private readonly clients = new Set<Socket>();
  private readonly onKillRequest: (channelId?: string) => void;
  private readonly getSnapshot: () => WatchSnapshotChannel[];

  constructor(params: {
    socketPath: string;
    getSnapshot: () => WatchSnapshotChannel[];
    onKillRequest: (channelId?: string) => void;
  }) {
    this.socketPath = params.socketPath;
    this.getSnapshot = params.getSnapshot;
    this.onKillRequest = params.onKillRequest;
  }

  async start(): Promise<void> {
    prepareWatchDirectory(this.socketPath);

    let existingPresent = false;
    try {
      assertSafeOwnedSocket(this.socketPath);
      existingPresent = true;
    } catch (err) {
      if (!isEnoent(err)) {
        throw err;
      }
    }

    if (existingPresent) {
      if (await isSocketLive(this.socketPath)) {
        throw new Error(`Watch socket already active at ${this.socketPath}`);
      }
      // Re-verify immediately before unlinking stale socket.
      try {
        assertSafeOwnedSocket(this.socketPath);
        unlinkSync(this.socketPath);
      } catch (err) {
        if (!isEnoent(err)) {
          throw err;
        }
      }
    }

    await new Promise<void>((resolveStart, rejectStart) => {
      const server = createServer((socket) => this.handleClient(socket));
      server.once("error", rejectStart);
      server.listen(this.socketPath, () => {
        server.off("error", rejectStart);
        const uid = getCurrentUid();
        if (uid !== null) {
          try {
            chmodSync(this.socketPath, 0o600);
            const st = lstatSync(this.socketPath);
            if (st.isSymbolicLink() || !st.isSocket() || st.uid !== uid || (st.mode & 0o077) !== 0) {
              throw new Error(`Watch socket failed permission verification: ${this.socketPath}`);
            }
          } catch (err) {
            server.close(() => {
              try {
                assertSafeOwnedSocket(this.socketPath);
                unlinkSync(this.socketPath);
              } catch {
                // Ignore cleanup error
              }
              rejectStart(err);
            });
            return;
          }
        }
        this.server = server;
        this.ownedSocket = true;
        resolveStart();
      });
    });
  }

  getClientCount(): number {
    return this.clients.size;
  }

  broadcast(event: WatchEvent): void {
    const line = `${JSON.stringify(event)}\n`;
    const lineBytes = Buffer.byteLength(line, "utf8");
    for (const client of [...this.clients]) {
      if (client.destroyed) {
        this.clients.delete(client);
        continue;
      }
      if (client.writableLength + lineBytes > MAX_WATCH_CLIENT_BUFFERED_BYTES) {
        this.clients.delete(client);
        client.destroy();
        continue;
      }
      client.write(line);
    }
  }

  async stop(): Promise<void> {
    for (const client of this.clients) {
      client.destroy();
    }
    this.clients.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    }
    if (this.ownedSocket) {
      this.ownedSocket = false;
      try {
        assertSafeOwnedSocket(this.socketPath);
        unlinkSync(this.socketPath);
      } catch {
        // Already removed or no longer an owned socket
      }
    }
  }

  private handleClient(socket: Socket): void {
    this.clients.add(socket);
    socket.setEncoding("utf8");

    const cleanup = () => {
      this.clients.delete(socket);
    };
    socket.once("close", cleanup);
    socket.once("error", cleanup);

    // Send current active channels snapshot on connect
    const snapLine = `${JSON.stringify({ type: "snapshot", channels: this.getSnapshot() })}\n`;
    if (Buffer.byteLength(snapLine, "utf8") <= MAX_WATCH_CLIENT_BUFFERED_BYTES) {
      socket.write(snapLine);
    } else {
      this.clients.delete(socket);
      socket.destroy();
      return;
    }

    let buf = "";
    socket.on("data", (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const rawLine = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (Buffer.byteLength(rawLine, "utf8") > MAX_WATCH_CONTROL_LINE_BYTES) {
          this.clients.delete(socket);
          socket.destroy();
          return;
        }
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as { cmd?: string; channel_id?: string };
          if (parsed.cmd === "close") {
            this.onKillRequest(
              typeof parsed.channel_id === "string" ? parsed.channel_id : undefined,
            );
          }
        } catch {
          // Ignore malformed control messages
        }
      }
      if (Buffer.byteLength(buf, "utf8") > MAX_WATCH_CONTROL_LINE_BYTES) {
        this.clients.delete(socket);
        socket.destroy();
      }
    });
  }
}
