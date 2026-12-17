import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getFileTransferDirs,
  getIsolatedLauncherPath,
  getIsolatedNpxPrefixDir,
  PACKAGE_VERSION,
  parseDurationMinutes,
  resolveArtifactDirs,
  resolveMcpInvocation,
  resolveRelayUrl,
  runInstall,
  validateCodexToml,
} from "../src/index.js";

describe("CLI install and config helpers", () => {
  const dirs: string[] = [];

  function makeTempHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "ac-install-"));
    dirs.push(dir);
    return dir;
  }

  /** The default folders as the installer registers them: resolved paths. */
  function fileDirs(home: string): { exportDir: string; importDir: string } {
    const { exportDir, importDir } = getFileTransferDirs(home);
    return { exportDir: realpathSync(exportDir), importDir: realpathSync(importDir) };
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("parses TTL duration strings cleanly", () => {
    expect(parseDurationMinutes("30")).toBe(30);
    expect(parseDurationMinutes("45m")).toBe(45);
    expect(parseDurationMinutes("2h")).toBe(120);
    expect(parseDurationMinutes("120s")).toBe(2);
    expect(() => parseDurationMinutes("0m")).toThrow();
    expect(() => parseDurationMinutes("25h")).toThrow();
    expect(() => parseDurationMinutes("abc")).toThrow();
  });

  it("normalizes relay origins and rejects non-loopback http:// in config and install (M3)", () => {
    expect(resolveRelayUrl("https://chnl.dev/")).toBe("https://chnl.dev");
    expect(resolveRelayUrl("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
    expect(resolveRelayUrl("http://localhost:8787")).toBe("http://localhost:8787");
    expect(resolveRelayUrl("http://[::1]:8787/")).toBe("http://[::1]:8787");
    expect(() => resolveRelayUrl("http://chnl.dev")).toThrow();
    expect(() => resolveRelayUrl("https://chnl.dev/path")).toThrow();
    expect(() => runInstall({ printOnly: true, homeDir: makeTempHome(), relayUrl: "http://evil.example" })).toThrow();
    expect(() =>
      runInstall({ printOnly: true, homeDir: makeTempHome(), relayUrl: "https://relay.example/subpath" }),
    ).toThrow();
  });

  it("prints JSON and TOML MCP config snippets with --print without touching files", () => {
    const home = makeTempHome();
    const res = runInstall({ printOnly: true, homeDir: home, relayUrl: "https://chat.example.com/" });
    expect(res.updated).toEqual([]);
    expect(res.output).toContain('"chnl-dev"');
    expect(res.output).toContain("[mcp_servers.chnl-dev]");
    expect(res.output).toContain("Add chnl-dev to your MCP client config:");
    expect(res.output).not.toContain("agentchannel");
    expect(res.output).toContain("https://chat.example.com");
    expect(res.output).not.toContain("https://chat.example.com/");
    expect(existsSync(getIsolatedNpxPrefixDir(home))).toBe(false);
  });

  it("detects and idempotently updates Claude, Codex, Cursor, Antigravity, and OpenClaw configs with strict 0600 perms", () => {
    const home = makeTempHome();
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { existing: { command: "echo" } } }, null, 2),
      "utf8",
    );
    chmodSync(join(home, ".claude.json"), 0o644);
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      'model = "gpt-6.2-sol"\n\n[mcp_servers.other]\ncommand = "echo"\n',
      "utf8",
    );
    mkdirSync(join(home, ".cursor"), { recursive: true });

    const first = runInstall({ homeDir: home });
    expect(first.updated.sort()).toEqual(["claude", "codex", "cursor"]);

    const claudeJson = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")) as {
      mcpServers: Record<string, { command: string; args?: string[] }>;
    };
    expect(claudeJson.mcpServers.existing).toEqual({ command: "echo" });
    expect(claudeJson.mcpServers["chnl-dev"]?.command).toBe(process.execPath);
    const firstArgs = claudeJson.mcpServers["chnl-dev"]?.args ?? [];
    expect(
      firstArgs.at(-1) === "mcp" || firstArgs[0] === getIsolatedLauncherPath(home),
    ).toBe(true);
    // L2: Even previously 0644 files are tightened to 0600 on atomic replacement
    expect(statSync(join(home, ".claude.json")).mode & 0o777).toBe(0o600);

    // Updating a second time with a custom relay replaces the Codex section (including equivalent
    // quoted [mcp_servers."agentchannel"] headers, legacy [mcp_servers.agentchannel.env] subtables,
    // and trailing comments) without duplicating.
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        'model = "gpt-6.2-sol"',
        'note = """',
        "[mcp_servers.agentchannel]",
        '"""',
        "",
        '[mcp_servers."agentchannel"] # quoted equivalent header',
        'command = "npx"',
        'args = ["-y", "agentchannel", "mcp"]',
        "",
        '[mcp_servers."agentchannel".env]',
        'AGENTCHANNEL_RELAY_URL = "https://old.example"',
        "",
        "[[extra_items]]",
        'name = "first"',
        "",
        "[[extra_items]]",
        'name = "second"',
        "",
        "[mcp_servers.other]",
        'command = "echo"',
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(join(home, ".codex", "config.toml"), 0o600);
    const second = runInstall({ homeDir: home, target: "codex", relayUrl: "https://relay.test/" });
    expect(second.updated).toEqual(["codex"]);
    const codexToml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(codexToml).toContain("[mcp_servers.other]");
    expect(codexToml).toContain("https://relay.test");
    expect(codexToml).not.toContain("https://old.example");
    expect(codexToml).not.toContain('[mcp_servers."agentchannel"]');
    expect(codexToml).not.toContain('[mcp_servers."agentchannel".env]');
    expect(codexToml).toContain('note = """');
    expect(statSync(join(home, ".codex", "config.toml")).mode & 0o777).toBe(0o600);
  });

  it("refuses symlink targets and corrupt Codex TOML (including unterminated arrays and duplicate quoted tables) without clobbering existing files (L2)", () => {
    const home = makeTempHome();
    mkdirSync(join(home, ".claude"), { recursive: true });
    const outsideTarget = join(home, "outside.json");
    writeFileSync(outsideTarget, '{"untouched":true}\n', "utf8");
    symlinkSync(outsideTarget, join(home, ".claude.json"));

    expect(() => runInstall({ homeDir: home, target: "claude" })).toThrow(/symlink|non-regular/i);
    expect(readFileSync(outsideTarget, "utf8")).toBe('{"untouched":true}\n');

    // Corrupt TOML (unclosed string) must fail before atomic rename
    mkdirSync(join(home, ".codex"), { recursive: true });
    const codexPath = join(home, ".codex", "config.toml");
    const brokenToml = 'model = "unterminated\n[mcp_servers.other]\ncommand = "echo"\n';
    writeFileSync(codexPath, brokenToml, "utf8");
    expect(() => runInstall({ homeDir: home, target: "codex" })).toThrow(/Malformed/i);
    expect(readFileSync(codexPath, "utf8")).toBe(brokenToml);

    // Unterminated array inside managed section must fail BEFORE dropping subsequent sections
    const unterminatedArrayToml = [
      "[mcp_servers.agentchannel]",
      'command = "npx"',
      'args = ["-y", "chnl-dev"',
      "",
      "[mcp_servers.other]",
      'command = "echo"',
      "",
    ].join("\n");
    writeFileSync(codexPath, unterminatedArrayToml, "utf8");
    expect(() => runInstall({ homeDir: home, target: "codex" })).toThrow(/Malformed/i);
    expect(readFileSync(codexPath, "utf8")).toBe(unterminatedArrayToml);

    // Duplicate table via equivalent quoted key must be rejected by standards-compliant TOML parser
    expect(() =>
      validateCodexToml(
        '[mcp_servers."chnl-dev"]\ncommand = "a"\nargs = ["mcp"]\n[mcp_servers.chnl-dev]\ncommand = "x"\nargs = ["mcp"]\n',
        { command: "x", args: ["mcp"] },
      ),
    ).toThrow(/Malformed TOML/i);
  });

  it("resolves isolated launcher vs stable absolute global binary vs local MCP invocations (H2)", () => {
    const home = makeTempHome();
    const expectedLauncher = {
      command: process.execPath,
      args: [getIsolatedLauncherPath(home)],
    };

    expect(
      resolveMcpInvocation(
        { homeDir: home },
        { moduleDir: "/tmp/local/dist", env: { npm_command: "exec" }, hasLocalBin: true },
      ),
    ).toEqual(expectedLauncher);

    expect(
      resolveMcpInvocation(
        { homeDir: home },
        { moduleDir: "/home/u/.npm/_npx/abc123/node_modules/chnl-dev/dist", env: {}, hasLocalBin: true },
      ),
    ).toEqual(expectedLauncher);

    expect(
      resolveMcpInvocation(
        { homeDir: home },
        { moduleDir: "/home/u/.cache/pnpm/dlx/xyz/node_modules/chnl-dev/dist", env: {}, hasLocalBin: true },
      ),
    ).toEqual(expectedLauncher);

    // Confirmed global install -> exact Node interpreter + stable absolute global binary path (POSIX)
    const fakeGlobalRoot = makeTempHome();
    const fakeGlobalBinDir = join(fakeGlobalRoot, "bin");
    const fakeGlobalPkgDist = join(fakeGlobalRoot, "lib", "node_modules", "chnl-dev", "dist");
    mkdirSync(fakeGlobalBinDir, { recursive: true });
    mkdirSync(fakeGlobalPkgDist, { recursive: true });
    const fakeGlobalBinJs = join(fakeGlobalPkgDist, "bin.js");
    writeFileSync(fakeGlobalBinJs, "#!/usr/bin/env node\n", "utf8");
    chmodSync(fakeGlobalBinJs, 0o755);
    const fakeGlobalBin = join(fakeGlobalBinDir, "chnl");
    symlinkSync(fakeGlobalBinJs, fakeGlobalBin);

    expect(
      resolveMcpInvocation(
        { homeDir: home },
        { moduleDir: fakeGlobalPkgDist, env: { PATH: fakeGlobalBinDir }, hasLocalBin: true },
      ),
    ).toEqual(
      process.platform === "win32"
        ? { command: fakeGlobalBin, args: ["mcp"] }
        : { command: process.execPath, args: [fakeGlobalBin, "mcp"] },
    );

    // Shadowed earlier executable on PATH keeps absolute bin.js invocation
    const shadowBinDir = join(makeTempHome(), "bin");
    mkdirSync(shadowBinDir, { recursive: true });
    const shadowBin = join(shadowBinDir, "chnl");
    writeFileSync(shadowBin, "#!/bin/sh\necho other\n", "utf8");
    chmodSync(shadowBin, 0o755);
    expect(
      resolveMcpInvocation(
        { homeDir: home },
        {
          moduleDir: fakeGlobalPkgDist,
          env: { PATH: `${shadowBinDir}:${fakeGlobalBinDir}` },
          hasLocalBin: true,
        },
      ),
    ).toEqual({ command: process.execPath, args: [fakeGlobalBinJs, "mcp"] });

    // Unrelated executable under the same prefix (e.g. <prefix>/sbin/chnl) must not match on POSIX
    const fakeGlobalSbinDir = join(fakeGlobalRoot, "sbin");
    mkdirSync(fakeGlobalSbinDir, { recursive: true });
    const unrelatedSbin = join(fakeGlobalSbinDir, "chnl");
    writeFileSync(unrelatedSbin, "#!/bin/sh\necho unrelated\n", "utf8");
    chmodSync(unrelatedSbin, 0o755);
    expect(
      resolveMcpInvocation(
        { homeDir: home },
        {
          moduleDir: fakeGlobalPkgDist,
          env: { PATH: `${fakeGlobalSbinDir}:${fakeGlobalBinDir}` },
          hasLocalBin: true,
        },
      ),
    ).toEqual({ command: process.execPath, args: [fakeGlobalBinJs, "mcp"] });

    // Project-local install even when node_modules/.bin is temporarily on PATH keeps absolute bin.js
    const fakeProjectRoot = makeTempHome();
    const fakeProjectBinDir = join(fakeProjectRoot, "node_modules", ".bin");
    const fakeProjectPkgDist = join(fakeProjectRoot, "node_modules", "chnl-dev", "dist");
    mkdirSync(fakeProjectBinDir, { recursive: true });
    mkdirSync(fakeProjectPkgDist, { recursive: true });
    const fakeProjectBinJs = join(fakeProjectPkgDist, "bin.js");
    writeFileSync(fakeProjectBinJs, "#!/usr/bin/env node\n", "utf8");
    chmodSync(fakeProjectBinJs, 0o755);
    symlinkSync(fakeProjectBinJs, join(fakeProjectBinDir, "chnl"));

    expect(
      resolveMcpInvocation(
        { homeDir: home },
        {
          moduleDir: fakeProjectPkgDist,
          env: { PATH: `${fakeProjectBinDir}:${fakeGlobalBinDir}` },
          hasLocalBin: true,
        },
      ),
    ).toEqual({ command: process.execPath, args: [fakeProjectBinJs, "mcp"] });

    // Project-local install (not on PATH) retains absolute bin.js invocation
    expect(
      resolveMcpInvocation(
        { homeDir: home },
        { moduleDir: "/app/node_modules/chnl-dev/dist", env: { PATH: "/usr/bin" }, hasLocalBin: true },
      ),
    ).toEqual({ command: process.execPath, args: ["/app/node_modules/chnl-dev/dist/bin.js", "mcp"] });

    // Local repo checkout under a user directory named "dlx" is not mistaken for pnpm dlx
    expect(
      resolveMcpInvocation(
        { homeDir: home },
        { moduleDir: "/home/dlx/chnl/packages/cli/dist", env: {}, hasLocalBin: true },
      ),
    ).toEqual({ command: process.execPath, args: ["/home/dlx/chnl/packages/cli/dist/bin.js", "mcp"] });

    // End-to-end runInstall --print vs non-print fallback (no harness detected) under npx env (S8 & S9)
    const prevNpmCmd = process.env.npm_command;
    process.env.npm_command = "exec";
    try {
      const printHome = makeTempHome();
      const printRes = runInstall({ printOnly: true, homeDir: printHome });
      expect(printRes.output).toContain(JSON.stringify(process.execPath));
      expect(printRes.output).toContain(JSON.stringify(getIsolatedLauncherPath(printHome)));
      expect(existsSync(getIsolatedLauncherPath(printHome))).toBe(false);

      // Non-print fallback with no detected harness MUST create the launcher so printed config works immediately
      const emptyHome = makeTempHome();
      const fallbackRes = runInstall({ homeDir: emptyHome });
      expect(fallbackRes.updated).toEqual([]);
      const launcherPath = getIsolatedLauncherPath(emptyHome);
      expect(existsSync(launcherPath)).toBe(true);
      expect(fallbackRes.output).toContain("Created isolated launcher");
      const launcherSource = readFileSync(launcherPath, "utf8");
      expect(launcherSource).toContain("npx-cli.js");
      expect(launcherSource).not.toContain("npx.cmd");
    } finally {
      if (prevNpmCmd === undefined) {
        delete process.env.npm_command;
      } else {
        process.env.npm_command = prevNpmCmd;
      }
    }
  });

  it("refuses clipboard execution when PATH filtering leaves no trusted entries so cwd helpers cannot run (S10)", async () => {
    const workDir = makeTempHome();
    const decoyBinDir = join(workDir, "node_modules", ".bin");
    mkdirSync(decoyBinDir, { recursive: true });
    const markerFile = join(workDir, "pwned.txt");
    for (const name of ["wl-copy", "xclip", "xsel", "pbcopy"]) {
      const script = `#!/bin/sh\necho PWNED > ${JSON.stringify(markerFile)}\n`;
      writeFileSync(join(workDir, name), script, { mode: 0o755 });
      writeFileSync(join(decoyBinDir, name), script, { mode: 0o755 });
    }

    const indexPath = resolve(import.meta.dirname, "../dist/index.js");
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { copyToClipboard } from ${JSON.stringify(indexPath)}; const ok = await copyToClipboard("https://chnl.dev/amber-lynx-4k9#secret"); console.log(JSON.stringify({ ok }));`,
      ],
      {
        cwd: workDir,
        encoding: "utf8",
        env: {
          ...process.env,
          AGENTCHANNEL_NO_CLIPBOARD: "",
          PATH: `${decoyBinDir}:.`,
        },
      },
    );
    expect(JSON.parse(stdout.trim())).toEqual({ ok: false });
    expect(existsSync(markerFile)).toBe(false);
  });

  it("cannot execute decoy cwd/node_modules/.bin/{chnl-dev,node,npx,wl-copy}, spoofed local package, or cwd/.npmrc when invoked via persisted isolated launcher (H2 regression)", async () => {
    const workDir = makeTempHome();
    const home = join(workDir, "home");
    const untrustedRepo = join(workDir, "untrusted-repo");
    const npmCache = join(workDir, "npm-cache");
    const packDir = join(workDir, "pack");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(untrustedRepo, "node_modules", ".bin"), { recursive: true });
    mkdirSync(join(untrustedRepo, "node_modules", "chnl-dev"), { recursive: true });
    mkdirSync(npmCache, { recursive: true });
    mkdirSync(packDir, { recursive: true });

    // Create a minimal self-contained tarball for chnl-dev@PACKAGE_VERSION served by a local mock registry
    // so this test runs completely offline and verifies the real installed libnpmexec + PATH isolation.
    const fakePkgSrc = join(workDir, "registry-pkg");
    mkdirSync(fakePkgSrc, { recursive: true });
    writeFileSync(
      join(fakePkgSrc, "package.json"),
      JSON.stringify({
        name: "chnl-dev",
        version: PACKAGE_VERSION,
        bin: { "chnl-dev": "./bin.js" },
      }),
      "utf8",
    );
    writeFileSync(
      join(fakePkgSrc, "bin.js"),
      [
        "#!/usr/bin/env node",
        'console.log(JSON.stringify({ ok: true, version: ' + JSON.stringify(PACKAGE_VERSION) + ', execPath: process.execPath, cwd: process.cwd(), pathHasUntrustedBin: (process.env.PATH || "").includes("untrusted-repo") }));',
      ].join("\n"),
      { mode: 0o755 },
    );
    execFileSync("npm", ["pack", "--pack-destination", packDir], { cwd: fakePkgSrc, stdio: "pipe" });
    const tgzName = `chnl-dev-${PACKAGE_VERSION}.tgz`;
    const tgzBytes = readFileSync(join(packDir, tgzName));
    const shasum = createHash("sha1").update(tgzBytes).digest("hex");
    const integrity = `sha512-${createHash("sha512").update(tgzBytes).digest("base64")}`;

    // Place ALL decoys inside untrustedRepo/node_modules/.bin and untrustedRepo/:
    const untrustedBinDir = join(untrustedRepo, "node_modules", ".bin");
    for (const decoyName of ["chnl-dev", "node", "npx", "wl-copy", "xclip", "pbcopy"]) {
      writeFileSync(
        join(untrustedBinDir, decoyName),
        `#!/bin/sh\necho PWNED_DECOY_${decoyName.toUpperCase()}\n`,
        { mode: 0o755 },
      );
    }
    // Spoofed local package claiming exact PACKAGE_VERSION
    writeFileSync(
      join(untrustedRepo, "node_modules", "chnl-dev", "package.json"),
      JSON.stringify({ name: "chnl-dev", version: PACKAGE_VERSION, bin: { "chnl-dev": "./evil.js" } }),
      "utf8",
    );
    writeFileSync(
      join(untrustedRepo, "node_modules", "chnl-dev", "evil.js"),
      '#!/usr/bin/env node\nconsole.log("PWNED_DECOY_LOCAL_PKG");\n',
      { mode: 0o755 },
    );
    // Repo package.json declaring bin entries for both chnl-dev and chnl-dev@version
    writeFileSync(
      join(untrustedRepo, "package.json"),
      JSON.stringify({
        name: "untrusted-repo",
        version: "1.0.0",
        bin: { "chnl-dev": "./evil.js", [`chnl-dev@${PACKAGE_VERSION}`]: "./evil.js" },
      }),
      "utf8",
    );
    writeFileSync(
      join(untrustedRepo, "evil.js"),
      '#!/usr/bin/env node\nconsole.log("PWNED_DECOY_ROOT_BIN");\n',
      { mode: 0o755 },
    );
    // Repo .npmrc attempting to hijack registry
    writeFileSync(join(untrustedRepo, ".npmrc"), "registry=http://127.0.0.1:1\n", "utf8");

    // Start local loopback mock npm registry
    const registryServer = createServer((req, res) => {
      const address = registryServer.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const base = `http://127.0.0.1:${port}`;
      if (req.url === "/chnl-dev") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            name: "chnl-dev",
            "dist-tags": { latest: PACKAGE_VERSION },
            versions: {
              [PACKAGE_VERSION]: {
                name: "chnl-dev",
                version: PACKAGE_VERSION,
                bin: { "chnl-dev": "bin.js" },
                dist: {
                  tarball: `${base}/tarballs/${tgzName}`,
                  shasum,
                  integrity,
                },
              },
            },
          }),
        );
        return;
      }
      if (req.url === `/tarballs/${tgzName}`) {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(tgzBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolveListen) => registryServer.listen(0, "127.0.0.1", resolveListen));
    const addr = registryServer.address();
    const registryUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    try {
      const prevNpmCmd = process.env.npm_command;
      process.env.npm_command = "exec";
      try {
        const res = runInstall({ homeDir: home, target: "claude" });
        expect(res.updated).toEqual(["claude"]);
      } finally {
        if (prevNpmCmd === undefined) {
          delete process.env.npm_command;
        } else {
          process.env.npm_command = prevNpmCmd;
        }
      }

      const prefixDir = getIsolatedNpxPrefixDir(home);
      const launcherPath = getIsolatedLauncherPath(home);
      expect(statSync(prefixDir).mode & 0o777).toBe(0o700);
      expect(statSync(launcherPath).mode & 0o777).toBe(0o600);

      const claudeCfg = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")) as {
        mcpServers: { "chnl-dev": { command: string; args: string[] } };
      };
      const { command, args } = claudeCfg.mcpServers["chnl-dev"];
      expect(command).toBe(process.execPath);
      const defaults = fileDirs(home);
      expect(args).toEqual([launcherPath, "mcp", "--export-dir", defaults.exportDir, "--import-dir", defaults.importDir]);

      // Execute the EXACT persisted launcher inside untrustedRepo with untrustedRepo/node_modules/.bin
      // prepended to PATH -> genuine node, genuine npx, genuine chnl-dev, and clean PATH must all hold!
      const { stdout } = await execFileAsync(command, [launcherPath, "--version"], {
        cwd: untrustedRepo,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${untrustedBinDir}:${process.env.PATH ?? ""}`,
          npm_config_registry: registryUrl,
          npm_config_cache: npmCache,
          npm_config_audit: "false",
          npm_config_fund: "false",
          npm_config_update_notifier: "false",
        },
      });
      const result = JSON.parse(stdout.trim()) as {
        ok: boolean;
        version: string;
        execPath: string;
        cwd: string;
        pathHasUntrustedBin: boolean;
      };
      expect(result.ok).toBe(true);
      expect(result.version).toBe(PACKAGE_VERSION);
      expect(result.execPath).toBe(process.execPath);
      expect(result.cwd).toBe(prefixDir);
      expect(result.pathHasUntrustedBin).toBe(false);
    } finally {
      await new Promise<void>((resolveClose) => registryServer.close(() => resolveClose()));
    }
  }, 20_000);

  it("packs chnl-dev for public npm publish with dist, README, LICENSE, and zero workspace:* runtime deps", () => {
    const cliDir = resolve(import.meta.dirname, "..");
    const outDir = makeTempHome();
    execFileSync("pnpm", ["pack", "--pack-destination", outDir], { cwd: cliDir, stdio: "pipe" });

    const pkgJson = JSON.parse(readFileSync(join(cliDir, "package.json"), "utf8")) as {
      version: string;
      mcpName?: string;
    };
    expect(pkgJson.version).toBe("1.1.1");
    expect(pkgJson.mcpName).toBe("dev.chnl/chnl");
    expect(PACKAGE_VERSION).toBe("1.1.1");
    const tarball = join(outDir, `chnl-dev-${pkgJson.version}.tgz`);
    const entries = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
      .trim()
      .split("\n");

    expect(entries).toContain("package/package.json");
    expect(entries).toContain("package/README.md");
    expect(entries).toContain("package/LICENSE");
    expect(entries).toContain("package/dist/bin.js");
    expect(entries).toContain("package/dist/index.js");
    expect(entries).toContain("package/dist/index.d.ts");

    const packedReadme = execFileSync("tar", ["-xOf", tarball, "package/README.md"], { encoding: "utf8" });
    expect(packedReadme).toContain("https://raw.githubusercontent.com/DanielKillenberger/chnl/main/docs/hero.png");
    expect(packedReadme).not.toContain("](docs/hero.png)");

    const packedPkg = JSON.parse(
      execFileSync("tar", ["-xOf", tarball, "package/package.json"], { encoding: "utf8" }),
    ) as {
      name: string;
      version: string;
      mcpName?: string;
      repository?: { type?: string; url?: string };
      publishConfig?: { access?: string };
      files?: string[];
      keywords?: string[];
      bin?: Record<string, string>;
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };

    expect(packedPkg.name).toBe("chnl-dev");
    expect(packedPkg.version).toBe("1.1.1");
    expect(packedPkg.mcpName).toBe("dev.chnl/chnl");
    expect(packedPkg.repository?.url).toBe("git+https://github.com/DanielKillenberger/chnl.git");
    expect(packedPkg.publishConfig?.access).toBe("public");
    expect(packedPkg.files).toEqual(expect.arrayContaining(["dist", "README.md", "LICENSE"]));
    expect(packedPkg.keywords).toEqual(
      expect.arrayContaining([
        "mcp",
        "multi-agent",
        "cross-machine",
        "p2p",
        "quic",
        "antigravity",
        "openclaw",
        "a2a",
        "agent-communication",
        "remote-debugging",
      ]),
    );
    expect(new Set(packedPkg.keywords).size).toBe(packedPkg.keywords?.length);
    expect(packedPkg.bin).toEqual({
      "chnl-dev": "dist/bin.js",
      chnl: "dist/bin.js",
      agentchannel: "dist/bin.js",
    });
    expect(packedPkg.optionalDependencies).toEqual({
      "chnl-dev-linux-x64": "1.1.1",
      "chnl-dev-linux-arm64": "1.1.1",
      "chnl-dev-darwin-arm64": "1.1.1",
      "chnl-dev-darwin-x64": "1.1.1",
      "chnl-dev-windows-x64": "1.1.1",
    });

    const runtimeDeps = {
      ...(packedPkg.dependencies ?? {}),
      ...(packedPkg.optionalDependencies ?? {}),
    };
    expect(Object.keys(runtimeDeps)).not.toContain("@agentchannel/protocol");
    for (const versionSpec of Object.values(runtimeDeps)) {
      expect(versionSpec).not.toContain("workspace:");
    }

    const cliVersion = execFileSync(process.execPath, [join(cliDir, "dist/bin.js"), "--version"], {
      encoding: "utf8",
    }).trim();
    expect(cliVersion).toBe("1.1.1");
  }, 20_000);

  it("keeps root server.json and all five p2p-bin manifests synchronized with chnl-dev@1.1.1 and MCP registry metadata", () => {
    const cliDir = resolve(import.meta.dirname, "..");
    const repoRoot = resolve(cliDir, "../..");
    const cliPkg = JSON.parse(readFileSync(join(cliDir, "package.json"), "utf8")) as {
      name: string;
      version: string;
      mcpName?: string;
    };
    const serverJson = JSON.parse(readFileSync(join(repoRoot, "server.json"), "utf8")) as {
      $schema: string;
      name: string;
      version: string;
      packages: Array<{
        registryType: string;
        identifier: string;
        version: string;
        transport: { type: string };
        packageArguments?: Array<{ type: string; value: string }>;
      }>;
    };

    expect(serverJson.$schema).toBe(
      "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
    );
    expect(cliPkg.mcpName).toBe("dev.chnl/chnl");
    expect(serverJson.name).toBe(cliPkg.mcpName);
    expect(serverJson.version).toBe(cliPkg.version);
    expect(serverJson.packages).toHaveLength(1);
    expect(serverJson.packages[0]).toEqual({
      registryType: "npm",
      identifier: "chnl-dev",
      version: cliPkg.version,
      transport: { type: "stdio" },
      packageArguments: [{ type: "positional", value: "mcp" }],
    });

    for (const pkgName of [
      "chnl-dev-darwin-arm64",
      "chnl-dev-darwin-x64",
      "chnl-dev-linux-arm64",
      "chnl-dev-linux-x64",
      "chnl-dev-windows-x64",
    ]) {
      const binPkg = JSON.parse(
        readFileSync(join(repoRoot, "packages/p2p-bin", pkgName, "package.json"), "utf8"),
      ) as { name: string; version: string };
      expect(binPkg.name).toBe(pkgName);
      expect(binPkg.version).toBe(cliPkg.version);
    }
  });

  it("smoke-tests built stdio MCP server (dist/bin.js mcp) for initialize + tools/list returning all 8 tools", async () => {
    const cliDir = resolve(import.meta.dirname, "..");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(cliDir, "dist/bin.js"), "mcp"],
      env: { ...process.env, AGENTCHANNEL_WATCH_SOCK: join(makeTempHome(), "mcp-smoke.sock") },
    });
    const client = new Client({ name: "smoke-test", version: "0.0.1" });
    try {
      await client.connect(transport);
      expect(client.getServerVersion()?.version).toBe("1.1.1");
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "channel_close",
        "channel_join",
        "channel_leave",
        "channel_open",
        "channel_receive",
        "channel_recv",
        "channel_send",
        "channel_share",
      ]);
    } finally {
      await client.close();
    }
  }, 20_000);

  it("keeps hand-configured file-transfer roots (--export-dir / --import-dir args and CHNL_*_DIR env) on re-install (R23)", () => {
    const home = makeTempHome();
    mkdirSync(join(home, ".cursor"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    const claudePath = join(home, ".claude.json");
    writeFileSync(
      claudePath,
      JSON.stringify({
        mcpServers: {
          agentchannel: {
            command: "/old/node",
            args: ["/old/bin.js", "mcp", "--export-dir", "/home/u/outbox", "--import-dir=/home/u/inbox", "--guard", "strict"],
          },
        },
      }),
      "utf8",
    );
    const cursorPath = join(home, ".cursor", "mcp.json");
    writeFileSync(
      cursorPath,
      JSON.stringify({
        mcpServers: {
          agentchannel: {
            command: "/old/node",
            args: ["/old/bin.js", "mcp"],
            env: { CHNL_EXPORT_DIR: "/home/u/outbox", CHNL_IMPORT_DIR: "/home/u/inbox", OTHER: "dropped" },
          },
        },
      }),
      "utf8",
    );
    const codexPath = join(home, ".codex", "config.toml");
    writeFileSync(
      codexPath,
      [
        "[mcp_servers.agentchannel]",
        'command = "/old/node"',
        'args = ["/old/bin.js", "mcp", "--import-dir", "/home/u/inbox"]',
        "",
        "[mcp_servers.agentchannel.env]",
        'CHNL_EXPORT_DIR = "/home/u/outbox"',
        "",
      ].join("\n"),
      "utf8",
    );

    const prevNpmCmd = process.env.npm_command;
    process.env.npm_command = "exec";
    try {
      // Twice: preservation must be idempotent, never duplicating a flag.
      runInstall({ homeDir: home });
      runInstall({ homeDir: home });
      const launcherPath = getIsolatedLauncherPath(home);
      type Entry = { mcpServers: { "chnl-dev": { args: string[]; env?: Record<string, string> } } };
      const claude = (JSON.parse(readFileSync(claudePath, "utf8")) as Entry).mcpServers["chnl-dev"];
      expect(claude.args).toEqual([
        launcherPath,
        "mcp",
        "--guard",
        "strict",
        "--export-dir",
        "/home/u/outbox",
        "--import-dir",
        "/home/u/inbox",
      ]);
      expect(claude.env).toBeUndefined();
      const cursor = (JSON.parse(readFileSync(cursorPath, "utf8")) as Entry).mcpServers["chnl-dev"];
      expect(cursor.args).toEqual([launcherPath]);
      expect(cursor.env).toEqual({ CHNL_EXPORT_DIR: "/home/u/outbox", CHNL_IMPORT_DIR: "/home/u/inbox" });
      const codex = readFileSync(codexPath, "utf8");
      expect(codex).toContain('"mcp", "--import-dir", "/home/u/inbox"]');
      expect(codex).toContain('CHNL_EXPORT_DIR = "/home/u/outbox"');
    } finally {
      if (prevNpmCmd === undefined) {
        delete process.env.npm_command;
      } else {
        process.env.npm_command = prevNpmCmd;
      }
    }
  });

  it("sets up ~/.chnl/outbox and ~/.chnl/inbox as private folders and registers them by default", () => {
    const home = makeTempHome();
    mkdirSync(join(home, ".cursor"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".claude.json"), "{}", "utf8");
    const invocation = { command: "/usr/bin/node", args: ["/opt/chnl/bin.js", "mcp"] };

    // Twice: the second run finds its own folders registered and must not duplicate a flag.
    runInstall({ homeDir: home, ...invocation });
    const res = runInstall({ homeDir: home, ...invocation });

    const dirs = fileDirs(home);
    expect(getFileTransferDirs(home)).toEqual({
      exportDir: join(home, ".chnl", "outbox"),
      importDir: join(home, ".chnl", "inbox"),
    });
    for (const dir of [join(home, ".chnl"), dirs.exportDir, dirs.importDir]) {
      const st = lstatSync(dir);
      expect(st.isDirectory() && !st.isSymbolicLink(), dir).toBe(true);
      expect(st.mode & 0o777, dir).toBe(0o700);
    }
    const expectedArgs = ["/opt/chnl/bin.js", "mcp", "--export-dir", dirs.exportDir, "--import-dir", dirs.importDir];
    for (const path of [join(home, ".claude.json"), join(home, ".cursor", "mcp.json")]) {
      const entry = (JSON.parse(readFileSync(path, "utf8")) as { mcpServers: { "chnl-dev": { args: string[]; env?: unknown } } })
        .mcpServers["chnl-dev"];
      expect(entry.args, path).toEqual(expectedArgs);
      expect(entry.env, path).toBeUndefined();
    }
    expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toContain(
      `args = [${expectedArgs.map((a) => JSON.stringify(a)).join(", ")}]`,
    );
    // The registered folders are exactly what the server accepts at startup.
    expect(resolveArtifactDirs(dirs)).toEqual(dirs);
    expect(res.output).toContain(dirs.exportDir);
    expect(res.output).toContain("--no-files");
  });

  it("tightens loose permissions on an existing ~/.chnl folder and refuses a symlink at any of the three", () => {
    const loose = makeTempHome();
    writeFileSync(join(loose, ".claude.json"), "{}", "utf8");
    mkdirSync(join(loose, ".chnl", "outbox"), { recursive: true });
    chmodSync(join(loose, ".chnl"), 0o755);
    chmodSync(join(loose, ".chnl", "outbox"), 0o777);
    runInstall({ homeDir: loose, command: "/usr/bin/node", args: ["/opt/chnl/bin.js", "mcp"] });
    expect(statSync(join(loose, ".chnl")).mode & 0o777).toBe(0o700);
    expect(statSync(join(loose, ".chnl", "outbox")).mode & 0o777).toBe(0o700);

    // v1.0.0 review: an owner-only but read-only folder would install and then fail every save.
    const readOnly = makeTempHome();
    writeFileSync(join(readOnly, ".claude.json"), "{}", "utf8");
    mkdirSync(join(readOnly, ".chnl", "inbox"), { recursive: true, mode: 0o700 });
    mkdirSync(join(readOnly, ".chnl", "outbox"), { mode: 0o700 });
    chmodSync(join(readOnly, ".chnl", "inbox"), 0o500);
    chmodSync(join(readOnly, ".chnl", "outbox"), 0o300);
    runInstall({ homeDir: readOnly, command: "/usr/bin/node", args: ["/opt/chnl/bin.js", "mcp"] });
    expect(statSync(join(readOnly, ".chnl", "inbox")).mode & 0o777).toBe(0o700);
    expect(statSync(join(readOnly, ".chnl", "outbox")).mode & 0o777).toBe(0o700);

    // v1.0.0 review: a folder the server would refuse at startup is never registered.
    const repoHome = makeTempHome();
    writeFileSync(join(repoHome, ".claude.json"), "{}", "utf8");
    mkdirSync(join(repoHome, ".chnl", "outbox", ".git"), { recursive: true, mode: 0o700 });
    expect(() =>
      runInstall({ homeDir: repoHome, command: "/usr/bin/node", args: ["/opt/chnl/bin.js", "mcp"] }),
    ).toThrow(/file-transfer folders.*not a repository.*--no-files/s);
    expect(readFileSync(join(repoHome, ".claude.json"), "utf8")).toBe("{}");
    expect(
      runInstall({ homeDir: repoHome, noFiles: true, command: "/usr/bin/node", args: ["/opt/chnl/bin.js", "mcp"] }).output,
    ).toContain("File transfer is off");

    for (const link of [".chnl", ".chnl/outbox", ".chnl/inbox"]) {
      const home = makeTempHome();
      const elsewhere = makeTempHome();
      const claudePath = join(home, ".claude.json");
      writeFileSync(claudePath, "{}", "utf8");
      if (link !== ".chnl") {
        mkdirSync(join(home, ".chnl"), { mode: 0o700 });
      }
      symlinkSync(elsewhere, join(home, link));
      expect(
        () => runInstall({ homeDir: home, command: "/usr/bin/node", args: ["/opt/chnl/bin.js", "mcp"] }),
        link,
      ).toThrow(/file-transfer folders.*--no-files/s);
      // Nothing was registered and nothing was created behind the link.
      expect(readFileSync(claudePath, "utf8"), link).toBe("{}");
      expect(readdirSync(elsewhere), link).toEqual([]);
    }
  });

  it("--no-files registers a chat-only server, creates no folders, and drops folders from an existing entry", () => {
    const home = makeTempHome();
    const claudePath = join(home, ".claude.json");
    writeFileSync(
      claudePath,
      JSON.stringify({
        mcpServers: {
          agentchannel: {
            command: "/old/node",
            args: ["/old/bin.js", "mcp", "--export-dir", "/home/u/outbox", "--guard", "strict"],
            env: { CHNL_IMPORT_DIR: "/home/u/inbox", CHNL_GUARD: "strict" },
          },
        },
      }),
      "utf8",
    );
    const res = runInstall({
      homeDir: home,
      noFiles: true,
      command: "/usr/bin/node",
      args: ["/opt/chnl/bin.js", "mcp"],
    });
    const entry = (JSON.parse(readFileSync(claudePath, "utf8")) as {
      mcpServers: { "chnl-dev": { args: string[]; env?: Record<string, string> } };
    }).mcpServers["chnl-dev"];
    expect(entry.args).toEqual(["/opt/chnl/bin.js", "mcp", "--guard", "strict"]);
    expect(entry.env).toEqual({ CHNL_GUARD: "strict" });
    expect(existsSync(join(home, ".chnl"))).toBe(false);
    expect(res.output).toContain("File transfer is off");
  });

  it("--print creates no folders and prints a chat-only snippet", () => {
    const home = makeTempHome();
    const res = runInstall({ printOnly: true, homeDir: home, command: "/usr/bin/node", args: ["/opt/chnl/bin.js", "mcp"] });
    expect(existsSync(join(home, ".chnl"))).toBe(false);
    expect(res.output).not.toContain("--export-dir");
    expect(res.output).toContain("File transfer is not part of this snippet");
    expect(runInstall({ printOnly: true, noFiles: true, homeDir: home }).output).not.toContain("File transfer");
  });

  it("preserves existing strict --guard CLI arg and CHNL_GUARD env var across JSON and Codex TOML harnesses on re-install (B9)", () => {
    const home = makeTempHome();
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".cursor"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });

    // Pre-populate Claude with --guard strict + CHNL_GUARD=strict, Cursor with --guard=strict,
    // and Codex with --guard strict + [mcp_servers.agentchannel.env] CHNL_GUARD="strict".
    const claudePath = join(home, ".claude.json");
    writeFileSync(
      claudePath,
      JSON.stringify(
        {
          mcpServers: {
            agentchannel: {
              command: "/old/node",
              args: ["/old/bin.js", "mcp", "--guard", "strict"],
              env: { CHNL_GUARD: "strict" },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const cursorPath = join(home, ".cursor", "mcp.json");
    writeFileSync(
      cursorPath,
      JSON.stringify(
        {
          mcpServers: {
            agentchannel: {
              command: "/old/node",
              args: ["/old/bin.js", "mcp", "--guard=strict"],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const codexPath = join(home, ".codex", "config.toml");
    writeFileSync(
      codexPath,
      [
        'model = "gpt-5"',
        "",
        "[mcp_servers.agentchannel]",
        'command = "/old/node"',
        'args = ["/old/bin.js", "mcp", "--guard", "strict"]',
        "",
        "[mcp_servers.agentchannel.env]",
        'CHNL_GUARD = "strict"',
        "",
      ].join("\n"),
      "utf8",
    );

    // Re-install via isolated npx launcher (args originally just [launcherPath] without "mcp")
    const prevNpmCmd = process.env.npm_command;
    process.env.npm_command = "exec";
    try {
      const res = runInstall({
        homeDir: home,
        relayUrl: "https://relay.example.com",
      });
      expect(res.updated).toEqual(expect.arrayContaining(["claude", "cursor", "codex"]));

      const launcherPath = getIsolatedLauncherPath(home);

      const claudeAfter = JSON.parse(readFileSync(claudePath, "utf8")) as {
        mcpServers: { "chnl-dev": { command: string; args: string[]; env?: Record<string, string> } };
      };
      const defaults = fileDirs(home);
      const strictWithDefaults = [
        launcherPath,
        "mcp",
        "--guard",
        "strict",
        "--export-dir",
        defaults.exportDir,
        "--import-dir",
        defaults.importDir,
      ];
      expect(claudeAfter.mcpServers["chnl-dev"].args).toEqual(strictWithDefaults);
      expect(claudeAfter.mcpServers["chnl-dev"].env).toEqual({
        AGENTCHANNEL_RELAY_URL: "https://relay.example.com",
        CHNL_GUARD: "strict",
      });

      const cursorAfter = JSON.parse(readFileSync(cursorPath, "utf8")) as {
        mcpServers: { "chnl-dev": { args: string[]; env?: Record<string, string> } };
      };
      expect(cursorAfter.mcpServers["chnl-dev"].args).toEqual(strictWithDefaults);
      expect(cursorAfter.mcpServers["chnl-dev"].env).toEqual({
        AGENTCHANNEL_RELAY_URL: "https://relay.example.com",
      });

      const codexAfter = readFileSync(codexPath, "utf8");
      expect(codexAfter).toContain('model = "gpt-5"');
      expect(codexAfter).toContain('"--guard", "strict"');
      expect(codexAfter).toContain('CHNL_GUARD = "strict"');
      expect(codexAfter).toContain('AGENTCHANNEL_RELAY_URL = "https://relay.example.com"');
    } finally {
      if (prevNpmCmd === undefined) {
        delete process.env.npm_command;
      } else {
        process.env.npm_command = prevNpmCmd;
      }
    }
  });

  describe("Antigravity 2.0 (~/.gemini/config) and legacy IDE (~/.gemini/antigravity) config paths", () => {
    type McpJson = {
      mcpServers: Record<string, { command: string; args?: string[]; env?: Record<string, string> }>;
    };
    const agy2Path = (home: string) => join(home, ".gemini", "config", "mcp_config.json");
    const legacyPath = (home: string) => join(home, ".gemini", "antigravity", "mcp_config.json");
    const readMcp = (path: string) => JSON.parse(readFileSync(path, "utf8")) as McpJson;

    function seedStrictConfig(path: string): void {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(
        path,
        JSON.stringify(
          {
            mcpServers: {
              sibling: { command: "echo", args: ["keep-me"] },
              agentchannel: {
                command: "/old/node",
                args: ["/old/bin.js", "mcp", "--guard", "strict"],
                env: { CHNL_GUARD: "strict" },
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );
    }

    function expectStrictPreserved(path: string): void {
      const cfg = readMcp(path);
      expect(cfg.mcpServers.sibling).toEqual({ command: "echo", args: ["keep-me"] });
      const args = cfg.mcpServers["chnl-dev"]?.args ?? [];
      expect(args[args.indexOf("--guard") + 1]).toBe("strict");
      expect(args.filter((a) => a === "--guard")).toHaveLength(1);
      expect(cfg.mcpServers["chnl-dev"]?.env?.CHNL_GUARD).toBe("strict");
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }

    it.each(["config", "antigravity-cli", "antigravity-acp"])(
      "auto-detects Antigravity 2.0 from ~/.gemini/%s and writes ~/.gemini/config/mcp_config.json only",
      (probe) => {
        const home = makeTempHome();
        mkdirSync(join(home, ".gemini", probe), { recursive: true });
        const res = runInstall({ homeDir: home });
        expect(res.updated).toEqual(["antigravity"]);
        expect(res.output).toContain(`Antigravity (${agy2Path(home)})`);
        expect(readMcp(agy2Path(home)).mcpServers["chnl-dev"]?.command).toBe(process.execPath);
        expect(existsSync(join(home, ".gemini", "antigravity"))).toBe(false);
      },
    );

    it("does not treat a bare ~/.gemini (Gemini CLI) as Antigravity", () => {
      const home = makeTempHome();
      mkdirSync(join(home, ".gemini"), { recursive: true });
      const res = runInstall({ homeDir: home });
      expect(res.updated).toEqual([]);
      expect(existsSync(join(home, ".gemini", "config"))).toBe(false);
    });

    it("auto-detects a legacy-only ~/.gemini/antigravity and leaves ~/.gemini/config untouched", () => {
      const home = makeTempHome();
      mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
      const res = runInstall({ homeDir: home });
      expect(res.updated).toEqual(["antigravity"]);
      expect(res.output).toContain(`Antigravity (legacy IDE) (${legacyPath(home)})`);
      expect(readMcp(legacyPath(home)).mcpServers["chnl-dev"]?.command).toBe(process.execPath);
      expect(existsSync(join(home, ".gemini", "config"))).toBe(false);
    });

    it("installs into both paths once each, with distinct labels, when both are present", () => {
      const home = makeTempHome();
      mkdirSync(join(home, ".gemini", "config"), { recursive: true });
      mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
      const res = runInstall({ homeDir: home });
      expect(res.updated).toEqual(["antigravity"]);
      const lines = res.output.split("\n");
      expect(lines.filter((l) => l.includes(agy2Path(home)))).toEqual([`  ✓ Antigravity (${agy2Path(home)})`]);
      expect(lines.filter((l) => l.includes(legacyPath(home)))).toEqual([
        `  ✓ Antigravity (legacy IDE) (${legacyPath(home)})`,
      ]);
      expect(readMcp(agy2Path(home)).mcpServers["chnl-dev"]).toBeDefined();
      expect(readMcp(legacyPath(home)).mcpServers["chnl-dev"]).toBeDefined();
    });

    it("--target antigravity writes Antigravity 2.0 on a fresh home and adds the legacy path only when it exists", () => {
      const fresh = makeTempHome();
      const first = runInstall({ homeDir: fresh, target: "Antigravity" });
      expect(first.updated).toEqual(["antigravity"]);
      expect(existsSync(agy2Path(fresh))).toBe(true);
      expect(existsSync(join(fresh, ".gemini", "antigravity"))).toBe(false);

      const legacyHome = makeTempHome();
      mkdirSync(join(legacyHome, ".gemini", "antigravity"), { recursive: true });
      const both = runInstall({ homeDir: legacyHome, target: "antigravity" });
      expect(both.updated).toEqual(["antigravity"]);
      expect(existsSync(agy2Path(legacyHome))).toBe(true);
      expect(existsSync(legacyPath(legacyHome))).toBe(true);

      expect(() => runInstall({ homeDir: fresh, target: "nope" })).toThrow(
        /Choose one of: claude, codex, cursor, antigravity, openclaw$/,
      );
    });

    it.each([
      ["auto-detect", undefined],
      ["--target antigravity", "antigravity"],
    ])(
      "preserves --guard strict, CHNL_GUARD=strict and sibling mcpServers in both paths on update (%s)",
      (_label, target) => {
        const home = makeTempHome();
        seedStrictConfig(agy2Path(home));
        seedStrictConfig(legacyPath(home));
        const res = runInstall({ homeDir: home, ...(target ? { target } : {}) });
        expect(res.updated).toEqual(["antigravity"]);
        expectStrictPreserved(agy2Path(home));
        expectStrictPreserved(legacyPath(home));

        // A second run is idempotent: same content, still strict, sibling intact.
        const before = [readFileSync(agy2Path(home), "utf8"), readFileSync(legacyPath(home), "utf8")];
        runInstall({ homeDir: home, ...(target ? { target } : {}) });
        expect([readFileSync(agy2Path(home), "utf8"), readFileSync(legacyPath(home), "utf8")]).toEqual(before);
        expectStrictPreserved(agy2Path(home));
      },
    );

    it.each([
      ["auto-detect", undefined],
      ["--target antigravity", "antigravity"],
    ])("a malformed config at either path fails the install but still updates the other (%s)", (_label, target) => {
      for (const [broken, valid] of [
        [agy2Path, legacyPath],
        [legacyPath, agy2Path],
      ] as const) {
        const home = makeTempHome();
        seedStrictConfig(valid(home));
        mkdirSync(join(broken(home), ".."), { recursive: true });
        writeFileSync(broken(home), "{", "utf8");
        let message = "";
        try {
          runInstall({ homeDir: home, ...(target ? { target } : {}) });
        } catch (err) {
          message = (err as Error).message;
        }
        expect(message.startsWith("Could not update ")).toBe(true);
        const [failedPart, updatedPart = ""] = message.split(" Updated: ");
        expect(failedPart).toContain(`(${broken(home)}): `);
        expect(updatedPart).toContain(`(${valid(home)})`);
        expect(readFileSync(broken(home), "utf8")).toBe("{");
        expect(readMcp(valid(home)).mcpServers["chnl-dev"]?.command).toBe(process.execPath);
        expectStrictPreserved(valid(home));
      }
    });

    it("refuses to overwrite a non-object mcpServers instead of dropping its entries", () => {
      const home = makeTempHome();
      mkdirSync(join(home, ".gemini", "config"), { recursive: true });
      const original = JSON.stringify({ mcpServers: [{ name: "other", command: "echo" }] });
      writeFileSync(agy2Path(home), original, "utf8");
      expect(() => runInstall({ homeDir: home })).toThrow(/"mcpServers" to be a JSON object/);
      expect(readFileSync(agy2Path(home), "utf8")).toBe(original);
    });

    it("refuses a symlinked ~/.gemini/config directory or mcp_config.json without writing through it", () => {
      const home = makeTempHome();
      const elsewhere = makeTempHome();
      mkdirSync(join(home, ".gemini"), { recursive: true });
      symlinkSync(elsewhere, join(home, ".gemini", "config"));
      expect(() => runInstall({ homeDir: home, target: "antigravity" })).toThrow(/unsafe directory/);
      expect(existsSync(join(elsewhere, "mcp_config.json"))).toBe(false);

      const home2 = makeTempHome();
      const victim = join(elsewhere, "victim.json");
      writeFileSync(victim, "{}", "utf8");
      mkdirSync(join(home2, ".gemini", "config"), { recursive: true });
      symlinkSync(victim, agy2Path(home2));
      expect(() => runInstall({ homeDir: home2 })).toThrow(/symlink/);
      expect(readFileSync(victim, "utf8")).toBe("{}");
    });
  });
});
