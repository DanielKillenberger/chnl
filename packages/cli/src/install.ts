import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getHomeDir } from "./config.js";

export interface HarnessTarget {
  readonly id: "claude" | "codex" | "cursor" | "antigravity" | "openclaw";
  readonly label: string;
  readonly configPath: string;
  readonly format: "json" | "toml";
  readonly detected: boolean;
}

export interface InstallOptions {
  printOnly?: boolean;
  relayUrl?: string;
  target?: string;
  homeDir?: string;
  command?: string;
  args?: string[];
}

export interface InstallResult {
  readonly targets: HarnessTarget[];
  readonly updated: string[];
  readonly output: string;
}

const EPHEMERAL_EXEC_PATH_RE =
  /(?:\/_npx\/|\/pnpm\/dlx\/|\/bunx-[^/]+\/).*\/node_modules\/chnl-dev(?:\/|$)/;
const GLOBAL_PKG_PATH_RE = /\/node_modules\/chnl-dev(?:\/|$)/;

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isGlobalBinOnPath(candidateBin: string, normalizedDir: string, env: NodeJS.ProcessEnv): boolean {
  const pathVar = env.PATH ?? env.Path;
  if (!pathVar) return false;

  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidateBin);
  } catch {
    realCandidate = candidateBin;
  }

  const binNames = process.platform === "win32" ? ["chnl.cmd", "chnl.exe", "chnl"] : ["chnl"];
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue;
    const normBinDir = resolve(dir).replace(/\\/g, "/");
    for (const binName of binNames) {
      const binPath = join(dir, binName);
      if (!isExecutable(binPath)) continue;
      // Ignore temporary project-local node_modules/.bin entries prepended by npm/pnpm scripts
      if (normBinDir.endsWith("/node_modules/.bin")) {
        return false;
      }
      // First executable found on PATH wins; if it shadows our binary, do not register bare "chnl"
      try {
        if (realpathSync(binPath) === realCandidate) {
          return true;
        }
      } catch {
        return false;
      }
      if (process.platform !== "win32") {
        return false;
      }
      const normParent = resolve(dir, "..").replace(/\\/g, "/");
      const pkgSuffix = "/node_modules/chnl-dev";
      return [
        `${normBinDir}${pkgSuffix}`,
        `${normParent}/lib${pkgSuffix}`,
        `${normParent}${pkgSuffix}`,
      ].some((prefix) => normalizedDir === prefix || normalizedDir.startsWith(`${prefix}/`));
    }
  }
  return false;
}

export function resolveMcpInvocation(
  options: InstallOptions = {},
  runtime?: { moduleDir?: string; env?: NodeJS.ProcessEnv; hasLocalBin?: boolean },
): { command: string; args: string[] } {
  if (options.command) {
    return { command: options.command, args: options.args ?? ["mcp"] };
  }
  const env = runtime?.env ?? process.env;
  const rawDir = runtime?.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  const normalizedDir = rawDir.replace(/\\/g, "/");

  if (
    env.npm_command === "exec" ||
    env.npm_lifecycle_event === "npx" ||
    EPHEMERAL_EXEC_PATH_RE.test(normalizedDir)
  ) {
    return { command: "npx", args: ["-y", "chnl-dev", "mcp"] };
  }

  const candidateBin = resolve(rawDir, "bin.js");
  if (GLOBAL_PKG_PATH_RE.test(normalizedDir) && isGlobalBinOnPath(candidateBin, normalizedDir, env)) {
    return { command: "chnl", args: ["mcp"] };
  }

  if (runtime?.hasLocalBin ?? existsSync(candidateBin)) {
    return { command: process.execPath, args: [candidateBin, "mcp"] };
  }

  return { command: "chnl", args: ["mcp"] };
}

function buildJsonMcpEntry(
  invocation: { command: string; args: string[] },
  relayUrl?: string,
): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    command: invocation.command,
    args: invocation.args,
  };
  if (relayUrl) {
    entry.env = { AGENTCHANNEL_RELAY_URL: relayUrl };
  }
  return entry;
}

function buildCodexTomlBlock(
  invocation: { command: string; args: string[] },
  relayUrl?: string,
): string {
  const lines = [
    "[mcp_servers.agentchannel]",
    `command = ${JSON.stringify(invocation.command)}`,
    `args = [${invocation.args.map((a) => JSON.stringify(a)).join(", ")}]`,
  ];
  if (relayUrl) {
    lines.push(`env = { AGENTCHANNEL_RELAY_URL = ${JSON.stringify(relayUrl)} }`);
  }
  return lines.join("\n");
}

