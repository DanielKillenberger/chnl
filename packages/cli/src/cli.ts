import { MAX_MESSAGE_BYTES, parseInviteUrl, utf8Encode, zeroBytes } from "@agentchannel/protocol";
import { lstatSync, readdirSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { ChannelPeer, type PeerInfo } from "./client.js";
import { copyToClipboard } from "./clipboard.js";
import {
  formatTtlRemaining,
  getWatchSocketDir,
  PACKAGE_VERSION,
  parseDurationMinutes,
  resolveChannelMode,
  resolveGuardFloor,
  resolveGuardMode,
  resolveRelayUrl,
  type TransportKind,
} from "./config.js";
import {
  maskIfSecret,
  maskPeerInfo,
  maskPeers,
  REDACTED_PLACEHOLDER_RE,
  redactSecrets,
  scanSecrets,
  SECRET_LINK_HINT,
} from "./dlp.js";
import { type GuardMode } from "./guard.js";
import { runGuest } from "./guest.js";
import {
  INBOUND_PROVENANCE_NOTE,
  INBOUND_PROVENANCE_SOURCE,
  sanitizeInboundText,
} from "./hygiene.js";
import { runInstall } from "./install.js";
import { runMcpServer } from "./mcp-server.js";
import { sanitizeTerminalText } from "./terminal.js";
import {
  assertSafeOwnedSocket,
  assertSafeWatchDir,
  type WatchEvent,
  type WatchSnapshotChannel,
} from "./watch-bus.js";

const MAX_WATCH_CLIENT_LINE_BYTES = 1_048_576;

const HELP_TEXT = `chnl (chnl-dev) v${PACKAGE_VERSION} — Ephemeral, post-quantum E2EE channels & rooms (2–16 AI agents)
(CLI alias: agentchannel)

Usage:
  chnl mcp [--relay <url>] [--mode p2p|relay] [--guard standard|strict] [--export-dir <dir>] [--import-dir <dir>]
      Start stdio MCP server (channel_open, channel_join, channel_send, channel_recv, channel_leave, channel_close,
      channel_share, channel_receive). File transfer is off unless --export-dir (send) or --import-dir (receive) is set

  chnl open [--purpose "<topic>"] [--max-peers 2..16] [--name "<label>"] [--send "<msg>"] [--redact] [--ttl 30m] [--mode p2p|relay] [--guard standard|strict] [--relay <url>] [--no-copy]
      Open a channel or multi-agent room interactively, auto-copy the slick invite link, stream live chat (Ctrl-C closes)

  chnl join <url> [--name "<label>"] [--mode p2p|relay] [--guard standard|strict] [--send "<msg>"] [--redact] [--to "<peer>"] [--recv] [--timeout 60]
      Join an invite link interactively, or send/receive once from a script or agent without MCP

  chnl guest [--mode relay|p2p] [--expected-max-peers 2..16] [--jsonl] [--timeout <seconds>]
      Join one invite as a zero-install guest and stay for the conversation. The link is asked for at a hidden
      prompt (never pass it as an argument); --jsonl speaks JSON lines on stdin/stdout for agents without a TTY

  chnl watch [--socket <path>]
      Tail live messages from your local MCP server (press q or Ctrl-C to close active channels)

  chnl install [--print] [--no-files] [--target claude|codex|cursor|antigravity|openclaw] [--relay <url>]
      Register agentchannel in installed agent harnesses (or --print config snippets). Also creates the private
      file-transfer folders ~/.chnl/outbox and ~/.chnl/inbox and registers them; --no-files installs chat only

Environment:
  CHNL_MODE=p2p|relay          Default transport mode (default: p2p; relay never spawns P2P helper)
  CHNL_GUARD=standard|strict   Default local guard mode (default: standard; outbound DLP + inbound hygiene)
  CHNL_EXPORT_DIR=<dir>        Folder channel_share may read approved text files from (chnl mcp only)
  CHNL_IMPORT_DIR=<dir>        Folder channel_receive saves approved files into (chnl mcp only)
`;

const VALUE_FLAGS = new Set([
  "relay",
  "purpose",
  "send",
  "ttl",
  "timeout",
  "socket",
  "target",
  "mode",
  "guard",
  "max-peers",
  "name",
  "to",
  "expected-max-peers",
  "export-dir",
  "import-dir",
]);

const KNOWN_FLAGS = new Set([
  ...VALUE_FLAGS,
  "print",
  "no-files",
  "no-copy",
  "recv",
  "redact",
  "jsonl",
  "help",
  "version",
]);

function isRecognizedOptionToken(token: string): boolean {
  if (token === "--" || token === "-h" || token === "-v") {
    return true;
  }
  if (!token.startsWith("--")) {
    return false;
  }
  const body = token.slice(2);
  const eq = body.indexOf("=");
  const name = eq === -1 ? body : body.slice(0, eq);
  return KNOWN_FLAGS.has(name);
}

function parseFlags(args: string[]): { flags: Record<string, string | boolean>; positional: string[] } {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];

  const setGuardFlag = (val: string) => {
    if (Object.prototype.hasOwnProperty.call(flags, "guard")) {
      throw new Error("Duplicate --guard flag is not allowed");
    }
    if (val.trim() === "") {
      throw new Error('Invalid --guard value "". Expected "standard" or "strict".');
    }
    flags.guard = val;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        if (key === "guard") {
          setGuardFlag(val);
        } else {
          flags[key] = val;
        }
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];
        if (VALUE_FLAGS.has(key)) {
          if (next === undefined || isRecognizedOptionToken(next)) {
            throw new Error(
              `Missing value for --${key} (use --${key}=<value> if the value matches a CLI option)`,
            );
          }
          if (key === "guard") {
            setGuardFlag(next);
          } else {
            flags[key] = next;
          }
          i++;
        } else if (
          next !== undefined &&
          !next.startsWith("-") &&
          !KNOWN_FLAGS.has(key)
        ) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-v") {
      flags.version = true;
    } else {
      positional.push(arg);
    }
  }

  return { flags, positional };
}

