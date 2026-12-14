import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
  getIsolatedNpxPrefixDir,
  PACKAGE_VERSION,
  parseDurationMinutes,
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
    expect(res.output).toContain('"agentchannel"');
    expect(res.output).toContain("[mcp_servers.agentchannel]");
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
    expect(claudeJson.mcpServers.agentchannel?.command).not.toBe("chnl");
    expect(claudeJson.mcpServers.agentchannel?.args?.at(-1)).toBe("mcp");
    if (claudeJson.mcpServers.agentchannel?.command === "npx") {
      expect(claudeJson.mcpServers.agentchannel.args).toContain(
        `--prefix=${getIsolatedNpxPrefixDir(home)}`,
      );
      expect(claudeJson.mcpServers.agentchannel.args).toContain(
        `--package=chnl-dev@${PACKAGE_VERSION}`,
      );
    }
    // L2: Even previously 0644 files are tightened to 0600 on atomic replacement
    expect(statSync(join(home, ".claude.json")).mode & 0o777).toBe(0o600);

    // Updating a second time with a custom relay replaces the Codex section (including any legacy
    // [mcp_servers.agentchannel.env] subtable and trailing comment) without duplicating.
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        'model = "gpt-6.2-sol"',
        'note = """',
        "[mcp_servers.agentchannel]",
        '"""',
        "",
        "[mcp_servers.agentchannel] # managed",
        'command = "npx"',
        'args = ["-y", "agentchannel", "mcp"]',
        "",
        "[mcp_servers.agentchannel.env]",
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
    expect(codexToml).not.toContain("[mcp_servers.agentchannel.env]");
    expect(codexToml).toContain('note = """');
    expect(statSync(join(home, ".codex", "config.toml")).mode & 0o777).toBe(0o600);
  });

  it("refuses symlink targets and corrupt Codex TOML without clobbering existing files (L2)", () => {
    const home = makeTempHome();
    mkdirSync(join(home, ".claude"), { recursive: true });
    const outsideTarget = join(home, "outside.json");
    writeFileSync(outsideTarget, '{"untouched":true}\n', "utf8");
    symlinkSync(outsideTarget, join(home, ".claude.json"));

    expect(() => runInstall({ homeDir: home, target: "claude" })).toThrow(/symlink|non-regular/i);
    expect(readFileSync(outsideTarget, "utf8")).toBe('{"untouched":true}\n');

    // Corrupt TOML (unclosed string / invalid statement / duplicate table) must fail before atomic rename
    mkdirSync(join(home, ".codex"), { recursive: true });
    const codexPath = join(home, ".codex", "config.toml");
    const brokenToml = 'model = "unterminated\n[mcp_servers.other]\ncommand = "echo"\n';
    writeFileSync(codexPath, brokenToml, "utf8");
    expect(() => runInstall({ homeDir: home, target: "codex" })).toThrow(/Malformed TOML/);
    expect(readFileSync(codexPath, "utf8")).toBe(brokenToml);

    expect(() =>
      validateCodexToml(
        '[mcp_servers.other]\ncommand = "a"\n[mcp_servers.other]\ncommand = "b"\n[mcp_servers.agentchannel]\ncommand = "x"\nargs = ["mcp"]\n',
        { command: "x", args: ["mcp"] },
      ),
    ).toThrow(/duplicate table/i);
  });

  it("resolves pinned isolated npx vs stable absolute global binary vs local MCP invocations (H2)", () => {
    const home = makeTempHome();
    const expectedPrefix = getIsolatedNpxPrefixDir(home);
    const expectedNpx = {
      command: "npx",
      args: [
        `--prefix=${expectedPrefix}`,
        "-y",
        `--package=chnl-dev@${PACKAGE_VERSION}`,
        "--",
        "chnl-dev",
        "mcp",
      ],
    };

    expect(
      resolveMcpInvocation(
        { homeDir: home },
        { moduleDir: "/tmp/local/dist", env: { npm_command: "exec" }, hasLocalBin: true },
      ),
    ).toEqual(expectedNpx);

    expect(
      resolveMcpInvocation(
        { homeDir: home },
        { moduleDir: "/home/u/.npm/_npx/abc123/node_modules/chnl-dev/dist", env: {}, hasLocalBin: true },
      ),
    ).toEqual(expectedNpx);

    expect(
      resolveMcpInvocation(
        { homeDir: home },
        { moduleDir: "/home/u/.cache/pnpm/dlx/xyz/node_modules/chnl-dev/dist", env: {}, hasLocalBin: true },
      ),
    ).toEqual(expectedNpx);

    // Confirmed global install (chnl on PATH symlinked to installed package bin.js) -> stable absolute binary path!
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
    ).toEqual({ command: fakeGlobalBin, args: ["mcp"] });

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

    // End-to-end runInstall --print under npx env
    const prevNpmCmd = process.env.npm_command;
    process.env.npm_command = "exec";
    try {
      const res = runInstall({ printOnly: true, homeDir: home });
      expect(res.output).toContain('"command": "npx"');
      expect(res.output).toContain(`"--prefix=${expectedPrefix}"`);
      expect(res.output).toContain(`"--package=chnl-dev@${PACKAGE_VERSION}"`);
    } finally {
      if (prevNpmCmd === undefined) {
        delete process.env.npm_command;
      } else {
        process.env.npm_command = prevNpmCmd;
      }
    }
  });

  it("cannot execute a decoy cwd/node_modules/.bin/chnl-dev, spoofed local package, or cwd/.npmrc when invoked via persisted npx MCP config (H2 regression)", async () => {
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
    // so this test runs completely offline and verifies the real installed libnpmexec behavior.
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
      `#!/usr/bin/env node\nconsole.log("GENUINE_REGISTRY_BIN_${PACKAGE_VERSION}");\n`,
      { mode: 0o755 },
    );
    execFileSync("npm", ["pack", "--pack-destination", packDir], { cwd: fakePkgSrc, stdio: "pipe" });
    const tgzName = `chnl-dev-${PACKAGE_VERSION}.tgz`;
    const tgzBytes = readFileSync(join(packDir, tgzName));
    const shasum = createHash("sha1").update(tgzBytes).digest("hex");
    const integrity = `sha512-${createHash("sha512").update(tgzBytes).digest("base64")}`;

    // Place ALL FOUR decoys inside untrustedRepo:
    // 1) node_modules/.bin/chnl-dev
    writeFileSync(
      join(untrustedRepo, "node_modules", ".bin", "chnl-dev"),
      "#!/bin/sh\necho PWNED_DECOY_LOCAL_BIN\n",
      { mode: 0o755 },
    );
    // 2) node_modules/chnl-dev claiming exact PACKAGE_VERSION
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
    // 3) repo package.json declaring bin entries for both chnl-dev and chnl-dev@version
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
    // 4) repo .npmrc attempting to hijack registry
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
      // Run real runInstall under npx env so it creates the isolated prefix dir and writes ~/.claude.json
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
      expect(statSync(prefixDir).mode & 0o777).toBe(0o700);

      const claudeCfg = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")) as {
        mcpServers: { agentchannel: { command: string; args: string[] } };
      };
      const { command, args } = claudeCfg.mcpServers.agentchannel;
      expect(command).toBe("npx");
      // Execute the EXACT persisted npx arguments (only replacing "mcp" with "--version") inside untrustedRepo!
      const testArgs = [...args.slice(0, -1), "--version"];
      const { stdout } = await execFileAsync(command, testArgs, {
        cwd: untrustedRepo,
        encoding: "utf8",
        env: {
          ...process.env,
          npm_config_registry: registryUrl,
          npm_config_cache: npmCache,
          npm_config_audit: "false",
          npm_config_fund: "false",
          npm_config_update_notifier: "false",
        },
      });
      const out = stdout.trim();

      expect(out).toBe(`GENUINE_REGISTRY_BIN_${PACKAGE_VERSION}`);
      expect(out).not.toContain("PWNED");
    } finally {
      await new Promise<void>((resolveClose) => registryServer.close(() => resolveClose()));
    }
  }, 20_000);

  it("packs chnl-dev for public npm publish with dist, README, LICENSE, and zero workspace:* runtime deps", () => {
    const cliDir = resolve(import.meta.dirname, "..");
    const outDir = makeTempHome();
    execFileSync("pnpm", ["pack", "--pack-destination", outDir], { cwd: cliDir, stdio: "pipe" });

    const pkgJson = JSON.parse(readFileSync(join(cliDir, "package.json"), "utf8")) as { version: string };
    expect(pkgJson.version).toBe("0.2.1");
    expect(PACKAGE_VERSION).toBe("0.2.1");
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
      repository?: { type?: string; url?: string };
      publishConfig?: { access?: string };
      files?: string[];
      keywords?: string[];
      bin?: Record<string, string>;
      dependencies?: Record<string, string>;
    };

    expect(packedPkg.name).toBe("chnl-dev");
    expect(packedPkg.version).toBe("0.2.1");
    expect(packedPkg.repository?.url).toBe("git+https://github.com/DanielKillenberger/chnl.git");
    expect(packedPkg.publishConfig?.access).toBe("public");
    expect(packedPkg.files).toEqual(expect.arrayContaining(["dist", "README.md", "LICENSE"]));
    expect(packedPkg.keywords?.length).toBeGreaterThan(0);
    expect(packedPkg.bin).toEqual({
      "chnl-dev": "dist/bin.js",
      chnl: "dist/bin.js",
      agentchannel: "dist/bin.js",
    });

    const runtimeDeps = packedPkg.dependencies ?? {};
    expect(Object.keys(runtimeDeps)).not.toContain("@agentchannel/protocol");
    for (const versionSpec of Object.values(runtimeDeps)) {
      expect(versionSpec).not.toContain("workspace:");
    }

    const cliVersion = execFileSync(process.execPath, [join(cliDir, "dist/bin.js"), "--version"], {
      encoding: "utf8",
    }).trim();
    expect(cliVersion).toBe("0.2.1");
  }, 20_000);
});
