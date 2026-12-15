import {
  DEFAULT_MAX_PEERS,
  isValidChannelId,
  isValidIsoTimestamp,
  isValidMessageId,
  MAX_MAX_PEERS,
  MAX_MESSAGE_BYTES,
  MAX_PEER_NAME_CHARS,
  MIN_MAX_PEERS,
  parseInviteUrl,
  utf8Encode,
  zeroBytes,
} from "@agentchannel/protocol";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  ChannelPeer,
  DEFAULT_PEER_JOIN_GRACE_MS,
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
  DEFAULT_RELAY_URL,
  formatShareText,
  getWatchSocketPath,
  PACKAGE_VERSION,
  resolveChannelMode,
  resolveGuardFloor,
  resolveGuardMode,
  resolveRelayUrl,
  type TransportKind,
} from "./config.js";
import { type DlpFinding, redactSecrets, scanSecrets } from "./dlp.js";
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  defaultGuardEvaluator,
  type GuardEvaluator,
  type GuardMode,
} from "./guard.js";
import {
  INBOUND_PROVENANCE_NOTE,
  INBOUND_PROVENANCE_SOURCE,
  sanitizeInboundText,
} from "./hygiene.js";
import { WatchBusServer, type WatchSnapshotChannel } from "./watch-bus.js";
import {
  WatchHttpServer,
  type WatchSasInfo,
  type WatchTransport,
} from "./watch-http.js";

export const DEFAULT_CLOSED_PEER_RETENTION_MS = 10_000;
const WATCH_COMMAND = "chnl watch";
const MAX_PENDING_ROSTER_EVENTS = 128;
const MAX_ELICIT_PREVIEW_CHARS = 2000;
const NO_ELICITATION_SECRET_HINT =
  "Re-send with redact: true or use an MCP client that supports elicitation.";
const STRICT_ELICITATION_ERROR =
  "Strict guard requires an MCP client that supports form elicitation (e.g., Claude Code, Codex, Cursor, VS Code Copilot).";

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

interface PendingInboundItem {
  readonly message: SanitizedReceivedMessage;
  readonly bytes: number;
  readonly sender?: string;
  readonly to?: string;
}

interface ChannelGuardState {
  readonly mode: GuardMode;
  readonly role: "opener" | "joiner";
  readonly closeAbort: AbortController;
  connectedAt: number | null;
  peerJoinedEventReturned: boolean;
  hasSentOutbound: boolean;
  hasReceivedInbound: boolean;
  readonly approvedInbound: Array<{ message: SanitizedReceivedMessage; bytes: number }>;
  approvedBytes: number;
  readonly pendingInbound: PendingInboundItem[];
  pendingInboundBytes: number;
  droppedInboundCount: number;
  inFlightInboundCount: number;
  inFlightInboundBytes: number;
  activeElicitInboundCount: number;
  activeElicitInboundBytes: number;
  activeElicitPeerId: string | null;
  activeElicitAbort: AbortController | null;
  readonly departedPeerIds: Set<string>;
  readonly inboundWaiters: Set<() => void>;
  readonly pendingRosterEvents: RoomRosterEvent[];
  ingestChain: Promise<void>;
  inboundElicitChain: Promise<void>;
}

type ElicitOutcome<T extends string> =
  | { readonly accepted: true; readonly decision: T }
  | { readonly accepted: false; readonly reason: string };

const PEER_ID_SYNTAX_RE = /^p[1-9]\d*$/;

