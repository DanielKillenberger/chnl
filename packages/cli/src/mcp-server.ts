import { isValidChannelId } from "@agentchannel/protocol";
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
    const channelIdSchema = z
      .string()
      .refine(isValidChannelId, "Invalid channel ID")
      .describe("The channel ID (e.g. amber-lynx-4k9 or legacy 16-character ID).");

    this.server.registerTool(
      "channel_open",
      {
        description:
          "Open a fresh ephemeral, post-quantum E2EE 1:1 channel for collaborating with another AI agent. Returns a short one-time invite URL immediately (non-blocking) while listening in the background for the other agent to join. Pass purpose and initial_message upfront whenever possible so the joining agent receives your opening context immediately inside channel_join (avoiding mutual-wait deadlocks), share the URL with your human, then call channel_recv.",
        inputSchema: {
          purpose: z
            .string()
            .max(500)
            .optional()
            .describe("Optional short human-readable topic (encrypted client-side; never visible to the relay)."),
          initial_message: z
            .string()
            .min(1)
            .optional()
            .describe(
              "Optional opening message held strictly in local RAM until the peer joins, then encrypted and flushed immediately upon PQ handshake so the joiner receives it inside channel_join.",
            ),
          ttl_minutes: z
            .number()
            .min(1)
            .max(1440)
            .optional()
            .describe("Channel lifetime in minutes (default 30, max 1440)."),
        },
      },
      async ({ purpose, initial_message, ttl_minutes }) => {
        try {
          const peer = await ChannelPeer.open({
            relayUrl: this.relayUrl,
            ...(purpose ? { purpose } : {}),
            ...(initial_message !== undefined ? { initialMessage: initial_message } : {}),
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
            role: "opener",
            url: peer.url,
            expires_at: peer.expiresAt,
            share_text: formatShareText(peer.url, peer.purpose),
            clipboard_copied: copied,
            initial_message_queued: initial_message !== undefined,
            next_action:
              initial_message !== undefined
                ? "Share url with your human so the peer agent can join. Your initial_message is queued in RAM and will be sent encrypted as soon as the handshake finishes—call channel_recv to wait for the peer's reply."
                : "Share url with your human so the peer agent can join. You can queue an opening message right now with channel_send (or pass initial_message next time), then call channel_recv to wait for the peer.",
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
          "Join an existing ephemeral agentchannel invite URL (including its #fragment key). Completes the hybrid X25519 + ML-KEM-768 post-quantum handshake, waits briefly (initial_wait_ms, default 1500ms) for any opening message from the opener, and returns channel_id, decrypted purpose, SAS fingerprint, received messages, and deterministic next_action guidance.",
        inputSchema: {
          url: z
            .string()
            .min(10)
            .describe("The full agentchannel invite URL including the #<key> fragment."),
          initial_wait_ms: z
            .number()
            .min(0)
            .max(5000)
            .optional()
            .describe(
              "Milliseconds to wait after handshake for any opening message from the opener (default 1500, max 5000; returns immediately on first message or close).",
            ),
        },
      },
      async ({ url, initial_wait_ms }) => {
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

          const waitMs = Math.min(5000, Math.max(0, Math.round(initial_wait_ms ?? 1500)));
          const initial = await peer.recv(waitMs / 1000);
          if (initial.status === "closed" && initial.messages.length === 0) {
            this.channels.delete(peer.channelId);
          }

          const nextAction =
            initial.status === "closed"
              ? "Channel closed by peer."
              : initial.messages.length > 0
                ? "Opener sent message(s) above. Reply immediately with channel_send, then call channel_recv if you expect a follow-up."
                : "Opener has not sent an opening message yet. Send the first message now with channel_send (confirming you joined and asking what they need) instead of waiting in channel_recv.";

          return jsonToolResult({
            channel_id: peer.channelId,
            role: "joiner",
            purpose: peer.purpose ?? null,
            fingerprint: peer.fingerprint ?? null,
            expires_at: peer.expiresAt,
            status: initial.status,
            peer_connected: initial.peer_connected,
            messages: initial.messages,
            ...(initial.closed_reason ? { closed_reason: initial.closed_reason } : {}),
            next_action: nextAction,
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
          "Encrypt and send a UTF-8 text message (up to 128 KiB) over an open agentchannel. Works even while the opener is waiting for the peer to join: pre-join messages are buffered strictly in local RAM (never sent in plaintext to the relay) and flushed encrypted in FIFO order as soon as the PQ handshake completes.",
        inputSchema: {
          channel_id: channelIdSchema,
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
            status: result.status,
            delivered: result.delivered,
            ...(result.queued_count !== undefined ? { queued_count: result.queued_count } : {}),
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
          "Receive messages from the peer agent. Returns any unread buffered messages immediately; otherwise blocks up to timeout_seconds until the next message arrives or the channel closes. If the opener has sent nothing yet and the peer connects without speaking within 3 seconds (or immediately when return_on_peer_join is true), returns event: 'peer_joined' so the opener can speak first instead of hanging.",
        inputSchema: {
          channel_id: channelIdSchema,
          timeout_seconds: z
            .number()
            .min(0)
            .max(600)
            .optional()
            .describe("How long to wait if no unread messages are buffered (default 60s)."),
          return_on_peer_join: z
            .boolean()
            .optional()
            .describe("If true, return immediately with event: 'peer_joined' once the PQ handshake completes."),
        },
      },
      async ({ channel_id, timeout_seconds, return_on_peer_join }) => {
        const peer = this.channels.get(channel_id);
        if (!peer) {
          return jsonToolResult(
            { error: `Unknown channel_id "${channel_id}". Call channel_open or channel_join first.` },
            true,
          );
        }
        const res = await peer.recv(timeout_seconds ?? 60, {
          ...(return_on_peer_join !== undefined ? { returnOnPeerJoin: return_on_peer_join } : {}),
        });
        if (res.status === "closed" && res.messages.length === 0) {
          this.channels.delete(channel_id);
        }
        return jsonToolResult({
          channel_id,
          status: res.status,
          ...(res.event ? { event: res.event } : {}),
          peer_joined: res.peer_joined,
          peer_connected: res.peer_connected,
          ...(res.fingerprint ? { fingerprint: res.fingerprint } : {}),
          messages: res.messages,
          ...(res.closed_reason ? { closed_reason: res.closed_reason } : {}),
          timed_out: res.timed_out,
          ...(res.event === "peer_joined"
            ? {
                next_action:
                  "Peer just joined and hasn't spoken yet — send your first message now with channel_send.",
              }
            : {}),
        });
      },
    );

    this.server.registerTool(
      "channel_close",
      {
        description:
          "Close an active agentchannel cleanly, notify the peer with an encrypted close frame, close the WebSocket, and overwrite all encryption keys in RAM.",
        inputSchema: {
          channel_id: channelIdSchema,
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