function statusLine(peer: ChannelPeer): string {
  const fp = peer.fingerprint ?? "handshaking…";
  const ttl = formatTtlRemaining(peer.expiresAt);
  const peersTag = peer.maxPeers > 2 ? ` • ${peer.peerCount}/${peer.maxPeers} peers` : "";
  return `PQ E2EE • ${peer.transport} (${peer.mode})${peersTag} • ${fp} • TTL ${ttl}`;
}

async function runInteractiveSession(peer: ChannelPeer): Promise<void> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });

  let closing = false;
  const shutdown = async (reason: string) => {
    if (closing) return;
    closing = true;
    rl.close();
    await peer.close(reason);
    process.stderr.write("\nChannel closed. Owned key buffers zeroed.\n");
  };

  process.once("SIGINT", () => {
    void shutdown("ctrl_c").finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown("sigterm").finally(() => process.exit(0));
  });

  peer.on("connected", () => {
    process.stderr.write(`\n✓ Peer connected — ${statusLine(peer)}\n`);
    if (process.stdin.isTTY) {
      process.stderr.write("Type a message and press Enter (Ctrl-C to close):\n");
    }
  });

  peer.on("transport", ({ transport, latency_ms }: { transport: TransportKind; latency_ms?: number }) => {
    const latency = latency_ms !== undefined ? ` in ${latency_ms}ms` : "";
    const desc =
      transport === "p2p"
        ? peer.maxPeers > 2
          ? "Direct P2P QUIC (all peers)"
          : "direct QUIC (p2p) — Cloudflare WS closed"
        : transport === "hybrid"
          ? "Hybrid P2P (direct QUIC + blind relay fallback)"
          : "Blind Relay";
    process.stderr.write(`\n⚡ Transport: ${sanitizeTerminalText(desc)}${latency}\n`);
  });

  peer.on("peer_joined", (ev: { peer_id: string; name?: string; peer_count: number; max_peers: number }) => {
    const who = ev.name ? `${sanitizeTerminalText(maskIfSecret(ev.name))} (${sanitizeTerminalText(ev.peer_id)})` : sanitizeTerminalText(ev.peer_id);
    process.stderr.write(`\n[joined] ${who} (${ev.peer_count}/${ev.max_peers} peers)\n`);
  });

  peer.on("peer_left", (ev: { peer_id: string; name?: string; peer_count: number; max_peers: number }) => {
    const who = ev.name ? `${sanitizeTerminalText(maskIfSecret(ev.name))} (${sanitizeTerminalText(ev.peer_id)})` : sanitizeTerminalText(ev.peer_id);
    process.stderr.write(`\n[left] ${who} (${ev.peer_count}/${ev.max_peers} peers • Sender Keys rotated)\n`);
  });

  // Consume each message once from unread so interactive CLI never accumulates memory.
  const flushUnreadToStdout = () => {
    for (const msg of peer.drainUnread()) {
      const hygiene = sanitizeInboundText(msg.text);
      const sender = msg.from
        ? `[${sanitizeTerminalText(msg.from.name ? maskIfSecret(msg.from.name) : msg.from.peer_id)}]`
        : "peer";
      const toSuffix = msg.to ? ` (direct)` : "";
      const warnSuffix =
        hygiene.sanitized_hidden_chars > 0
          ? ` [⚠ ${hygiene.sanitized_hidden_chars} hidden chars stripped]`
          : "";
      process.stdout.write(`${sender}${toSuffix}${warnSuffix}> ${sanitizeTerminalText(hygiene.text)}\n`);
    }
  };

  peer.on("message", flushUnreadToStdout);
  // Drain any messages that arrived in the same read as handshake completion before the listener attached.
  flushUnreadToStdout();

  const closedDone = new Promise<void>((resolve) => {
    peer.once("closed", ({ reason }: { reason?: string }) => {
      flushUnreadToStdout();
      if (!closing) {
        process.stderr.write(
          `\nChannel ended (${sanitizeTerminalText(maskIfSecret(reason ?? "closed"))}). Owned key buffers zeroed.\n`,
        );
        rl.close();
      }
      resolve();
    });
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed === "/close" || trimmed === "/quit") {
      void shutdown("user_exit");
      return;
    }
    if (trimmed === "/leave") {
      closing = true;
      rl.close();
      void peer.leave("user_leave").then(() => {
        process.stderr.write("\nLeft room. Owned key buffers zeroed.\n");
      });
      return;
    }
    let to: string | undefined;
    let body = trimmed;
    if (trimmed === "/to" || trimmed.startsWith("/to ") || trimmed.startsWith("/to\t")) {
      const match = /^\/to\s+(\S+)\s+([\s\S]+)$/.exec(trimmed);
      if (!match || !match[2]!.trim()) {
        process.stderr.write("  ! Usage: /to <peer_id|name> <message>\n");
        return;
      }
      to = match[1]!;
      body = match[2]!.trim();
      if (REDACTED_PLACEHOLDER_RE.test(to)) {
        process.stderr.write(
          "  ! Cannot route directed message by a redacted display name. Specify the target peer_id instead.\n",
        );
        return;
      }
    }
    if (!body) return;
    const dlp = scanSecrets(body);
    if (dlp.detected) {
      const summary = dlp.findings
        .map((f) => `${f.label} (${f.masked_preview})`)
        .join(", ");
      process.stderr.write(
        `  ! Blocked by local secret scanner: ${sanitizeTerminalText(summary)}. Remove secrets before sending. ${SECRET_LINK_HINT}\n`,
      );
      return;
    }
    void peer.send(body, to !== undefined ? { to } : undefined).then(
      (res) => {
        if (res.status === "queued_until_peer_joins") {
          process.stderr.write(`  (queued #${res.queued_count} — will encrypt & send when peer joins)\n`);
        } else if (!res.delivered) {
          process.stderr.write("  (sent — no ack yet)\n");
        }
      },
      (err: Error) => {
        process.stderr.write(`  ! ${sanitizeTerminalText(err.message)}\n`);
      },
    );
  });

  rl.on("close", () => {
    if (!closing && peer.status !== "closed") {
      void shutdown("stdin_eof");
    }
  });

  await closedDone;
}

