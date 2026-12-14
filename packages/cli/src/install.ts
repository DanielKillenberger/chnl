import { normalizeRelayOrigin } from "@agentchannel/protocol";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getHomeDir, PACKAGE_VERSION } from "./config.js";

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

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function getCurrentUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function getIsolatedNpxPrefixDir(home = getHomeDir()): string {
  return join(home, ".agentchannel", "npx");
}

function buildIsolatedNpxInvocation(home = getHomeDir()): { command: string; args: string[] } {
  const prefixDir = getIsolatedNpxPrefixDir(home);
  return {
    command: "npx",
    args: [
      `--prefix=${prefixDir}`,
      "-y",
      `--package=chnl-dev@${PACKAGE_VERSION}`,
      "--",
      "chnl-dev",
      "mcp",
    ],
  };
}

function ensureSafePrivateDir(dir: string): void {
  let exists = false;
  try {
    lstatSync(dir);
    exists = true;
  } catch (err) {
    if (!isEnoent(err)) {
      throw err;
    }
  }
  if (!exists) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Unsafe directory (expected real directory, not symlink): ${dir}`);
  }
  const uid = getCurrentUid();
  if (uid !== null) {
    if (st.uid !== uid) {
      throw new Error(`Unsafe directory (not owned by current user): ${dir}`);
    }
    if ((st.mode & 0o077) !== 0) {
      chmodSync(dir, 0o700);
      const rechecked = lstatSync(dir);
      if (rechecked.isSymbolicLink() || !rechecked.isDirectory() || rechecked.uid !== uid || (rechecked.mode & 0o077) !== 0) {
        throw new Error(`Unsafe directory permissions on ${dir}`);
      }
    }
  }
}

function findGlobalBinOnPath(
  candidateBin: string,
  normalizedDir: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const pathVar = env.PATH ?? env.Path;
  if (!pathVar) return null;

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
      const binPath = resolve(dir, binName);
      if (!isExecutable(binPath)) continue;
      // Ignore temporary project-local node_modules/.bin entries prepended by npm/pnpm scripts
      if (normBinDir.endsWith("/node_modules/.bin")) {
        return null;
      }
      // First executable found on PATH wins; if it shadows our binary, do not register it
      try {
        if (realpathSync(binPath) === realCandidate) {
          return binPath;
        }
      } catch {
        return null;
      }
      if (process.platform !== "win32") {
        return null;
      }
      const normParent = resolve(dir, "..").replace(/\\/g, "/");
      const pkgSuffix = "/node_modules/chnl-dev";
      const matchesPrefix = [
        `${normBinDir}${pkgSuffix}`,
        `${normParent}/lib${pkgSuffix}`,
        `${normParent}${pkgSuffix}`,
      ].some((prefix) => normalizedDir === prefix || normalizedDir.startsWith(`${prefix}/`));
      return matchesPrefix ? binPath : null;
    }
  }
  return null;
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
  const home = options.homeDir ?? getHomeDir();

  if (
    env.npm_command === "exec" ||
    env.npm_lifecycle_event === "npx" ||
    EPHEMERAL_EXEC_PATH_RE.test(normalizedDir)
  ) {
    return buildIsolatedNpxInvocation(home);
  }

  const candidateBin = resolve(rawDir, "bin.js");
  if (GLOBAL_PKG_PATH_RE.test(normalizedDir)) {
    const globalBin = findGlobalBinOnPath(candidateBin, normalizedDir, env);
    if (globalBin) {
      return { command: globalBin, args: ["mcp"] };
    }
  }

  if (runtime?.hasLocalBin ?? existsSync(candidateBin)) {
    return { command: process.execPath, args: [candidateBin, "mcp"] };
  }

  return buildIsolatedNpxInvocation(home);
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

function assertSafeConfigTarget(filePath: string): { exists: boolean } {
  const dir = dirname(filePath);
  const uid = getCurrentUid();

  try {
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Refusing to write config inside unsafe directory: ${dir}`);
    }
    if (uid !== null && dirStat.uid !== uid) {
      throw new Error(`Refusing to write config inside directory not owned by current user: ${dir}`);
    }
  } catch (err) {
    if (isEnoent(err)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } else {
      throw err;
    }
  }

  try {
    const fileStat = lstatSync(filePath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new Error(`Refusing to modify non-regular or symlink config file: ${filePath}`);
    }
    if (uid !== null && fileStat.uid !== uid) {
      throw new Error(`Refusing to modify config file not owned by current user: ${filePath}`);
    }
    return { exists: true };
  } catch (err) {
    if (isEnoent(err)) {
      return { exists: false };
    }
    throw err;
  }
}

