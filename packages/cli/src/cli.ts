import { existsSync, lstatSync, readdirSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ChannelPeer, type ReceivedMessage } from "./client.js";
import { copyToClipboard } from "./clipboard.js";
import {
  formatTtlRemaining,
  getWatchSocketDir,
  PACKAGE_VERSION,
  parseDurationMinutes,
  resolveRelayUrl,
} from "./config.js";
import { runInstall } from "./install.js";
import { runMcpServer } from "./mcp-server.js";
import type { WatchEvent, WatchSnapshotChannel } from "./watch-bus.js";

const HELP_TEXT = `chnl (chnl-dev) v${PACKAGE_VERSION} — Ephemeral, post-quantum E2EE 1:1 pipe for AI agents
(CLI alias: agentchannel)

Usage:
  chnl mcp [--relay <url>]
      Start stdio MCP server (channel_open, channel_join, channel_send, channel_recv, channel_close)

  chnl open [--purpose "<topic>"] [--send "<msg>"] [--ttl 30m] [--relay <url>] [--no-copy]
      Open a channel interactively, auto-copy the slick invite link, stream live chat (Ctrl-C closes)

  chnl join <url> [--send "<msg>"] [--recv] [--timeout 60]
      Join an invite link interactively, or send/receive once from a script or agent without MCP

  chnl watch [--socket <path>]
      Tail live messages from your local MCP server (press q or Ctrl-C to close active channels)

  chnl install [--print] [--target claude|codex|cursor|antigravity|openclaw] [--relay <url>]
      Register agentchannel in installed agent harnesses (or --print config snippets)
`;

const VALUE_FLAGS = new Set([
  "relay",
  "purpose",
  "send",
  "ttl",
  "timeout",
  "socket",
  "target",
]);