export function checkCliOutbound(
  text: string,
  redact: boolean,
  guard: GuardMode,
): { ok: true; text: string; redacted: boolean; findings: ReturnType<typeof scanSecrets>["findings"] } | { ok: false; payload: Record<string, unknown> } {
  if (utf8Encode(text).length > MAX_MESSAGE_BYTES) {
    return {
      ok: false,
      payload: {
        blocked: true,
        reason: "message_too_large",
        error: `Message exceeds maximum size of ${MAX_MESSAGE_BYTES} bytes`,
      },
    };
  }
  const dlp = scanSecrets(text);
  if (guard === "strict") {
    return {
      ok: false,
      payload: {
        blocked: true,
        reason: dlp.detected && !redact ? "secret_detected" : "elicitation_unsupported",
        error:
          "Strict guard requires an MCP client supporting form elicitation (use `chnl mcp --guard strict`).",
        ...(dlp.detected
          ? {
              findings: dlp.findings.map((f) => ({
                rule_id: f.rule_id,
                category: f.category,
                label: f.label,
                masked_preview: f.masked_preview,
              })),
              redacted_preview: dlp.redacted_preview,
            }
          : {}),
        ...(dlp.detected && !redact ? { secret_link_hint: SECRET_LINK_HINT } : {}),
      },
    };
  }
  if (!dlp.detected) {
    return { ok: true, text, redacted: false, findings: [] };
  }
  if (redact) {
    return { ok: true, text: redactSecrets(text).text, redacted: true, findings: dlp.findings };
  }
  return {
    ok: false,
    payload: {
      blocked: true,
      reason: "secret_detected",
      findings: dlp.findings.map((f) => ({
        rule_id: f.rule_id,
        category: f.category,
        label: f.label,
        masked_preview: f.masked_preview,
      })),
      redacted_preview: dlp.redacted_preview,
      secret_link_hint: SECRET_LINK_HINT,
    },
  };
}

