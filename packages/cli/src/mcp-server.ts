import {
  isValidChannelId,
  MAX_MAX_PEERS,
  MAX_PEER_NAME_CHARS,
  MIN_MAX_PEERS,
  parseInviteUrl,
  zeroBytes,
} from "@agentchannel/protocol";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  ChannelPeer,
  MAX_RECV_BATCH,
  MAX_UNREAD_BYTES,
  MAX_UNREAD_MESSAGES,
  type PeerInfo,
  type ReceivedMessage,
  type RoomRosterEvent,
} from "./client.js";
import { copyToClipboard } from "./clipboard.js";
import {
  type ChannelMode,
  formatShareText,
  getWatchSocketPath,
  PACKAGE_VERSION,
  resolveChannelMode,
  resolveGuardMode,
  resolveRelayUrl,
  type TransportKind,
} from "./config.js";
import { type DlpFinding, redactSecrets, scanSecrets } from "./dlp.js";
import { defaultGuardEvaluator, type GuardEvaluator, type GuardMode } from "./guard.js";
import {
  INBOUND_PROVENANCE_NOTE,
  INBOUND_PROVENANCE_SOURCE,
  sanitizeInboundText,
} from "./hygiene.js";
import { WatchBusServer, type WatchSnapshotChannel } from "./watch-bus.js";
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  WatchHttpServer,
  type WatchSasInfo,
  type WatchTransport,
} from "./watch-http.js";

export const DEFAULT_CLOSED_PEER_RETENTION_MS = 10_000;
const WATCH_COMMAND = "chnl watch";

export function buildWatchHint(watchUrl?: string): string {
  if (watchUrl) {
    return `Always share BOTH the clickable local live viewer (${watchUrl}) AND the terminal command (\`chnl watch\` or \`npx -y chnl-dev watch\`) with your human user right away so they can watch the live conversation and close the channel anytime (q or Ctrl-C kills active channels).`;
  }
  return "Always tell your human user they can run `chnl watch` (or `npx -y chnl-dev watch`) in a terminal to watch the live conversation and close the channel anytime (q or Ctrl-C kills active channels).";
}

export const WATCH_HINT = buildWatchHint();

export interface McpServerOptions {
  relayUrl?: string;
  defaultMode?: ChannelMode;
  defaultGuard?: GuardMode;
  guardEvaluator?: GuardEvaluator;
  approvalTimeoutMs?: number;
  watchSocketPath?: string;
  enableWatchBus?: boolean;
  enableWatchHttp?: boolean;
  closedPeerRetentionMs?: number;
}

interface SanitizedReceivedMessage extends ReceivedMessage {
  readonly sanitized_hidden_chars?: number;
}

interface ChannelGuardState {
  mode: GuardMode;
  readonly approvedInbound: Array<{ message: SanitizedReceivedMessage; bytes: number }>;
  approvedBytes: number;
  droppedInboundCount: number;
  readonly pendingInboundIds: Set<string>;
  readonly inboundWaiters: Set<() => void>;
  readonly standardRecvAborts: Set<AbortController>;
  readonly pendingRosterEvents: RoomRosterEvent[];
  pendingRedactedSend: boolean;
  readonly redactedQueuedIds: Set<string>;
}

