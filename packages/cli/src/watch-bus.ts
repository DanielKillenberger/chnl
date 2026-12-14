import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";

export type WatchEvent =
  | {
      type: "channel_open";
      channel_id: string;
      public_url: string;
      purpose?: string;
      expires_at: string;
      at: string;
    }
  | {
      type: "channel_connected";
      channel_id: string;
      fingerprint?: string;
      purpose?: string;
      expires_at: string;
      at: string;
    }
  | {
      type: "message_in" | "message_out";
      channel_id: string;
      message_id: string;
      text: string;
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
  fingerprint?: string;
  purpose?: string;
  expires_at: string;
}

function isSocketLive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createConnection(socketPath);
    const finish = (live: boolean) => {
      probe.destroy();
      resolve(live);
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
    const dir = dirname(this.socketPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore if platform doesn't support chmod
    }
    if (existsSync(this.socketPath)) {
      if (await isSocketLive(this.socketPath)) {
        throw new Error(`Watch socket already active at ${this.socketPath}`);
      }
      try {
        unlinkSync(this.socketPath);
      } catch {
        // Race with another cleanup
      }
    }

    await new Promise<void>((resolve, reject) => {
      const server = createServer((socket) => this.handleClient(socket));
      server.once("error", reject);
      server.listen(this.socketPath, () => {
        server.off("error", reject);
        try {
          chmodSync(this.socketPath, 0o600);
        } catch {
          // Best-effort perms
        }
        this.server = server;
        this.ownedSocket = true;
        resolve();
      });
    });
  }

  broadcast(event: WatchEvent): void {
    const line = `${JSON.stringify(event)}\n`;
    for (const client of this.clients) {
      if (!client.destroyed) {
        client.write(line);
      }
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
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    if (this.ownedSocket) {
      this.ownedSocket = false;
      try {
        unlinkSync(this.socketPath);
      } catch {
        // Already removed
      }
    }
  }

  private handleClient(socket: Socket): void {
    this.clients.add(socket);
    socket.setEncoding("utf8");

    // Send current active channels snapshot on connect
    const snap = { type: "snapshot", channels: this.getSnapshot() };
    socket.write(`${JSON.stringify(snap)}\n`);

    let buf = "";
    socket.on("data", (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as { cmd?: string; channel_id?: string };
          if (parsed.cmd === "close") {
            this.onKillRequest(parsed.channel_id);
          }
        } catch {
          // Ignore malformed control messages
        }
      }
    });

    const cleanup = () => {
      this.clients.delete(socket);
    };
    socket.once("close", cleanup);
    socket.once("error", cleanup);
  }
}
