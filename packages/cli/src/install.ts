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
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { resolveArtifactDirs } from "./artifacts.js";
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
  /** Register a chat-only server: no file-transfer folders are created or configured. */
  noFiles?: boolean;
}

export interface InstallResult {
  readonly targets: HarnessTarget[];
  readonly updated: string[];
  readonly output: string;
}

const EPHEMERAL_EXEC_PATH_RE =
  /(?:\/_npx\/|\/pnpm\/dlx\/|\/bunx-[^/]+\/).*\/node_modules\/chnl-dev(?:\/|$)/;
const GLOBAL_PKG_PATH_RE = /\/node_modules\/chnl-dev(?:\/|$)/;

/** The key every harness config registers the MCP server under. */
const MCP_SERVER_KEY = "chnl-dev";
/** The key chnl-dev 1.1.0 and earlier wrote; install moves it to {@link MCP_SERVER_KEY}. */
const LEGACY_MCP_SERVER_KEY = "agentchannel";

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
  return join(home, ".chnl", "npx");
}

export function getIsolatedLauncherPath(home = getHomeDir()): string {
  return join(getIsolatedNpxPrefixDir(home), "mcp-launcher.mjs");
}

function buildIsolatedLauncherInvocation(home = getHomeDir()): { command: string; args: string[] } {
  return {
    command: process.execPath,
    args: [getIsolatedLauncherPath(home)],
  };
}

function buildIsolatedLauncherScript(prefixDir: string): string {
  return [
    "// Managed by chnl-dev install — isolated MCP launcher.",
    "// Launches a version-pinned chnl-dev via npx from a user-owned empty prefix directory",
    "// with sanitized PATH so untrusted repositories cannot shadow chnl-dev, node, npx, or clipboard tools.",
    'import { spawn } from "node:child_process";',
    'import { existsSync } from "node:fs";',
    'import { delimiter, dirname, isAbsolute, resolve } from "node:path";',
    "",
    `const prefixDir = ${JSON.stringify(prefixDir)};`,
    `const pkgSpec = ${JSON.stringify(`chnl-dev@${PACKAGE_VERSION}`)};`,
    "const nodeDir = dirname(process.execPath);",
    "const npxCliCandidates = [",
    '  resolve(nodeDir, "node_modules", "npm", "bin", "npx-cli.js"),',
    '  resolve(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js"),',
    "];",
    "const npxCliJs = npxCliCandidates.find((p) => existsSync(p));",
    'const npxPosixCandidate = resolve(nodeDir, "npx");',
    "",
    'const pathKey = Object.keys(process.env).find((k) => /^path$/i.test(k)) ?? "PATH";',
    'const cleanPathEntries = (process.env[pathKey] ?? "")',
    "  .split(delimiter)",
    "  .filter((entry) => {",
    "    if (!entry || !isAbsolute(entry)) return false;",
    '    const norm = resolve(entry).replace(/\\\\/g, "/");',
    '    return !norm.endsWith("/node_modules/.bin");',
    "  });",
    "const env = {",
    "  ...process.env,",
    "  [pathKey]: [nodeDir, ...cleanPathEntries].join(delimiter),",
    "};",
    "",
    'const subArgs = process.argv.length > 2 ? process.argv.slice(2) : ["mcp"];',
    'const npxArgs = [`--prefix=${prefixDir}`, "-y", `--package=${pkgSpec}`, "--", "chnl-dev", ...subArgs];',
    "let cmd;",
    "let args;",
    "if (npxCliJs) {",
    "  cmd = process.execPath;",
    "  args = [npxCliJs, ...npxArgs];",
    '} else if (process.platform !== "win32") {',
    '  cmd = existsSync(npxPosixCandidate) ? npxPosixCandidate : "npx";',
    "  args = npxArgs;",
    "} else {",
    '  process.stderr.write("Could not locate npm\'s npx-cli.js next to Node.js. Install globally instead: npm install -g chnl-dev && chnl install\\n");',
    "  process.exit(1);",
    "}",
    "",
    "const child = spawn(cmd, args, { cwd: prefixDir, env, stdio: \"inherit\" });",
    "",
    "const forward = (sig) => {",
    "  if (!child.killed) child.kill(sig);",
    "};",
    'process.on("SIGINT", () => forward("SIGINT"));',
    'process.on("SIGTERM", () => forward("SIGTERM"));',
    'child.on("error", (err) => {',
    '  process.stderr.write(`Failed to launch chnl-dev MCP server: ${err.message}\\n`);',
    "  process.exit(1);",
    "});",
    'child.on("exit", (code, signal) => {',
    "  if (signal) {",
    "    process.kill(process.pid, signal);",
    "    return;",
    "  }",
    "  process.exit(code ?? 1);",
    "});",
    "",
  ].join("\n");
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
    // Exactly 0700: no access for anyone else, and the owner can read, write, and list it
    // (an owner-only 0500 folder would install fine and then fail every save).
    if ((st.mode & 0o777) !== 0o700) {
      chmodSync(dir, 0o700);
      const rechecked = lstatSync(dir);
      if (
        rechecked.isSymbolicLink() ||
        !rechecked.isDirectory() ||
        rechecked.uid !== uid ||
        (rechecked.mode & 0o777) !== 0o700
      ) {
        throw new Error(`Unsafe directory permissions on ${dir}`);
      }
    }
  }
}

