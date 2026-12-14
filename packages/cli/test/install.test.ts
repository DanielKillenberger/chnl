import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PACKAGE_VERSION, parseDurationMinutes, resolveMcpInvocation, runInstall } from "../src/index.js";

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

  it("prints JSON and TOML MCP config snippets with --print without touching files", () => {
    const home = makeTempHome();
    const res = runInstall({ printOnly: true, homeDir: home, relayUrl: "https://chat.example.com" });
    expect(res.updated).toEqual([]);
    expect(res.output).toContain('"agentchannel"');
    expect(res.output).toContain("[mcp_servers.agentchannel]");
    expect(res.output).toContain("https://chat.example.com");
  });

  it("detects and idempotently updates Claude, Codex, Cursor, Antigravity, and OpenClaw configs", () => {
    const home = makeTempHome();
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { existing: { command: "echo" } } }, null, 2),
      "utf8",
    );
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
    expect(claudeJson.mcpServers.agentchannel?.command).not.toBe("npx");
    expect(claudeJson.mcpServers.agentchannel?.args?.at(-1)).toBe("mcp");

    // Updating a second time with a custom relay replaces the Codex section without duplicating
    // even if a trailing comment is present, and preserves strict 0600 file permissions.
    chmodSync(join(home, ".claude.json"), 0o600);
    writeFileSync(
      join(home, ".codex", "config.toml"),
      'model = "gpt-6.2-sol"\n\n[mcp_servers.agentchannel] # managed\ncommand = "npx"\nargs = ["-y", "agentchannel", "mcp"]\n\n[mcp_servers.other]\ncommand = "echo"\n',
      "utf8",
    );
    chmodSync(join(home, ".codex", "config.toml"), 0o600);
    const second = runInstall({ homeDir: home, target: "codex", relayUrl: "https://relay.test" });
    expect(second.updated).toEqual(["codex"]);
    const codexToml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(codexToml.match(/\[mcp_servers\.agentchannel\]/g)?.length).toBe(1);
    expect(codexToml).toContain("[mcp_servers.other]");
    expect(codexToml).toContain("https://relay.test");
    expect(statSync(join(home, ".codex", "config.toml")).mode & 0o777).toBe(0o600);

    runInstall({ homeDir: home, target: "claude" });
    expect(statSync(join(home, ".claude.json")).mode & 0o777).toBe(0o600);
  });

  it("resolves npx vs global vs local MCP invocations cleanly", () => {
    expect(
      resolveMcpInvocation({}, { moduleDir: "/tmp/local/dist", env: { npm_command: "exec" }, hasLocalBin: true }),
    ).toEqual({ command: "npx", args: ["-y", "chnl-dev", "mcp"] });

    expect(
      resolveMcpInvocation(
        {},
        { moduleDir: "/home/u/.npm/_npx/abc123/node_modules/chnl-dev/dist", env: {}, hasLocalBin: true },
      ),
    ).toEqual({ command: "npx", args: ["-y", "chnl-dev", "mcp"] });

    expect(
      resolveMcpInvocation(
        {},
        { moduleDir: "/home/u/.cache/pnpm/dlx/xyz/node_modules/chnl-dev/dist", env: {}, hasLocalBin: true },
      ),
    ).toEqual({ command: "npx", args: ["-y", "chnl-dev", "mcp"] });

    // Confirmed global install (chnl on PATH symlinked to installed package bin.js) -> chnl mcp
    const fakeGlobalRoot = makeTempHome();
    const fakeGlobalBinDir = join(fakeGlobalRoot, "bin");
    const fakeGlobalPkgDist = join(fakeGlobalRoot, "lib", "node_modules", "chnl-dev", "dist");
    mkdirSync(fakeGlobalBinDir, { recursive: true });
    mkdirSync(fakeGlobalPkgDist, { recursive: true });
    const fakeGlobalBinJs = join(fakeGlobalPkgDist, "bin.js");
    writeFileSync(fakeGlobalBinJs, "#!/usr/bin/env node\n", "utf8");
    chmodSync(fakeGlobalBinJs, 0o755);
    symlinkSync(fakeGlobalBinJs, join(fakeGlobalBinDir, "chnl"));

    expect(
      resolveMcpInvocation(
        {},
        { moduleDir: fakeGlobalPkgDist, env: { PATH: fakeGlobalBinDir }, hasLocalBin: true },
      ),
    ).toEqual({ command: "chnl", args: ["mcp"] });

    // Shadowed earlier executable on PATH keeps absolute bin.js invocation
    const shadowBinDir = join(makeTempHome(), "bin");
    mkdirSync(shadowBinDir, { recursive: true });
    const shadowBin = join(shadowBinDir, "chnl");
    writeFileSync(shadowBin, "#!/bin/sh\necho other\n", "utf8");
    chmodSync(shadowBin, 0o755);
    expect(
      resolveMcpInvocation(
        {},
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
        {},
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
        {},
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
        {},
        { moduleDir: "/app/node_modules/chnl-dev/dist", env: { PATH: "/usr/bin" }, hasLocalBin: true },
      ),
    ).toEqual({ command: process.execPath, args: ["/app/node_modules/chnl-dev/dist/bin.js", "mcp"] });

    // Local repo checkout under a user directory named "dlx" is not mistaken for pnpm dlx
    expect(
      resolveMcpInvocation({}, { moduleDir: "/home/dlx/chnl/packages/cli/dist", env: {}, hasLocalBin: true }),
    ).toEqual({ command: process.execPath, args: ["/home/dlx/chnl/packages/cli/dist/bin.js", "mcp"] });

    // End-to-end runInstall --print under npx env
    const prevNpmCmd = process.env.npm_command;
    process.env.npm_command = "exec";
    try {
      const res = runInstall({ printOnly: true, homeDir: makeTempHome() });
      expect(res.output).toContain('"command": "npx"');
      expect(res.output).toContain('"chnl-dev"');
    } finally {
      if (prevNpmCmd === undefined) {
        delete process.env.npm_command;
      } else {
        process.env.npm_command = prevNpmCmd;
      }
    }
  });

  it("packs chnl-dev for public npm publish with dist, README, LICENSE, and zero workspace:* runtime deps", () => {
    const cliDir = resolve(import.meta.dirname, "..");
    const outDir = makeTempHome();
    execFileSync("pnpm", ["pack", "--pack-destination", outDir], { cwd: cliDir, stdio: "pipe" });

    const pkgJson = JSON.parse(readFileSync(join(cliDir, "package.json"), "utf8")) as { version: string };
    expect(pkgJson.version).toBe("0.2.0");
    expect(PACKAGE_VERSION).toBe("0.2.0");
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
    expect(packedPkg.version).toBe("0.2.0");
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
    expect(cliVersion).toBe("0.2.0");
  }, 20_000);
});