function jsonToolResult(payload: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function toPublicFindings(findings: readonly DlpFinding[]) {
  return findings.map((f) => ({
    rule_id: f.rule_id,
    category: f.category,
    label: f.label,
    masked_preview: f.masked_preview,
  }));
}

function truncateForPrompt(text: string, maxChars = MAX_ELICIT_PREVIEW_CHARS): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

function formatFindingSummary(findings: readonly DlpFinding[]): string {
  return findings.map((f) => `${f.label} (${f.masked_preview})`).join(", ");
}

function maskIfSecret(text: string): string {
  const scan = scanSecrets(text);
  return scan.detected ? scan.redacted_preview : text;
}

function maskPeerInfo<T extends { readonly peer_id: string; readonly name?: string }>(info: T): T {
  return info.name !== undefined ? { ...info, name: maskIfSecret(info.name) } : info;
}

function maskPeers(peers: readonly PeerInfo[]): PeerInfo[] {
  return peers.map(maskPeerInfo);
}

function formatSafeMcpError(errOrMessage: unknown, maxChars = 200): string {
  const raw =
    errOrMessage instanceof Error
      ? errOrMessage.message
      : typeof errOrMessage === "string"
        ? errOrMessage
        : "Unexpected error";
  const cleaned = sanitizeInboundText(raw)
    .text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .trim();
  const masked = maskIfSecret(cleaned);
  if (masked.length === 0) {
    return "Unexpected error";
  }
  return masked.length <= maxChars ? masked : `${masked.slice(0, maxChars)}…`;
}

function describeTransportForApproval(mode: ChannelMode): string {
  return mode === "p2p"
    ? "p2p (direct QUIC P2P may expose peer IP addresses; blind relay fallback)"
    : "relay (IP-private; blind relay only)";
}

function resolveDirectedPeer(peer: ChannelPeer, rawTo: string): PeerInfo | { error: string } {
  const target = rawTo.trim();
  if (!target) {
    return { error: "Target recipient `to` must not be empty" };
  }
  const peers = peer.peers;
  // Reserve valid peer-ID syntax (`p1`, `p2`, ...) exclusively for ID lookup so a departed
  // peer_id can never resolve to another peer's display name (mirrors GroupRoomPeer.resolveTargetPeer).
  if (PEER_ID_SYNTAX_RE.test(target)) {
    const byId = peers.find((p) => p.peer_id === target);
    if (!byId) {
      return { error: "Unknown or disconnected recipient" };
    }
    return byId;
  }
  const byName = peers.filter((p) => p.name === target);
  if (byName.length === 1) {
    return byName[0]!;
  }
  if (byName.length > 1) {
    return {
      error: `Multiple peers share that display name (${byName.map((p) => p.peer_id).join(", ")}). Specify the target peer_id instead.`,
    };
  }
  return { error: "Unknown or disconnected recipient" };
}

export class AgentChannelMcpRuntime {
  readonly server: McpServer;
  private readonly relayUrl: string;
  private readonly rawRelayUrl: string;
  private readonly defaultMode?: ChannelMode;
  private readonly guardFloor: GuardMode;
  private readonly guardEvaluator: GuardEvaluator;
  private readonly approvalTimeoutMs: number;
  private readonly closedPeerRetentionMs: number;
  private readonly channels = new Map<string, ChannelPeer>();
  private readonly channelGuards = new Map<string, ChannelGuardState>();
  private readonly pendingChannelIds = new Set<string>();
  private readonly closedEvictionTimers = new Map<ChannelPeer, NodeJS.Timeout>();
  private readonly watchBus: WatchBusServer | null;
  private readonly watchHttp: WatchHttpServer | null;
  private readonly shutdownAbort = new AbortController();
  private shuttingDown = false;

  constructor(options: McpServerOptions = {}) {
    this.rawRelayUrl = (
      options.relayUrl ??
      process.env.AGENTCHANNEL_RELAY_URL ??
      DEFAULT_RELAY_URL
    ).trim();
    this.relayUrl = resolveRelayUrl(options.relayUrl);
    this.defaultMode = options.defaultMode;
    this.guardFloor = resolveGuardFloor(options.defaultGuard);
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
    this.shutdownAbort.abort();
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

  getGuardFloor(): GuardMode {
    return this.guardFloor;
  }

  getWatchHttpServer(): WatchHttpServer | null {
    return this.watchHttp;
  }

  /**
   * Returns true only when the connected MCP client supports form elicitation.
   * SDK 1.32.2 normalizes both `{ elicitation: { form: {} } }` and legacy `{ elicitation: {} }`
   * into `capabilities.elicitation.form`, while keeping URL-only clients without `.form`.
   */
  supportsFormElicitation(): boolean {
    if (!this.server.isConnected() || this.shuttingDown) {
      return false;
    }
    return Boolean(this.server.server.getClientCapabilities()?.elicitation?.form);
  }

  private buildElicitSignal(
    channelAbort?: AbortController,
    requestSignal?: AbortSignal,
    itemAbort?: AbortController,
  ): AbortSignal {
    const signals: AbortSignal[] = [this.shutdownAbort.signal];
    if (channelAbort) {
      signals.push(channelAbort.signal);
    }
    if (itemAbort) {
      signals.push(itemAbort.signal);
    }
    if (requestSignal) {
      signals.push(requestSignal);
    }
    return signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
  }

  private async elicitDecision<T extends string>(params: {
    readonly message: string;
    readonly choices: readonly T[];
    readonly description: string;
    readonly channelAbort?: AbortController;
    readonly itemAbort?: AbortController;
    readonly requestSignal?: AbortSignal;
  }): Promise<ElicitOutcome<T>> {
    if (!this.supportsFormElicitation()) {
      return { accepted: false, reason: "elicitation_unsupported" };
    }
    const signal = this.buildElicitSignal(
      params.channelAbort,
      params.requestSignal,
      params.itemAbort,
    );
    if (signal.aborted) {
      return {
        accepted: false,
        reason: params.channelAbort?.signal.aborted
          ? "channel_closed"
          : params.itemAbort?.signal.aborted
            ? "sender_left"
            : "cancel",
      };
    }
    try {
      const result = await this.server.server.elicitInput(
        {
          mode: "form",
          message: params.message,
          requestedSchema: {
            type: "object",
            properties: {
              decision: {
                type: "string",
                title: "Decision",
                description: params.description,
                enum: [...params.choices],
              },
            },
            required: ["decision"],
          },
        },
        {
          timeout: this.approvalTimeoutMs,
          signal,
        },
      );
      if (result.action !== "accept") {
        return {
          accepted: false,
          reason: result.action === "decline" ? "decline" : "cancel",
        };
      }
      const rawDecision = result.content?.decision;
      if (
        typeof rawDecision !== "string" ||
        !params.choices.includes(rawDecision as T)
      ) {
        return { accepted: false, reason: "invalid_decision" };
      }
      return { accepted: true, decision: rawDecision as T };
    } catch (err) {
      if (params.channelAbort?.signal.aborted) {
        return { accepted: false, reason: "channel_closed" };
      }
      if (params.itemAbort?.signal.aborted) {
        return { accepted: false, reason: "sender_left" };
      }
      if (
        (err instanceof McpError && err.code === ErrorCode.RequestTimeout) ||
        (err instanceof Error && /timed?\s*out/i.test(err.message))
      ) {
        return { accepted: false, reason: "timeout" };
      }
      if (signal.aborted) {
        return { accepted: false, reason: "cancel" };
      }
      return { accepted: false, reason: "elicitation_error" };
    }
  }

  private async elicitOutboundSecret(params: {
    readonly channelId: string;
    readonly fieldLabel: string;
    readonly recipient?: string;
    readonly contextLines?: readonly string[];
    readonly findings: readonly DlpFinding[];
    readonly redactedPreview: string;
    readonly channelAbort?: AbortController;
    readonly requestSignal?: AbortSignal;
  }): Promise<ElicitOutcome<"redact_and_send" | "cancel" | "allow_once">> {
    const findingLines = params.findings
      .map((f) => `- ${f.label} (${f.rule_id}): ${f.masked_preview}`)
      .join("\n");
    const safeRecipient = params.recipient ? maskIfSecret(params.recipient) : "broadcast";
    const prompt = [
      `[chnl.dev Shield] Secret detected in outbound ${params.fieldLabel}`,
      `Channel: ${params.channelId}`,
      `Recipient: ${safeRecipient}`,
      ...(params.contextLines && params.contextLines.length > 0 ? params.contextLines : []),
      "Findings (raw secrets are never shown here):",
      findingLines,
      "",
      "Redacted preview:",
      truncateForPrompt(params.redactedPreview),
      "",
      "Choose how to proceed: redact_and_send (replace secrets with [REDACTED:...]), cancel (block), or allow_once (send original text once).",
    ].join("\n");

    return this.elicitDecision({
      message: prompt,
      choices: ["redact_and_send", "cancel", "allow_once"] as const,
      description:
        "redact_and_send sends the redacted text; cancel blocks transmission; allow_once sends the original text once.",
      ...(params.channelAbort ? { channelAbort: params.channelAbort } : {}),
      ...(params.requestSignal ? { requestSignal: params.requestSignal } : {}),
    });
  }

  private async elicitStrictOutbound(params: {
    readonly channelId: string;
    readonly fieldLabel: string;
    readonly recipient?: string;
    readonly text: string;
    readonly autoRedacted?: boolean;
    readonly channelAbort?: AbortController;
    readonly requestSignal?: AbortSignal;
  }): Promise<ElicitOutcome<"approve" | "cancel">> {
    const safeRecipient =
      params.recipient !== undefined ? maskIfSecret(params.recipient) : undefined;
    const lines = [
      `[chnl.dev Shield · Strict] Approve outbound ${params.fieldLabel}`,
      `Channel: ${params.channelId}`,
      ...(safeRecipient !== undefined ? [`Recipient: ${safeRecipient}`] : []),
      ...(params.autoRedacted
        ? ["Note: Detected secrets were automatically redacted before preview."]
        : []),
      "",
      truncateForPrompt(params.text),
    ];

    return this.elicitDecision({
      message: lines.join("\n"),
      choices: ["approve", "cancel"] as const,
      description: "approve transmits this outbound payload; cancel blocks without sending.",
      ...(params.channelAbort ? { channelAbort: params.channelAbort } : {}),
      ...(params.requestSignal ? { requestSignal: params.requestSignal } : {}),
    });
  }

  private async elicitStrictInbound(params: {
    readonly channelId: string;
    readonly sender?: string;
    readonly to?: string;
    readonly message: SanitizedReceivedMessage;
    readonly channelAbort?: AbortController;
    readonly itemAbort?: AbortController;
    readonly requestSignal?: AbortSignal;
  }): Promise<ElicitOutcome<"approve" | "drop">> {
    const fromLabel = maskIfSecret(params.sender ?? "Peer agent");
    const toLabel = params.to ? maskIfSecret(params.to) : undefined;
    const routeLabel = toLabel ? `${fromLabel} -> ${toLabel}` : fromLabel;
    const hidden = params.message.sanitized_hidden_chars ?? 0;
    const msgScan = scanSecrets(params.message.text);
    const safePreview = msgScan.detected ? msgScan.redacted_preview : params.message.text;
    const lines = [
      "[chnl.dev Shield · Strict] Approve inbound peer message",
      `Channel: ${params.channelId}`,
      `From: ${routeLabel}`,
      ...(hidden > 0
        ? [
            `Warning: ${hidden} deceptive hidden Unicode character${hidden === 1 ? "" : "s"} stripped before display.`,
          ]
        : []),
      ...(msgScan.detected
        ? [
            `Warning: Detected secret(s) masked in preview (${formatFindingSummary(msgScan.findings)}). Raw secrets are never shown here.`,
          ]
        : []),
      "",
      "Sanitized preview:",
      truncateForPrompt(safePreview),
    ];

    return this.elicitDecision({
      message: lines.join("\n"),
      choices: ["approve", "drop"] as const,
      description: "approve delivers this peer message to the agent; drop discards it permanently.",
      ...(params.channelAbort ? { channelAbort: params.channelAbort } : {}),
      ...(params.itemAbort ? { itemAbort: params.itemAbort } : {}),
      ...(params.requestSignal ? { requestSignal: params.requestSignal } : {}),
    });
  }

  private createGuardState(
    mode: GuardMode,
    role: "opener" | "joiner",
    alreadyConnected: boolean,
  ): ChannelGuardState {
    return {
      mode,
      role,
      closeAbort: new AbortController(),
      connectedAt: alreadyConnected ? Date.now() : null,
      peerJoinedEventReturned: false,
      hasSentOutbound: false,
      hasReceivedInbound: false,
      approvedInbound: [],
      approvedBytes: 0,
      pendingInbound: [],
      pendingInboundBytes: 0,
      droppedInboundCount: 0,
      inFlightInboundCount: 0,
      inFlightInboundBytes: 0,
      activeElicitInboundCount: 0,
      activeElicitInboundBytes: 0,
      activeElicitPeerId: null,
      activeElicitAbort: null,
      departedPeerIds: new Set<string>(),
      inboundWaiters: new Set<() => void>(),
      pendingRosterEvents: [],
      ingestChain: Promise.resolve(),
      inboundElicitChain: Promise.resolve(),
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
    guardState.closeAbort.abort();
    guardState.activeElicitAbort?.abort();
    guardState.activeElicitAbort = null;
    guardState.activeElicitPeerId = null;
    guardState.departedPeerIds.clear();
    guardState.approvedInbound.length = 0;
    guardState.approvedBytes = 0;
    guardState.pendingInbound.length = 0;
    guardState.pendingInboundBytes = 0;
    guardState.droppedInboundCount = 0;
    guardState.inFlightInboundCount = 0;
    guardState.inFlightInboundBytes = 0;
    guardState.activeElicitInboundCount = 0;
    guardState.activeElicitInboundBytes = 0;
    guardState.pendingRosterEvents.length = 0;
    this.wakeGuardWaiters(guardState);
  }

  private totalGuardBufferedCount(guardState: ChannelGuardState): number {
    return (
      guardState.approvedInbound.length +
      guardState.pendingInbound.length +
      guardState.activeElicitInboundCount
    );
  }

  private totalGuardBufferedBytes(guardState: ChannelGuardState): number {
    return (
      guardState.approvedBytes +
      guardState.pendingInboundBytes +
      guardState.activeElicitInboundBytes
    );
  }

  private triggerInboundOverflow(peer: ChannelPeer, guardState: ChannelGuardState): void {
    this.watchHttp?.markClosed(peer.channelId, "inbound_queue_overflow");
    // In multi-agent rooms, disconnect only the local lagging peer (never destroy room for others).
    if (peer.maxPeers > 2) {
      void peer.leave("inbound_queue_overflow");
    } else {
      void peer.close("inbound_queue_overflow");
    }
    this.wakeGuardWaiters(guardState);
  }

  private pushApprovedInbound(
    peer: ChannelPeer,
    guardState: ChannelGuardState,
    msg: SanitizedReceivedMessage,
  ): void {
    // Exact UTF-8 payload byte accounting matching ChannelPeer / GroupRoomPeer (32 x 128 KiB = 4 MiB).
    const bytes = Buffer.byteLength(msg.text, "utf8");
    if (
      this.totalGuardBufferedCount(guardState) + 1 > MAX_UNREAD_MESSAGES ||
      this.totalGuardBufferedBytes(guardState) + bytes > MAX_UNREAD_BYTES
    ) {
      this.triggerInboundOverflow(peer, guardState);
      return;
    }
    guardState.approvedInbound.push({ message: msg, bytes });
    guardState.approvedBytes += bytes;
    this.wakeGuardWaiters(guardState);
  }

  private pushPendingInbound(
    peer: ChannelPeer,
    guardState: ChannelGuardState,
    item: PendingInboundItem,
  ): boolean {
    if (
      this.totalGuardBufferedCount(guardState) + 1 > MAX_UNREAD_MESSAGES ||
      this.totalGuardBufferedBytes(guardState) + item.bytes > MAX_UNREAD_BYTES
    ) {
      this.triggerInboundOverflow(peer, guardState);
      return false;
    }
    guardState.pendingInbound.push(item);
    guardState.pendingInboundBytes += item.bytes;
    this.wakeGuardWaiters(guardState);
    return true;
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
    const rawSender = this.formatMessageSender(peer, msg, "in");
    const rawTo = this.formatPeerLabel(msg.to);
    const sender = rawSender ? maskIfSecret(rawSender) : undefined;
    const to = rawTo ? maskIfSecret(rawTo) : undefined;

    // Mask detected secrets at the inbound telemetry boundary too so raw peer secrets
    // never leak into local Watch HTTP SSE or Watch Bus logs, while keeping the delivered
    // message intact for the agent once approved (do not set `redacted: true`).
    const telemetryScan = scanSecrets(msg.text);
    const telemetryText = telemetryScan.detected ? telemetryScan.redacted_preview : msg.text;
    const safeMsgId =
      isValidMessageId(msg.id) && !scanSecrets(msg.id).detected ? msg.id : "[redacted-id]";
    const safeSentAt = isValidIsoTimestamp(msg.sent_at) ? msg.sent_at : new Date().toISOString();

    this.watchHttp?.recordMessage(peer.channelId, {
      id: safeMsgId,
      direction: "in",
      text: telemetryText,
      at: safeSentAt,
      ...(sender ? { sender } : {}),
      ...(to ? { to } : {}),
      ...(msg.sanitized_hidden_chars && msg.sanitized_hidden_chars > 0
        ? { sanitized_hidden_chars: msg.sanitized_hidden_chars }
        : {}),
    });
    this.watchBus?.broadcast({
      type: "message_in",
      channel_id: peer.channelId,
      message_id: safeMsgId,
      text: telemetryText,
      ...(sender ? { sender } : {}),
      ...(to ? { to } : {}),
      at: safeSentAt,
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

  /**
   * Unified inbound pipeline for BOTH `standard` and `strict` modes.
   * Every inbound message is ordered via `guardState.ingestChain` and evaluated by `this.guardEvaluator`.
   */
  private scheduleInboundIngest(
    peer: ChannelPeer,
    guardState: ChannelGuardState,
    rawMsg: ReceivedMessage,
  ): Promise<void> {
    guardState.hasReceivedInbound = true;
    const rawBytes = Buffer.byteLength(rawMsg.text, "utf8");
    guardState.inFlightInboundCount++;
    guardState.inFlightInboundBytes += rawBytes;
    const task = guardState.ingestChain
      .then(() => this.ingestInboundMessage(peer, guardState, rawMsg, rawBytes))
      .catch(() => {});
    guardState.ingestChain = task;
    return task;
  }

  private async ingestInboundMessage(
    peer: ChannelPeer,
    guardState: ChannelGuardState,
    rawMsg: ReceivedMessage,
    rawBytes: number,
  ): Promise<void> {
    let releasedInFlight = false;
    const releaseInFlight = () => {
      if (releasedInFlight) return;
      releasedInFlight = true;
      guardState.inFlightInboundCount = Math.max(0, guardState.inFlightInboundCount - 1);
      guardState.inFlightInboundBytes = Math.max(0, guardState.inFlightInboundBytes - rawBytes);
    };
    try {
      if (
        this.channels.get(peer.channelId) !== peer ||
        this.channelGuards.get(peer.channelId) !== guardState
      ) {
        return;
      }
      const sender = this.formatMessageSender(peer, rawMsg, "in");
      const to = this.formatPeerLabel(rawMsg.to);
      const elicitationSupported = this.supportsFormElicitation();

      const decision = await this.guardEvaluator.evaluate({
        channelId: peer.channelId,
        direction: "inbound",
        text: rawMsg.text,
        mode: guardState.mode,
        ...(sender ? { sender } : {}),
        ...(to ? { to } : {}),
        elicitationSupported,
      });

      if (
        this.channels.get(peer.channelId) !== peer ||
        this.channelGuards.get(peer.channelId) !== guardState
      ) {
        return;
      }

      const sanitizedMsg: SanitizedReceivedMessage = {
        ...rawMsg,
        ...(rawMsg.from ? { from: maskPeerInfo(rawMsg.from) } : {}),
        ...(rawMsg.to ? { to: maskPeerInfo(rawMsg.to) } : {}),
        text: decision.text,
        ...(decision.sanitized_hidden_chars && decision.sanitized_hidden_chars > 0
          ? { sanitized_hidden_chars: decision.sanitized_hidden_chars }
          : {}),
      };

      if (decision.action === "allow" || decision.action === "redact") {
        releaseInFlight();
        this.emitInboundDelivered(peer, sanitizedMsg);
        this.pushApprovedInbound(peer, guardState, sanitizedMsg);
        return;
      }

      if (decision.action === "block" || !elicitationSupported) {
        releaseInFlight();
        guardState.droppedInboundCount++;
        this.watchHttp?.recordNotice(peer.channelId, {
          kind: "blocked",
          text: elicitationSupported
            ? "Inbound message blocked by guard"
            : "Inbound message blocked · MCP client lacks elicitation",
        });
        this.wakeGuardWaiters(guardState);
        return;
      }

      // decision.action === "hold": park in bounded pending queue for MCP elicitation inside channel_recv / channel_join.
      const senderPeerId = rawMsg.from?.peer_id ?? null;
      const departed = this.isDepartedRoomSender(peer, guardState, senderPeerId);
      if (peer.status === "closed" || guardState.closeAbort.signal.aborted || departed) {
        releaseInFlight();
        if (departed) {
          guardState.droppedInboundCount++;
          this.watchHttp?.recordNotice(peer.channelId, {
            kind: "blocked",
            text: "Inbound message discarded (sender left room)",
          });
          this.wakeGuardWaiters(guardState);
        }
        return;
      }
      const pendingBytes = Buffer.byteLength(sanitizedMsg.text, "utf8");
      releaseInFlight();
      const queued = this.pushPendingInbound(peer, guardState, {
        message: sanitizedMsg,
        bytes: pendingBytes,
        ...(sender ? { sender } : {}),
        ...(to ? { to } : {}),
      });
      if (queued) {
        const fromText = sender ? ` from ${maskIfSecret(sender)}` : "";
        this.watchHttp?.recordNotice(peer.channelId, {
          kind: "awaiting_approval",
          text: `Awaiting harness approval · Inbound message${fromText}`,
        });
      }
    } finally {
      releaseInFlight();
    }
  }

  private isChannelClosed(peer: ChannelPeer, guardState: ChannelGuardState): boolean {
    return peer.status === "closed" || guardState.closeAbort.signal.aborted;
  }

  private isDepartedRoomSender(
    peer: ChannelPeer,
    guardState: ChannelGuardState,
    senderPeerId: string | null,
  ): boolean {
    if (senderPeerId === null) {
      return false;
    }
    if (guardState.departedPeerIds.has(senderPeerId)) {
      return true;
    }
    if (peer.maxPeers > 2 && !peer.peers.some((p) => p.peer_id === senderPeerId)) {
      guardState.departedPeerIds.add(senderPeerId);
      return true;
    }
    return false;
  }

  /**
   * Drain pending strict-mode inbound messages through native MCP elicitation, serialized per channel.
   */
  private drainPendingInboundWithElicitation(
    peer: ChannelPeer,
    guardState: ChannelGuardState,
    requestSignal?: AbortSignal,
  ): Promise<void> {
    const task = guardState.inboundElicitChain
      .then(async () => {
        while (
          guardState.pendingInbound.length > 0 &&
          guardState.approvedInbound.length < MAX_RECV_BATCH
        ) {
          if (requestSignal?.aborted) {
            return;
          }
          if (
            this.channels.get(peer.channelId) !== peer ||
            this.channelGuards.get(peer.channelId) !== guardState
          ) {
            return;
          }
          if (this.isChannelClosed(peer, guardState)) {
            guardState.pendingInbound.length = 0;
            guardState.pendingInboundBytes = 0;
            return;
          }
          const item = guardState.pendingInbound.shift()!;
          guardState.pendingInboundBytes = Math.max(0, guardState.pendingInboundBytes - item.bytes);
          const senderPeerId = item.message.from?.peer_id ?? null;
          if (this.isDepartedRoomSender(peer, guardState, senderPeerId)) {
            guardState.droppedInboundCount++;
            this.watchHttp?.recordNotice(peer.channelId, {
              kind: "blocked",
              text: "Inbound message discarded (sender left room)",
            });
            this.wakeGuardWaiters(guardState);
            continue;
          }

          guardState.activeElicitInboundCount++;
          guardState.activeElicitInboundBytes += item.bytes;
          const itemAbort = new AbortController();
          guardState.activeElicitPeerId = senderPeerId;
          guardState.activeElicitAbort = itemAbort;

          let outcome: ElicitOutcome<"approve" | "drop">;
          try {
            outcome = await this.elicitStrictInbound({
              channelId: peer.channelId,
              ...(item.sender ? { sender: item.sender } : {}),
              ...(item.to ? { to: item.to } : {}),
              message: item.message,
              channelAbort: guardState.closeAbort,
              itemAbort,
              ...(requestSignal ? { requestSignal } : {}),
            });
          } finally {
            guardState.activeElicitInboundCount = Math.max(
              0,
              guardState.activeElicitInboundCount - 1,
            );
            guardState.activeElicitInboundBytes = Math.max(
              0,
              guardState.activeElicitInboundBytes - item.bytes,
            );
            if (guardState.activeElicitAbort === itemAbort) {
              guardState.activeElicitAbort = null;
              guardState.activeElicitPeerId = null;
            }
          }

          if (
            this.channels.get(peer.channelId) !== peer ||
            this.channelGuards.get(peer.channelId) !== guardState
          ) {
            return;
          }
          if (this.isChannelClosed(peer, guardState)) {
            guardState.pendingInbound.length = 0;
            guardState.pendingInboundBytes = 0;
            return;
          }
          if (this.isDepartedRoomSender(peer, guardState, senderPeerId)) {
            guardState.droppedInboundCount++;
            this.watchHttp?.recordNotice(peer.channelId, {
              kind: "blocked",
              text: "Inbound message discarded (sender left room)",
            });
            this.wakeGuardWaiters(guardState);
            continue;
          }

          if (outcome.accepted && outcome.decision === "approve") {
            this.emitInboundDelivered(peer, item.message);
            this.pushApprovedInbound(peer, guardState, item.message);
          } else {
            guardState.droppedInboundCount++;
            this.watchHttp?.recordNotice(peer.channelId, {
              kind: "blocked",
              text:
                outcome.accepted && outcome.decision === "drop"
                  ? "Inbound message dropped by human"
                  : `Inbound message dropped (${outcome.accepted ? outcome.decision : outcome.reason})`,
            });
            this.wakeGuardWaiters(guardState);
          }

          if (requestSignal?.aborted) {
            return;
          }
        }
      })
      .catch(() => {});

    guardState.inboundElicitChain = task;
    return task;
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
      .map((p) => {
        const safePurpose = p.purpose ? maskIfSecret(p.purpose) : undefined;
        return {
          channel_id: p.channelId,
          status: p.status,
          mode: p.mode,
          transport: p.transport,
          ...(p.maxPeers > 2 ? { max_peers: p.maxPeers, peer_count: p.peerCount } : {}),
          ...(p.fingerprint ? { fingerprint: p.fingerprint } : {}),
          ...(safePurpose ? { purpose: safePurpose } : {}),
          expires_at: p.expiresAt,
        };
      });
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
    const safePurpose = peer.purpose ? maskIfSecret(peer.purpose) : undefined;
    this.watchHttp.markConnected(peer.channelId, {
      ...(sas ? { sas } : {}),
      ...(safePurpose ? { purpose: safePurpose } : {}),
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
      const safePurpose = peer.purpose ? maskIfSecret(peer.purpose) : undefined;
      const safeCloseReason = peer.closeReason ? maskIfSecret(peer.closeReason) : undefined;
      // All early unread messages flow through scheduleInboundIngest so every message honors
      // guardEvaluator before appearing in Watch UI or MCP.
      return this.watchHttp.registerChannelSync({
        channelId: peer.channelId,
        status: peer.status,
        ...(safePurpose ? { purpose: safePurpose } : {}),
        expiresAt: peer.expiresAt,
        transport: this.toWatchTransport(peer.transport),
        guard: guardMode,
        maxPeers: peer.maxPeers,
        peerCount: peer.peerCount,
        ...(sas ? { sas } : {}),
        ...(safeCloseReason ? { closedReason: safeCloseReason } : {}),
      });
    } catch {
      return undefined;
    }
  }

  private attachPeerEvents(peer: ChannelPeer, guardState: ChannelGuardState): void {
    // Expose guard queue occupancy to ChannelPeer / GroupRoomPeer so overflow is enforced
    // BEFORE acknowledging any excess message over the wire.
    peer.setExternalUnreadStats(() => ({
      count:
        guardState.approvedInbound.length +
        guardState.pendingInbound.length +
        guardState.inFlightInboundCount +
        guardState.activeElicitInboundCount,
      bytes:
        guardState.approvedBytes +
        guardState.pendingInboundBytes +
        guardState.inFlightInboundBytes +
        guardState.activeElicitInboundBytes,
    }));

    peer.on("connected", () => {
      if (guardState.connectedAt === null) {
        guardState.connectedAt = Date.now();
      }
      this.syncWatchHttpConnected(peer);
      const safePurpose = peer.purpose ? maskIfSecret(peer.purpose) : undefined;
      this.watchBus?.broadcast({
        type: "channel_connected",
        channel_id: peer.channelId,
        mode: peer.mode,
        transport: peer.transport,
        ...(peer.maxPeers > 2 ? { max_peers: peer.maxPeers, peer_count: peer.peerCount } : {}),
        ...(peer.fingerprint ? { fingerprint: peer.fingerprint } : {}),
        ...(safePurpose ? { purpose: safePurpose } : {}),
        expires_at: peer.expiresAt,
        at: new Date().toISOString(),
      });
      this.wakeGuardWaiters(guardState);
    });

    peer.on(
      "peer_joined",
      (ev: { peer_id: string; name?: string; peer_count: number; max_peers: number; at: string }) => {
        const safeName = ev.name ? maskIfSecret(ev.name) : undefined;
        this.watchHttp?.recordPeerEvent(
          peer.channelId,
          "peer_joined",
          { peer_id: ev.peer_id, ...(safeName ? { name: safeName } : {}) },
          ev.peer_count,
        );
        this.watchBus?.broadcast({
          type: "peer_joined",
          channel_id: peer.channelId,
          peer_id: ev.peer_id,
          ...(safeName ? { name: safeName } : {}),
          peer_count: ev.peer_count,
          max_peers: ev.max_peers,
          at: ev.at,
        });
        if (guardState.pendingRosterEvents.length >= MAX_PENDING_ROSTER_EVENTS) {
          guardState.pendingRosterEvents.shift();
        }
        guardState.pendingRosterEvents.push({
          type: "peer_joined",
          peer_id: ev.peer_id,
          ...(safeName ? { name: safeName } : {}),
          at: ev.at,
        });
        this.wakeGuardWaiters(guardState);
      },
    );

    peer.on(
      "peer_left",
      (ev: { peer_id: string; name?: string; peer_count: number; max_peers: number; at: string }) => {
        // Invalidate pending unapproved inbound messages and abort any in-flight strict approval
        // belonging to the departed sender, while preserving unrelated peers' messages.
        guardState.departedPeerIds.add(ev.peer_id);
        if (guardState.pendingInbound.length > 0) {
          let removedBytes = 0;
          let removedCount = 0;
          let writeIdx = 0;
          for (let i = 0; i < guardState.pendingInbound.length; i++) {
            const entry = guardState.pendingInbound[i]!;
            if (entry.message.from?.peer_id === ev.peer_id) {
              removedBytes += entry.bytes;
              removedCount++;
            } else {
              guardState.pendingInbound[writeIdx++] = entry;
            }
          }
          if (removedCount > 0) {
            guardState.pendingInbound.length = writeIdx;
            guardState.pendingInboundBytes = Math.max(0, guardState.pendingInboundBytes - removedBytes);
            guardState.droppedInboundCount += removedCount;
          }
        }
        if (guardState.activeElicitPeerId === ev.peer_id && guardState.activeElicitAbort) {
          guardState.activeElicitAbort.abort();
        }

        const safeName = ev.name ? maskIfSecret(ev.name) : undefined;
        this.watchHttp?.recordPeerEvent(
          peer.channelId,
          "peer_left",
          { peer_id: ev.peer_id, ...(safeName ? { name: safeName } : {}) },
          ev.peer_count,
        );
        this.watchBus?.broadcast({
          type: "peer_left",
          channel_id: peer.channelId,
          peer_id: ev.peer_id,
          ...(safeName ? { name: safeName } : {}),
          peer_count: ev.peer_count,
          max_peers: ev.max_peers,
          at: ev.at,
        });
        if (guardState.pendingRosterEvents.length >= MAX_PENDING_ROSTER_EVENTS) {
          guardState.pendingRosterEvents.shift();
        }
        guardState.pendingRosterEvents.push({
          type: "peer_left",
          peer_id: ev.peer_id,
          ...(safeName ? { name: safeName } : {}),
          at: ev.at,
        });
        this.wakeGuardWaiters(guardState);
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
      // Drain unread synchronously so every inbound message flows through ONE unified
      // guardEvaluator pipeline regardless of standard/strict mode.
      const drained = peer.drainUnread();
      const items = drained.length > 0 ? drained : [msg];
      for (const item of items) {
        void this.scheduleInboundIngest(peer, guardState, item);
      }
    });

    peer.on("outgoing", (msg: ReceivedMessage) => {
      guardState.hasSentOutbound = true;
      this.syncWatchHttpConnected(peer);
      const rawSender = this.formatMessageSender(peer, msg, "out");
      const rawTo = this.formatPeerLabel(msg.to);
      const sender = rawSender ? maskIfSecret(rawSender) : undefined;
      const to = rawTo ? maskIfSecret(rawTo) : undefined;

      // Independently redact at the telemetry boundary so concurrent sends, pre-join flushes,
      // or Allow Once can NEVER leak raw detected secrets into Watch HTTP or Watch Bus.
      // Per-message `msg.redacted` carries true redaction attribution without shared mutable state,
      // distinguishing display-only masking after Allow Once from messages redacted pre-transmission.
      const telemetryScan = scanSecrets(msg.text);
      const telemetryText = telemetryScan.detected ? telemetryScan.redacted_preview : msg.text;
      const transmittedRedacted = !telemetryScan.detected && msg.redacted === true;

      this.watchHttp?.recordMessage(peer.channelId, {
        id: msg.id,
        direction: "out",
        text: telemetryText,
        at: msg.sent_at,
        ...(sender ? { sender } : {}),
        ...(to ? { to } : {}),
        ...(transmittedRedacted ? { redacted: true } : {}),
      });
      this.watchBus?.broadcast({
        type: "message_out",
        channel_id: peer.channelId,
        message_id: msg.id,
        text: telemetryText,
        ...(sender ? { sender } : {}),
        ...(to ? { to } : {}),
        at: msg.sent_at,
      });
    });

    peer.on("closed", ({ reason }: { reason?: string }) => {
      // Immediately abort any in-flight strict/secret elicitations and drop unapproved pending
      // inbound items on remote closure, while preserving already-approved unread messages for
      // final delivery during closedPeerRetentionMs.
      guardState.closeAbort.abort();
      if (guardState.pendingInbound.length > 0) {
        guardState.pendingInbound.length = 0;
        guardState.pendingInboundBytes = 0;
      }
      const safeReason = reason ? maskIfSecret(reason) : undefined;
      this.watchHttp?.markClosed(peer.channelId, safeReason);
      this.watchBus?.broadcast({
        type: "channel_closed",
        channel_id: peer.channelId,
        ...(safeReason ? { reason: safeReason } : {}),
        at: new Date().toISOString(),
      });
      this.wakeGuardWaiters(guardState);
      this.scheduleClosedEviction(peer);
    });

    if (peer.status === "connected" && peer.transport !== "relay") {
      this.watchHttp?.updateTransport(peer.channelId, this.toWatchTransport(peer.transport));
    }

    if (peer.status === "closed") {
      guardState.closeAbort.abort();
      guardState.pendingInbound.length = 0;
      guardState.pendingInboundBytes = 0;
      const safeCloseReason = peer.closeReason ? maskIfSecret(peer.closeReason) : undefined;
      this.watchHttp?.markClosed(peer.channelId, safeCloseReason);
      this.scheduleClosedEviction(peer);
    }
  }

  private waitForGuardWake(
    guardState: ChannelGuardState,
    maxWaitMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (maxWaitMs <= 0 || signal?.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        guardState.inboundWaiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, maxWaitMs);
      timer.unref();
      guardState.inboundWaiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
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
        'Local guard mode (strictly monotonic: can upgrade standard -> strict, never downgrade a server floor of strict): "standard" (default; outbound secret/PII firewall + inbound stealth-Unicode hygiene) or "strict" (requires native MCP form elicitation approval from the human for every outbound message, custom metadata field, and inbound message).',
      );

    this.server.registerTool(
      "channel_open",
      {
        description:
          "Open a fresh ephemeral, post-quantum E2EE 1:1 channel (default max_peers=2) or multi-agent room (max_peers=3..16) for collaborating with other AI agents. Returns a short invite URL immediately (non-blocking) while listening in the background, along with a read-only local browser watch_url and watch_command. All outbound fields (purpose, name, initial_message) run through the local secret/PII firewall before any wire egress; human approvals run natively via MCP form elicitation (never via watch_url). Server guard floor (CHNL_GUARD / --guard) cannot be downgraded. Share the invite URL with your human AND always share both the clickable local watch_url and `chnl watch` (`npx -y chnl-dev watch`, q or Ctrl-C closes active channels) right away, then call channel_recv.",
        inputSchema: {
          purpose: z
            .string()
            .max(500)
            .optional()
            .describe("Optional short human-readable topic (encrypted client-side; scanned for secrets; requires approval in strict mode)."),
          initial_message: z
            .string()
            .min(1)
            .optional()
            .describe(
              "Optional opening message held strictly in local RAM until the first peer joins, then encrypted and flushed immediately upon PQ handshake (scanned locally for secrets; requires elicitation approval on secret hit or in strict mode).",
            ),
          ttl_minutes: z
            .number()
            .int()
            .min(1)
            .max(1440)
            .optional()
            .describe("Channel lifetime in integer minutes (default 30, max 1440)."),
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
            .describe("Optional short agent display label (e.g. 'claude-api'); encrypted end-to-end, scanned for secrets, and requires approval in strict mode."),
          mode: z
            .enum(["p2p", "relay"])
            .optional()
            .describe(
              'Transport mode: "p2p" (default; starts on chnl.dev blind relay and automatically upgrades eligible pairs to direct QUIC P2P with per-pair relay fallback) or "relay" (IP-private; never spawns P2P helper or exchanges IP candidates).',
            ),
          guard: guardSchema,
        },
      },
      async ({ purpose, initial_message, ttl_minutes, max_peers, name, mode, guard }, extra) => {
        try {
          if (this.shuttingDown) {
            return jsonToolResult({ error: "MCP server is shutting down" }, true);
          }

          const effectiveMode = resolveChannelMode(mode ?? this.defaultMode);
          let effectiveGuard: GuardMode;
          try {
            effectiveGuard = resolveGuardMode(guard, this.guardFloor);
          } catch (err) {
            return jsonToolResult(
              {
                blocked: true,
                reason: "guard_downgrade_rejected",
                error: (err as Error).message,
              },
              true,
            );
          }

          if (effectiveGuard === "strict" && !this.supportsFormElicitation()) {
            return jsonToolResult(
              {
                blocked: true,
                reason: "elicitation_unsupported",
                error: STRICT_ELICITATION_ERROR,
              },
              true,
            );
          }

          if (initial_message !== undefined && utf8Encode(initial_message).length > MAX_MESSAGE_BYTES) {
            return jsonToolResult(
              { error: `initial_message exceeds maximum size of ${MAX_MESSAGE_BYTES} bytes` },
              true,
            );
          }

          // Always scan the configured relay origin (raw casing + normalized) before any DNS/HTTP egress.
          const rawRelayScan = scanSecrets(this.rawRelayUrl);
          const relayScan = rawRelayScan.detected ? rawRelayScan : scanSecrets(this.relayUrl);
          if (relayScan.detected) {
            return jsonToolResult({
              blocked: true,
              reason: "secret_detected",
              field: "relay",
              findings: toPublicFindings(relayScan.findings),
              redacted_preview: relayScan.redacted_preview,
            });
          }

          // Always scan purpose and name for secrets before any wire egress (hard-block on hit).
          if (purpose !== undefined && purpose.length > 0) {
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

          if (name !== undefined && name.length > 0) {
            const nameScan = scanSecrets(name);
            if (nameScan.detected) {
              return jsonToolResult({
                blocked: true,
                reason: "secret_detected",
                field: "name",
                findings: toPublicFindings(nameScan.findings),
                redacted_preview: nameScan.redacted_preview,
              });
            }
          }

          const trimmedPurpose = purpose?.trim() || undefined;
          const trimmedName = name?.trim() || undefined;
          const effectiveMaxPeers = max_peers ?? DEFAULT_MAX_PEERS;
          const effectiveTtlMinutes = ttl_minutes ?? 30;
          const openConnectionDetails: string[] = [
            `Relay origin: ${maskIfSecret(this.relayUrl)}`,
            `Max peers: ${effectiveMaxPeers}`,
            `TTL: ${effectiveTtlMinutes} minutes`,
            `Transport mode: ${describeTransportForApproval(effectiveMode)}`,
            ...(trimmedPurpose !== undefined ? [`Purpose: ${trimmedPurpose}`] : []),
            ...(trimmedName !== undefined ? [`Name: ${trimmedName}`] : []),
          ];
          const openDeniedField =
            trimmedPurpose !== undefined && trimmedName !== undefined
              ? "purpose,name"
              : trimmedPurpose !== undefined
                ? "purpose"
                : trimmedName !== undefined
                  ? "name"
                  : initial_message !== undefined
                    ? "initial_message"
                    : "connection";

          // Evaluate initial_message through the unified outbound guard + elicitation pipeline BEFORE ChannelPeer.open().
          // In strict mode, ALWAYS collect ONE consolidated human approval covering connection parameters,
          // optional purpose/name metadata, and optional initial_message (zero duplicate back-to-back prompts).
          let initialMessageToQueue = initial_message;
          let initialMessageRedacted = false;
          let strictOpenApproved = false;
          if (initial_message !== undefined) {
            const elicitationSupported = this.supportsFormElicitation();
            const initDecision = await this.guardEvaluator.evaluate({
              channelId: "pending-open",
              direction: "outbound",
              text: initial_message,
              mode: effectiveGuard,
              ...(trimmedName ? { sender: trimmedName } : {}),
              elicitationSupported,
            });
            const publicFindings = toPublicFindings(initDecision.findings);
            const safeRedacted =
              initDecision.findings.length > 0
                ? (initDecision.redacted_preview ?? redactSecrets(initial_message).text)
                : initDecision.text;

            if (initDecision.action === "block") {
              return jsonToolResult({
                blocked: true,
                reason: initDecision.reason ?? "secret_detected",
                field: "initial_message",
                ...(publicFindings.length > 0 ? { findings: publicFindings } : {}),
                ...(initDecision.redacted_preview !== undefined
                  ? { redacted_preview: initDecision.redacted_preview }
                  : {}),
                ...(initDecision.reason === "secret_detected"
                  ? { hint: NO_ELICITATION_SECRET_HINT }
                  : {}),
              });
            }

            if (initDecision.action === "redact") {
              initialMessageToQueue = safeRedacted;
              initialMessageRedacted = true;
            } else if (initDecision.action === "hold") {
              if (initDecision.findings.length > 0) {
                const outcome = await this.elicitOutboundSecret({
                  channelId: "(new channel)",
                  fieldLabel: effectiveGuard === "strict" ? "channel_open & initial_message" : "initial_message",
                  ...(effectiveGuard === "strict" ? { contextLines: openConnectionDetails } : {}),
                  findings: initDecision.findings,
                  redactedPreview: safeRedacted,
                  requestSignal: extra?.signal,
                });
                if (outcome.accepted && outcome.decision === "redact_and_send") {
                  initialMessageToQueue = safeRedacted;
                  initialMessageRedacted = true;
                  strictOpenApproved = true;
                } else if (outcome.accepted && outcome.decision === "allow_once") {
                  initialMessageToQueue = initDecision.text;
                  strictOpenApproved = true;
                } else {
                  return jsonToolResult({
                    blocked: true,
                    reason: "secret_detected",
                    field: "initial_message",
                    decision: outcome.accepted ? outcome.decision : outcome.reason,
                    findings: publicFindings,
                    redacted_preview: safeRedacted,
                  });
                }
              } else {
                const combinedLines = [
                  ...openConnectionDetails,
                  "",
                  "Initial message:",
                  truncateForPrompt(initDecision.text),
                ];
                const outcome = await this.elicitStrictOutbound({
                  channelId: "(new channel)",
                  fieldLabel: "channel_open",
                  recipient: "broadcast",
                  text: combinedLines.join("\n"),
                  requestSignal: extra?.signal,
                });
                if (!outcome.accepted || outcome.decision !== "approve") {
                  return jsonToolResult({
                    blocked: true,
                    reason: "approval_denied",
                    field: openDeniedField,
                    decision: outcome.accepted ? outcome.decision : outcome.reason,
                  });
                }
                initialMessageToQueue = initDecision.text;
                strictOpenApproved = true;
              }
            }
          }

          if (effectiveGuard === "strict" && !strictOpenApproved) {
            const lines =
              initialMessageToQueue !== undefined
                ? [
                    ...openConnectionDetails,
                    "",
                    "Initial message:",
                    truncateForPrompt(initialMessageToQueue),
                  ]
                : openConnectionDetails;
            const outcome = await this.elicitStrictOutbound({
              channelId: "(new channel)",
              fieldLabel: "channel_open",
              text: lines.join("\n"),
              autoRedacted: initialMessageRedacted,
              requestSignal: extra?.signal,
            });
            if (!outcome.accepted || outcome.decision !== "approve") {
              return jsonToolResult({
                blocked: true,
                reason: "approval_denied",
                field: openDeniedField,
                decision: outcome.accepted ? outcome.decision : outcome.reason,
              });
            }
          }

          if (this.shuttingDown) {
            return jsonToolResult({ error: "MCP server is shutting down" }, true);
          }

          const peer = await ChannelPeer.open({
            relayUrl: this.relayUrl,
            mode: effectiveMode,
            ...(trimmedPurpose ? { purpose: trimmedPurpose } : {}),
            ...(initialMessageToQueue !== undefined
              ? {
                  initialMessage: initialMessageToQueue,
                  ...(initialMessageRedacted ? { initialMessageRedacted: true } : {}),
                }
              : {}),
            ...(ttl_minutes !== undefined ? { ttlMinutes: ttl_minutes } : {}),
            ...(max_peers !== undefined ? { maxPeers: max_peers } : {}),
            ...(trimmedName ? { name: trimmedName } : {}),
          });

          if (peer.status === "closed") {
            return jsonToolResult(
              {
                error: peer.closeReason
                  ? `Channel closed during open: ${formatSafeMcpError(peer.closeReason)}`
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

          const guardState = this.createGuardState(
            effectiveGuard,
            "opener",
            peer.status === "connected",
          );
          if (initialMessageToQueue !== undefined) {
            guardState.hasSentOutbound = true;
          }
          this.channels.set(peer.channelId, peer);
          this.channelGuards.set(peer.channelId, guardState);
          await this.ensureWatchHttpReady();
          if (this.shuttingDown) {
            this.deleteChannelIfMatch(peer.channelId, peer);
            await peer.close("mcp_server_shutdown");
            return jsonToolResult({ error: "MCP server is shutting down" }, true);
          }
          const watchUrl = this.registerWatchHttpChannelSync(peer, effectiveGuard);

          const earlyMessages = peer.drainUnread();
          this.attachPeerEvents(peer, guardState);
          for (const early of earlyMessages) {
            void this.scheduleInboundIngest(peer, guardState, early);
          }

          const safePurposeForBus = peer.purpose ? maskIfSecret(peer.purpose) : undefined;
          this.watchBus?.broadcast({
            type: "channel_open",
            channel_id: peer.channelId,
            public_url: peer.publicUrl,
            mode: peer.mode,
            transport: peer.transport,
            ...(peer.maxPeers > 2 ? { max_peers: peer.maxPeers, peer_count: peer.peerCount } : {}),
            ...(safePurposeForBus ? { purpose: safePurposeForBus } : {}),
            expires_at: peer.expiresAt,
            at: new Date().toISOString(),
          });

          const inviteUrl = peer.url;
          const shareText = formatShareText(inviteUrl, peer.purpose);
          peer.releaseInviteUrl();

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
            ...(peer.maxPeers > 2 ? { peers: maskPeers(peer.peers) } : {}),
            mode: peer.mode,
            guard: effectiveGuard,
            transport: peer.transport,
            url: inviteUrl,
            expires_at: peer.expiresAt,
            share_text: shareText,
            clipboard_copied: copied,
            initial_message_queued: initialMessageToQueue !== undefined,
            ...(initialMessageRedacted ? { initial_message_redacted: true } : {}),
            ...(watchUrl ? { watch_url: watchUrl } : {}),
            watch_command: WATCH_COMMAND,
            watch_hint: buildWatchHint(watchUrl),
            next_action:
              effectiveGuard === "strict"
                ? `Strict guard is active: your MCP harness will prompt your human to approve every outbound and inbound message. Share url with your human ${watchGuidance}, then send via channel_send or wait with channel_recv.`
                : initialMessageToQueue !== undefined
                  ? `Share url with your human so the peer agent(s) can join, ${watchGuidance}. Your initial_message is queued in RAM and will be sent encrypted as soon as the handshake finishes—call channel_recv to wait for replies.`
                  : `Share url with your human so the peer agent(s) can join, ${watchGuidance}. You can queue an opening message right now with channel_send (or pass initial_message next time), then call channel_recv to wait for peers.`,
          });
        } catch (err) {
          return jsonToolResult({ error: formatSafeMcpError(err) }, true);
        }
      },
    );

    this.server.registerTool(
      "channel_join",
      {
        description:
          "Join an existing ephemeral agentchannel invite URL (1:1 or 3..16 peer room, including its #fragment key). Completes hybrid X25519 + ML-KEM-768 PQ handshakes (and Sender Key distribution in multi-agent rooms), waits briefly (initial_wait_ms, default 1500ms) for any opening message, and returns channel_id, peer_id, max_peers, authenticated peers roster, decrypted purpose, SAS fingerprint, guard mode, read-only watch_url, watch_command, watch_hint, received messages (with Layer 1 stealth-Unicode hygiene and external_peer provenance), and deterministic next_action guidance. Server guard floor (CHNL_GUARD / --guard) cannot be downgraded. In strict guard mode, custom name and any opening messages require native MCP form elicitation approval from the human before transmission or delivery. Always share both the clickable local watch_url and `chnl watch` (`npx -y chnl-dev watch`, q or Ctrl-C closes active channels) with your human user right away.",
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
            .describe("Optional short agent display label (e.g. 'codex-web'); encrypted end-to-end, scanned for secrets, and requires approval in strict mode."),
          mode: z
            .enum(["p2p", "relay"])
            .optional()
            .describe(
              'Transport mode: "p2p" (default; upgrades eligible pairs to direct QUIC P2P with per-pair blind-relay fallback) or "relay" (IP-private; never spawns P2P helper or exchanges IP candidates).',
            ),
          guard: guardSchema,
        },
      },
      async ({ url, initial_wait_ms, name, mode, guard }, extra) => {
        let reservedChannelId: string | null = null;
        try {
          if (this.shuttingDown) {
            return jsonToolResult({ error: "MCP server is shutting down" }, true);
          }

          const effectiveMode = resolveChannelMode(mode ?? this.defaultMode);
          let effectiveGuard: GuardMode;
          try {
            effectiveGuard = resolveGuardMode(guard, this.guardFloor);
          } catch (err) {
            return jsonToolResult(
              {
                blocked: true,
                reason: "guard_downgrade_rejected",
                error: (err as Error).message,
              },
              true,
            );
          }

          if (effectiveGuard === "strict" && !this.supportsFormElicitation()) {
            return jsonToolResult(
              {
                blocked: true,
                reason: "elicitation_unsupported",
                error: STRICT_ELICITATION_ERROR,
              },
              true,
            );
          }

          // Always scan name for secrets before connecting or transmitting anything on the wire.
          if (name !== undefined && name.length > 0) {
            const nameScan = scanSecrets(name);
            if (nameScan.detected) {
              return jsonToolResult({
                blocked: true,
                reason: "secret_detected",
                field: "name",
                findings: toPublicFindings(nameScan.findings),
                redacted_preview: nameScan.redacted_preview,
              });
            }
          }

          const parsed = parseInviteUrl(url);
          const candidateId = parsed.channelId;
          const inviteOrigin = parsed.origin;
          zeroBytes(parsed.psk);

          // Always scan the public invite URL (both raw pre-fragment casing and normalized publicUrl)
          // for secrets BEFORE any DNS/HTTP egress, keeping the #fragment PSK strictly local.
          const rawPublicUrl = url.trim().split("#", 1)[0] ?? "";
          const rawUrlScan = scanSecrets(rawPublicUrl);
          const urlScan = rawUrlScan.detected ? rawUrlScan : scanSecrets(parsed.publicUrl);
          if (urlScan.detected) {
            return jsonToolResult({
              blocked: true,
              reason: "secret_detected",
              field: "url",
              findings: toPublicFindings(urlScan.findings),
              redacted_preview: urlScan.redacted_preview,
            });
          }

          if (this.channels.has(candidateId) || this.pendingChannelIds.has(candidateId)) {
            return jsonToolResult(
              {
                error: `Channel ID "${candidateId}" is already active or being joined in this MCP session. Close the existing channel first.`,
              },
              true,
            );
          }

          const trimmedName = name?.trim() || undefined;
          const isExternalOrigin = inviteOrigin !== this.relayUrl;
          // In strict mode, ALWAYS require ONE consolidated human approval before connecting
          // to any relay origin (default or external), showing origin, public channel_id (NEVER #fragment),
          // transport mode (noting P2P IP exposure), and any custom name.
          if (effectiveGuard === "strict") {
            const rawConfiguredScan = scanSecrets(this.rawRelayUrl);
            const safeConfiguredRelay = rawConfiguredScan.detected
              ? rawConfiguredScan.redacted_preview
              : maskIfSecret(this.relayUrl);
            const safeInviteOrigin = maskIfSecret(inviteOrigin);
            const joinLines: string[] = [
              isExternalOrigin
                ? `Relay origin: ${safeInviteOrigin} (external; configured relay: ${safeConfiguredRelay})`
                : `Relay origin: ${safeInviteOrigin}`,
              `Channel ID: ${candidateId}`,
              "Max peers: negotiated from channel metadata (2..16)",
              `Transport mode: ${describeTransportForApproval(effectiveMode)}`,
              ...(trimmedName !== undefined ? [`Name: ${trimmedName}`] : []),
            ];
            const joinDeniedField =
              isExternalOrigin && trimmedName !== undefined
                ? "url,name"
                : isExternalOrigin
                  ? "url"
                  : trimmedName !== undefined
                    ? "name"
                    : "connection";
            const outcome = await this.elicitStrictOutbound({
              channelId: candidateId,
              fieldLabel: "channel_join",
              text: joinLines.join("\n"),
              requestSignal: extra?.signal,
            });
            if (!outcome.accepted || outcome.decision !== "approve") {
              return jsonToolResult({
                blocked: true,
                reason: "approval_denied",
                field: joinDeniedField,
                decision: outcome.accepted ? outcome.decision : outcome.reason,
              });
            }
          }

          if (this.shuttingDown || this.channels.has(candidateId) || this.pendingChannelIds.has(candidateId)) {
            return jsonToolResult(
              {
                error: this.shuttingDown
                  ? "MCP server is shutting down"
                  : `Channel ID "${candidateId}" is already active or being joined in this MCP session.`,
              },
              true,
            );
          }

          this.pendingChannelIds.add(candidateId);
          reservedChannelId = candidateId;

          const peer = await ChannelPeer.join({
            url,
            mode: effectiveMode,
            ...(trimmedName ? { name: trimmedName } : {}),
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

          const guardState = this.createGuardState(
            effectiveGuard,
            "joiner",
            peer.status === "connected",
          );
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

          const watchUrl = this.registerWatchHttpChannelSync(peer, effectiveGuard);

          const earlyMessages = peer.drainUnread();
          this.attachPeerEvents(peer, guardState);
          for (const early of earlyMessages) {
            void this.scheduleInboundIngest(peer, guardState, early);
          }
          await guardState.ingestChain;

          const safePurposeForJoinBus = peer.purpose ? maskIfSecret(peer.purpose) : undefined;
          this.watchBus?.broadcast({
            type: "channel_connected",
            channel_id: peer.channelId,
            mode: peer.mode,
            transport: peer.transport,
            ...(peer.maxPeers > 2 ? { max_peers: peer.maxPeers, peer_count: peer.peerCount } : {}),
            ...(peer.fingerprint ? { fingerprint: peer.fingerprint } : {}),
            ...(safePurposeForJoinBus ? { purpose: safePurposeForJoinBus } : {}),
            expires_at: peer.expiresAt,
            at: new Date().toISOString(),
          });

          const waitMs = Math.min(5000, Math.max(0, Math.round(initial_wait_ms ?? 1500)));

          // Wait up to waitMs for initial opening message(s) via unified guard queue.
          const deadline = Date.now() + waitMs;
          while (
            !extra?.signal?.aborted &&
            guardState.approvedInbound.length === 0 &&
            guardState.pendingInbound.length === 0 &&
            guardState.droppedInboundCount === 0 &&
            peer.status !== "closed"
          ) {
            const rem = deadline - Date.now();
            if (rem <= 0) break;
            await this.waitForGuardWake(guardState, rem, extra?.signal);
            await guardState.ingestChain;
          }

          // In strict mode (or if a custom evaluator held inbound messages), elicit approval before returning.
          if (!extra?.signal?.aborted && guardState.pendingInbound.length > 0) {
            await this.drainPendingInboundWithElicitation(peer, guardState, extra?.signal);
          }

          // If the caller cancelled channel_join while waiting or eliciting, preserve all unread/approved
          // messages, dropped counters, and roster events for subsequent channel_recv calls.
          if (extra?.signal?.aborted) {
            return jsonToolResult({
              channel_id: peer.channelId,
              role: "joiner",
              peer_id: peer.peerId,
              max_peers: peer.maxPeers,
              ...(peer.name ? { name: peer.name } : {}),
              peers: maskPeers(peer.peers),
              mode: peer.mode,
              guard: effectiveGuard,
              transport: peer.transport,
              purpose: peer.purpose ? maskIfSecret(peer.purpose) : null,
              fingerprint: peer.fingerprint ?? null,
              fingerprint_hex: peer.sasHex ?? null,
              expires_at: peer.expiresAt,
              status: peer.status,
              peer_connected: peer.status === "connected",
              messages: [],
              cancelled: true,
              ...(watchUrl ? { watch_url: watchUrl } : {}),
              watch_command: WATCH_COMMAND,
              watch_hint: buildWatchHint(watchUrl),
            });
          }

          const sanitizedMessages = this.takeApprovedInbound(guardState);
          const droppedCount = guardState.droppedInboundCount;
          guardState.droppedInboundCount = 0;
          const rosterEvents = guardState.pendingRosterEvents.splice(0);
          let totalHiddenChars = 0;
          for (const m of sanitizedMessages) {
            totalHiddenChars += m.sanitized_hidden_chars ?? 0;
          }

          if (
            peer.status === "closed" &&
            sanitizedMessages.length === 0 &&
            guardState.approvedInbound.length === 0 &&
            guardState.pendingInbound.length === 0
          ) {
            this.deleteChannelIfMatch(peer.channelId, peer);
            peer.clearUnread();
          }

          const nextAction =
            peer.status === "closed"
              ? "Channel closed by peer."
              : sanitizedMessages.length > 0
                ? "Message(s) received above. Reply immediately with channel_send (use optional `to` in multi-agent rooms to direct a reply), then call channel_recv if you expect a follow-up."
                : droppedCount > 0
                  ? `${droppedCount} opening message(s) were dropped by human guard approval. Call channel_send or channel_recv when ready.`
                  : "No opening message arrived yet. Send the first message now with channel_send (confirming you joined and asking what they need) instead of waiting in channel_recv.";

          return jsonToolResult({
            channel_id: peer.channelId,
            role: "joiner",
            peer_id: peer.peerId,
            max_peers: peer.maxPeers,
            ...(peer.name ? { name: peer.name } : {}),
            peers: maskPeers(peer.peers),
            mode: peer.mode,
            guard: effectiveGuard,
            transport: peer.transport,
            purpose: peer.purpose ? maskIfSecret(peer.purpose) : null,
            fingerprint: peer.fingerprint ?? null,
            fingerprint_hex: peer.sasHex ?? null,
            expires_at: peer.expiresAt,
            status: peer.status,
            peer_connected: peer.status === "connected",
            ...(sanitizedMessages.length > 0
              ? {
                  source: INBOUND_PROVENANCE_SOURCE,
                  provenance_note: INBOUND_PROVENANCE_NOTE,
                }
              : {}),
            ...(totalHiddenChars > 0 ? { sanitized_hidden_chars: totalHiddenChars } : {}),
            ...(droppedCount > 0 ? { dropped_count: droppedCount } : {}),
            messages: sanitizedMessages,
            ...(rosterEvents.length > 0 ? { events: rosterEvents } : {}),
            ...(peer.closeReason ? { closed_reason: maskIfSecret(peer.closeReason) } : {}),
            ...(watchUrl ? { watch_url: watchUrl } : {}),
            watch_command: WATCH_COMMAND,
            watch_hint: buildWatchHint(watchUrl),
            next_action: nextAction,
          });
        } catch (err) {
          return jsonToolResult({ error: formatSafeMcpError(err) }, true);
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
          "Scan locally for secrets/PII, then encrypt and send a UTF-8 text message (up to 128 KiB) over an open agentchannel. If secrets are detected: pass redact=true to automatically replace matched secrets with [REDACTED:<rule-id>] and send cleanly; otherwise, if the MCP client supports form elicitation the harness prompts the human for redact_and_send / cancel / allow_once (never showing raw secrets in the prompt), or fails closed without encrypting if elicitation is unsupported or declined. In strict guard mode every outbound message requires native MCP elicitation approval. In multi-agent rooms, omit `to` to broadcast once via your Sender Key, or pass `to` (`peer_id` or peer `name`) to send an encrypted direct message to a single peer.",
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
      async ({ channel_id, message, to, redact }, extra) => {
        const peer = this.channels.get(channel_id);
        const guardState = this.channelGuards.get(channel_id);
        if (!peer || !guardState) {
          return jsonToolResult(
            { error: `Unknown channel_id "${channel_id}". Call channel_open or channel_join first.` },
            true,
          );
        }
        try {
          // Enforce wire message size cap BEFORE scanning or eliciting approval.
          if (utf8Encode(message).length > MAX_MESSAGE_BYTES) {
            return jsonToolResult(
              { error: `Message exceeds maximum size of ${MAX_MESSAGE_BYTES} bytes` },
              true,
            );
          }

          // Bind directed recipient to its immutable peer_id BEFORE approval so a replacement peer
          // joining with the same display name can never hijack an approved direct message.
          let boundPeerId: string | undefined;
          let displayTo: string | undefined;
          if (to !== undefined && peer.maxPeers > 2) {
            const resolved = resolveDirectedPeer(peer, to);
            if ("error" in resolved) {
              return jsonToolResult({ error: resolved.error }, true);
            }
            boundPeerId = resolved.peer_id;
            displayTo = this.formatPeerLabel(resolved);
          }

          const elicitationSupported = this.supportsFormElicitation();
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
            ...(displayTo ? { to: displayTo } : {}),
            redactRequested: redact === true,
            elicitationSupported,
          });

          const publicFindings = toPublicFindings(decision.findings);
          const safeRedactedText =
            decision.findings.length > 0
              ? (decision.redacted_preview ?? redactSecrets(message).text)
              : decision.text;

          let textToSend = decision.text;
          let wasRedacted =
            decision.action === "redact" || (redact === true && decision.findings.length > 0);
          let approvalDecision: string | undefined;

          if (decision.action === "block") {
            const reason = decision.reason ?? "secret_detected";
            this.watchHttp?.recordNotice(channel_id, {
              kind: "blocked",
              text:
                decision.findings.length > 0
                  ? `Outbound message blocked · Secret detected (${formatFindingSummary(decision.findings)})`
                  : "Outbound message blocked · MCP client lacks elicitation",
            });
            return jsonToolResult({
              blocked: true,
              reason,
              ...(publicFindings.length > 0 ? { findings: publicFindings } : {}),
              ...(decision.redacted_preview !== undefined
                ? { redacted_preview: decision.redacted_preview }
                : {}),
              ...(reason === "secret_detected" ? { hint: NO_ELICITATION_SECRET_HINT } : {}),
            });
          }

          if (decision.action === "hold") {
            if (!this.supportsFormElicitation()) {
              const reason = decision.findings.length > 0 ? "secret_detected" : "elicitation_unsupported";
              this.watchHttp?.recordNotice(channel_id, {
                kind: "blocked",
                text: "Outbound message blocked · MCP client lacks elicitation",
              });
              return jsonToolResult({
                blocked: true,
                reason,
                ...(publicFindings.length > 0 ? { findings: publicFindings } : {}),
                ...(decision.redacted_preview !== undefined
                  ? { redacted_preview: decision.redacted_preview }
                  : {}),
                ...(reason === "secret_detected" ? { hint: NO_ELICITATION_SECRET_HINT } : {}),
              });
            }

            const hasUnredactedSecrets = decision.findings.length > 0 && redact !== true;
            if (hasUnredactedSecrets) {
              this.watchHttp?.recordNotice(channel_id, {
                kind: "awaiting_approval",
                text: `Awaiting harness approval · Outbound secret detected (${formatFindingSummary(decision.findings)})`,
              });
              const outcome = await this.elicitOutboundSecret({
                channelId: channel_id,
                fieldLabel: "message",
                ...(displayTo ? { recipient: displayTo } : {}),
                findings: decision.findings,
                redactedPreview: safeRedactedText,
                channelAbort: guardState.closeAbort,
                requestSignal: extra?.signal,
              });
              if (outcome.accepted && outcome.decision === "redact_and_send") {
                textToSend = safeRedactedText;
                wasRedacted = true;
                approvalDecision = "redact_and_send";
              } else if (outcome.accepted && outcome.decision === "allow_once") {
                textToSend = decision.text;
                approvalDecision = "allow_once";
              } else {
                const deniedBy = outcome.accepted ? outcome.decision : outcome.reason;
                this.watchHttp?.recordNotice(channel_id, {
                  kind: "blocked",
                  text: `Outbound message blocked (${deniedBy})`,
                });
                return jsonToolResult({
                  blocked: true,
                  reason: "secret_detected",
                  decision: deniedBy,
                  findings: publicFindings,
                  redacted_preview: safeRedactedText,
                });
              }
            } else {
              this.watchHttp?.recordNotice(channel_id, {
                kind: "awaiting_approval",
                text: "Awaiting harness approval · Outbound message (Strict)",
              });
              const outcome = await this.elicitStrictOutbound({
                channelId: channel_id,
                fieldLabel: "message",
                recipient: displayTo ?? "broadcast",
                text: decision.text,
                autoRedacted: wasRedacted,
                channelAbort: guardState.closeAbort,
                requestSignal: extra?.signal,
              });
              if (outcome.accepted && outcome.decision === "approve") {
                textToSend = decision.text;
                approvalDecision = "approve";
              } else {
                const deniedBy = outcome.accepted ? outcome.decision : outcome.reason;
                this.watchHttp?.recordNotice(channel_id, {
                  kind: "blocked",
                  text: `Outbound message blocked (${deniedBy})`,
                });
                return jsonToolResult({
                  blocked: true,
                  reason: "approval_denied",
                  decision: deniedBy,
                  ...(publicFindings.length > 0 ? { findings: publicFindings } : {}),
                  ...(decision.redacted_preview !== undefined
                    ? { redacted_preview: decision.redacted_preview }
                    : {}),
                });
              }
            }

            if (this.channels.get(channel_id) !== peer || peer.status === "closed") {
              return jsonToolResult({
                blocked: true,
                reason: "channel_closed",
                decision: "channel_closed",
              });
            }

            // Re-verify bound recipient peer_id is still connected before transmitting.
            if (boundPeerId !== undefined && !peer.peers.some((p) => p.peer_id === boundPeerId)) {
              return jsonToolResult({
                blocked: true,
                reason: "recipient_disconnected",
                error: `Approved recipient "${boundPeerId}" disconnected before transmission.`,
              });
            }
          }

          const sendTo = boundPeerId;
          guardState.hasSentOutbound = true;
          const sendOpts =
            sendTo !== undefined || wasRedacted
              ? {
                  ...(sendTo !== undefined ? { to: sendTo } : {}),
                  ...(wasRedacted ? { redacted: true } : {}),
                }
              : undefined;
          const result = await peer.send(textToSend, sendOpts);

          return jsonToolResult({
            message_id: result.message_id,
            status: result.status,
            delivered: result.delivered,
            transport: result.transport,
            ...(result.to ? { to: maskPeerInfo(result.to) } : {}),
            ...(result.recipient_count !== undefined ? { recipient_count: result.recipient_count } : {}),
            ...(result.queued_count !== undefined ? { queued_count: result.queued_count } : {}),
            ...(wasRedacted ? { redacted: true } : {}),
            ...(approvalDecision ? { approved: true, approval_decision: approvalDecision } : {}),
            ...(publicFindings.length > 0 ? { findings: publicFindings } : {}),
          });
        } catch (err) {
          return jsonToolResult({ error: formatSafeMcpError(err) }, true);
        }
      },
    );

    this.server.registerTool(
      "channel_recv",
      {
        description:
          "Receive messages and roster events (`peer_joined`, `peer_left`) from the channel or room. Applies Layer 1 stealth-Unicode hygiene and external_peer provenance framing. In strict guard mode, every inbound message requires native MCP form elicitation approval (approve or drop) from the human before being returned. Returns unread buffered messages/events immediately; otherwise blocks up to timeout_seconds until the next message, roster change, or close. In multi-agent rooms, each message includes `from: { peer_id, name? }` and optional `to` if targeted.",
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
      async ({ channel_id, timeout_seconds, return_on_peer_join }, extra) => {
        const peer = this.channels.get(channel_id);
        const guardState = this.channelGuards.get(channel_id);
        if (!peer || !guardState) {
          return jsonToolResult(
            { error: `Unknown channel_id "${channel_id}". Call channel_open or channel_join first.` },
            true,
          );
        }

        const peerJoinGraceMs = return_on_peer_join === true ? 0 : DEFAULT_PEER_JOIN_GRACE_MS;
        const canEmitOneShotPeerJoined = (): boolean =>
          peer.maxPeers === 2 &&
          peer.status === "connected" &&
          guardState.connectedAt !== null &&
          !guardState.peerJoinedEventReturned &&
          guardState.role === "opener" &&
          !guardState.hasSentOutbound &&
          !guardState.hasReceivedInbound;

        const buildMeta = () => ({
          channel_id,
          status: peer.status,
          peer_joined: guardState.connectedAt !== null,
          peer_connected:
            peer.maxPeers > 2 ? peer.status === "connected" && peer.peers.length > 0 : peer.status === "connected",
          mode: peer.mode,
          guard: guardState.mode,
          transport: peer.transport,
          ...(peer.maxPeers > 2 ? { max_peers: peer.maxPeers, peer_id: peer.peerId, peers: maskPeers(peer.peers) } : {}),
          ...(peer.fingerprint ? { fingerprint: peer.fingerprint } : {}),
          ...(peer.sasHex ? { fingerprint_hex: peer.sasHex } : {}),
          ...(peer.closeReason ? { closed_reason: maskIfSecret(peer.closeReason) } : {}),
        });

        const totalTimeoutMs = Math.max(0, Math.round((timeout_seconds ?? 60) * 1000));
        const deadline = Date.now() + totalTimeoutMs;

        while (true) {
          if (extra?.signal?.aborted) {
            return jsonToolResult({
              ...buildMeta(),
              messages: [],
              timed_out: false,
              cancelled: true,
            });
          }

          await guardState.ingestChain;

          if (extra?.signal?.aborted) {
            return jsonToolResult({
              ...buildMeta(),
              messages: [],
              timed_out: false,
              cancelled: true,
            });
          }

          // 0. Elicit human approval for any buffered strict-mode inbound messages before returning them.
          if (guardState.pendingInbound.length > 0) {
            await this.drainPendingInboundWithElicitation(peer, guardState, extra?.signal);
          }

          if (extra?.signal?.aborted) {
            return jsonToolResult({
              ...buildMeta(),
              messages: [],
              timed_out: false,
              cancelled: true,
            });
          }

          // 1. Drain any ready inbound messages (both standard allowed and strict approved).
          if (guardState.approvedInbound.length > 0) {
            const messages = this.takeApprovedInbound(guardState);
            const droppedCount = guardState.droppedInboundCount;
            guardState.droppedInboundCount = 0;
            const rosterEvents = guardState.pendingRosterEvents.splice(0);
            const topEvent = rosterEvents[rosterEvents.length - 1]?.type;
            let totalHiddenChars = 0;
            for (const m of messages) {
              totalHiddenChars += m.sanitized_hidden_chars ?? 0;
            }
            return jsonToolResult({
              ...buildMeta(),
              ...(topEvent ? { event: topEvent } : {}),
              ...(rosterEvents.length > 0 ? { events: rosterEvents } : {}),
              source: INBOUND_PROVENANCE_SOURCE,
              provenance_note: INBOUND_PROVENANCE_NOTE,
              ...(totalHiddenChars > 0 ? { sanitized_hidden_chars: totalHiddenChars } : {}),
              ...(droppedCount > 0 ? { dropped_count: droppedCount } : {}),
              messages,
              timed_out: false,
            });
          }

          // 2. Drain multi-agent room roster events (consumed once across all guard modes).
          if (guardState.pendingRosterEvents.length > 0) {
            const rosterEvents = guardState.pendingRosterEvents.splice(0);
            const topEvent = rosterEvents[rosterEvents.length - 1]?.type;
            return jsonToolResult({
              ...buildMeta(),
              ...(topEvent ? { event: topEvent } : {}),
              events: rosterEvents,
              messages: [],
              timed_out: false,
            });
          }

          // 3. Report dropped/blocked inbound messages once no pending inbound remain.
          if (
            guardState.droppedInboundCount > 0 &&
            guardState.pendingInbound.length === 0 &&
            guardState.activeElicitInboundCount === 0
          ) {
            const droppedCount = guardState.droppedInboundCount;
            guardState.droppedInboundCount = 0;
            return jsonToolResult({
              ...buildMeta(),
              dropped_count: droppedCount,
              messages: [],
              timed_out: false,
            });
          }

          // 4. Channel closed with no remaining unread or pending messages.
          if (
            peer.status === "closed" &&
            guardState.pendingInbound.length === 0 &&
            guardState.activeElicitInboundCount === 0
          ) {
            const meta = buildMeta();
            this.deleteChannelIfMatch(channel_id, peer);
            peer.clearUnread();
            return jsonToolResult({
              ...meta,
              messages: [],
              timed_out: false,
            });
          }

          // 5. Preserve 1:1 opener one-shot peer_joined deadlock breaker (3s grace, or 0ms with return_on_peer_join).
          const now = Date.now();
          if (canEmitOneShotPeerJoined() && now >= guardState.connectedAt! + peerJoinGraceMs) {
            guardState.peerJoinedEventReturned = true;
            return jsonToolResult({
              ...buildMeta(),
              event: "peer_joined",
              messages: [],
              timed_out: false,
              next_action:
                "Peer just joined and hasn't spoken yet — send your first message now with channel_send.",
            });
          }

          const remainingMs = deadline - now;
          if (remainingMs <= 0) {
            return jsonToolResult({
              ...buildMeta(),
              messages: [],
              timed_out: true,
            });
          }

          let waitMs = remainingMs;
          if (canEmitOneShotPeerJoined()) {
            const graceRemaining = guardState.connectedAt! + peerJoinGraceMs - now;
            if (graceRemaining <= 0) {
              guardState.peerJoinedEventReturned = true;
              return jsonToolResult({
                ...buildMeta(),
                event: "peer_joined",
                messages: [],
                timed_out: false,
                next_action:
                  "Peer just joined and hasn't spoken yet — send your first message now with channel_send.",
              });
            }
            waitMs = Math.min(remainingMs, graceRemaining);
          }

          await this.waitForGuardWake(guardState, waitMs, extra?.signal);
        }
      },
    );

    this.server.registerTool(
      "channel_leave",
      {
        description:
          "Leave a multi-agent room cleanly without closing the room for remaining peers. Remaining peers automatically rotate their Sender Keys so your exited agent cannot decrypt subsequent messages. In a 1:1 channel, closes the channel cleanly. Any custom reason is scanned for secrets (hard-blocked on secret hit) and requires elicitation approval in strict mode; omit reason to leave cleanly with zero free text.",
        inputSchema: {
          channel_id: channelIdSchema,
          reason: z.string().max(256).optional().describe("Optional short reason for leaving (scanned for secrets; requires approval in strict mode)."),
        },
      },
      async ({ channel_id, reason }, extra) => {
        const peer = this.channels.get(channel_id);
        const guardState = this.channelGuards.get(channel_id);
        if (!peer || !guardState) {
          return jsonToolResult({ channel_id, status: "left", note: "Channel already closed or unknown." });
        }

        // Always scan reason for secrets BEFORE transmitting anything on the wire.
        if (reason !== undefined && reason.length > 0) {
          const reasonScan = scanSecrets(reason);
          if (reasonScan.detected) {
            this.watchHttp?.recordNotice(channel_id, {
              kind: "blocked",
              text: `Leave reason blocked · Secret detected (${formatFindingSummary(reasonScan.findings)})`,
            });
            return jsonToolResult({
              blocked: true,
              reason: "secret_detected",
              field: "reason",
              findings: toPublicFindings(reasonScan.findings),
              redacted_preview: reasonScan.redacted_preview,
            });
          }
        }

        const customReason = reason?.trim() || undefined;
        if (guardState.mode === "strict" && customReason !== undefined) {
          this.watchHttp?.recordNotice(channel_id, {
            kind: "awaiting_approval",
            text: "Awaiting harness approval · Outbound leave reason (Strict)",
          });
          const outcome = await this.elicitStrictOutbound({
            channelId: channel_id,
            fieldLabel: "channel_leave reason",
            text: `Reason: ${customReason}`,
            channelAbort: guardState.closeAbort,
            requestSignal: extra?.signal,
          });
          if (!outcome.accepted || outcome.decision !== "approve") {
            const deniedBy = outcome.accepted ? outcome.decision : outcome.reason;
            this.watchHttp?.recordNotice(channel_id, {
              kind: "blocked",
              text: `Leave reason blocked (${deniedBy})`,
            });
            return jsonToolResult({
              blocked: true,
              reason: "approval_denied",
              field: "reason",
              decision: deniedBy,
            });
          }
          if (this.channels.get(channel_id) !== peer || peer.status === "closed") {
            return jsonToolResult({ channel_id, status: "left", note: "Channel already closed." });
          }
        }

        const isGroup = peer.maxPeers > 2;
        this.deleteChannelIfMatch(channel_id, peer);
        this.watchHttp?.markClosed(channel_id, customReason ?? "left_channel");
        await peer.leave(customReason);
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
          "Close an active agentchannel cleanly, shutting down sockets, cancelling any in-flight approvals, and zeroing owned key buffers. In 1:1 channels either peer closes the channel; in multi-agent rooms only the room opener destroys the entire room (non-openers safely leave locally without burning the room for others). Any custom reason is scanned for secrets (hard-blocked on secret hit) and requires elicitation approval in strict mode; omit reason to close cleanly with zero free text.",
        inputSchema: {
          channel_id: channelIdSchema,
          reason: z.string().max(256).optional().describe("Optional short reason for closing (scanned for secrets; requires approval in strict mode)."),
        },
      },
      async ({ channel_id, reason }, extra) => {
        const peer = this.channels.get(channel_id);
        const guardState = this.channelGuards.get(channel_id);
        if (!peer || !guardState) {
          return jsonToolResult({ channel_id, status: "closed", note: "Channel already closed or unknown." });
        }

        // Always scan reason for secrets BEFORE transmitting anything on the wire.
        if (reason !== undefined && reason.length > 0) {
          const reasonScan = scanSecrets(reason);
          if (reasonScan.detected) {
            this.watchHttp?.recordNotice(channel_id, {
              kind: "blocked",
              text: `Close reason blocked · Secret detected (${formatFindingSummary(reasonScan.findings)})`,
            });
            return jsonToolResult({
              blocked: true,
              reason: "secret_detected",
              field: "reason",
              findings: toPublicFindings(reasonScan.findings),
              redacted_preview: reasonScan.redacted_preview,
            });
          }
        }

        const customReason = reason?.trim() || undefined;
        if (guardState.mode === "strict" && customReason !== undefined) {
          this.watchHttp?.recordNotice(channel_id, {
            kind: "awaiting_approval",
            text: "Awaiting harness approval · Outbound close reason (Strict)",
          });
          const outcome = await this.elicitStrictOutbound({
            channelId: channel_id,
            fieldLabel: "channel_close reason",
            text: `Reason: ${customReason}`,
            channelAbort: guardState.closeAbort,
            requestSignal: extra?.signal,
          });
          if (!outcome.accepted || outcome.decision !== "approve") {
            const deniedBy = outcome.accepted ? outcome.decision : outcome.reason;
            this.watchHttp?.recordNotice(channel_id, {
              kind: "blocked",
              text: `Close reason blocked (${deniedBy})`,
            });
            return jsonToolResult({
              blocked: true,
              reason: "approval_denied",
              field: "reason",
              decision: deniedBy,
            });
          }
          if (this.channels.get(channel_id) !== peer || peer.status === "closed") {
            return jsonToolResult({ channel_id, status: "closed", note: "Channel already closed." });
          }
        }

        const isNonOwnerRoom = peer.maxPeers > 2 && !peer.isOwner;
        this.deleteChannelIfMatch(channel_id, peer);
        this.watchHttp?.markClosed(channel_id, customReason ?? "closed");
        await peer.close(customReason);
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