interface FileTransferDirs {
  readonly exportDir: string;
  readonly importDir: string;
}

/** The folders `chnl install` sets up for file transfer: `~/.chnl/outbox` and `~/.chnl/inbox`. */
export function getFileTransferDirs(home = getHomeDir()): FileTransferDirs {
  const base = join(home, ".chnl");
  return { exportDir: join(base, "outbox"), importDir: join(base, "inbox") };
}

/**
 * Create `~/.chnl`, its outbox, and its inbox as private (0700) real directories owned by the
 * user, refusing a symlink at any of the three, and return the resolved paths to register.
 */
function ensureFileTransferDirs(home = getHomeDir()): FileTransferDirs {
  const dirs = getFileTransferDirs(home);
  for (const dir of [join(home, ".chnl"), dirs.exportDir, dirs.importDir]) {
    ensureSafePrivateDir(dir);
  }
  // The same check the server runs at startup: a folder it would refuse is never registered.
  const checked = resolveArtifactDirs({
    exportDir: realpathSync(dirs.exportDir),
    importDir: realpathSync(dirs.importDir),
  });
  return { exportDir: checked.exportDir!, importDir: checked.importDir! };
}

function installIsolatedLauncher(home = getHomeDir()): void {
  const baseDir = join(home, ".chnl");
  const prefixDir = getIsolatedNpxPrefixDir(home);
  ensureSafePrivateDir(baseDir);
  ensureSafePrivateDir(prefixDir);
  const launcherPath = getIsolatedLauncherPath(home);
  atomicWrite(launcherPath, buildIsolatedLauncherScript(prefixDir));
}

/**
 * Remove the launcher chnl-dev 1.1.0 and earlier wrote at `~/.agentchannel/npx/mcp-launcher.mjs`,
 * then `~/.agentchannel/npx` and `~/.agentchannel` if they are left empty. Best effort: it never
 * fails the install, touches nothing behind a symlink or owned by someone else, and keeps the
 * launcher while any known harness config still runs it or cannot be parsed to tell.
 */
function removeLegacyLauncher(
  home: string,
  targets: readonly HarnessTarget[],
): { removed: true } | { removed: false; usedBy?: string } {
  const baseDir = join(home, ".agentchannel");
  const prefixDir = join(baseDir, "npx");
  const launcherPath = join(prefixDir, "mcp-launcher.mjs");
  const uid = getCurrentUid();
  const owned = (st: { uid: number }) => uid === null || st.uid === uid;
  try {
    for (const dir of [baseDir, prefixDir]) {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory() || !owned(st)) return { removed: false };
    }
    const st = lstatSync(launcherPath);
    if (!st.isFile() || !owned(st)) return { removed: false };
  } catch {
    return { removed: false };
  }
  for (const target of targets) {
    let raw: string;
    try {
      raw = readFileSync(target.configPath, "utf8");
    } catch (err) {
      if (isEnoent(err)) continue;
      return { removed: false, usedBy: target.configPath };
    }
    let parsed: unknown;
    try {
      parsed = raw.trim() === "" ? {} : target.format === "json" ? JSON.parse(raw) : parseToml(raw);
    } catch {
      // A config that cannot be read reliably might still run the old launcher.
      return { removed: false, usedBy: target.configPath };
    }
    if (mentionsString(parsed, launcherPath)) {
      return { removed: false, usedBy: target.configPath };
    }
  }
  try {
    unlinkSync(launcherPath);
  } catch {
    return { removed: false };
  }
  try {
    rmdirSync(prefixDir);
    rmdirSync(baseDir);
  } catch {
    // A folder that still holds other files stays.
  }
  return { removed: true };
}