const KNOWN_FLAGS = new Set([
  ...VALUE_FLAGS,
  "print",
  "no-copy",
  "recv",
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

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];
        if (VALUE_FLAGS.has(key)) {
          if (next === undefined || isRecognizedOptionToken(next)) {
            throw new Error(
              `Missing value for --${key} (use --${key}=<value> if the value matches a CLI option)`,
            );
          }
          flags[key] = next;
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
  return `PQ E2EE • ${fp} • TTL ${ttl}`;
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
    process.stderr.write("\nChannel closed. Keys shredded from RAM.\n");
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

  peer.on("message", (msg: ReceivedMessage) => {
    process.stdout.write(`peer> ${msg.text}\n`);
  });

  // Drain any messages that arrived in the same read as handshake completion before the listener attached.
  for (const msg of peer.drainUnread()) {
    process.stdout.write(`peer> ${msg.text}\n`);
  }

  const closedDone = new Promise<void>((resolve) => {
    peer.once("closed", ({ reason }: { reason?: string }) => {
      if (!closing) {
        process.stderr.write(`\nChannel ended (${reason ?? "closed"}). Keys shredded.\n`);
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
    void peer.send(trimmed).then(
      (res) => {
        if (res.status === "queued_until_peer_joins") {
          process.stderr.write(`  (queued #${res.queued_count} — will encrypt & send when peer joins)\n`);
        } else if (!res.delivered) {
          process.stderr.write("  (sent — no ack yet)\n");
        }
      },
      (err: Error) => {
        process.stderr.write(`  ! ${err.message}\n`);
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

async function handleOpen(flags: Record<string, string | boolean>): Promise<void> {
  const relayUrl = resolveRelayUrl(typeof flags.relay === "string" ? flags.relay : undefined);
  const purpose = typeof flags.purpose === "string" ? flags.purpose : undefined;
  const initialMessage = typeof flags.send === "string" ? flags.send : undefined;
  const ttlMinutes = typeof flags.ttl === "string" ? parseDurationMinutes(flags.ttl) : 30;
  const noCopy = flags["no-copy"] === true;

  const peer = await ChannelPeer.open({
    relayUrl,
    ...(purpose ? { purpose } : {}),
    ...(initialMessage !== undefined ? { initialMessage } : {}),
    ttlMinutes,
  });

  const copied = noCopy ? false : await copyToClipboard(peer.url);

  process.stderr.write(`\nagentchannel open • ${peer.channelId}\n`);
  if (peer.purpose) {
    process.stderr.write(`Purpose: ${peer.purpose}\n`);
  }
  if (initialMessage !== undefined) {
    process.stderr.write("Queued initial message (will send encrypted as soon as peer joins)\n");
  }
  process.stdout.write(`${peer.url}\n`);
  process.stderr.write(
    `${copied ? "✓ Link copied to clipboard" : "Share the link above"} • TTL ${formatTtlRemaining(peer.expiresAt)}\n`,
  );
  process.stderr.write("Waiting for peer to join… (Ctrl-C to cancel & shred keys)\n");

  await runInteractiveSession(peer);
}

async function handleJoin(
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const url = positional[0];
  if (!url) {
    throw new Error("Missing invite URL. Usage: chnl join <url>");
  }

  const sendMsg = typeof flags.send === "string" ? flags.send : undefined;
  const recvOnce = flags.recv === true;
  const timeoutSec =
    typeof flags.timeout === "string" ? Number.parseFloat(flags.timeout) : 60;
  if (!Number.isFinite(timeoutSec) || timeoutSec < 0) {
    throw new Error("Invalid --timeout value");
  }

  if (sendMsg === undefined && !recvOnce && !process.stdin.isTTY) {
    throw new Error(
      'Interactive join requires a TTY. For scripts or agents without MCP, pass --send "<message>" and/or --recv.',
    );
  }

  const peer = await ChannelPeer.join({ url });
  process.stderr.write(`✓ Connected — ${statusLine(peer)}\n`);
  if (peer.purpose) {
    process.stderr.write(`Purpose: ${peer.purpose}\n`);
  }

  // Non-interactive script/agent mode (--send and/or --recv)
  if (sendMsg !== undefined || recvOnce) {
    try {
      if (sendMsg !== undefined) {
        const res = await peer.send(sendMsg);
        if (!recvOnce) {
          process.stdout.write(`${JSON.stringify(res)}\n`);
        }
      }
      if (recvOnce) {
        const res = await peer.recv(timeoutSec);
        process.stdout.write(`${JSON.stringify(res)}\n`);
      }
    } finally {
      await peer.close("cli_done");
    }
    return;
  }

  if (process.stdin.isTTY) {
    process.stderr.write("Type a message and press Enter (Ctrl-C to close):\n");
  }
  await runInteractiveSession(peer);
}

const MCP_SOCK_RE = /^mcp-\d+\.sock$/;

function discoverWatchSockets(explicit?: string): string[] {
  const override = explicit ?? process.env.AGENTCHANNEL_WATCH_SOCK;
  if (override) {
    return [override];
  }
  const dir = getWatchSocketDir();
  if (!existsSync(dir)) {
    return [];
  }
  const results: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!MCP_SOCK_RE.test(name)) continue;
    const full = join(dir, name);
    try {
      if (lstatSync(full).isSocket()) {
        results.push(full);
      }
    } catch {
      // Ignore vanished entries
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

function printWatchLine(line: string): void {
  try {
    const msg = JSON.parse(line) as
      | { type: "snapshot"; channels: WatchSnapshotChannel[] }
      | WatchEvent;
    if (msg.type === "snapshot") {
      for (const ch of msg.channels) {
        const fp = ch.fingerprint ?? ch.status;
        process.stdout.write(
          `[active] ${ch.channel_id} • PQ E2EE • ${fp} • TTL ${formatTtlRemaining(ch.expires_at)}\n`,
        );
      }
    } else if (msg.type === "channel_open") {
      process.stdout.write(
        `[open] ${msg.channel_id} ${msg.public_url}${msg.purpose ? ` (${msg.purpose})` : ""}\n`,
      );
    } else if (msg.type === "channel_connected") {
      process.stdout.write(
        `[connected] ${msg.channel_id} • PQ E2EE • ${msg.fingerprint ?? "ready"} • TTL ${formatTtlRemaining(msg.expires_at)}\n`,
      );
    } else if (msg.type === "message_in") {
      process.stdout.write(`[${msg.channel_id}] peer> ${msg.text}\n`);
    } else if (msg.type === "message_out") {
      process.stdout.write(`[${msg.channel_id}] local> ${msg.text}\n`);
    } else if (msg.type === "channel_closed") {
      process.stdout.write(`[closed] ${msg.channel_id} (${msg.reason ?? "closed"})\n`);
    }
  } catch {
    // Ignore unparseable line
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
                const line = buf.slice(0, idx).trim();
                buf = buf.slice(idx + 1);
                if (line) printWatchLine(line);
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

  try {
    switch (command) {
      case "mcp": {
        const relayUrl = typeof flags.relay === "string" ? flags.relay : undefined;
        await runMcpServer({ ...(relayUrl ? { relayUrl } : {}) });
        return 0;
      }
      case "open": {
        await handleOpen(flags);
        return 0;
      }
      case "join": {
        await handleJoin(positional.slice(1), flags);
        return 0;
      }
      case "watch": {
        await handleWatch(flags);
        return 0;
      }
      case "install": {
        const res = runInstall({
          printOnly: flags.print === true,
          ...(typeof flags.relay === "string" ? { relayUrl: flags.relay } : {}),
          ...(typeof flags.target === "string" ? { target: flags.target } : {}),
        });
        process.stdout.write(`${res.output}\n`);
        return 0;
      }
      default: {
        process.stderr.write(`Unknown command: ${command}\n\n${HELP_TEXT}`);
        return 1;
      }
    }
  } catch (err) {
    process.stderr.write(`Error: ${(err as Error).message}\n`);
    return 1;
  }
}