function atomicWrite(filePath: string, content: string): void {
  assertSafeConfigTarget(filePath);
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore on platforms without POSIX chmod
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure
    }
    throw err;
  }
}

function upsertJsonConfig(
  filePath: string,
  invocation: { command: string; args: string[] },
  relayUrl?: string,
): void {
  const { exists } = assertSafeConfigTarget(filePath);
  let root: Record<string, unknown> = {};
  if (exists) {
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

interface TomlScanState {
  multiline: '"""' | "'''" | null;
  bracketDepth: number;
  braceDepth: number;
}

function stripTomlCommentAndUpdateState(line: string, state: TomlScanState): string {
  let out = "";
  let inBasic = false;
  let inLiteral = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (state.multiline === '"""') {
      if (ch === "\\" && i + 1 < line.length) {
        out += ch + line[i + 1]!;
        i++;
        continue;
      }
      if (line.startsWith('"""', i)) {
        out += '"""';
        i += 2;
        state.multiline = null;
        continue;
      }
      out += ch;
      continue;
    }
    if (state.multiline === "'''") {
      if (line.startsWith("'''", i)) {
        out += "'''";
        i += 2;
        state.multiline = null;
        continue;
      }
      out += ch;
      continue;
    }
    if (inBasic) {
      if (ch === "\\" && i + 1 < line.length) {
        out += ch + line[i + 1]!;
        i++;
        continue;
      }
      if (ch === '"') {
        inBasic = false;
      }
      out += ch;
      continue;
    }
    if (inLiteral) {
      if (ch === "'") {
        inLiteral = false;
      }
      out += ch;
      continue;
    }

    if (ch === "#") {
      break;
    }
    if (line.startsWith('"""', i)) {
      state.multiline = '"""';
      out += '"""';
      i += 2;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state.multiline = "'''";
      out += "'''";
      i += 2;
      continue;
    }
    if (ch === '"') {
      inBasic = true;
      out += ch;
      continue;
    }
    if (ch === "'") {
      inLiteral = true;
      out += ch;
      continue;
    }
    if (ch === "[") state.bracketDepth++;
    else if (ch === "]") state.bracketDepth--;
    else if (ch === "{") state.braceDepth++;
    else if (ch === "}") state.braceDepth--;
    out += ch;
  }

  if (inBasic || inLiteral) {
    throw new Error("Malformed TOML: unclosed string literal");
  }
  return out.trim();
}

function parseTableHeader(trimmed: string): { isArrayTable: boolean; name: string } | null {
  if (trimmed.startsWith("[[") && trimmed.endsWith("]]")) {
    const inner = trimmed.slice(2, -2).trim();
    if (!inner) throw new Error("Malformed TOML: empty array-of-tables header");
    return { isArrayTable: true, name: inner };
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) throw new Error("Malformed TOML: empty table header");
    return { isArrayTable: false, name: inner };
  }
  return null;
}

function isAgentchannelTableName(name: string): boolean {
  const normalized = name.replace(/\s*\.\s*/g, ".");
  return (
    normalized === "mcp_servers.agentchannel" ||
    normalized.startsWith("mcp_servers.agentchannel.")
  );
}