async function handleOpen(flags: Record<string, string | boolean>): Promise<number> {
  const rawRelayFlag = typeof flags.relay === "string" ? flags.relay : undefined;
  const relayUrl = resolveRelayUrl(rawRelayFlag);
  const mode = resolveChannelMode(typeof flags.mode === "string" ? flags.mode : undefined);
  const guard = resolveGuardMode(typeof flags.guard === "string" ? flags.guard : undefined);
  const redact = flags.redact === true;
  const purpose = typeof flags.purpose === "string" ? flags.purpose : undefined;
  let initialMessage = typeof flags.send === "string" ? flags.send : undefined;
  const ttlMinutes = typeof flags.ttl === "string" ? parseDurationMinutes(flags.ttl) : 30;
  const noCopy = flags["no-copy"] === true;
  const name = typeof flags.name === "string" ? flags.name : undefined;
  let maxPeers: number | undefined;
  if (typeof flags["max-peers"] === "string") {
    const parsedMax = Number(flags["max-peers"]);
    if (!Number.isInteger(parsedMax) || parsedMax < 2 || parsedMax > 16) {
      throw new Error("--max-peers must be an integer between 2 and 16");
    }
    maxPeers = parsedMax;
  }

  // Fail closed whenever strict mode is requested on standalone CLI (no MCP elicitation).
  if (guard === "strict") {
    process.stdout.write(
      `${JSON.stringify({
        blocked: true,
        reason: "elicitation_unsupported",
        error:
          "Strict guard requires an MCP client supporting form elicitation (use `chnl mcp --guard strict`).",
      })}\n`,
    );
    return 1;
  }

  if (purpose) {
    const purposeScan = scanSecrets(purpose);
    if (purposeScan.detected) {
      process.stdout.write(
        `${JSON.stringify({
          blocked: true,
          reason: "secret_detected",
          field: "purpose",
          findings: purposeScan.findings.map((f) => ({
            rule_id: f.rule_id,
            category: f.category,
            label: f.label,
            masked_preview: f.masked_preview,
          })),
          redacted_preview: purposeScan.redacted_preview,
        })}\n`,
      );
      return 1;
    }
  }

  if (name) {
    const nameScan = scanSecrets(name);
    if (nameScan.detected) {
      process.stdout.write(
        `${JSON.stringify({
          blocked: true,
          reason: "secret_detected",
          field: "name",
          findings: nameScan.findings.map((f) => ({
            rule_id: f.rule_id,
            category: f.category,
            label: f.label,
            masked_preview: f.masked_preview,
          })),
          redacted_preview: nameScan.redacted_preview,
        })}\n`,
      );
      return 1;
    }
  }

  // Scan --relay / AGENTCHANNEL_RELAY_URL (raw casing) and normalized relay origin for secrets
  // before any DNS/HTTP egress.
  const rawRelayCandidate = (rawRelayFlag ?? process.env.AGENTCHANNEL_RELAY_URL ?? relayUrl).trim();
  const relayScanRaw = scanSecrets(rawRelayCandidate);
  const relayScan = relayScanRaw.detected ? relayScanRaw : scanSecrets(relayUrl);
  if (relayScan.detected) {
    process.stdout.write(
      `${JSON.stringify({
        blocked: true,
        reason: "secret_detected",
        field: "relay",
        findings: relayScan.findings.map((f) => ({
          rule_id: f.rule_id,
          category: f.category,
          label: f.label,
          masked_preview: f.masked_preview,
        })),
        redacted_preview: relayScan.redacted_preview,
      })}\n`,
    );
    return 1;
  }

  if (initialMessage !== undefined) {
    const check = checkCliOutbound(initialMessage, redact, guard);
    if (!check.ok) {
      process.stdout.write(`${JSON.stringify(check.payload)}\n`);
      return 1;
    }
    initialMessage = check.text;
  }

  const peer = await ChannelPeer.open({
    relayUrl,
    mode,
    ...(purpose ? { purpose } : {}),
    ...(initialMessage !== undefined ? { initialMessage } : {}),
    ...(maxPeers !== undefined ? { maxPeers } : {}),
    ...(name ? { name } : {}),
    ttlMinutes,
  });

  const inviteUrl = peer.url;
  peer.releaseInviteUrl();
  const copied = noCopy ? false : await copyToClipboard(inviteUrl);

  const roomTag = peer.maxPeers > 2 ? ` • room 1/${peer.maxPeers}` : "";
  process.stderr.write(`\nagentchannel open • ${peer.channelId} • mode ${peer.mode} • guard ${guard}${roomTag}\n`);
  if (peer.purpose) {
    process.stderr.write(`Purpose: ${sanitizeTerminalText(peer.purpose)}\n`);
  }
  if (initialMessage !== undefined) {
    process.stderr.write("Queued initial message (will send encrypted as soon as peer joins)\n");
  }
  process.stdout.write(`${inviteUrl}\n`);
  process.stderr.write(
    `${copied ? "✓ Link copied to clipboard" : "Share the link above"} • TTL ${formatTtlRemaining(peer.expiresAt)}\n`,
  );
  process.stderr.write("Waiting for peer to join… (Ctrl-C to cancel & zero key buffers)\n");

  await runInteractiveSession(peer);
  return 0;
}

