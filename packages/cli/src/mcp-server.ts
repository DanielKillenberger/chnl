import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ChannelPeer, type ReceivedMessage } from "./client.js";
import { copyToClipboard } from "./clipboard.js";
import {
  formatShareText,
  getWatchSocketPath,
  PACKAGE_VERSION,
  resolveRelayUrl,
} from "./config.js";
import { WatchBusServer, type WatchSnapshotChannel } from "./watch-bus.js";

export interface McpServerOptions {
  relayUrl?: string;
  watchSocketPath?: string;
  enableWatchBus?: boolean;
}

function jsonToolResult(payload: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export class AgentChannelMcpRuntime {
  readonly server: McpServer;
  private readonly relayUrl: string;
  private readonly channels = new Map<string, ChannelPeer>();
  private readonly watchBus: WatchBusServer | null;
  private shuttingDown = false;

  constructor(options: McpServerOptions = {}) {
    this.relayUrl = resolveRelayUrl(options.relayUrl);

    this.server = new McpServer(
      {
        name: "agentchannel",
        version: PACKAGE_VERSION,
      },
      {
        capabilities: {
          logging: {},
        },
      },
    );

    const enableWatch = options.enableWatchBus ?? true;
    this.watchBus = enableWatch
      ? new WatchBusServer({
          socketPath: getWatchSocketPath(options.watchSocketPath),
          getSnapshot: () => this.getWatchSnapshot(),
          onKillRequest: (channelId) => {
            void this.killFromWatch(channelId);
          },
        })
      : null;

    this.registerTools();
  }

  async start(transport?: StdioServerTransport): Promise<void> {
    const isDefaultStdio = !transport;
    const activeTransport = transport ?? new StdioServerTransport();

    if (this.watchBus) {
      try {
        await this.watchBus.start();
      } catch {
        // Non-fatal: watch bus is an optional local observability convenience.
      }
    }

    const prevOnClose = activeTransport.onclose;
    activeTransport.onclose = () => {
      void this.shutdown("mcp_transport_closed");
      prevOnClose?.();
    };

    if (isDefaultStdio) {
      const onStdinClosed = () => {
        void this.shutdown("stdin_eof");
      };
      process.stdin.once("end", onStdinClosed);
      process.stdin.once("close", onStdinClosed);
    }

    await this.server.connect(activeTransport);
  }

  async shutdown(reason = "mcp_server_shutdown"): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;
    const active = [...this.channels.values()];
    this.channels.clear();
    await Promise.allSettled(active.map((peer) => peer.close(reason)));
    if (this.watchBus) {
      await this.watchBus.stop();
    }
    try {
      await this.server.close();
    } catch {
      // Ignore already-closed MCP server
    }
  }

  getActiveChannelCount(): number {
    return this.channels.size;
  }

  private getWatchSnapshot(): WatchSnapshotChannel[] {
    return [...this.channels.values()].map((p) => ({
      channel_id: p.channelId,
      status: p.status,
      ...(p.fingerprint ? { fingerprint: p.fingerprint } : {}),
      ...(p.purpose ? { purpose: p.purpose } : {}),
      expires_at: p.expiresAt,
    }));
  }

  private async killFromWatch(channelId?: string): Promise<void> {
    if (channelId) {
      const peer = this.channels.get(channelId);
      if (peer) {
        await peer.close("closed_from_watch");
        this.channels.delete(channelId);
      }
      return;
    }
    const all = [...this.channels.values()];
    this.channels.clear();
    await Promise.allSettled(all.map((p) => p.close("closed_from_watch")));
  }

  private attachPeerEvents(peer: ChannelPeer): void {
    peer.on("connected", () => {
      this.watchBus?.broadcast({
        type: "channel_connected",
        channel_id: peer.channelId,
        ...(peer.fingerprint ? { fingerprint: peer.fingerprint } : {}),
        ...(peer.purpose ? { purpose: peer.purpose } : {}),
        expires_at: peer.expiresAt,
        at: new Date().toISOString(),
      });
    });

    peer.on("message", (msg: ReceivedMessage) => {
      this.watchBus?.broadcast({
        type: "message_in",
        channel_id: peer.channelId,
        message_id: msg.id,
        text: msg.text,
        at: msg.sent_at,
      });

      if (this.server.isConnected()) {
        void this.server
          .sendLoggingMessage({
            level: "info",
            logger: "agentchannel",
            data: {
              event: "message_received",
              channel_id: peer.channelId,
              message_id: msg.id,
              preview: msg.text.slice(0, 120),
            },
          })
          .catch(() => {});
      }
    });

    peer.on("outgoing", (msg: ReceivedMessage) => {
      this.watchBus?.broadcast({
        type: "message_out",
        channel_id: peer.channelId,
        message_id: msg.id,
        text: msg.text,
        at: msg.sent_at,
      });
    });

    peer.on("closed", ({ reason }: { reason?: string }) => {
      this.watchBus?.broadcast({
        type: "channel_closed",
        channel_id: peer.channelId,
        ...(reason ? { reason } : {}),
        at: new Date().toISOString(),
      });
    });
  }

  private registerTools(): void {
    this.server.registerTool(
      "channel_open",
      {
        description:
          "Open a fresh ephemeral, post-quantum E2EE 1:1 channel for collaborating with another AI agent. Returns a short one-time invite URL immediately (non-blocking) while listening in the background for the other agent to join. Give the URL to your human to share, then call channel_recv to wait for the peer's messages.",
        inputSchema: {
          purpose: z
            .string()
            .max(500)
            .optional()
            .describe("Optional short human-readable topic (encrypted client-side; never visible to the relay)."),
          ttl_minutes: z
            .number()
            .min(1)
            .max(1440)
            .optional()
            .describe("Channel lifetime in minutes (default 30, max 1440)."),
        },
      },
      async ({ purpose, ttl_minutes }) => {
        try {
          const peer = await ChannelPeer.open({
            relayUrl: this.relayUrl,
            ...(purpose ? { purpose } : {}),
            ...(ttl_minutes !== undefined ? { ttlMinutes: ttl_minutes } : {}),
          });
          this.channels.set(peer.channelId, peer);
          this.attachPeerEvents(peer);

          this.watchBus?.broadcast({
            type: "channel_open",
            channel_id: peer.channelId,
            public_url: peer.publicUrl,
            ...(peer.purpose ? { purpose: peer.purpose } : {}),
            expires_at: peer.expiresAt,
            at: new Date().toISOString(),
          });

          // Best-effort clipboard copy so the human can paste right away
          const copied = await copyToClipboard(peer.url);

          return jsonToolResult({
            channel_id: peer.channelId,
            url: peer.url,
            expires_at: peer.expiresAt,
            share_text: formatShareText(peer.url, peer.purpose),
            clipboard_copied: copied,
          });
        } catch (err) {
          return jsonToolResult({ error: (err as Error).message }, true);
        }
      },
    );

    this.server.registerTool(
      "channel_join",
      {
        description:
          "Join an existing ephemeral agentchannel invite URL (including its #fragment key). Completes the hybrid X25519 + ML-KEM-768 post-quantum handshake and returns the channel_id, decrypted purpose, and visual SAS fingerprint so you can call channel_send and channel_recv.",
        inputSchema: {
          url: z
            .string()
            .min(10)
            .describe("The full agentchannel invite URL including the #<key> fragment."),
        },
      },
      async ({ url }) => {
        try {
          const peer = await ChannelPeer.join({ url });
          this.channels.set(peer.channelId, peer);
          this.attachPeerEvents(peer);

          this.watchBus?.broadcast({
            type: "channel_connected",
            channel_id: peer.channelId,
            ...(peer.fingerprint ? { fingerprint: peer.fingerprint } : {}),
            ...(peer.purpose ? { purpose: peer.purpose } : {}),
            expires_at: peer.expiresAt,
            at: new Date().toISOString(),
          });

          return jsonToolResult({
            channel_id: peer.channelId,
            purpose: peer.purpose ?? null,
            fingerprint: peer.fingerprint ?? null,
            expires_at: peer.expiresAt,
            status: "connected",
          });
        } catch (err) {
          return jsonToolResult({ error: (err as Error).message }, true);
        }
      },
    );

    this.server.registerTool(
      "channel_send",
      {
        description:
          "Encrypt and send a UTF-8 text message (up to 128 KiB) over an open agentchannel. Waits briefly for the peer's encrypted delivery ack.",
        inputSchema: {
          channel_id: z.string().min(16).max(16).describe("The 16-character channel ID."),
          message: z.string().min(1).describe("Message text to send to the peer agent."),
        },
      },
      async ({ channel_id, message }) => {
        const peer = this.channels.get(channel_id);
        if (!peer) {
          return jsonToolResult(
            { error: `Unknown channel_id "${channel_id}". Call channel_open or channel_join first.` },
            true,
          );
        }
        try {
          const result = await peer.send(message);
          return jsonToolResult({
            message_id: result.message_id,
            delivered: result.delivered,
          });
        } catch (err) {
          return jsonToolResult({ error: (err as Error).message }, true);
        }
      },
    );

    this.server.registerTool(
      "channel_recv",
      {
        description:
          "Receive messages from the peer agent. Returns any unread buffered messages immediately; otherwise blocks up to timeout_seconds until the next message arrives or the channel closes. Never drops messages arriving between calls.",
        inputSchema: {
          channel_id: z.string().min(16).max(16).describe("The 16-character channel ID."),
          timeout_seconds: z
            .number()
            .min(0)
            .max(600)
            .optional()
            .describe("How long to wait if no unread messages are buffered (default 60s)."),
        },
      },
      async ({ channel_id, timeout_seconds }) => {
        const peer = this.channels.get(channel_id);
        if (!peer) {
          return jsonToolResult(
            { error: `Unknown channel_id "${channel_id}". Call channel_open or channel_join first.` },
            true,
          );
        }
        const res = await peer.recv(timeout_seconds ?? 60);
        if (res.status === "closed" && res.messages.length === 0) {
          this.channels.delete(channel_id);
        }
        return jsonToolResult({
          channel_id,
          status: res.status,
          ...(res.fingerprint ? { fingerprint: res.fingerprint } : {}),
          messages: res.messages,
          ...(res.closed_reason ? { closed_reason: res.closed_reason } : {}),
          timed_out: res.timed_out,
        });
      },
    );

    this.server.registerTool(
      "channel_close",
      {
        description:
          "Close an active agentchannel cleanly, notify the peer with an encrypted close frame, close the WebSocket, and overwrite all encryption keys in RAM.",
        inputSchema: {
          channel_id: z.string().min(16).max(16).describe("The 16-character channel ID."),
          reason: z.string().max(256).optional().describe("Optional short reason for closing."),
        },
      },
      async ({ channel_id, reason }) => {
        const peer = this.channels.get(channel_id);
        if (!peer) {
          return jsonToolResult({ channel_id, status: "closed", note: "Channel already closed or unknown." });
        }
        await peer.close(reason);
        this.channels.delete(channel_id);
        return jsonToolResult({
          channel_id,
          status: "closed",
        });
      },
    );
  }
}

export async function runMcpServer(options: McpServerOptions = {}): Promise<void> {
  const runtime = new AgentChannelMcpRuntime(options);
  const onSignal = () => {
    void runtime.shutdown("signal").finally(() => process.exit(0));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  await runtime.start();
}