export function validateCodexToml(
  toml: string,
  expectedInvocation: { command: string; args: string[] },
  expectedRelayUrl?: string,
): void {
  const lines = toml.split(/\r?\n/);
  const state: TomlScanState = { multiline: null, bracketDepth: 0, braceDepth: 0 };
  const seenTables = new Set<string>();
  let currentTable = "";
  let tableInstanceSeq = 0;
  let currentTableScope = "0:";
  const seenKeysByTable = new Map<string, Set<string>>();
  const agentchannelEntries = new Map<string, string>();
  let agentchannelCount = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const wasInMultiline = state.multiline !== null;
    const wasInContainer = state.bracketDepth > 0 || state.braceDepth > 0;
    const cleaned = stripTomlCommentAndUpdateState(lines[idx]!, state);

    if (state.bracketDepth < 0 || state.braceDepth < 0) {
      throw new Error(`Malformed TOML at line ${idx + 1}: unbalanced brackets or braces`);
    }
    if (wasInMultiline || wasInContainer || !cleaned) {
      continue;
    }

    if (cleaned.startsWith("[")) {
      if (state.bracketDepth !== 0 || state.braceDepth !== 0 || state.multiline !== null) {
        throw new Error(`Malformed TOML table header at line ${idx + 1}`);
      }
      const header = parseTableHeader(cleaned);
      if (!header) {
        throw new Error(`Malformed TOML table header at line ${idx + 1}`);
      }
      const normName = header.name.replace(/\s*\.\s*/g, ".");
      if (!header.isArrayTable) {
        if (seenTables.has(normName)) {
          throw new Error(`Malformed TOML: duplicate table [${normName}] at line ${idx + 1}`);
        }
        seenTables.add(normName);
      }
      currentTable = normName;
      tableInstanceSeq++;
      currentTableScope = `${tableInstanceSeq}:${normName}`;
      if (normName === "mcp_servers.agentchannel") {
        agentchannelCount++;
      }
      continue;
    }

    const eqIdx = cleaned.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error(`Malformed TOML statement at line ${idx + 1}`);
    }
    const key = cleaned.slice(0, eqIdx).trim();
    const val = cleaned.slice(eqIdx + 1).trim();
    if (!key || !val) {
      throw new Error(`Malformed TOML key/value at line ${idx + 1}`);
    }
    let tableKeys = seenKeysByTable.get(currentTableScope);
    if (!tableKeys) {
      tableKeys = new Set<string>();
      seenKeysByTable.set(currentTableScope, tableKeys);
    }
    if (tableKeys.has(key)) {
      throw new Error(`Malformed TOML: duplicate key "${key}" in [${currentTable || "root"}]`);
    }
    tableKeys.add(key);

    if (currentTable === "mcp_servers.agentchannel") {
      agentchannelEntries.set(key, val);
    }
  }

  if (state.multiline !== null || state.bracketDepth !== 0 || state.braceDepth !== 0) {
    throw new Error("Malformed TOML: unclosed multiline string, array, or inline table");
  }
  if (agentchannelCount !== 1) {
    throw new Error("TOML validation failed: expected exactly one [mcp_servers.agentchannel] section");
  }
  if (agentchannelEntries.get("command") !== JSON.stringify(expectedInvocation.command)) {
    throw new Error("TOML validation failed: command mismatch in [mcp_servers.agentchannel]");
  }
  const expectedArgs = `[${expectedInvocation.args.map((a) => JSON.stringify(a)).join(", ")}]`;
  if (agentchannelEntries.get("args") !== expectedArgs) {
    throw new Error("TOML validation failed: args mismatch in [mcp_servers.agentchannel]");
  }
  if (expectedRelayUrl) {
    const expectedEnv = `{ AGENTCHANNEL_RELAY_URL = ${JSON.stringify(expectedRelayUrl)} }`;
    if (agentchannelEntries.get("env") !== expectedEnv) {
      throw new Error("TOML validation failed: env mismatch in [mcp_servers.agentchannel]");
    }
  }
}