function mentionsString(value: unknown, needle: string): boolean {
  if (typeof value === "string") return value.includes(needle);
  if (Array.isArray(value)) return value.some((v) => mentionsString(v, needle));
  if (typeof value === "object" && value !== null) {
    return Object.values(value).some((v) => mentionsString(v, needle));
  }
  return false;
}

function legacyLauncherLine(home: string, targets: readonly HarnessTarget[]): string | null {
  const result = removeLegacyLauncher(home, targets);
  if (result.removed) {
    return `Removed the old launcher under ${join(home, ".agentchannel")}. If you added chnl-dev to an MCP config by hand, paste the entry from \`chnl install --print\` again.`;
  }
  return result.usedBy
    ? `Kept the old launcher under ${join(home, ".agentchannel")}: ${result.usedBy} may still use it.`
    : null;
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
    return buildIsolatedLauncherInvocation(home);
  }

  const candidateBin = resolve(rawDir, "bin.js");
  if (GLOBAL_PKG_PATH_RE.test(normalizedDir)) {
    const globalBin = findGlobalBinOnPath(candidateBin, normalizedDir, env);
    if (globalBin) {
      // On POSIX, invoke via the exact absolute Node interpreter so #!/usr/bin/env node
      // cannot be hijacked by a project-local node binary on PATH.
      if (process.platform !== "win32") {
        return { command: process.execPath, args: [globalBin, "mcp"] };
      }
      return { command: globalBin, args: ["mcp"] };
    }
  }

  if (runtime?.hasLocalBin ?? existsSync(candidateBin)) {
    return { command: process.execPath, args: [candidateBin, "mcp"] };
  }

  return buildIsolatedLauncherInvocation(home);
}

/**
 * Returns the safest terminal watch command for the current installation:
 * `"chnl watch"` only when running from a real global `chnl-dev` install whose `chnl`
 * binary on `PATH` points to this installation (never shadowed by a local `node_modules/.bin`),
 * otherwise `"npx -y chnl-dev watch"`.
 */
export function resolveWatchCommand(runtime?: {
  moduleDir?: string;
  env?: NodeJS.ProcessEnv;
}): "chnl watch" | "npx -y chnl-dev watch" {
  const env = runtime?.env ?? process.env;
  const rawDir = runtime?.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  const normalizedDir = rawDir.replace(/\\/g, "/");

  if (
    env.npm_command === "exec" ||
    env.npm_lifecycle_event === "npx" ||
    EPHEMERAL_EXEC_PATH_RE.test(normalizedDir)
  ) {
    return "npx -y chnl-dev watch";
  }

  const candidateBin = resolve(rawDir, "bin.js");
  if (GLOBAL_PKG_PATH_RE.test(normalizedDir)) {
    const globalBin = findGlobalBinOnPath(candidateBin, normalizedDir, env);
    if (globalBin) {
      return "chnl watch";
    }
  }

  return "npx -y chnl-dev watch";
}

type RecognizedGuardMode = "standard" | "strict";

interface PreservedGuardConfig {
  readonly guardArg?: RecognizedGuardMode;
  readonly guardEnv?: RecognizedGuardMode;
  /** File-transfer roots the user configured by hand: `--export-dir` / `--import-dir` values. */
  readonly dirArgs?: Readonly<Record<string, string>>;
  /** `CHNL_EXPORT_DIR` / `CHNL_IMPORT_DIR` entries. */
  readonly dirEnv?: Readonly<Record<string, string>>;
}

const DIR_FLAGS = ["--export-dir", "--import-dir"] as const;
const DIR_ENV_KEYS = ["CHNL_EXPORT_DIR", "CHNL_IMPORT_DIR"] as const;