function jsonToolResult(payload: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function formatInboundMessages(messages: readonly ReceivedMessage[]): {
  messages: SanitizedReceivedMessage[];
  totalHiddenChars: number;
} {
  let totalHiddenChars = 0;
  const formatted: SanitizedReceivedMessage[] = messages.map((msg) => {
    const existingHidden = (msg as SanitizedReceivedMessage).sanitized_hidden_chars;
    if (existingHidden !== undefined) {
      totalHiddenChars += existingHidden;
      return msg as SanitizedReceivedMessage;
    }
    const hygiene = sanitizeInboundText(msg.text);
    totalHiddenChars += hygiene.sanitized_hidden_chars;
    return {
      ...msg,
      text: hygiene.text,
      ...(hygiene.sanitized_hidden_chars > 0
        ? { sanitized_hidden_chars: hygiene.sanitized_hidden_chars }
        : {}),
    };
  });
  return { messages: formatted, totalHiddenChars };
}

function toPublicFindings(findings: readonly DlpFinding[]) {
  return findings.map((f) => ({
    rule_id: f.rule_id,
    category: f.category,
    label: f.label,
    masked_preview: f.masked_preview,
  }));
}

export class AgentChannelMcpRuntime {
  readonly server: McpServer;
  private readonly relayUrl: string;
  private readonly defaultMode?: ChannelMode;
  private readonly defaultGuard?: GuardMode;
  private readonly guardEvaluator: GuardEvaluator;
  private readonly approvalTimeoutMs: number;
  private readonly closedPeerRetentionMs: number;
  private readonly channels = new Map<string, ChannelPeer>();
  private readonly channelGuards = new Map<string, ChannelGuardState>();
  private readonly pendingChannelIds = new Set<string>();
  private readonly closedEvictionTimers = new Map<ChannelPeer, NodeJS.Timeout>();
  private readonly watchBus: WatchBusServer | null;
  private readonly watchHttp: WatchHttpServer | null;
  private shuttingDown = false;

  constructor(options: McpServerOptions = {}) {
    this.relayUrl = resolveRelayUrl(options.relayUrl);
    this.defaultMode = options.defaultMode;
    this.defaultGuard = options.defaultGuard;
    this.guardEvaluator = options.guardEvaluator ?? defaultGuardEvaluator;
    this.approvalTimeoutMs = Math.max(
      50,
      options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    );
    this.closedPeerRetentionMs = Math.max(
      0,
      options.closedPeerRetentionMs ?? DEFAULT_CLOSED_PEER_RETENTION_MS,
    );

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

    const enableWatchHttp = options.enableWatchHttp ?? true;
    this.watchHttp = enableWatchHttp
      ? new WatchHttpServer({
          onCloseChannel: async (channelId) => {
            await this.killFromWatch(channelId);
          },
          onGuardModeChange: (channelId, mode) => {
            this.handleGuardModeChanged(channelId, mode);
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
    for (const timer of this.closedEvictionTimers.values()) {
      clearTimeout(timer);
    }
    this.closedEvictionTimers.clear();
    this.pendingChannelIds.clear();
    for (const channelId of [...this.channelGuards.keys()]) {
      this.cleanupChannelGuard(channelId);
    }
    const active = [...this.channels.values()];
    this.channels.clear();
    await Promise.allSettled(active.map((peer) => peer.close(reason)));
    if (this.watchBus) {
      await this.watchBus.stop();
    }
    if (this.watchHttp) {
      await this.watchHttp.stop();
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

  getWatchHttpServer(): WatchHttpServer | null {
    return this.watchHttp;
  }

  private createGuardState(mode: GuardMode): ChannelGuardState {
    return {
      mode,
      approvedInbound: [],
      approvedBytes: 0,
      droppedInboundCount: 0,
      pendingInboundIds: new Set<string>(),
      inboundWaiters: new Set<() => void>(),
      standardRecvAborts: new Set<AbortController>(),
      pendingRosterEvents: [],
      pendingRedactedSend: false,
      redactedQueuedIds: new Set<string>(),
    };
  }

  private wakeGuardWaiters(guardState: ChannelGuardState): void {
    for (const wake of [...guardState.inboundWaiters]) {
      guardState.inboundWaiters.delete(wake);
      wake();
    }
  }

  private cleanupChannelGuard(channelId: string): void {
    const guardState = this.channelGuards.get(channelId);
    if (!guardState) {
      return;
    }
    this.channelGuards.delete(channelId);
    guardState.approvedInbound.length = 0;
    guardState.approvedBytes = 0;
    guardState.droppedInboundCount = 0;
    guardState.pendingInboundIds.clear();
    guardState.pendingRosterEvents.length = 0;
    guardState.redactedQueuedIds.clear();
    for (const ctrl of [...guardState.standardRecvAborts]) {
      ctrl.abort();
    }
    guardState.standardRecvAborts.clear();
    this.wakeGuardWaiters(guardState);
  }

  private handleGuardModeChanged(channelId: string, mode: GuardMode): void {
    const peer = this.channels.get(channelId);
    const guardState = this.channelGuards.get(channelId);
    if (!peer || !guardState || peer.status === "closed") {
      return;
    }
    if (guardState.mode === mode) {
      return;
    }
    guardState.mode = mode;

    // Abort any in-flight standard peer.recv() so it transitions cleanly into the strict loop.
    for (const ctrl of [...guardState.standardRecvAborts]) {
      ctrl.abort();
    }

    if (mode === "strict") {
      // Move any unconsumed unread messages into the strict approval queue so nothing bypasses.
      for (const msg of peer.drainUnread()) {
        void this.enqueueStrictInbound(peer, guardState, msg);
      }
    }
    this.wakeGuardWaiters(guardState);
  }

  private pushApprovedInbound(guardState: ChannelGuardState, msg: SanitizedReceivedMessage): void {
    const bytes = Buffer.byteLength(msg.text, "utf8") + 64;
    if (bytes > MAX_UNREAD_BYTES) {
      return;
    }
    while (
      guardState.approvedInbound.length >= MAX_UNREAD_MESSAGES ||
      (guardState.approvedInbound.length > 0 && guardState.approvedBytes + bytes > MAX_UNREAD_BYTES)
    ) {
      const dropped = guardState.approvedInbound.shift();
      if (dropped) {
        guardState.approvedBytes = Math.max(0, guardState.approvedBytes - dropped.bytes);
      }
    }
    guardState.approvedInbound.push({ message: msg, bytes });
    guardState.approvedBytes += bytes;
    this.wakeGuardWaiters(guardState);
  }

  private takeApprovedInbound(
    guardState: ChannelGuardState,
    maxCount = MAX_RECV_BATCH,
  ): SanitizedReceivedMessage[] {
    const count = Math.min(maxCount, guardState.approvedInbound.length);
    if (count <= 0) {
      return [];
    }
    const taken = guardState.approvedInbound.splice(0, count);
    let removed = 0;
    for (const item of taken) {
      removed += item.bytes;
    }
    guardState.approvedBytes = Math.max(0, guardState.approvedBytes - removed);
    return taken.map((entry) => entry.message);
  }

  private emitInboundDelivered(peer: ChannelPeer, msg: SanitizedReceivedMessage): void {
    this.syncWatchHttpConnected(peer);
    const sender = this.formatMessageSender(peer, msg, "in");
    const to = this.formatPeerLabel(msg.to);
    this.watchHttp?.recordMessage(peer.channelId, {
      id: msg.id,
      direction: "in",
      text: msg.text,
      at: msg.sent_at,
      ...(sender ? { sender } : {}),
      ...(to ? { to } : {}),
      ...(msg.sanitized_hidden_chars && msg.sanitized_hidden_chars > 0
        ? { sanitized_hidden_chars: msg.sanitized_hidden_chars }
        : {}),
    });
    this.watchBus?.broadcast({
      type: "message_in",
      channel_id: peer.channelId,
      message_id: msg.id,
      text: msg.text,
      ...(sender ? { sender } : {}),
      ...(to ? { to } : {}),
      at: msg.sent_at,
    });

    if (this.server.isConnected()) {
      // M5: Never emit plaintext previews in default MCP logging notifications.
      void this.server
        .sendLoggingMessage({
          level: "info",
          logger: "agentchannel",
          data: {
            event: "message_received",
            channel_id: peer.channelId,
            length: Buffer.byteLength(msg.text, "utf8"),
          },
        })
        .catch(() => {});
    }
  }

  private async enqueueStrictInbound(
    peer: ChannelPeer,
    guardState: ChannelGuardState,
    rawMsg: ReceivedMessage,
  ): Promise<void> {
    if (this.channels.get(peer.channelId) !== peer || (peer.status as string) === "closed") {
      return;
    }
    const sender = this.formatMessageSender(peer, rawMsg, "in");
    const to = this.formatPeerLabel(rawMsg.to);
    const watchActive = this.watchHttp !== null && this.watchHttp.hasChannel(peer.channelId);

    const decision = await this.guardEvaluator.evaluate({
      channelId: peer.channelId,
      direction: "inbound",
      text: rawMsg.text,
      mode: "strict",
      ...(sender ? { sender } : {}),
      ...(to ? { to } : {}),
      watchActive,
    });

    if (this.channels.get(peer.channelId) !== peer || (peer.status as string) === "closed") {
      return;
    }

    const sanitizedMsg: SanitizedReceivedMessage = {
      ...rawMsg,
      text: decision.text,
      ...(decision.sanitized_hidden_chars && decision.sanitized_hidden_chars > 0
        ? { sanitized_hidden_chars: decision.sanitized_hidden_chars }
        : {}),
    };

    if (decision.action === "allow") {
      this.emitInboundDelivered(peer, sanitizedMsg);
      this.pushApprovedInbound(guardState, sanitizedMsg);
      return;
    }

    if (decision.action === "block" || !this.watchHttp) {
      guardState.droppedInboundCount++;
      this.wakeGuardWaiters(guardState);
      return;
    }

    const enqueued = this.watchHttp.enqueueApproval(peer.channelId, {
      direction: "in",
      preview: sanitizedMsg.text,
      reason: decision.reason ?? "strict_approval_required",
      at: sanitizedMsg.sent_at,
      ...(sender ? { sender } : {}),
      ...(to ? { to } : {}),
      ...(sanitizedMsg.sanitized_hidden_chars
        ? { sanitizedHiddenChars: sanitizedMsg.sanitized_hidden_chars }
        : {}),
    });

    if (!enqueued) {
      guardState.droppedInboundCount++;
      this.wakeGuardWaiters(guardState);
      return;
    }

    guardState.pendingInboundIds.add(enqueued.id);
    this.wakeGuardWaiters(guardState);

    void enqueued.promise.then((resolution) => {
      guardState.pendingInboundIds.delete(enqueued.id);
      if (this.channels.get(peer.channelId) !== peer || peer.status === "closed") {
        this.wakeGuardWaiters(guardState);
        return;
      }
      if (resolution === "allow") {
        this.emitInboundDelivered(peer, sanitizedMsg);
        this.pushApprovedInbound(guardState, sanitizedMsg);
      } else if (resolution === "drop" || resolution === "timeout" || resolution === "cancel") {
        guardState.droppedInboundCount++;
        this.wakeGuardWaiters(guardState);
      } else {
        this.wakeGuardWaiters(guardState);
      }
    });
  }

  private clearEvictionTimer(peer: ChannelPeer): void {
    const timer = this.closedEvictionTimers.get(peer);
    if (timer) {
      clearTimeout(timer);
      this.closedEvictionTimers.delete(peer);
    }
  }

  private deleteChannelIfMatch(channelId: string, peer: ChannelPeer): boolean {
    this.clearEvictionTimer(peer);
    if (this.channels.get(channelId) === peer) {
      this.channels.delete(channelId);
      this.cleanupChannelGuard(channelId);
      return true;
    }
    return false;
  }

  private scheduleClosedEviction(peer: ChannelPeer): void {
    this.clearEvictionTimer(peer);
    if (this.channels.get(peer.channelId) !== peer) {
      peer.clearUnread();
      return;
    }
    if (this.closedPeerRetentionMs === 0) {
      this.deleteChannelIfMatch(peer.channelId, peer);
      peer.clearUnread();
      return;
    }
    const timer = setTimeout(() => {
      this.closedEvictionTimers.delete(peer);
      this.deleteChannelIfMatch(peer.channelId, peer);
      peer.clearUnread();
    }, this.closedPeerRetentionMs);
    timer.unref();
    this.closedEvictionTimers.set(peer, timer);
  }

  private getWatchSnapshot(): WatchSnapshotChannel[] {
    return [...this.channels.values()]
      .filter((p) => p.status !== "closed")
      .map((p) => ({
        channel_id: p.channelId,
        status: p.status,
        mode: p.mode,
        transport: p.transport,
        ...(p.maxPeers > 2 ? { max_peers: p.maxPeers, peer_count: p.peerCount } : {}),
        ...(p.fingerprint ? { fingerprint: p.fingerprint } : {}),
        ...(p.purpose ? { purpose: p.purpose } : {}),
        expires_at: p.expiresAt,
      }));
  }

  private async killFromWatch(channelId?: string): Promise<void> {
    if (channelId) {
      const peer = this.channels.get(channelId);
      if (peer) {
        this.deleteChannelIfMatch(channelId, peer);
        this.watchHttp?.markClosed(channelId, "closed_from_watch");
        await peer.close("closed_from_watch");
      }
      return;
    }
    const all = [...this.channels.entries()];
    for (const [id, peer] of all) {
      this.deleteChannelIfMatch(id, peer);
      this.watchHttp?.markClosed(id, "closed_from_watch");
    }
    await Promise.allSettled(all.map(([, p]) => p.close("closed_from_watch")));
  }

  private getPeerSas(peer: ChannelPeer): WatchSasInfo | undefined {
    if (!peer.sasWords || !peer.sasEmoji || !peer.sasHex) {
      return undefined;
    }
    return {
      words: peer.sasWords,
      emoji: peer.sasEmoji,
      hex: peer.sasHex,
    };
  }

  private toWatchTransport(transport: TransportKind): WatchTransport {
    if (transport === "p2p") return "direct";
    if (transport === "hybrid") return "hybrid";
    return "relay";
  }

  private formatPeerLabel(info?: PeerInfo): string | undefined {
    if (!info) return undefined;
    return info.name ? `${info.name} (${info.peer_id})` : info.peer_id;
  }

  private formatMessageSender(
    peer: ChannelPeer,
    msg: ReceivedMessage,
    direction: "in" | "out",
  ): string | undefined {
    if (direction === "out") {
      if (peer.name) {
        return peer.maxPeers > 2 ? `${peer.name} (${peer.peerId})` : peer.name;
      }
      return peer.maxPeers > 2 ? `You (${peer.peerId})` : undefined;
    }
    return this.formatPeerLabel(msg.from);
  }

  private syncWatchHttpConnected(peer: ChannelPeer): void {
    if (!this.watchHttp || peer.status !== "connected") {
      return;
    }
    const sas = this.getPeerSas(peer);
    this.watchHttp.markConnected(peer.channelId, {
      ...(sas ? { sas } : {}),
      ...(peer.purpose ? { purpose: peer.purpose } : {}),
      expiresAt: peer.expiresAt,
      transport: this.toWatchTransport(peer.transport),
      maxPeers: peer.maxPeers,
      peerCount: peer.peerCount,
    });
  }

  private async ensureWatchHttpReady(): Promise<boolean> {
    if (!this.watchHttp) {
      return false;
    }
    try {
      await this.watchHttp.ensureStarted();
      return true;
    } catch {
      // Non-fatal: local watch HTTP viewer is an observability convenience.
      return false;
    }
  }

  private registerWatchHttpChannelSync(
    peer: ChannelPeer,
    guardMode: GuardMode,
  ): string | undefined {
    if (!this.watchHttp || this.watchHttp.port === null) {
      return undefined;
    }
    try {
      const sas = this.getPeerSas(peer);
      // In strict mode, unread messages are routed through pendingApprovals instead of initialMessages.
      const initialMessages =
        guardMode === "strict"
          ? []
          : peer.peekUnread().map((msg) => {
              const sender = this.formatMessageSender(peer, msg, "in");
              const to = this.formatPeerLabel(msg.to);
              const hygiene = sanitizeInboundText(msg.text);
              return {
                id: msg.id,
                direction: "in" as const,
                text: hygiene.text,
                at: msg.sent_at,
                ...(sender ? { sender } : {}),
                ...(to ? { to } : {}),
                ...(hygiene.sanitized_hidden_chars > 0
                  ? { sanitized_hidden_chars: hygiene.sanitized_hidden_chars }
                  : {}),
              };
            });
      return this.watchHttp.registerChannelSync({
        channelId: peer.channelId,
        status: peer.status,
        ...(peer.purpose ? { purpose: peer.purpose } : {}),
        expiresAt: peer.expiresAt,
        transport: this.toWatchTransport(peer.transport),
        guard: guardMode,
        maxPeers: peer.maxPeers,
        peerCount: peer.peerCount,
        ...(sas ? { sas } : {}),
        ...(peer.closeReason ? { closedReason: peer.closeReason } : {}),
        ...(initialMessages.length > 0 ? { initialMessages } : {}),
      });
    } catch {
      return undefined;
    }
  }

  private attachPeerEvents(peer: ChannelPeer, guardState: ChannelGuardState): void {
    peer.on("connected", () => {
      this.syncWatchHttpConnected(peer);
      this.watchBus?.broadcast({
        type: "channel_connected",
        channel_id: peer.channelId,
        mode: peer.mode,
        transport: peer.transport,
        ...(peer.maxPeers > 2 ? { max_peers: peer.maxPeers, peer_count: peer.peerCount } : {}),
        ...(peer.fingerprint ? { fingerprint: peer.fingerprint } : {}),
        ...(peer.purpose ? { purpose: peer.purpose } : {}),
        expires_at: peer.expiresAt,
        at: new Date().toISOString(),
      });
      this.wakeGuardWaiters(guardState);
    });

    peer.on(
      "peer_joined",
      (ev: { peer_id: string; name?: string; peer_count: number; max_peers: number; at: string }) => {
        this.watchHttp?.recordPeerEvent(
          peer.channelId,
          "peer_joined",
          { peer_id: ev.peer_id, ...(ev.name ? { name: ev.name } : {}) },
          ev.peer_count,
        );
        this.watchBus?.broadcast({
          type: "peer_joined",
          channel_id: peer.channelId,
          peer_id: ev.peer_id,
          ...(ev.name ? { name: ev.name } : {}),
          peer_count: ev.peer_count,
          max_peers: ev.max_peers,
          at: ev.at,
        });
        if (guardState.mode === "strict") {
          guardState.pendingRosterEvents.push({
            type: "peer_joined",
            peer_id: ev.peer_id,
            ...(ev.name ? { name: ev.name } : {}),
            at: ev.at,
          });
          this.wakeGuardWaiters(guardState);
        }
      },
    );

    peer.on(
      "peer_left",
      (ev: { peer_id: string; name?: string; peer_count: number; max_peers: number; at: string }) => {
        this.watchHttp?.recordPeerEvent(
          peer.channelId,
          "peer_left",
          { peer_id: ev.peer_id, ...(ev.name ? { name: ev.name } : {}) },
          ev.peer_count,
        );
        this.watchBus?.broadcast({
          type: "peer_left",
          channel_id: peer.channelId,
          peer_id: ev.peer_id,
          ...(ev.name ? { name: ev.name } : {}),
          peer_count: ev.peer_count,
          max_peers: ev.max_peers,
          at: ev.at,
        });
        if (guardState.mode === "strict") {
          guardState.pendingRosterEvents.push({
            type: "peer_left",
            peer_id: ev.peer_id,
            ...(ev.name ? { name: ev.name } : {}),
            at: ev.at,
          });
          this.wakeGuardWaiters(guardState);
        }
      },
    );

    peer.on(
      "transport",
      ({ transport, latency_ms }: { transport: TransportKind; latency_ms?: number }) => {
        this.watchHttp?.updateTransport(peer.channelId, this.toWatchTransport(transport));
        this.watchBus?.broadcast({
          type: "transport_changed",
          channel_id: peer.channelId,
          mode: peer.mode,
          transport,
          ...(latency_ms !== undefined ? { latency_ms } : {}),
          at: new Date().toISOString(),
        });
      },
    );

    peer.on("message", (msg: ReceivedMessage) => {
      if (guardState.mode === "strict") {
        // Drain unread synchronously before ChannelPeer wakes any recvWaiter so unapproved
        // plaintext never leaks out of peer.recv().
        const drained = peer.drainUnread();
        const items = drained.length > 0 ? drained : [msg];
        for (const item of items) {
          void this.enqueueStrictInbound(peer, guardState, item);
        }
        return;
      }

      const hygiene = sanitizeInboundText(msg.text);
      const sanitizedMsg: SanitizedReceivedMessage = {
        ...msg,
        text: hygiene.text,
        ...(hygiene.sanitized_hidden_chars > 0
          ? { sanitized_hidden_chars: hygiene.sanitized_hidden_chars }
          : {}),
      };
      this.emitInboundDelivered(peer, sanitizedMsg);
    });

    peer.on("outgoing", (msg: ReceivedMessage) => {
      this.syncWatchHttpConnected(peer);
      const sender = this.formatMessageSender(peer, msg, "out");
      const to = this.formatPeerLabel(msg.to);
      const wasRedacted =
        guardState.pendingRedactedSend || guardState.redactedQueuedIds.delete(msg.id);
      if (guardState.pendingRedactedSend) {
        guardState.pendingRedactedSend = false;
      }
      this.watchHttp?.recordMessage(peer.channelId, {
        id: msg.id,
        direction: "out",
        text: msg.text,
        at: msg.sent_at,
        ...(sender ? { sender } : {}),
        ...(to ? { to } : {}),
        ...(wasRedacted ? { redacted: true } : {}),
      });
      this.watchBus?.broadcast({
        type: "message_out",
        channel_id: peer.channelId,
        message_id: msg.id,
        text: msg.text,
        ...(sender ? { sender } : {}),
        ...(to ? { to } : {}),
        at: msg.sent_at,
      });
    });

    peer.on("closed", ({ reason }: { reason?: string }) => {
      this.watchHttp?.markClosed(peer.channelId, reason);
      this.watchBus?.broadcast({
        type: "channel_closed",
        channel_id: peer.channelId,
        ...(reason ? { reason } : {}),
        at: new Date().toISOString(),
      });
      this.wakeGuardWaiters(guardState);
      this.scheduleClosedEviction(peer);
    });

    if (peer.status === "connected" && peer.transport !== "relay") {
      this.watchHttp?.updateTransport(peer.channelId, this.toWatchTransport(peer.transport));
    }

    if (peer.status === "closed") {
      this.watchHttp?.markClosed(peer.channelId, peer.closeReason);
      this.scheduleClosedEviction(peer);
    }
  }

  private waitForGuardWake(guardState: ChannelGuardState, maxWaitMs: number): Promise<void> {
    if (maxWaitMs <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        guardState.inboundWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, maxWaitMs);
      timer.unref();
      guardState.inboundWaiters.add(done);
    });
  }

  private registerTools(): void {
    const channelIdSchema = z
      .string()
      .refine(isValidChannelId, "Invalid channel ID")
      .describe("The channel ID (e.g. amber-lynx-4k9 or legacy 16-character ID).");

    const guardSchema = z
      .enum(["standard", "strict"])
      .optional()
      .describe(
        'Local guard mode: "standard" (default; outbound secret/PII firewall + inbound stealth-Unicode hygiene) or "strict" (pauses every outbound and inbound message in the local Watch UI for human approval).',
      );

    this.server.registerTool(
      "channel_open",
      {
        description:
          "Open a fresh ephemeral, post-quantum E2EE 1:1 channel (default max_peers=2) or multi-agent room (max_peers=3..16) for collaborating with other AI agents. Returns a short invite URL immediately (non-blocking) while listening in the background, along with a local browser watch_url and watch_command. Outbound messages run through the local secret/PII firewall (guard: 'standard' default, or 'strict' for per-message Watch UI human approval). Pass purpose, name, and initial_message upfront whenever possible (in standard mode) so joining agents receive your opening context immediately inside channel_join. Share the invite URL with your human AND always share both the clickable local watch_url and `chnl watch` (`npx -y chnl-dev watch`, q or Ctrl-C closes active channels) right away so they can watch live and close the channel anytime, then call channel_recv.",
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
              "Optional opening message held strictly in local RAM until the first peer joins, then encrypted and flushed immediately upon PQ handshake (scanned locally for secrets; omitted in strict mode).",
            ),
          ttl_minutes: z
            .number()
            .min(1)
            .max(1440)
            .optional()
            .describe("Channel lifetime in minutes (default 30, max 1440)."),
          max_peers: z
            .number()
            .int()
            .min(MIN_MAX_PEERS)
            .max(MAX_MAX_PEERS)
            .optional()
            .describe("Maximum number of agents in the room: 2 (default 1:1 channel) up to 16 (multi-agent room with Pairwise PQ Sender Keys)."),
          name: z
            .string()
            .max(MAX_PEER_NAME_CHARS)
            .optional()
            .describe("Optional short agent display label (e.g. 'claude-api'); encrypted end-to-end and never visible to the relay."),
          mode: z
            .enum(["p2p", "relay"])
            .optional()
            .describe(
              'Transport mode: "p2p" (default; starts on chnl.dev blind relay and automatically upgrades eligible pairs to direct QUIC P2P with per-pair relay fallback) or "relay" (IP-private; never spawns P2P helper or exchanges IP candidates).',
            ),
          guard: guardSchema,
        },
      },
      async ({ purpose, initial_message, ttl_minutes, max_peers, name, mode, guard }) => {
        try {
          if (this.shuttingDown) {
            return jsonToolResult({ error: "MCP server is shutting down" }, true);
          }

          const effectiveMode = resolveChannelMode(mode ?? this.defaultMode);
          const effectiveGuard = resolveGuardMode(guard ?? this.defaultGuard);

          if (effectiveGuard === "strict" && initial_message !== undefined) {
            return jsonToolResult({
              blocked: true,
              reason: "strict_guard_requires_channel_send",
              error:
                "Strict guard requires Watch UI approval for every outbound message. Call channel_open without initial_message, share watch_url with your human, then send via channel_send.",
            });
          }

          // Scan purpose and initial_message locally before sealing or queueing anything.
          if (purpose) {
            const purposeScan = scanSecrets(purpose);
            if (purposeScan.detected) {
              return jsonToolResult({
                blocked: true,
                reason: "secret_detected",
                field: "purpose",
                findings: toPublicFindings(purposeScan.findings),
                redacted_preview: purposeScan.redacted_preview,
              });
            }
          }

          if (initial_message !== undefined) {
            const initDecision = await this.guardEvaluator.evaluate({
              channelId: "pending-open",
              direction: "outbound",
              text: initial_message,
              mode: effectiveGuard,
              watchActive: false,
            });
            if (initDecision.action !== "allow") {
              return jsonToolResult({
                blocked: true,
                reason: initDecision.reason ?? "secret_detected",
                field: "initial_message",
                findings: toPublicFindings(initDecision.findings),
                ...(initDecision.redacted_preview !== undefined
                  ? { redacted_preview: initDecision.redacted_preview }
                  : {}),
              });
            }
          }

          if (effectiveGuard === "strict") {
            const watchReady = await this.ensureWatchHttpReady();
            if (!watchReady) {
              return jsonToolResult(
                {
                  blocked: true,
                  reason: "strict_watch_unavailable",
                  error:
                    "Strict guard requires the local Watch UI server (127.0.0.1) to be active, but it is disabled or could not start.",
                },
                true,
              );
            }
          }

          const peer = await ChannelPeer.open({
            relayUrl: this.relayUrl,
            mode: effectiveMode,
            ...(purpose ? { purpose } : {}),
            ...(initial_message !== undefined ? { initialMessage: initial_message } : {}),
            ...(ttl_minutes !== undefined ? { ttlMinutes: ttl_minutes } : {}),
            ...(max_peers !== undefined ? { maxPeers: max_peers } : {}),
            ...(name ? { name } : {}),
          });

          if (peer.status === "closed") {
            return jsonToolResult(
              {
                error: peer.closeReason
                  ? `Channel closed during open: ${peer.closeReason}`
                  : "Channel closed during open",
              },
              true,
            );
          }

          if (
            this.shuttingDown ||
            this.channels.has(peer.channelId) ||
            this.pendingChannelIds.has(peer.channelId)
          ) {
            await peer.close("duplicate_channel_id");
            return jsonToolResult(
              {
                error: `Channel ID "${peer.channelId}" is already active or pending in this MCP session. Close the existing channel or retry.`,
              },
              true,
            );
          }

          const guardState = this.createGuardState(effectiveGuard);
          this.channels.set(peer.channelId, peer);
          this.channelGuards.set(peer.channelId, guardState);
          await this.ensureWatchHttpReady();
          if (this.shuttingDown) {
            this.deleteChannelIfMatch(peer.channelId, peer);
            await peer.close("mcp_server_shutdown");
            return jsonToolResult({ error: "MCP server is shutting down" }, true);
          }
          const watchUrl = this.registerWatchHttpChannelSync(peer, effectiveGuard);
          if (effectiveGuard === "strict" && !watchUrl) {
            this.deleteChannelIfMatch(peer.channelId, peer);
            await peer.close("strict_watch_unavailable");
            return jsonToolResult(
              {
                blocked: true,
                reason: "strict_watch_unavailable",
                error: "Strict guard requires the local Watch UI server to register the channel.",
              },
              true,
            );
          }
          this.attachPeerEvents(peer, guardState);

          this.watchBus?.broadcast({
            type: "channel_open",
            channel_id: peer.channelId,
            public_url: peer.publicUrl,
            mode: peer.mode,
            transport: peer.transport,
            ...(peer.maxPeers > 2 ? { max_peers: peer.maxPeers, peer_count: peer.peerCount } : {}),
            ...(peer.purpose ? { purpose: peer.purpose } : {}),
            expires_at: peer.expiresAt,
            at: new Date().toISOString(),
          });

          const inviteUrl = peer.url;
          const shareText = formatShareText(inviteUrl, peer.purpose);
          // L3: Release the full #key invite string from ChannelPeer once handed off.
          peer.releaseInviteUrl();

          // Best-effort clipboard copy so the human can paste right away
          const copied = await copyToClipboard(inviteUrl);

          const watchGuidance = watchUrl
            ? "and share both watch_url and `chnl watch` (`npx -y chnl-dev watch`) so they can watch live"
            : "and tell them they can run `chnl watch` (`npx -y chnl-dev watch`) to watch live";

          return jsonToolResult({
            channel_id: peer.channelId,
            role: "opener",
            peer_id: peer.peerId,
            max_peers: peer.maxPeers,
            ...(peer.name ? { name: peer.name } : {}),
            ...(peer.maxPeers > 2 ? { peers: peer.peers } : {}),
            mode: peer.mode,
            guard: effectiveGuard,
            transport: peer.transport,
            url: inviteUrl,
            expires_at: peer.expiresAt,
            share_text: shareText,
            clipboard_copied: copied,
            initial_message_queued: initial_message !== undefined,
            ...(watchUrl ? { watch_url: watchUrl } : {}),
            watch_command: WATCH_COMMAND,
            watch_hint: buildWatchHint(watchUrl),
            next_action:
              effectiveGuard === "strict"
                ? `Strict guard is active: every outbound and inbound message requires approval in watch_url. Share url and watch_url with your human first, then send via channel_send or wait with channel_recv.`
                : initial_message !== undefined
                  ? `Share url with your human so the peer agent(s) can join, ${watchGuidance}. Your initial_message is queued in RAM and will be sent encrypted as soon as the handshake finishes—call channel_recv to wait for replies.`
                  : `Share url with your human so the peer agent(s) can join, ${watchGuidance}. You can queue an opening message right now with channel_send (or pass initial_message next time), then call channel_recv to wait for peers.`,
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
          "Join an existing ephemeral agentchannel invite URL (1:1 or 3..16 peer room, including its #fragment key). Completes hybrid X25519 + ML-KEM-768 PQ handshakes (and Sender Key distribution in multi-agent rooms), waits briefly (initial_wait_ms, default 1500ms) for any opening message, and returns channel_id, peer_id, max_peers, authenticated peers roster, decrypted purpose, SAS fingerprint, guard mode, watch_url, watch_command, watch_hint, received messages (with Layer 1 stealth-Unicode hygiene and external_peer provenance), and deterministic next_action guidance. In strict guard mode, initial messages pause in the local Watch UI for human approval before delivery via channel_recv. Always share both the clickable local watch_url and `chnl watch` (`npx -y chnl-dev watch`, q or Ctrl-C closes active channels) with your human user right away.",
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
          name: z
            .string()
            .max(MAX_PEER_NAME_CHARS)
            .optional()
            .describe("Optional short agent display label (e.g. 'codex-web'); encrypted end-to-end and never visible to the relay."),
          mode: z
            .enum(["p2p", "relay"])
            .optional()
            .describe(
              'Transport mode: "p2p" (default; upgrades eligible pairs to direct QUIC P2P with per-pair blind-relay fallback) or "relay" (IP-private; never spawns P2P helper or exchanges IP candidates).',
            ),
          guard: guardSchema,
        },
      },
      async ({ url, initial_wait_ms, name, mode, guard }) => {
        let reservedChannelId: string | null = null;
        try {
          if (this.shuttingDown) {
            return jsonToolResult({ error: "MCP server is shutting down" }, true);
          }

          const effectiveMode = resolveChannelMode(mode ?? this.defaultMode);
          const effectiveGuard = resolveGuardMode(guard ?? this.defaultGuard);
          if (effectiveGuard === "strict") {
            const watchReady = await this.ensureWatchHttpReady();
            if (!watchReady) {
              return jsonToolResult(
                {
                  blocked: true,
                  reason: "strict_watch_unavailable",
                  error:
                    "Strict guard requires the local Watch UI server (127.0.0.1) to be active, but it is disabled or could not start.",
                },
                true,
              );
            }
          }

          const parsed = parseInviteUrl(url);
          const candidateId = parsed.channelId;
          zeroBytes(parsed.psk);

          if (this.channels.has(candidateId) || this.pendingChannelIds.has(candidateId)) {
            return jsonToolResult(
              {
                error: `Channel ID "${candidateId}" is already active or being joined in this MCP session. Close the existing channel first.`,
              },
              true,
            );
          }

          this.pendingChannelIds.add(candidateId);
          reservedChannelId = candidateId;

          const peer = await ChannelPeer.join({
            url,
            mode: effectiveMode,
            ...(name ? { name } : {}),
          });

          if (this.shuttingDown || this.channels.has(peer.channelId)) {
            await peer.close("duplicate_channel_id");
            return jsonToolResult(
              {
                error: `Channel ID "${peer.channelId}" is already active in this MCP session.`,
              },
              true,
            );
          }

          const guardState = this.createGuardState(effectiveGuard);
          this.channels.set(peer.channelId, peer);
          this.channelGuards.set(peer.channelId, guardState);
          this.pendingChannelIds.delete(candidateId);
          reservedChannelId = null;
          await this.ensureWatchHttpReady();
          if (this.shuttingDown) {
            this.deleteChannelIfMatch(peer.channelId, peer);
            await peer.close("mcp_server_shutdown");
            return jsonToolResult({ error: "MCP server is shutting down" }, true);
          }

          // Register watch channel and attach listeners in the same synchronous turn so
          // unread + subsequent events have zero overlap and zero missed messages.
          const watchUrl = this.registerWatchHttpChannelSync(peer, effectiveGuard);
          if (effectiveGuard === "strict" && !watchUrl) {
            this.deleteChannelIfMatch(peer.channelId, peer);
            await peer.close("strict_watch_unavailable");
            return jsonToolResult(
              {
                blocked: true,
                reason: "strict_watch_unavailable",
                error: "Strict guard requires the local Watch UI server to register the channel.",
              },
              true,
            );
          }

          if (effectiveGuard === "strict") {
            const earlyMessages = peer.drainUnread();
            this.attachPeerEvents(peer, guardState);
            for (const early of earlyMessages) {
              await this.enqueueStrictInbound(peer, guardState, early);
            }
          } else {
            this.attachPeerEvents(peer, guardState);
          }

          this.watchBus?.broadcast({
            type: "channel_connected",
            channel_id: peer.channelId,
            mode: peer.mode,
            transport: peer.transport,
            ...(peer.maxPeers > 2 ? { max_peers: peer.maxPeers, peer_count: peer.peerCount } : {}),
            ...(peer.fingerprint ? { fingerprint: peer.fingerprint } : {}),
            ...(peer.purpose ? { purpose: peer.purpose } : {}),
            expires_at: peer.expiresAt,
            at: new Date().toISOString(),
          });

          const waitMs = Math.min(5000, Math.max(0, Math.round(initial_wait_ms ?? 1500)));

          if (effectiveGuard === "strict") {
            // Wait briefly for any opener initial_message to arrive and enter the Watch UI
            // approval queue, then return watch_url without deadlocking or leaking unapproved text.
            if (guardState.pendingInboundIds.size === 0 && waitMs > 0 && peer.status !== "closed") {
              await this.waitForGuardWake(guardState, Math.min(waitMs, 500));
            }
            const pendingCount = guardState.pendingInboundIds.size;
            const nextAction =
              peer.status === "closed"
                ? "Channel closed by peer."
                : pendingCount > 0
                  ? `Strict guard is active: ${pendingCount} opening message(s) are paused in the local Watch UI awaiting human approval. Share watch_url with your human right away, then call channel_recv to receive approved messages.`
                  : "Strict guard is active: share watch_url with your human right away so they can approve outbound/inbound messages, then call channel_send or channel_recv.";

            return jsonToolResult({
              channel_id: peer.channelId,
              role: "joiner",
              peer_id: peer.peerId,
              max_peers: peer.maxPeers,
              ...(peer.name ? { name: peer.name } : {}),
              peers: peer.peers,
              mode: peer.mode,
              guard: effectiveGuard,
              transport: peer.transport,
              purpose: peer.purpose ?? null,
              fingerprint: peer.fingerprint ?? null,
              fingerprint_hex: peer.sasHex ?? null,
              expires_at: peer.expiresAt,
              status: peer.status,
              peer_connected: peer.status === "connected",
              messages: [],
              pending_approvals: pendingCount,
              ...(peer.closeReason ? { closed_reason: peer.closeReason } : {}),
              ...(watchUrl ? { watch_url: watchUrl } : {}),
              watch_command: WATCH_COMMAND,
              watch_hint: buildWatchHint(watchUrl),
              next_action: nextAction,
            });
          }

          const initial = await peer.recv(waitMs / 1000);
          if (initial.status === "closed" && initial.messages.length === 0 && peer.unreadCount === 0) {
            this.deleteChannelIfMatch(peer.channelId, peer);
            peer.clearUnread();
          }

          const { messages: sanitizedMessages, totalHiddenChars } = formatInboundMessages(
            initial.messages,
          );

          const nextAction =
            initial.status === "closed"
              ? "Channel closed by peer."
              : sanitizedMessages.length > 0
                ? "Message(s) received above. Reply immediately with channel_send (use optional `to` in multi-agent rooms to direct a reply), then call channel_recv if you expect a follow-up."
                : "No opening message arrived yet. Send the first message now with channel_send (confirming you joined and asking what they need) instead of waiting in channel_recv.";

          return jsonToolResult({
            channel_id: peer.channelId,
            role: "joiner",
            peer_id: peer.peerId,
            max_peers: peer.maxPeers,
            ...(peer.name ? { name: peer.name } : {}),
            peers: peer.peers,
            mode: peer.mode,
            guard: effectiveGuard,
            transport: peer.transport,
            purpose: peer.purpose ?? null,
            fingerprint: peer.fingerprint ?? null,
            fingerprint_hex: peer.sasHex ?? null,
            expires_at: peer.expiresAt,
            status: initial.status,
            peer_connected: initial.peer_connected,
            ...(sanitizedMessages.length > 0
              ? {
                  source: INBOUND_PROVENANCE_SOURCE,
                  provenance_note: INBOUND_PROVENANCE_NOTE,
                }
              : {}),
            ...(totalHiddenChars > 0 ? { sanitized_hidden_chars: totalHiddenChars } : {}),
            messages: sanitizedMessages,
            ...(initial.events && initial.events.length > 0 ? { events: initial.events } : {}),
            ...(initial.closed_reason ? { closed_reason: initial.closed_reason } : {}),
            ...(watchUrl ? { watch_url: watchUrl } : {}),
            watch_command: WATCH_COMMAND,
            watch_hint: buildWatchHint(watchUrl),
            next_action: nextAction,
          });
        } catch (err) {
          return jsonToolResult({ error: (err as Error).message }, true);
        } finally {
          if (reservedChannelId !== null) {
            this.pendingChannelIds.delete(reservedChannelId);
          }
        }
      },
    );

    this.server.registerTool(
      "channel_send",
      {
        description:
          "Scan locally for secrets/PII, then encrypt and send a UTF-8 text message (up to 128 KiB) over an open agentchannel. If secrets are detected: pass redact=true to automatically replace matched secrets with [REDACTED:<rule-id>] and send cleanly; otherwise, if the local Watch UI is active the message pauses for human Redact & Send / Allow Once / Cancel approval (or refuses cleanly without encrypting if headless/cancelled/timed out). In strict guard mode every outbound message pauses in Watch UI for human approval. In multi-agent rooms, omit `to` to broadcast once via your Sender Key, or pass `to` (`peer_id` or peer `name`) to send an encrypted direct message to a single peer.",
        inputSchema: {
          channel_id: channelIdSchema,
          message: z.string().min(1).describe("Message text to send."),
          to: z
            .string()
            .min(1)
            .max(MAX_PEER_NAME_CHARS)
            .optional()
            .describe("Optional recipient peer_id (e.g. 'p2') or display name to direct the message to one peer in a multi-agent room; omit to broadcast."),
          redact: z
            .boolean()
            .optional()
            .describe(
              "If true and outbound secret scanning detects credentials, automatically redact matched secret spans with [REDACTED:<rule-id>] before encrypting and sending.",
            ),
        },
      },
      async ({ channel_id, message, to, redact }) => {
        const peer = this.channels.get(channel_id);
        const guardState = this.channelGuards.get(channel_id);
        if (!peer || !guardState) {
          return jsonToolResult(
            { error: `Unknown channel_id "${channel_id}". Call channel_open or channel_join first.` },
            true,
          );
        }
        try {
          const watchActive = this.watchHttp !== null && this.watchHttp.hasChannel(channel_id);
          const sender = this.formatMessageSender(
            peer,
            { id: "", text: "", sent_at: "" },
            "out",
          );
          const decision = await this.guardEvaluator.evaluate({
            channelId: channel_id,
            direction: "outbound",
            text: message,
            mode: guardState.mode,
            ...(sender ? { sender } : {}),
            ...(to ? { to } : {}),
            redactRequested: redact === true,
            watchActive,
          });

          const publicFindings = toPublicFindings(decision.findings);
          let textToSend = decision.text;
          let wasRedacted = decision.action === "redact" || (redact === true && decision.findings.length > 0);
          let approvalDecision: string | undefined;

          if (decision.action === "block") {
            return jsonToolResult({
              blocked: true,
              reason: decision.reason ?? "secret_detected",
              ...(publicFindings.length > 0 ? { findings: publicFindings } : {}),
              ...(decision.redacted_preview !== undefined
                ? { redacted_preview: decision.redacted_preview }
                : {}),
            });
          }

          if (decision.action === "hold") {
            if (!this.watchHttp || !this.watchHttp.hasChannel(channel_id)) {
              return jsonToolResult({
                blocked: true,
                reason: decision.reason ?? "secret_detected",
                ...(publicFindings.length > 0 ? { findings: publicFindings } : {}),
                ...(decision.redacted_preview !== undefined
                  ? { redacted_preview: decision.redacted_preview }
                  : {}),
              });
            }

            // NEVER pass raw outbound secrets to Watch UI SSE — always send redacted_preview when DLP matched.
            const safePreview =
              decision.findings.length > 0
                ? (decision.redacted_preview ?? redactSecrets(message).text)
                : decision.text;
            const canRedact = decision.findings.length > 0 && redact !== true;

            const enqueued = this.watchHttp.enqueueApproval(channel_id, {
              direction: "out",
              preview: safePreview,
              reason: decision.reason ?? "approval_required",
              ...(sender ? { sender } : {}),
              ...(to ? { to } : {}),
              ...(publicFindings.length > 0 ? { findings: publicFindings } : {}),
              canRedact,
              timeoutMs: this.approvalTimeoutMs,
            });

            if (!enqueued) {
              return jsonToolResult({
                blocked: true,
                reason: decision.reason ?? "approval_queue_full",
                ...(publicFindings.length > 0 ? { findings: publicFindings } : {}),
                ...(decision.redacted_preview !== undefined
                  ? { redacted_preview: decision.redacted_preview }
                  : {}),
              });
            }

            const resolution = await enqueued.promise;
            if (resolution === "redact") {
              textToSend = decision.redacted_preview ?? redactSecrets(message).text;
              wasRedacted = true;
              approvalDecision = "redact";
            } else if (resolution === "allow") {
              textToSend = decision.text;
              approvalDecision = "allow";
            } else {
              return jsonToolResult({
                blocked: true,
                reason: decision.findings.length > 0 ? "secret_detected" : "approval_denied",
                decision: resolution,
                ...(publicFindings.length > 0 ? { findings: publicFindings } : {}),
                ...(decision.redacted_preview !== undefined
                  ? { redacted_preview: decision.redacted_preview }
                  : {}),
              });
            }

            // Re-verify channel is still active after awaiting human approval.
            if (this.channels.get(channel_id) !== peer || peer.status === "closed") {
              return jsonToolResult({
                blocked: true,
                reason: "channel_closed",
                decision: "channel_closed",
              });
            }
          }

          let result;
          guardState.pendingRedactedSend = wasRedacted;
          try {
            result = await peer.send(textToSend, to !== undefined ? { to } : undefined);
            if (wasRedacted && result.status === "queued_until_peer_joins") {
              guardState.redactedQueuedIds.add(result.message_id);
            }
          } finally {
            guardState.pendingRedactedSend = false;
          }

          return jsonToolResult({
            message_id: result.message_id,
            status: result.status,
            delivered: result.delivered,
            transport: result.transport,
            ...(result.to ? { to: result.to } : {}),
            ...(result.recipient_count !== undefined ? { recipient_count: result.recipient_count } : {}),
            ...(result.queued_count !== undefined ? { queued_count: result.queued_count } : {}),
            ...(wasRedacted ? { redacted: true } : {}),
            ...(approvalDecision ? { approved: true, approval_decision: approvalDecision } : {}),
            ...(publicFindings.length > 0 ? { findings: publicFindings } : {}),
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
          "Receive messages and roster events (`peer_joined`, `peer_left`) from the channel or room. Applies Layer 1 stealth-Unicode hygiene and external_peer provenance framing. In strict guard mode, waits until pending inbound messages are approved or dropped in the local Watch UI. Returns unread buffered messages/events immediately; otherwise blocks up to timeout_seconds until the next approved message, roster change, or close. In multi-agent rooms, each message includes `from: { peer_id, name? }` and optional `to` if targeted.",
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
        const guardState = this.channelGuards.get(channel_id);
        if (!peer || !guardState) {
          return jsonToolResult(
            { error: `Unknown channel_id "${channel_id}". Call channel_open or channel_join first.` },
            true,
          );
        }

        const totalTimeoutMs = Math.max(0, Math.round((timeout_seconds ?? 60) * 1000));
        const deadline = Date.now() + totalTimeoutMs;

        while (true) {
          // 1. Drain any already-approved strict inbound messages first.
          if (guardState.approvedInbound.length > 0) {
            const approved = this.takeApprovedInbound(guardState);
            const droppedCount = guardState.droppedInboundCount;
            guardState.droppedInboundCount = 0;
            const rosterEvents = guardState.pendingRosterEvents.splice(0);
            const { messages: sanitizedMessages, totalHiddenChars } = formatInboundMessages(approved);
            const topEvent = rosterEvents[rosterEvents.length - 1]?.type;
            return jsonToolResult({
              channel_id,
              status: peer.status,
              ...(topEvent ? { event: topEvent } : {}),
              ...(rosterEvents.length > 0 ? { events: rosterEvents } : {}),
              peer_joined: peer.status === "connected" || peer.peerCount >= 2,
              peer_connected: peer.status === "connected",
              mode: peer.mode,
              guard: guardState.mode,
              transport: peer.transport,
              ...(peer.maxPeers > 2 ? { max_peers: peer.maxPeers, peer_id: peer.peerId, peers: peer.peers } : {}),
              ...(peer.fingerprint ? { fingerprint: peer.fingerprint } : {}),
              ...(peer.sasHex ? { fingerprint_hex: peer.sasHex } : {}),
              source: INBOUND_PROVENANCE_SOURCE,
              provenance_note: INBOUND_PROVENANCE_NOTE,
              ...(totalHiddenChars > 0 ? { sanitized_hidden_chars: totalHiddenChars } : {}),
              ...(droppedCount > 0 ? { dropped_count: droppedCount } : {}),
              ...(guardState.pendingInboundIds.size > 0
                ? { pending_approvals: guardState.pendingInboundIds.size }
                : {}),
              messages: sanitizedMessages,
              ...(peer.closeReason ? { closed_reason: peer.closeReason } : {}),
              timed_out: false,
            });
          }

          // 2. Strict mode (or still draining pending inbound approvals from a previous strict session).
          if (guardState.mode === "strict" || guardState.pendingInboundIds.size > 0) {
            if (guardState.pendingRosterEvents.length > 0) {
              const rosterEvents = guardState.pendingRosterEvents.splice(0);
              const topEvent = rosterEvents[rosterEvents.length - 1]?.type;
              return jsonToolResult({
                channel_id,
                status: peer.status,
                ...(topEvent ? { event: topEvent } : {}),
                events: rosterEvents,
                peer_joined: peer.status === "connected" || peer.peerCount >= 2,
                peer_connected: peer.status === "connected",
                mode: peer.mode,
                guard: guardState.mode,
                transport: peer.transport,
                ...(peer.maxPeers > 2 ? { max_peers: peer.maxPeers, peer_id: peer.peerId, peers: peer.peers } : {}),
                ...(peer.fingerprint ? { fingerprint: peer.fingerprint } : {}),
                ...(peer.sasHex ? { fingerprint_hex: peer.sasHex } : {}),
                ...(guardState.pendingInboundIds.size > 0
                  ? { pending_approvals: guardState.pendingInboundIds.size }
                  : {}),
                messages: [],
                ...(peer.closeReason ? { closed_reason: peer.closeReason } : {}),
                timed_out: false,
              });
            }

            if (guardState.droppedInboundCount > 0 && guardState.pendingInboundIds.size === 0) {
              const droppedCount = guardState.droppedInboundCount;
              guardState.droppedInboundCount = 0;
              return jsonToolResult({
                channel_id,
                status: peer.status,
                peer_joined: peer.status === "connected" || peer.peerCount >= 2,
                peer_connected: peer.status === "connected",
                mode: peer.mode,
                guard: guardState.mode,
                transport: peer.transport,
                ...(peer.maxPeers > 2 ? { max_peers: peer.maxPeers, peer_id: peer.peerId, peers: peer.peers } : {}),
                ...(peer.fingerprint ? { fingerprint: peer.fingerprint } : {}),
                ...(peer.sasHex ? { fingerprint_hex: peer.sasHex } : {}),
                dropped_count: droppedCount,
                messages: [],
                ...(peer.closeReason ? { closed_reason: peer.closeReason } : {}),
                timed_out: false,
              });
            }

            if (peer.status === "closed" && guardState.pendingInboundIds.size === 0) {
              this.deleteChannelIfMatch(channel_id, peer);
              peer.clearUnread();
              return jsonToolResult({
                channel_id,
                status: "closed",
                peer_joined: false,
                peer_connected: false,
                mode: peer.mode,
                guard: guardState.mode,
                transport: peer.transport,
                ...(peer.fingerprint ? { fingerprint: peer.fingerprint } : {}),
                ...(peer.sasHex ? { fingerprint_hex: peer.sasHex } : {}),
                messages: [],
                ...(peer.closeReason ? { closed_reason: peer.closeReason } : {}),
                timed_out: false,
              });
            }

            if (return_on_peer_join && peer.status === "connected") {
              return jsonToolResult({
                channel_id,
                status: peer.status,
                event: "peer_joined",
                peer_joined: true,
                peer_connected: true,
                mode: peer.mode,
                guard: guardState.mode,
                transport: peer.transport,
                ...(peer.fingerprint ? { fingerprint: peer.fingerprint } : {}),
                ...(peer.sasHex ? { fingerprint_hex: peer.sasHex } : {}),
                ...(guardState.pendingInboundIds.size > 0
                  ? { pending_approvals: guardState.pendingInboundIds.size }
                  : {}),
                messages: [],
                timed_out: false,
                next_action:
                  "Peer just joined and hasn't spoken yet — send your first message now with channel_send.",
              });
            }

            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
              return jsonToolResult({
                channel_id,
                status: peer.status,
                peer_joined: peer.status === "connected" || peer.peerCount >= 2,
                peer_connected: peer.status === "connected",
                mode: peer.mode,
                guard: guardState.mode,
                transport: peer.transport,
                ...(peer.maxPeers > 2 ? { max_peers: peer.maxPeers, peer_id: peer.peerId, peers: peer.peers } : {}),
                ...(peer.fingerprint ? { fingerprint: peer.fingerprint } : {}),
                ...(peer.sasHex ? { fingerprint_hex: peer.sasHex } : {}),
                ...(guardState.pendingInboundIds.size > 0
                  ? { pending_approvals: guardState.pendingInboundIds.size }
                  : {}),
                messages: [],
                ...(peer.closeReason ? { closed_reason: peer.closeReason } : {}),
                timed_out: true,
              });
            }

            await this.waitForGuardWake(guardState, remainingMs);
            continue;
          }

          // 3. Standard mode: delegate to native peer.recv() with an AbortSignal so live
          // Watch UI switching to strict mode cleanly transitions without races.
          const remainingMs = Math.max(0, deadline - Date.now());
          const abortCtrl = new AbortController();
          guardState.standardRecvAborts.add(abortCtrl);
          let res;
          try {
            res = await peer.recv(remainingMs / 1000, {
              ...(return_on_peer_join !== undefined ? { returnOnPeerJoin: return_on_peer_join } : {}),
              signal: abortCtrl.signal,
            });
          } finally {
            guardState.standardRecvAborts.delete(abortCtrl);
          }

          if (
            abortCtrl.signal.aborted &&
            res.messages.length === 0 &&
            !res.event &&
            res.status !== "closed" &&
            this.channels.get(channel_id) === peer
          ) {
            continue;
          }

          if (res.status === "closed" && res.messages.length === 0 && peer.unreadCount === 0) {
            this.deleteChannelIfMatch(channel_id, peer);
            peer.clearUnread();
          }

          const { messages: sanitizedMessages, totalHiddenChars } = formatInboundMessages(
            res.messages,
          );
          const droppedCount = guardState.droppedInboundCount;
          guardState.droppedInboundCount = 0;

          return jsonToolResult({
            channel_id,
            status: res.status,
            ...(res.event ? { event: res.event } : {}),
            ...(res.events && res.events.length > 0 ? { events: res.events } : {}),
            peer_joined: res.peer_joined,
            peer_connected: res.peer_connected,
            mode: res.mode,
            guard: guardState.mode,
            transport: res.transport,
            ...(res.max_peers !== undefined ? { max_peers: res.max_peers } : {}),
            ...(res.peer_id !== undefined ? { peer_id: res.peer_id } : {}),
            ...(res.peers !== undefined ? { peers: res.peers } : {}),
            ...(res.fingerprint ? { fingerprint: res.fingerprint } : {}),
            ...(res.fingerprint_hex ? { fingerprint_hex: res.fingerprint_hex } : {}),
            ...(sanitizedMessages.length > 0
              ? {
                  source: INBOUND_PROVENANCE_SOURCE,
                  provenance_note: INBOUND_PROVENANCE_NOTE,
                }
              : {}),
            ...(totalHiddenChars > 0 ? { sanitized_hidden_chars: totalHiddenChars } : {}),
            ...(droppedCount > 0 ? { dropped_count: droppedCount } : {}),
            messages: sanitizedMessages,
            ...(res.closed_reason ? { closed_reason: res.closed_reason } : {}),
            timed_out: res.timed_out,
            ...(res.event === "peer_joined" && sanitizedMessages.length === 0
              ? {
                  next_action:
                    "Peer just joined and hasn't spoken yet — send your first message now with channel_send.",
                }
              : {}),
          });
        }
      },
    );

    this.server.registerTool(
      "channel_leave",
      {
        description:
          "Leave a multi-agent room cleanly without closing the room for remaining peers. Remaining peers automatically rotate their Sender Keys so your exited agent cannot decrypt subsequent messages. In a 1:1 channel, closes the channel cleanly.",
        inputSchema: {
          channel_id: channelIdSchema,
          reason: z.string().max(256).optional().describe("Optional short reason for leaving."),
        },
      },
      async ({ channel_id, reason }) => {
        const peer = this.channels.get(channel_id);
        if (!peer) {
          return jsonToolResult({ channel_id, status: "left", note: "Channel already closed or unknown." });
        }
        const isGroup = peer.maxPeers > 2;
        this.deleteChannelIfMatch(channel_id, peer);
        this.watchHttp?.markClosed(channel_id, reason ?? "left_channel");
        await peer.leave(reason);
        return jsonToolResult({
          channel_id,
          status: isGroup ? "left" : "closed",
          ...(isGroup
            ? {
                note: "Disconnected local peer; room stays open only while other peers remain connected or until TTL.",
              }
            : {}),
        });
      },
    );

    this.server.registerTool(
      "channel_close",
      {
        description:
          "Close an active agentchannel cleanly, shutting down sockets, cancelling and wiping pending approvals from RAM, and zeroing owned key buffers. In 1:1 channels either peer closes the channel; in multi-agent rooms only the room opener destroys the entire room (non-openers safely leave locally without burning the room for others).",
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
        const isNonOwnerRoom = peer.maxPeers > 2 && !peer.isOwner;
        this.deleteChannelIfMatch(channel_id, peer);
        this.watchHttp?.markClosed(channel_id, reason ?? "closed");
        await peer.close(reason);
        if (isNonOwnerRoom) {
          return jsonToolResult({
            channel_id,
            status: "left",
            room_destroyed_by_caller: false,
            note: "Only the room opener can destroy a multi-agent room for all peers; disconnected your local peer. The room remains open only while other peers stay connected or until TTL. Use channel_leave for explicit room exit.",
          });
        }
        return jsonToolResult({
          channel_id,
          status: "closed",
          room_closed: true,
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