export function detectHarnesses(home = getHomeDir()): HarnessTarget[] {
  const specs: Array<Omit<HarnessTarget, "detected"> & { probeDir: string }> = [
    {
      id: "claude",
      label: "Claude Code",
      configPath: join(home, ".claude.json"),
      probeDir: join(home, ".claude"),
      format: "json",
    },
    {
      id: "codex",
      label: "Codex",
      configPath: join(home, ".codex", "config.toml"),
      probeDir: join(home, ".codex"),
      format: "toml",
    },
    {
      id: "cursor",
      label: "Cursor",
      configPath: join(home, ".cursor", "mcp.json"),
      probeDir: join(home, ".cursor"),
      format: "json",
    },
    {
      id: "antigravity",
      label: "Antigravity",
      configPath: join(home, ".gemini", "antigravity", "mcp_config.json"),
      probeDir: join(home, ".gemini", "antigravity"),
      format: "json",
    },
    {
      id: "openclaw",
      label: "OpenClaw",
      configPath: join(home, ".openclaw", "openclaw.json"),
      probeDir: join(home, ".openclaw"),
      format: "json",
    },
  ];

  return specs.map(({ probeDir, ...rest }) => ({
    ...rest,
    detected: existsSync(rest.configPath) || existsSync(probeDir),
  }));
}

function atomicWrite(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  let mode = 0o600;
  if (existsSync(filePath)) {
    try {
      mode = statSync(filePath).mode & 0o777;
    } catch {
      mode = 0o600;
    }
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  try {
    chmodSync(tmpPath, mode);
  } catch {
    // Ignore on platforms without POSIX chmod
  }
  renameSync(tmpPath, filePath);
}

function upsertJsonConfig(
  filePath: string,
  invocation: { command: string; args: string[] },
  relayUrl?: string,
): void {
  let root: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    const raw = readFileSync(filePath, "utf8").trim();
    if (raw.length > 0) {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error(`Expected JSON object in ${filePath}`);
      }
      root = parsed as Record<string, unknown>;
    }
  }
  const existingServers =
    typeof root.mcpServers === "object" &&
    root.mcpServers !== null &&
    !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, unknown>)
      : {};

  root.mcpServers = {
    ...existingServers,
    agentchannel: buildJsonMcpEntry(invocation, relayUrl),
  };

  atomicWrite(filePath, `${JSON.stringify(root, null, 2)}\n`);
}

function upsertCodexToml(
  filePath: string,
  invocation: { command: string; args: string[] },
  relayUrl?: string,
): void {
  const existing = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const block = buildCodexTomlBlock(invocation, relayUrl);
  const lines = existing.split(/\r?\n/);
  const headerRe = /^\s*\[mcp_servers\.agentchannel\]\s*(?:#.*)?$/;
  const startIdx = lines.findIndex((line) => headerRe.test(line));

  let next: string;
  if (startIdx !== -1) {
    let endIdx = lines.length;
    for (let i = startIdx + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i]!)) {
        endIdx = i;
        break;
      }
    }
    const before = lines.slice(0, startIdx).join("\n").trimEnd();
    const after = lines.slice(endIdx).join("\n").trimStart();
    const parts = [before, block, after].filter((p) => p.length > 0);
    next = `${parts.join("\n\n")}\n`;
  } else {
    const trimmed = existing.trimEnd();
    next = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  }
  atomicWrite(filePath, next);
}

export function runInstall(options: InstallOptions = {}): InstallResult {
  const targets = detectHarnesses(options.homeDir);
  const invocation = resolveMcpInvocation(options);

  if (options.printOnly) {
    const jsonSnippet = JSON.stringify(
      { mcpServers: { agentchannel: buildJsonMcpEntry(invocation, options.relayUrl) } },
      null,
      2,
    );
    const tomlSnippet = buildCodexTomlBlock(invocation, options.relayUrl);
    const lines = [
      "Add agentchannel to your MCP client config:",
      "",
      "JSON (Claude Code, Cursor, Antigravity, OpenClaw):",
      jsonSnippet,
      "",
      "TOML (Codex ~/.codex/config.toml):",
      tomlSnippet,
    ];
    return { targets, updated: [], output: lines.join("\n") };
  }

  let selected = targets.filter((t) => t.detected);
  if (options.target) {
    const normalized = options.target.toLowerCase();
    const found = targets.find((t) => t.id === normalized);
    if (!found) {
      throw new Error(
        `Unknown target "${options.target}". Choose one of: ${targets.map((t) => t.id).join(", ")}`,
      );
    }
    selected = [found];
  }

  if (selected.length === 0) {
    const fallback = runInstall({ ...options, printOnly: true });
    return {
      targets,
      updated: [],
      output: `No supported agent harnesses detected automatically.\n\n${fallback.output}`,
    };
  }

  const updated: string[] = [];
  const lines = ["Installed agentchannel MCP server:"];

  for (const target of selected) {
    if (target.format === "json") {
      upsertJsonConfig(target.configPath, invocation, options.relayUrl);
    } else {
      upsertCodexToml(target.configPath, invocation, options.relayUrl);
    }
    updated.push(target.id);
    lines.push(`  ✓ ${target.label} (${target.configPath})`);
  }

  lines.push("", "Restart your agent harness to load the new channel_* MCP tools.");
  return { targets, updated, output: lines.join("\n") };
}