function parseRecognizedGuard(value: unknown): RecognizedGuardMode | undefined {
  if (typeof value !== "string") return undefined;
  const norm = value.trim().toLowerCase();
  if (norm === "standard" || norm === "strict") {
    return norm;
  }
  return undefined;
}

function pickStrongerGuard(
  a?: RecognizedGuardMode,
  b?: RecognizedGuardMode,
): RecognizedGuardMode | undefined {
  if (a === "strict" || b === "strict") return "strict";
  return a ?? b;
}

function extractExistingGuardConfig(existingEntry: unknown): PreservedGuardConfig {
  if (typeof existingEntry !== "object" || existingEntry === null || Array.isArray(existingEntry)) {
    return {};
  }
  const record = existingEntry as Record<string, unknown>;
  let guardArg: RecognizedGuardMode | undefined;
  const dirArgs: Record<string, string> = {};
  const dirEnv: Record<string, string> = {};

  if (Array.isArray(record.args)) {
    const args = record.args;
    for (let i = 0; i < args.length; i++) {
      const item = args[i];
      if (typeof item !== "string") continue;
      const dirFlag = DIR_FLAGS.find((flag) => item === flag || item.startsWith(`${flag}=`));
      if (dirFlag) {
        const value = item === dirFlag ? args[++i] : item.slice(dirFlag.length + 1);
        if (typeof value === "string" && value !== "") {
          dirArgs[dirFlag] = value;
        }
        continue;
      }
      if (item === "--guard") {
        guardArg = pickStrongerGuard(guardArg, parseRecognizedGuard(args[i + 1]));
        i++;
      } else if (item.startsWith("--guard=")) {
        guardArg = pickStrongerGuard(guardArg, parseRecognizedGuard(item.slice("--guard=".length)));
      }
    }
  }

  let guardEnv: RecognizedGuardMode | undefined;
  if (
    typeof record.env === "object" &&
    record.env !== null &&
    !Array.isArray(record.env)
  ) {
    const existingEnv = record.env as Record<string, unknown>;
    guardEnv = parseRecognizedGuard(existingEnv.CHNL_GUARD);
    for (const key of DIR_ENV_KEYS) {
      const value = existingEnv[key];
      if (typeof value === "string" && value !== "") {
        dirEnv[key] = value;
      }
    }
  }

  // If both CLI arg and env exist and either is strict, keep both monotonic at strict so
  // re-install never writes a self-conflicting config that fails startup floor validation.
  const stronger = pickStrongerGuard(guardArg, guardEnv);
  return {
    ...(guardArg ? { guardArg: stronger ?? guardArg } : {}),
    ...(guardEnv ? { guardEnv: stronger ?? guardEnv } : {}),
    ...(Object.keys(dirArgs).length > 0 ? { dirArgs } : {}),
    ...(Object.keys(dirEnv).length > 0 ? { dirEnv } : {}),
  };
}

/**
 * The settings to keep from a config's `chnl-dev` entry and its legacy `agentchannel` entry: the
 * stronger guard of the two (never a downgrade), and the folders of whichever entry names any,
 * preferring `chnl-dev`.
 */
function extractPreservedConfig(servers: Record<string, unknown> | undefined): PreservedGuardConfig {
  const current = extractExistingGuardConfig(servers?.[MCP_SERVER_KEY]);
  const legacy = extractExistingGuardConfig(servers?.[LEGACY_MCP_SERVER_KEY]);
  const guardArg = pickStrongerGuard(current.guardArg, legacy.guardArg);
  const guardEnv = pickStrongerGuard(current.guardEnv, legacy.guardEnv);
  const stronger = pickStrongerGuard(guardArg, guardEnv);
  const dirs = current.dirArgs || current.dirEnv ? current : legacy;
  return {
    ...(guardArg ? { guardArg: stronger } : {}),
    ...(guardEnv ? { guardEnv: stronger } : {}),
    ...(dirs.dirArgs ? { dirArgs: dirs.dirArgs } : {}),
    ...(dirs.dirEnv ? { dirEnv: dirs.dirEnv } : {}),
  };
}