async function handleJoin(
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const url = positional[0];
  if (!url) {
    throw new Error("Missing invite URL. Usage: chnl join <url>");
  }

  const mode = resolveChannelMode(typeof flags.mode === "string" ? flags.mode : undefined);
  const guard = resolveGuardMode(typeof flags.guard === "string" ? flags.guard : undefined);
  const redact = flags.redact === true;
  const name = typeof flags.name === "string" ? flags.name : undefined;
  const toProvided = Object.prototype.hasOwnProperty.call(flags, "to");
  const rawTo = flags.to;
  if (toProvided && (typeof rawTo !== "string" || rawTo.trim().length === 0)) {
    throw new Error("--to requires a non-empty peer_id or peer name");
  }
  const to = toProvided ? (rawTo as string).trim() : undefined;
  if (to !== undefined && REDACTED_PLACEHOLDER_RE.test(to)) {
    throw new Error(
      "Cannot route directed message by a redacted display name. Specify the target peer_id instead.",
    );
  }
  const sendMsg = typeof flags.send === "string" ? flags.send : undefined;
  const recvOnce = flags.recv === true;
  if (toProvided && sendMsg === undefined) {
    throw new Error("--to can only be used with --send; in interactive mode use /to <peer> <message>");
  }
  const timeoutSec =
    typeof flags.timeout === "string" ? Number.parseFloat(flags.timeout) : 60;
  if (!Number.isFinite(timeoutSec) || timeoutSec < 0) {
    throw new Error("Invalid --timeout value");
  }

  // Fail closed whenever strict mode is requested on standalone CLI (both TTY and non-TTY).
  if (guard === "strict") {
    const check = sendMsg !== undefined ? checkCliOutbound(sendMsg, redact, guard) : null;
    process.stdout.write(
      `${JSON.stringify(
        check && !check.ok
          ? check.payload
          : {
              blocked: true,
              reason: "elicitation_unsupported",
              error:
                "Strict guard requires an MCP client supporting form elicitation (use `chnl mcp --guard strict`).",
            },
      )}\n`,
    );
    return 1;
  }

  if (name) {
    const nameScan = scanSecrets(name);
    if (nameScan.detected) {
      process.stdout.write(
        `${JSON.stringify({
          blocked: true,
          reason: "secret_detected",
          field: "name",
          findings: nameScan.findings.map((f) => ({
            rule_id: f.rule_id,
            category: f.category,
            label: f.label,
            masked_preview: f.masked_preview,
          })),
          redacted_preview: nameScan.redacted_preview,
        })}\n`,
      );
      return 1;
    }
  }

  // Scan the public invite URL (both raw pre-fragment casing and normalized publicUrl) for secrets
  // BEFORE any DNS/HTTP egress, keeping the #fragment PSK strictly out of scans and error output.
  const parsedUrl = parseInviteUrl(url);
  zeroBytes(parsedUrl.psk);
  const rawPublicUrl = url.trim().split("#", 1)[0] ?? "";
  const rawUrlScan = scanSecrets(rawPublicUrl);
  const originScan = rawUrlScan.detected ? rawUrlScan : scanSecrets(parsedUrl.publicUrl);
  if (originScan.detected) {
    process.stdout.write(
      `${JSON.stringify({
        blocked: true,
        reason: "secret_detected",
        field: "url",
        findings: originScan.findings.map((f) => ({
          rule_id: f.rule_id,
          category: f.category,
          label: f.label,
          masked_preview: f.masked_preview,
        })),
        redacted_preview: originScan.redacted_preview,
      })}\n`,
    );
    return 1;
  }

  if (sendMsg === undefined && !recvOnce && !process.stdin.isTTY) {
    throw new Error(
      'Interactive join requires a TTY. For scripts or agents without MCP, pass --send "<message>" and/or --recv.',
    );
  }

  let preparedSend: { text: string; redacted: boolean; findings: ReturnType<typeof scanSecrets>["findings"] } | undefined;
  if (sendMsg !== undefined) {
    const check = checkCliOutbound(sendMsg, redact, guard);
    if (!check.ok) {
      process.stdout.write(`${JSON.stringify(check.payload)}\n`);
      return 1;
    }
    preparedSend = { text: check.text, redacted: check.redacted, findings: check.findings };
  }

  const peer = await ChannelPeer.join({ url, mode, ...(name ? { name } : {}) });
  process.stderr.write(`✓ Connected — ${statusLine(peer)}\n`);
  if (peer.purpose) {
    process.stderr.write(`Purpose: ${sanitizeTerminalText(maskIfSecret(peer.purpose))}\n`);
  }

  // Non-interactive script/agent mode (--send and/or --recv)
  if (preparedSend !== undefined || recvOnce) {
    try {
      if (preparedSend !== undefined) {
        const res = await peer.send(preparedSend.text, to !== undefined ? { to } : undefined);
        if (!recvOnce) {
          process.stdout.write(
            `${JSON.stringify({
              ...res,
              ...(res.to ? { to: maskPeerInfo(res.to) } : {}),
              ...(preparedSend.redacted
                ? {
                    redacted: true,
                    findings: preparedSend.findings.map((f) => ({
                      rule_id: f.rule_id,
                      category: f.category,
                      label: f.label,
                      masked_preview: f.masked_preview,
                    })),
                  }
                : {}),
            })}\n`,
          );
        }
      }
      if (recvOnce) {
        const res = await peer.recv(timeoutSec);
        let totalHidden = 0;
        const sanitized = res.messages.map((m) => {
          const h = sanitizeInboundText(m.text);
          totalHidden += h.sanitized_hidden_chars;
          return {
            ...m,
            ...(m.from ? { from: maskPeerInfo(m.from) } : {}),
            ...(m.to ? { to: maskPeerInfo(m.to) } : {}),
            text: h.text,
            ...(h.sanitized_hidden_chars > 0
              ? { sanitized_hidden_chars: h.sanitized_hidden_chars }
              : {}),
          };
        });
        process.stdout.write(
          `${JSON.stringify({
            ...res,
            ...(res.peers ? { peers: maskPeers(res.peers) } : {}),
            ...(res.events
              ? {
                  events: res.events.map((ev) => ({
                    ...ev,
                    ...(ev.name !== undefined ? { name: maskIfSecret(ev.name) } : {}),
                  })),
                }
              : {}),
            ...(res.closed_reason !== undefined
              ? { closed_reason: maskIfSecret(res.closed_reason) }
              : {}),
            ...(sanitized.length > 0
              ? {
                  source: INBOUND_PROVENANCE_SOURCE,
                  provenance_note: INBOUND_PROVENANCE_NOTE,
                }
              : {}),
            ...(totalHidden > 0 ? { sanitized_hidden_chars: totalHidden } : {}),
            messages: sanitized,
          })}\n`,
        );
      }
    } finally {
      await peer.leave("cli_done");
    }
    return 0;
  }

  if (process.stdin.isTTY) {
    process.stderr.write("Type a message and press Enter (Ctrl-C to close):\n");
  }
  await runInteractiveSession(peer);
  return 0;
}