function upsertCodexToml(
  filePath: string,
  invocation: { command: string; args: string[] },
  relayUrl?: string,
): void {
  const { exists } = assertSafeConfigTarget(filePath);
  const existing = exists ? readFileSync(filePath, "utf8") : "";
  const block = buildCodexTomlBlock(invocation, relayUrl);
  const lines = existing.split(/\r?\n/);

  // Scan top-level section boundaries while respecting multiline strings and arrays.
  const state: TomlScanState = { multiline: null, bracketDepth: 0, braceDepth: 0 };
  const keptLines: string[] = [];
  let skipping = false;
  let insertIndex = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const wasInMultiline = state.multiline !== null;
    const wasInContainer = state.bracketDepth > 0 || state.braceDepth > 0;
    const cleaned = stripTomlCommentAndUpdateState(line, state);

    if (!wasInMultiline && !wasInContainer && cleaned.startsWith("[")) {
      const header = parseTableHeader(cleaned);
      if (header) {
        if (!header.isArrayTable && isAgentchannelTableName(header.name)) {
          if (insertIndex === -1) {
            insertIndex = keptLines.length;
          }
          skipping = true;
          continue;
        }
        skipping = false;
      }
    }

    if (!skipping) {
      keptLines.push(line);
    }
  }

  let next: string;
  if (insertIndex !== -1) {
    const before = keptLines.slice(0, insertIndex).join("\n").trimEnd();
    const after = keptLines.slice(insertIndex).join("\n").trimStart();
    const parts = [before, block, after].filter((p) => p.length > 0);
    next = `${parts.join("\n\n")}\n`;
  } else {
    const trimmed = existing.trimEnd();
    next = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  }

  validateCodexToml(next, invocation, relayUrl);
  atomicWrite(filePath, next);
}

export function runInstall(options: InstallOptions = {}): InstallResult {
  const normalizedRelayUrl = options.relayUrl ? normalizeRelayOrigin(options.relayUrl) : undefined;
  const targets = detectHarnesses(options.homeDir);
  const invocation = resolveMcpInvocation(options);

  if (options.printOnly) {
    const jsonSnippet = JSON.stringify(
      { mcpServers: { agentchannel: buildJsonMcpEntry(invocation, normalizedRelayUrl) } },
      null,
      2,
    );
    const tomlSnippet = buildCodexTomlBlock(invocation, normalizedRelayUrl);
    const lines = [
      "Add agentchannel to your MCP client config:",
      "",
      "JSON (Claude Code, Cursor, Antigravity, OpenClaw):",
      jsonSnippet,
      "",
      "TOML (Codex ~/.codex/config.toml):",
      tomlSnippet,
    ];
    if (invocation.command === "npx") {
      const prefixDir = getIsolatedNpxPrefixDir(options.homeDir);
      lines.push(
        "",
        `Note: ensure the isolated npx prefix directory exists before starting MCP (mkdir -p ${JSON.stringify(prefixDir)}), or install globally with: npm install -g chnl-dev && chnl install`,
      );
    }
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
    const fallback = runInstall({ ...options, relayUrl: normalizedRelayUrl, printOnly: true });
    return {
      targets,
      updated: [],
      output: `No supported agent harnesses detected automatically.\n\n${fallback.output}`,
    };
  }

  if (invocation.command === "npx") {
    ensureSafePrivateDir(getIsolatedNpxPrefixDir(options.homeDir));
  }

  const updated: string[] = [];
  const lines = ["Installed agentchannel MCP server:"];

  for (const target of selected) {
    if (target.format === "json") {
      upsertJsonConfig(target.configPath, invocation, normalizedRelayUrl);
    } else {
      upsertCodexToml(target.configPath, invocation, normalizedRelayUrl);
    }
    updated.push(target.id);
    lines.push(`  ✓ ${target.label} (${target.configPath})`);
  }

  lines.push("", "Restart your agent harness to load the new channel_* MCP tools.");
  return { targets, updated, output: lines.join("\n") };
}