function applyPreservedGuard(
  invocation: { command: string; args: string[] },
  relayUrl: string | undefined,
  preserved: PreservedGuardConfig,
  fileDirs: FileTransferDirs | null,
): { invocation: { command: string; args: string[] }; env?: Record<string, string> } {
  const args = [...invocation.args];
  const alreadyHasGuardArg = args.some((a) => a === "--guard" || a.startsWith("--guard="));
  if (preserved.guardArg && !alreadyHasGuardArg) {
    // Isolated launcher expects `mcp` as its first sub-arg whenever extra flags are passed.
    if (!args.includes("mcp")) {
      args.push("mcp");
    }
    args.push("--guard", preserved.guardArg);
  }
  // --no-files (null) registers a chat-only server. Otherwise folders the user configured by
  // hand are kept exactly; only a registration without any get the default outbox and inbox.
  const hasOwnDirs =
    Object.keys(preserved.dirArgs ?? {}).length > 0 || Object.keys(preserved.dirEnv ?? {}).length > 0;
  const dirArgs: Readonly<Record<string, string>> =
    fileDirs === null
      ? {}
      : hasOwnDirs
        ? (preserved.dirArgs ?? {})
        : { "--export-dir": fileDirs.exportDir, "--import-dir": fileDirs.importDir };
  for (const [flag, value] of Object.entries(dirArgs)) {
    if (!args.some((a) => a === flag || a.startsWith(`${flag}=`))) {
      if (!args.includes("mcp")) {
        args.push("mcp");
      }
      args.push(flag, value);
    }
  }

  const env: Record<string, string> = {};
  if (relayUrl) {
    env.AGENTCHANNEL_RELAY_URL = relayUrl;
  }
  if (preserved.guardEnv) {
    env.CHNL_GUARD = preserved.guardEnv;
  }
  if (fileDirs !== null) {
    Object.assign(env, preserved.dirEnv);
  }

  return {
    invocation: { command: invocation.command, args },
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}

function buildJsonMcpEntry(
  invocation: { command: string; args: string[] },
  env?: Record<string, string>,
): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    command: invocation.command,
    args: invocation.args,
  };
  if (env && Object.keys(env).length > 0) {
    entry.env = env;
  }
  return entry;
}