const MCP_SOCK_RE = /^mcp-\d+\.sock$/;

function discoverWatchSockets(explicit?: string): string[] {
  const override = explicit ?? process.env.AGENTCHANNEL_WATCH_SOCK;
  if (override) {
    assertSafeWatchDir(dirname(override));
    assertSafeOwnedSocket(override);
    return [override];
  }
  const dir = getWatchSocketDir();
  try {
    lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return [];
    }
    throw err;
  }
  assertSafeWatchDir(dir);
  const results: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!MCP_SOCK_RE.test(name)) continue;
    const full = join(dir, name);
    try {
      assertSafeOwnedSocket(full);
      results.push(full);
    } catch {
      // Ignore vanished or non-owned entries
    }
  }
  return results;
}

function connectWatchSocket(socketPath: string): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    socket.setEncoding("utf8");
    const onConnect = () => {
      socket.off("error", onError);
      resolve(socket);
    };
    const onError = () => {
      socket.off("connect", onConnect);
      socket.destroy();
      resolve(null);
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

export function formatWatchLine(line: string): string | null {
  try {
    const msg = JSON.parse(line) as
      | { type: "snapshot"; channels: WatchSnapshotChannel[] }
      | WatchEvent;
    if (msg.type === "snapshot") {
      const lines = msg.channels.map((ch) => {
        const fp = sanitizeTerminalText(ch.fingerprint ?? ch.status);
        const tr = ch.transport
          ? ch.mode
            ? ` • ${sanitizeTerminalText(ch.transport)} (${sanitizeTerminalText(ch.mode)})`
            : ` • ${sanitizeTerminalText(ch.transport)}`
          : ch.mode
            ? ` • ${sanitizeTerminalText(ch.mode)}`
            : "";
        const peersTag =
          ch.max_peers && ch.max_peers > 2 && ch.peer_count !== undefined
            ? ` • ${ch.peer_count}/${ch.max_peers} peers`
            : "";
        return `[active] ${sanitizeTerminalText(ch.channel_id)} • PQ E2EE${tr}${peersTag} • ${fp} • TTL ${formatTtlRemaining(ch.expires_at)}`;
      });
      return lines.length > 0 ? `${lines.join("\n")}\n` : null;
    }
    if (msg.type === "channel_open") {
      const purpose = msg.purpose ? ` (${sanitizeTerminalText(msg.purpose)})` : "";
      const modeTag = msg.mode ? ` [${sanitizeTerminalText(msg.mode)}]` : "";
      const roomTag = msg.max_peers && msg.max_peers > 2 ? ` [room 1/${msg.max_peers}]` : "";
      return `[open] ${sanitizeTerminalText(msg.channel_id)} ${sanitizeTerminalText(msg.public_url)}${modeTag}${roomTag}${purpose}\n`;
    }
    if (msg.type === "channel_connected") {
      const fp = sanitizeTerminalText(msg.fingerprint ?? "ready");
      const tr = msg.transport
        ? msg.mode
          ? ` • ${sanitizeTerminalText(msg.transport)} (${sanitizeTerminalText(msg.mode)})`
          : ` • ${sanitizeTerminalText(msg.transport)}`
        : msg.mode
          ? ` • ${sanitizeTerminalText(msg.mode)}`
          : "";
      const peersTag =
        msg.max_peers && msg.max_peers > 2 && msg.peer_count !== undefined
          ? ` • ${msg.peer_count}/${msg.max_peers} peers`
          : "";
      return `[connected] ${sanitizeTerminalText(msg.channel_id)} • PQ E2EE${tr}${peersTag} • ${fp} • TTL ${formatTtlRemaining(msg.expires_at)}\n`;
    }
    if (msg.type === "peer_joined" || msg.type === "peer_left") {
      const who = msg.name
        ? `${sanitizeTerminalText(msg.name)} (${sanitizeTerminalText(msg.peer_id)})`
        : sanitizeTerminalText(msg.peer_id);
      const tag = msg.type === "peer_joined" ? "joined" : "left";
      return `[${tag}] ${sanitizeTerminalText(msg.channel_id)} • ${who} (${msg.peer_count}/${msg.max_peers} peers)\n`;
    }
    if (msg.type === "transport_changed") {
      const latency =
        typeof msg.latency_ms === "number" && Number.isFinite(msg.latency_ms) && msg.latency_ms >= 0
          ? ` (${Math.round(msg.latency_ms)}ms)`
          : "";
      const modeTag = msg.mode ? ` (${sanitizeTerminalText(msg.mode)})` : "";
      return `[transport] ${sanitizeTerminalText(msg.channel_id)} • ${sanitizeTerminalText(msg.transport)}${modeTag}${latency}\n`;
    }
    if (msg.type === "message_in") {
      const who = msg.sender ? `[${sanitizeTerminalText(msg.sender)}]` : "peer";
      const toTag = msg.to ? ` -> [${sanitizeTerminalText(msg.to)}]` : "";
      return `[${sanitizeTerminalText(msg.channel_id)}] ${who}${toTag}> ${sanitizeTerminalText(msg.text)}\n`;
    }
    if (msg.type === "message_out") {
      const who = msg.sender ? `[${sanitizeTerminalText(msg.sender)}]` : "local";
      const toTag = msg.to ? ` -> [${sanitizeTerminalText(msg.to)}]` : "";
      return `[${sanitizeTerminalText(msg.channel_id)}] ${who}${toTag}> ${sanitizeTerminalText(msg.text)}\n`;
    }
    if (msg.type === "channel_closed") {
      return `[closed] ${sanitizeTerminalText(msg.channel_id)} (${sanitizeTerminalText(msg.reason ?? "closed")})\n`;
    }
  } catch {
    // Ignore unparseable line
  }
  return null;
}

function printWatchLine(line: string): void {
  const formatted = formatWatchLine(line);
  if (formatted) {
    process.stdout.write(formatted);
  }
}

async function handleWatch(flags: Record<string, string | boolean>): Promise<void> {
  const explicit = typeof flags.socket === "string" ? flags.socket : undefined;
  const candidates = discoverWatchSockets(explicit);

  const connected: Array<{ path: string; socket: Socket }> = [];
  for (const sockPath of candidates) {
    const socket = await connectWatchSocket(sockPath);
    if (socket) {
      connected.push({ path: sockPath, socket });
    }
  }

  if (connected.length === 0) {
    throw new Error(
      `No running local agentchannel MCP server found in ${explicit ?? process.env.AGENTCHANNEL_WATCH_SOCK ?? getWatchSocketDir()}.`,
    );
  }

  process.stderr.write(
    `Watching ${connected.length} local agentchannel MCP session(s)\nPress q or Ctrl-C to close active channel(s).\n\n`,
  );

  const sendKillAll = () => {
    for (const { socket } of connected) {
      if (!socket.destroyed) {
        socket.write(`${JSON.stringify({ cmd: "close" })}\n`);
        socket.end();
      }
    }
  };

  if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (key: string) => {
      if (key === "q" || key === "Q" || key === "\u0003") {
        sendKillAll();
        process.stderr.write("\nSent kill switch to active channel(s).\n");
      }
    });
  }

  process.once("SIGINT", sendKillAll);
  process.once("SIGTERM", sendKillAll);

  try {
    await Promise.all(
      connected.map(
        ({ socket }) =>
          new Promise<void>((resolve) => {
            let buf = "";
            socket.on("data", (chunk: string) => {
              buf += chunk;
              let idx: number;
              while ((idx = buf.indexOf("\n")) !== -1) {
                const rawLine = buf.slice(0, idx);
                buf = buf.slice(idx + 1);
                if (Buffer.byteLength(rawLine, "utf8") > MAX_WATCH_CLIENT_LINE_BYTES) {
                  socket.destroy();
                  return;
                }
                const line = rawLine.trim();
                if (line) printWatchLine(line);
              }
              if (Buffer.byteLength(buf, "utf8") > MAX_WATCH_CLIENT_LINE_BYTES) {
                socket.destroy();
              }
            });
            socket.once("close", () => resolve());
            socket.once("error", () => resolve());
          }),
      ),
    );
  } finally {
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
      process.stdin.setRawMode(false);
      process.stdin.pause();
    }
  }
}

export async function runCli(argv: string[]): Promise<number> {
  try {
    const { flags, positional } = parseFlags(argv);
    const command = positional[0];

    if (flags.version) {
      process.stdout.write(`${PACKAGE_VERSION}\n`);
      return 0;
    }

    if (flags.help || !command || command === "help") {
      process.stdout.write(HELP_TEXT);
      return 0;
    }

    switch (command) {
      case "mcp": {
        const relayUrl = typeof flags.relay === "string" ? flags.relay : undefined;
        const defaultMode =
          typeof flags.mode === "string" ? resolveChannelMode(flags.mode) : undefined;
        const defaultGuard = resolveGuardFloor(
          typeof flags.guard === "string" ? flags.guard : undefined,
        );
        // File-transfer roots are launch-time only; an unsafe root fails startup here.
        await runMcpServer({
          ...(relayUrl ? { relayUrl } : {}),
          ...(defaultMode ? { defaultMode } : {}),
          defaultGuard,
          ...(typeof flags["export-dir"] === "string" ? { exportDir: flags["export-dir"] } : {}),
          ...(typeof flags["import-dir"] === "string" ? { importDir: flags["import-dir"] } : {}),
        });
        return 0;
      }
      case "open": {
        return await handleOpen(flags);
      }
      case "join": {
        return await handleJoin(positional.slice(1), flags);
      }
      case "guest": {
        return await runGuest({ positional: positional.slice(1), flags });
      }
      case "watch": {
        await handleWatch(flags);
        return 0;
      }
      case "install": {
        const res = runInstall({
          printOnly: flags.print === true,
          noFiles: flags["no-files"] === true,
          ...(typeof flags.relay === "string" ? { relayUrl: flags.relay } : {}),
          ...(typeof flags.target === "string" ? { target: flags.target } : {}),
        });
        process.stdout.write(`${res.output}\n`);
        return 0;
      }
      default: {
        // A pasted invite link is a secret: never echo it back.
        const shown = /[#:/]/.test(command) ? "" : `: ${sanitizeTerminalText(command)}`;
        process.stderr.write(`Unknown command${shown}\n\n${HELP_TEXT}`);
        return 1;
      }
    }
  } catch (err) {
    process.stderr.write(`Error: ${sanitizeTerminalText((err as Error).message)}\n`);
    return 1;
  }
}