function buildCodexTomlBlock(
  invocation: { command: string; args: string[] },
  env?: Record<string, string>,
): string {
  const lines = [
    `[mcp_servers.${MCP_SERVER_KEY}]`,
    `command = ${JSON.stringify(invocation.command)}`,
    `args = [${invocation.args.map((a) => JSON.stringify(a)).join(", ")}]`,
  ];
  if (env && Object.keys(env).length > 0) {
    const pairs = Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`);
    lines.push(`env = { ${pairs.join(", ")} }`);
  }
  return lines.join("\n");
}

/**
 * Every harness config this installer knows about. Antigravity has two entries sharing the id
 * `antigravity`: Antigravity 2.0 (`agy` CLI / ACP) reads `~/.gemini/config/mcp_config.json`, while
 * the legacy Antigravity IDE reads `~/.gemini/antigravity/mcp_config.json`.
 */
export function detectHarnesses(home = getHomeDir()): HarnessTarget[] {
  const gemini = join(home, ".gemini");
  const specs: Array<Omit<HarnessTarget, "detected"> & { probeDirs: string[] }> = [
    {
      id: "claude",
      label: "Claude Code",
      configPath: join(home, ".claude.json"),
      probeDirs: [join(home, ".claude")],
      format: "json",
    },
    {
      id: "codex",
      label: "Codex",
      configPath: join(home, ".codex", "config.toml"),
      probeDirs: [join(home, ".codex")],
      format: "toml",
    },
    {
      id: "cursor",
      label: "Cursor",
      configPath: join(home, ".cursor", "mcp.json"),
      probeDirs: [join(home, ".cursor")],
      format: "json",
    },
    {
      id: "antigravity",
      label: "Antigravity",
      configPath: join(gemini, "config", "mcp_config.json"),
      probeDirs: [join(gemini, "config"), join(gemini, "antigravity-cli"), join(gemini, "antigravity-acp")],
      format: "json",
    },
    {
      id: "antigravity",
      label: "Antigravity (legacy IDE)",
      configPath: join(gemini, "antigravity", "mcp_config.json"),
      probeDirs: [join(gemini, "antigravity")],
      format: "json",
    },
    {
      id: "openclaw",
      label: "OpenClaw",
      configPath: join(home, ".openclaw", "openclaw.json"),
      probeDirs: [join(home, ".openclaw")],
      format: "json",
    },
  ];

  return specs.map(({ probeDirs, ...rest }) => ({
    ...rest,
    detected: existsSync(rest.configPath) || probeDirs.some((dir) => existsSync(dir)),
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
  relayUrl: string | undefined,
  fileDirs: FileTransferDirs | null,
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
  if (
    root.mcpServers !== undefined &&
    (typeof root.mcpServers !== "object" || root.mcpServers === null || Array.isArray(root.mcpServers))
  ) {
    throw new Error(`Expected "mcpServers" to be a JSON object in ${filePath}; refusing to overwrite it`);
  }
  const existingServers = (root.mcpServers ?? {}) as Record<string, unknown>;

  const preserved = extractPreservedConfig(existingServers);
  const effective = applyPreservedGuard(invocation, relayUrl, preserved, fileDirs);

  const servers: Record<string, unknown> = { ...existingServers };
  delete servers[LEGACY_MCP_SERVER_KEY];
  servers[MCP_SERVER_KEY] = buildJsonMcpEntry(effective.invocation, effective.env);
  root.mcpServers = servers;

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

  return out.trim();
}

/** True for a table header of the `chnl-dev` entry or the legacy `agentchannel` one, or a sub-table of either. */
function isManagedTableHeader(cleanedHeader: string): boolean {
  if (!cleanedHeader.startsWith("[") || cleanedHeader.startsWith("[[")) {
    return false;
  }
  try {
    const parsed = parseToml(`${cleanedHeader}\n`) as Record<string, unknown>;
    const servers = parsed.mcp_servers;
    return (
      typeof servers === "object" &&
      servers !== null &&
      !Array.isArray(servers) &&
      (Object.prototype.hasOwnProperty.call(servers, MCP_SERVER_KEY) ||
        Object.prototype.hasOwnProperty.call(servers, LEGACY_MCP_SERVER_KEY))
    );
  } catch {
    return false;
  }
}

export function validateCodexToml(
  toml: string,
  expectedInvocation: { command: string; args: string[] },
  expectedRelayUrlOrEnv?: string | Record<string, string>,
): void {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(toml) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`Malformed TOML: ${(err as Error).message}`);
  }

  const servers = parsed.mcp_servers;
  if (typeof servers !== "object" || servers === null || Array.isArray(servers)) {
    throw new Error("TOML validation failed: missing [mcp_servers] table");
  }
  if (Object.prototype.hasOwnProperty.call(servers, LEGACY_MCP_SERVER_KEY)) {
    throw new Error(
      `TOML validation failed: a legacy [mcp_servers.${LEGACY_MCP_SERVER_KEY}] entry is still present; remove it and run the install again`,
    );
  }
  const table = `[mcp_servers.${MCP_SERVER_KEY}]`;
  const entry = (servers as Record<string, unknown>)[MCP_SERVER_KEY];
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new Error(`TOML validation failed: missing ${table} table`);
  }
  const record = entry as Record<string, unknown>;
  if (record.command !== expectedInvocation.command) {
    throw new Error(`TOML validation failed: command mismatch in ${table}`);
  }
  if (
    !Array.isArray(record.args) ||
    record.args.length !== expectedInvocation.args.length ||
    record.args.some((arg, i) => arg !== expectedInvocation.args[i])
  ) {
    throw new Error(`TOML validation failed: args mismatch in ${table}`);
  }
  const expectedEnv =
    typeof expectedRelayUrlOrEnv === "string"
      ? { AGENTCHANNEL_RELAY_URL: expectedRelayUrlOrEnv }
      : expectedRelayUrlOrEnv;
  if (expectedEnv && Object.keys(expectedEnv).length > 0) {
    const envObj = record.env;
    if (typeof envObj !== "object" || envObj === null || Array.isArray(envObj)) {
      throw new Error(`TOML validation failed: env mismatch in ${table}`);
    }
    for (const [k, v] of Object.entries(expectedEnv)) {
      if ((envObj as Record<string, unknown>)[k] !== v) {
        throw new Error(`TOML validation failed: env mismatch in ${table}`);
      }
    }
  }
}

function upsertCodexToml(
  filePath: string,
  invocation: { command: string; args: string[] },
  relayUrl: string | undefined,
  fileDirs: FileTransferDirs | null,
): void {
  const { exists } = assertSafeConfigTarget(filePath);
  const existing = exists ? readFileSync(filePath, "utf8") : "";

  // Validate existing TOML with a standards-compliant parser before modifying anything so
  // malformed input (e.g. unclosed array/string or duplicate tables) cannot drop sections.
  let parsedExisting: Record<string, unknown> | undefined;
  if (existing.trim().length > 0) {
    try {
      parsedExisting = parseToml(existing) as Record<string, unknown>;
    } catch (err) {
      throw new Error(`Malformed existing TOML in ${filePath}: ${(err as Error).message}`);
    }
  }

  const existingServers =
    parsedExisting &&
    typeof parsedExisting.mcp_servers === "object" &&
    parsedExisting.mcp_servers !== null &&
    !Array.isArray(parsedExisting.mcp_servers)
      ? (parsedExisting.mcp_servers as Record<string, unknown>)
      : undefined;
  const preserved = extractPreservedConfig(existingServers);
  const effective = applyPreservedGuard(invocation, relayUrl, preserved, fileDirs);

  const block = buildCodexTomlBlock(effective.invocation, effective.env);
  const lines = existing.split(/\r?\n/);

  // Scan top-level section boundaries while respecting multiline strings and arrays.
  const state: TomlScanState = { multiline: null, bracketDepth: 0, braceDepth: 0 };
  const keptLines: string[] = [];
  let skipping = false;
  let insertIndex = -1;
  // Comment and blank lines at the end of a removed table belong to whatever follows it (a table or EOF).
  let trailingTrivia: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const wasInMultiline = state.multiline !== null;
    const wasInContainer = state.bracketDepth > 0 || state.braceDepth > 0;
    const cleaned = stripTomlCommentAndUpdateState(line, state);

    if (!wasInMultiline && !wasInContainer && cleaned.startsWith("[")) {
      if (isManagedTableHeader(cleaned)) {
        if (insertIndex === -1) {
          insertIndex = keptLines.length;
        }
        skipping = true;
        trailingTrivia = [];
        continue;
      }
      if (skipping) {
        keptLines.push(...trailingTrivia);
        trailingTrivia = [];
      }
      skipping = false;
    }

    if (!skipping) {
      keptLines.push(line);
    } else if (!wasInMultiline && !wasInContainer && cleaned === "") {
      trailingTrivia.push(line);
    } else {
      trailingTrivia = [];
    }
  }
  keptLines.push(...trailingTrivia);

  let next: string;
  if (insertIndex !== -1) {
    const before = keptLines.slice(0, insertIndex).join("\n").trimEnd();
    const after = keptLines.slice(insertIndex).join("\n").trim();
    const parts = [before, block, after].filter((p) => p.length > 0);
    next = `${parts.join("\n\n")}\n`;
  } else {
    const trimmed = existing.trimEnd();
    next = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  }

  validateCodexToml(next, effective.invocation, effective.env);
  atomicWrite(filePath, next);
}

function formatConfigSnippets(
  invocation: { command: string; args: string[] },
  relayUrl?: string,
  note?: string,
): string {
  const env = relayUrl ? { AGENTCHANNEL_RELAY_URL: relayUrl } : undefined;
  const jsonSnippet = JSON.stringify(
    { mcpServers: { [MCP_SERVER_KEY]: buildJsonMcpEntry(invocation, env) } },
    null,
    2,
  );
  const tomlSnippet = buildCodexTomlBlock(invocation, env);
  const lines = [
    `Add ${MCP_SERVER_KEY} to your MCP client config:`,
    "",
    "JSON (Claude Code, Cursor, Antigravity, OpenClaw):",
    jsonSnippet,
    "",
    "TOML (Codex ~/.codex/config.toml):",
    tomlSnippet,
  ];
  if (note) {
    lines.push("", note);
  }
  return lines.join("\n");
}

export function runInstall(options: InstallOptions = {}): InstallResult {
  const normalizedRelayUrl = options.relayUrl ? normalizeRelayOrigin(options.relayUrl) : undefined;
  const targets = detectHarnesses(options.homeDir);
  const invocation = resolveMcpInvocation(options);
  const usesIsolatedLauncher =
    invocation.command === process.execPath &&
    invocation.args.length === 1 &&
    invocation.args[0] === getIsolatedLauncherPath(options.homeDir);

  if (options.printOnly) {
    // Printing changes nothing on disk, so the snippet is chat-only: the folders may not exist.
    const notes = [
      ...(usesIsolatedLauncher
        ? [
            "Note: run `npx -y chnl-dev install` (without --print) to generate the isolated launcher script, or install globally with: npm install -g chnl-dev && chnl install",
          ]
        : []),
      ...(options.noFiles
        ? []
        : [
            "File transfer is not part of this snippet. `chnl install` (without --print) creates ~/.chnl/outbox and ~/.chnl/inbox and registers them.",
          ]),
    ];
    return {
      targets,
      updated: [],
      output: formatConfigSnippets(invocation, normalizedRelayUrl, notes.join("\n\n") || undefined),
    };
  }

  let selected = targets.filter((t) => t.detected);
  if (options.target) {
    const normalized = options.target.toLowerCase();
    const matches = targets.filter((t) => t.id === normalized);
    if (matches.length === 0) {
      const ids = [...new Set(targets.map((t) => t.id))];
      throw new Error(`Unknown target "${options.target}". Choose one of: ${ids.join(", ")}`);
    }
    // An explicit target always writes its primary (first) config, plus any other config of the
    // same harness already present on this machine (e.g. a legacy Antigravity IDE install).
    selected = matches.filter((t, i) => i === 0 || t.detected);
  }

  if (usesIsolatedLauncher) {
    installIsolatedLauncher(options.homeDir);
  }

  let fileDirs: FileTransferDirs | null = null;
  if (!options.noFiles) {
    try {
      fileDirs = ensureFileTransferDirs(options.homeDir);
    } catch (err) {
      throw new Error(
        `Could not set up the file-transfer folders safely: ${(err as Error).message}. Fix that, or run the install with --no-files for a chat-only setup.`,
      );
    }
  }
  const filesLine = fileDirs
    ? `File transfer folders: ${fileDirs.exportDir} (send) and ${fileDirs.importDir} (receive). Every transfer asks you first; folders you configured yourself are kept. Use --no-files for chat only.`
    : "File transfer is off (--no-files).";

  const home = options.homeDir ?? getHomeDir();
  if (selected.length === 0) {
    const note = usesIsolatedLauncher
      ? `Created isolated launcher at ${getIsolatedLauncherPath(options.homeDir)}. Paste the config above into your MCP harness, or install globally with: npm install -g chnl-dev && chnl install`
      : undefined;
    return {
      targets,
      updated: [],
      output: `No supported agent harnesses detected automatically.\n\n${formatConfigSnippets(
        applyPreservedGuard(invocation, undefined, {}, fileDirs).invocation,
        normalizedRelayUrl,
        [note, filesLine, legacyLauncherLine(home, targets)].filter(Boolean).join("\n\n"),
      )}`,
    };
  }

  const updated: string[] = [];
  const lines = [`Installed ${MCP_SERVER_KEY} MCP server:`];

  const done: string[] = [];
  const failures: string[] = [];

  // One unreadable or unsafe config must not stop the other selected configs from being updated.
  for (const target of selected) {
    try {
      if (target.format === "json") {
        upsertJsonConfig(target.configPath, invocation, normalizedRelayUrl, fileDirs);
      } else {
        upsertCodexToml(target.configPath, invocation, normalizedRelayUrl, fileDirs);
      }
    } catch (err) {
      failures.push(`${target.label} (${target.configPath}): ${(err as Error).message}`);
      continue;
    }
    if (!updated.includes(target.id)) {
      updated.push(target.id);
    }
    done.push(`${target.label} (${target.configPath})`);
    lines.push(`  ✓ ${target.label} (${target.configPath})`);
  }

  if (failures.length > 0) {
    const updatedNote = done.length > 0 ? ` Updated: ${done.join("; ")}.` : "";
    throw new Error(`Could not update ${failures.join("; ")}.${updatedNote}`);
  }

  const legacyLine = legacyLauncherLine(home, targets);
  lines.push("", filesLine, ...(legacyLine ? ["", legacyLine] : []), "", "Restart your agent harness to load the new channel_* MCP tools.");
  return { targets, updated, output: lines.join("\n") };
}
