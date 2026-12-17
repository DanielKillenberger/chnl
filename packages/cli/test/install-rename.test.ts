// Issue #36: the MCP server is registered as `chnl-dev` (not `agentchannel`), its npx launcher lives
// at ~/.chnl/npx/mcp-launcher.mjs, and re-running install migrates 1.1.0 configs without ever
// lowering a strict guard.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";
import { getIsolatedLauncherPath, runInstall } from "../src/index.js";

type Entry = { command: string; args: string[]; env?: Record<string, string> };
type McpJson = { mcpServers: Record<string, Entry> };

describe("MCP server key chnl-dev and ~/.chnl/npx launcher (issue #36)", () => {
  const dirs: string[] = [];
  function makeTempHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "ac-rename-"));
    dirs.push(dir);
    return dir;
  }
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** Run as `npx -y chnl-dev install` does, so the isolated launcher is registered. */
  function viaNpx<T>(fn: () => T): T {
    const prev = process.env.npm_command;
    process.env.npm_command = "exec";
    try {
      return fn();
    } finally {
      if (prev === undefined) delete process.env.npm_command;
      else process.env.npm_command = prev;
    }
  }

  const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as McpJson;
  const readToml = (path: string) =>
    parseToml(readFileSync(path, "utf8")) as { mcp_servers: Record<string, Entry> } & Record<string, unknown>;
  const guardOf = (entry: Entry) => entry.args[entry.args.indexOf("--guard") + 1];

  const claude = (home: string) => join(home, ".claude.json");
  const cursor = (home: string) => join(home, ".cursor", "mcp.json");
  const codex = (home: string) => join(home, ".codex", "config.toml");
  const agy2 = (home: string) => join(home, ".gemini", "config", "mcp_config.json");
  const agyLegacy = (home: string) => join(home, ".gemini", "antigravity", "mcp_config.json");
  const legacyLauncher = (home: string) => join(home, ".agentchannel", "npx", "mcp-launcher.mjs");

  function seedLegacyLauncher(home: string): void {
    mkdirSync(join(home, ".agentchannel", "npx"), { recursive: true, mode: 0o700 });
    writeFileSync(legacyLauncher(home), "// old launcher\n", { mode: 0o600 });
  }

  it("a fresh npx install registers chnl-dev in Claude, Cursor, Codex and both Antigravity paths with the ~/.chnl/npx launcher", () => {
    const home = makeTempHome();
    for (const dir of [".claude", ".cursor", ".codex", ".gemini/config", ".gemini/antigravity"]) {
      mkdirSync(join(home, dir), { recursive: true });
    }
    const res = viaNpx(() => runInstall({ homeDir: home }));

    const launcher = join(home, ".chnl", "npx", "mcp-launcher.mjs");
    expect(getIsolatedLauncherPath(home)).toBe(launcher);
    expect(readFileSync(launcher, "utf8")).toContain(`const prefixDir = ${JSON.stringify(join(home, ".chnl", "npx"))};`);
    expect(existsSync(join(home, ".agentchannel"))).toBe(false);

    expect(res.updated.sort()).toEqual(["antigravity", "claude", "codex", "cursor"]);
    expect(res.output.split("\n")[0]).toBe("Installed chnl-dev MCP server:");
    expect(res.output).not.toContain("agentchannel");

    for (const path of [claude(home), cursor(home), agy2(home), agyLegacy(home)]) {
      const servers = readJson(path).mcpServers;
      expect(Object.keys(servers), path).toEqual(["chnl-dev"]);
      expect(servers["chnl-dev"]!.command, path).toBe(process.execPath);
      expect(servers["chnl-dev"]!.args.slice(0, 2), path).toEqual([launcher, "mcp"]);
    }
    const toml = readFileSync(codex(home), "utf8");
    expect(toml).toContain("[mcp_servers.chnl-dev]");
    const servers = readToml(codex(home)).mcp_servers;
    expect(Object.keys(servers)).toEqual(["chnl-dev"]);
    expect(servers["chnl-dev"]!.args.slice(0, 2)).toEqual([launcher, "mcp"]);
  });

  it("--print shows the chnl-dev key in both the JSON and the TOML snippet", () => {
    const res = runInstall({
      printOnly: true,
      homeDir: makeTempHome(),
      relayUrl: "https://relay.example",
      command: "/usr/bin/node",
      args: ["/opt/chnl/bin.js", "mcp"],
    });
    expect(res.output).toContain("Add chnl-dev to your MCP client config:");
    const json = res.output.slice(res.output.indexOf("{"), res.output.indexOf("\n}\n") + 2);
    expect(JSON.parse(json)).toEqual({
      mcpServers: {
        "chnl-dev": {
          command: "/usr/bin/node",
          args: ["/opt/chnl/bin.js", "mcp"],
          env: { AGENTCHANNEL_RELAY_URL: "https://relay.example" },
        },
      },
    });
    const tomlStart = res.output.indexOf("[mcp_servers.chnl-dev]");
    const toml = res.output.slice(tomlStart, res.output.indexOf("\n\n", tomlStart));
    expect(parseToml(toml)).toEqual({
      mcp_servers: {
        "chnl-dev": {
          command: "/usr/bin/node",
          args: ["/opt/chnl/bin.js", "mcp"],
          env: { AGENTCHANNEL_RELAY_URL: "https://relay.example" },
        },
      },
    });
    expect(res.output).not.toMatch(/\bagentchannel\b/);
  });

  describe("JSON migration from a legacy agentchannel entry", () => {
    const cases: Array<[string, Record<string, Entry>]> = [
      [
        "legacy strict only",
        { agentchannel: { command: "/old/node", args: ["/old/bin.js", "mcp", "--guard", "strict"], env: { CHNL_GUARD: "strict" } } },
      ],
      [
        "chnl-dev standard + legacy strict",
        {
          "chnl-dev": { command: "/old/node", args: ["/old/bin.js", "mcp", "--guard", "standard"] },
          agentchannel: { command: "/old/node", args: ["/old/bin.js", "mcp"], env: { CHNL_GUARD: "strict" } },
        },
      ],
      [
        "chnl-dev strict + legacy standard",
        {
          agentchannel: { command: "/old/node", args: ["/old/bin.js", "mcp", "--guard=standard"], env: { CHNL_GUARD: "standard" } },
          "chnl-dev": { command: "/old/node", args: ["/old/bin.js", "mcp", "--guard=strict"] },
        },
      ],
    ];

    it.each(cases)("%s: removes agentchannel, keeps other servers, and never downgrades strict", (_label, seeded) => {
      const home = makeTempHome();
      mkdirSync(join(home, ".cursor"), { recursive: true });
      for (const path of [claude(home), cursor(home)]) {
        writeFileSync(path, JSON.stringify({ theme: "dark", mcpServers: { other: { command: "echo", args: ["hi"] }, ...seeded } }), "utf8");
      }

      viaNpx(() => runInstall({ homeDir: home }));
      const firstRun = [readFileSync(claude(home), "utf8"), readFileSync(cursor(home), "utf8")];
      viaNpx(() => runInstall({ homeDir: home }));
      expect([readFileSync(claude(home), "utf8"), readFileSync(cursor(home), "utf8")]).toEqual(firstRun);

      for (const path of [claude(home), cursor(home)]) {
        const cfg = readJson(path) as McpJson & { theme?: string };
        expect(cfg.theme).toBe("dark");
        expect(Object.keys(cfg.mcpServers).sort(), path).toEqual(["chnl-dev", "other"]);
        expect(cfg.mcpServers.other).toEqual({ command: "echo", args: ["hi"] });
        const entry = cfg.mcpServers["chnl-dev"]!;
        expect(entry.args[0]).toBe(getIsolatedLauncherPath(home));
        expect(entry.args.filter((a) => a === "--guard" || a.startsWith("--guard="))).toEqual(["--guard"]);
        expect(guardOf(entry), path).toBe("strict");
        if (entry.env?.CHNL_GUARD !== undefined) {
          expect(entry.env.CHNL_GUARD, path).toBe("strict");
        }
      }
    });

    it("moves hand-configured folders from the legacy entry and keeps a chnl-dev entry's own folders first", () => {
      const home = makeTempHome();
      writeFileSync(
        claude(home),
        JSON.stringify({
          mcpServers: { agentchannel: { command: "/old/node", args: ["/old/bin.js", "mcp", "--export-dir", "/u/out"] } },
        }),
        "utf8",
      );
      mkdirSync(join(home, ".cursor"), { recursive: true });
      writeFileSync(
        cursor(home),
        JSON.stringify({
          mcpServers: {
            agentchannel: { command: "/old/node", args: ["/old/bin.js", "mcp", "--export-dir", "/legacy/out"] },
            "chnl-dev": { command: "/old/node", args: ["/old/bin.js", "mcp", "--import-dir", "/new/in"] },
          },
        }),
        "utf8",
      );
      runInstall({ homeDir: home, command: "/usr/bin/node", args: ["/opt/chnl/bin.js", "mcp"] });
      expect(readJson(claude(home)).mcpServers["chnl-dev"]!.args).toEqual(["/opt/chnl/bin.js", "mcp", "--export-dir", "/u/out"]);
      expect(readJson(cursor(home)).mcpServers["chnl-dev"]!.args).toEqual(["/opt/chnl/bin.js", "mcp", "--import-dir", "/new/in"]);
    });
  });

  describe("Codex TOML migration from [mcp_servers.agentchannel]", () => {
    const legacyToml = [
      "# my codex settings",
      'model = "gpt-6.2-sol"',
      "",
      "[mcp_servers.other] # keep me",
      'command = "echo"',
      'args = ["hi"]',
      "",
      "# chnl registration from 1.1.0",
      "[mcp_servers.agentchannel]",
      'command = "/old/node"',
      'args = ["/old/bin.js", "mcp", "--guard", "strict"]',
      "",
      "[mcp_servers.agentchannel.env]",
      'CHNL_GUARD = "strict"',
      'AGENTCHANNEL_RELAY_URL = "https://old.example"',
      "",
      "# fast profile, for quick edits",
      "[profiles.fast]",
      'model = "mini"',
      "",
    ].join("\n");

    it("replaces the legacy table and its env sub-table with one [mcp_servers.chnl-dev], keeping strict, comments and other tables", () => {
      const home = makeTempHome();
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(codex(home), legacyToml, "utf8");

      viaNpx(() => runInstall({ homeDir: home, target: "codex" }));
      const first = readFileSync(codex(home), "utf8");
      viaNpx(() => runInstall({ homeDir: home, target: "codex" }));
      expect(readFileSync(codex(home), "utf8")).toBe(first);

      expect(first).not.toContain("agentchannel]");
      expect(first).not.toContain("agentchannel.env]");
      expect(first).not.toContain("https://old.example");
      for (const kept of ["# my codex settings", "[mcp_servers.other] # keep me", 'model = "mini"']) {
        expect(first).toContain(kept);
      }
      expect(first).toContain("# fast profile, for quick edits\n[profiles.fast]");
      expect(first.match(/^\[mcp_servers\.chnl-dev\]$/gm)).toHaveLength(1);

      const parsed = readToml(codex(home));
      expect(parsed.model).toBe("gpt-6.2-sol");
      expect(parsed.profiles).toEqual({ fast: { model: "mini" } });
      expect(Object.keys(parsed.mcp_servers).sort()).toEqual(["chnl-dev", "other"]);
      expect(parsed.mcp_servers.other).toEqual({ command: "echo", args: ["hi"] });
      const entry = parsed.mcp_servers["chnl-dev"]!;
      expect(entry.command).toBe(process.execPath);
      expect(entry.args[0]).toBe(getIsolatedLauncherPath(home));
      expect(guardOf(entry)).toBe("strict");
      expect(entry.env).toEqual({ CHNL_GUARD: "strict" });
    });

    it("merges a quoted chnl-dev table and a legacy table into one entry at the stronger guard", () => {
      const home = makeTempHome();
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(
        codex(home),
        [
          '[mcp_servers."chnl-dev"]',
          'command = "/old/node"',
          'args = ["/old/bin.js", "mcp", "--guard", "standard"]',
          "",
          "[mcp_servers.other]",
          'command = "echo"',
          "",
          '[mcp_servers."agentchannel".env]',
          'CHNL_GUARD = "strict"',
          "",
        ].join("\n"),
        "utf8",
      );
      runInstall({ homeDir: home, target: "codex", command: "/usr/bin/node", args: ["/opt/chnl/bin.js", "mcp"] });
      const parsed = readToml(codex(home));
      expect(Object.keys(parsed.mcp_servers).sort()).toEqual(["chnl-dev", "other"]);
      const entry = parsed.mcp_servers["chnl-dev"]!;
      expect(guardOf(entry)).toBe("strict");
      expect(entry.env).toEqual({ CHNL_GUARD: "strict" });
    });

    it("keeps a comment at the end of the file after a removed legacy table", () => {
      const home = makeTempHome();
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(
        codex(home),
        '[mcp_servers.agentchannel]\ncommand = "/old/node"\nargs = ["/old/bin.js", "mcp"]\n\n# End of personal settings\n',
        "utf8",
      );
      const install = () =>
        runInstall({ homeDir: home, target: "codex", command: "/usr/bin/node", args: ["/opt/chnl/bin.js", "mcp"] });
      install();
      const first = readFileSync(codex(home), "utf8");
      install();
      expect(readFileSync(codex(home), "utf8")).toBe(first);
      expect(first.startsWith("[mcp_servers.chnl-dev]\n")).toBe(true);
      expect(first.endsWith("\n\n# End of personal settings\n")).toBe(true);
      expect(Object.keys(readToml(codex(home)).mcp_servers)).toEqual(["chnl-dev"]);
    });

    it("refuses, without writing, a legacy entry it cannot remove (an inline table under [mcp_servers])", () => {
      const home = makeTempHome();
      mkdirSync(join(home, ".codex"), { recursive: true });
      const inline = '[mcp_servers]\nagentchannel = { command = "/old/node", args = ["/old/bin.js", "mcp"] }\n';
      writeFileSync(codex(home), inline, "utf8");
      expect(() =>
        runInstall({ homeDir: home, target: "codex", command: "/usr/bin/node", args: ["/opt/chnl/bin.js", "mcp"] }),
      ).toThrow(/legacy \[mcp_servers\.agentchannel\] entry is still present/);
      expect(readFileSync(codex(home), "utf8")).toBe(inline);
    });
  });

  describe("legacy launcher cleanup (~/.agentchannel/npx/mcp-launcher.mjs)", () => {
    it("removes the old launcher and its empty folders once no config uses it", () => {
      const home = makeTempHome();
      seedLegacyLauncher(home);
      writeFileSync(
        claude(home),
        JSON.stringify({ mcpServers: { agentchannel: { command: process.execPath, args: [legacyLauncher(home)] } } }),
        "utf8",
      );
      const res = viaNpx(() => runInstall({ homeDir: home }));
      expect(existsSync(join(home, ".agentchannel"))).toBe(false);
      expect(existsSync(getIsolatedLauncherPath(home))).toBe(true);
      expect(readJson(claude(home)).mcpServers["chnl-dev"]!.args[0]).toBe(getIsolatedLauncherPath(home));
      expect(res.output).toContain("Removed the old launcher");
    });

    it("also removes it on a global install that no longer uses a launcher", () => {
      const home = makeTempHome();
      seedLegacyLauncher(home);
      writeFileSync(claude(home), "{}", "utf8");
      runInstall({ homeDir: home, command: "/usr/bin/node", args: ["/usr/lib/node_modules/chnl-dev/dist/bin.js", "mcp"] });
      expect(existsSync(join(home, ".agentchannel"))).toBe(false);
      expect(existsSync(join(home, ".chnl", "npx"))).toBe(false);
    });

    it("keeps ~/.agentchannel when it holds anything else", () => {
      const home = makeTempHome();
      seedLegacyLauncher(home);
      writeFileSync(join(home, ".agentchannel", "notes.txt"), "mine\n", "utf8");
      writeFileSync(claude(home), "{}", "utf8");
      viaNpx(() => runInstall({ homeDir: home }));
      expect(existsSync(legacyLauncher(home))).toBe(false);
      expect(existsSync(join(home, ".agentchannel", "npx"))).toBe(false);
      expect(readFileSync(join(home, ".agentchannel", "notes.txt"), "utf8")).toBe("mine\n");
    });

    it("keeps the old launcher while a config the install did not touch still runs it", () => {
      const home = makeTempHome();
      seedLegacyLauncher(home);
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(
        codex(home),
        `[mcp_servers.agentchannel]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(legacyLauncher(home))}]\n`,
        "utf8",
      );
      const res = viaNpx(() => runInstall({ homeDir: home, target: "claude" }));
      expect(readFileSync(legacyLauncher(home), "utf8")).toBe("// old launcher\n");
      expect(res.output).toContain(`Kept the old launcher under ${join(home, ".agentchannel")}: ${codex(home)} may still use it.`);

      // Once Codex is moved too, the next install removes it.
      viaNpx(() => runInstall({ homeDir: home }));
      expect(existsSync(join(home, ".agentchannel"))).toBe(false);
    });

    it("keeps the old launcher when an untouched JSON config names it with escaped slashes or cannot be parsed", () => {
      for (const cursorJson of [
        (home: string) =>
          JSON.stringify({ mcpServers: { agentchannel: { command: "node", args: [legacyLauncher(home)] } } }).replaceAll("/", "\\/"),
        () => "{ not json",
      ]) {
        const home = makeTempHome();
        seedLegacyLauncher(home);
        mkdirSync(join(home, ".cursor"), { recursive: true });
        writeFileSync(cursor(home), cursorJson(home), "utf8");
        const res = viaNpx(() => runInstall({ homeDir: home, target: "claude" }));
        expect(readFileSync(legacyLauncher(home), "utf8")).toBe("// old launcher\n");
        expect(res.output).toContain(`${cursor(home)} may still use it.`);
      }
    });

    it.each([
      ["~/.agentchannel", ".agentchannel"],
      ["~/.agentchannel/npx", ".agentchannel/npx"],
      ["the launcher file", ".agentchannel/npx/mcp-launcher.mjs"],
    ])("never deletes through a symlink at %s", (_label, link) => {
      const home = makeTempHome();
      const elsewhere = makeTempHome();
      mkdirSync(join(elsewhere, "npx"), { recursive: true });
      writeFileSync(join(elsewhere, "npx", "mcp-launcher.mjs"), "// not ours\n", "utf8");
      writeFileSync(join(elsewhere, "mcp-launcher.mjs"), "// not ours\n", "utf8");
      const targetFor: Record<string, string> = {
        ".agentchannel": elsewhere,
        ".agentchannel/npx": join(elsewhere, "npx"),
        ".agentchannel/npx/mcp-launcher.mjs": join(elsewhere, "mcp-launcher.mjs"),
      };
      mkdirSync(join(home, link, ".."), { recursive: true });
      symlinkSync(targetFor[link]!, join(home, link));
      writeFileSync(claude(home), "{}", "utf8");

      const res = viaNpx(() => runInstall({ homeDir: home }));
      expect(res.updated).toEqual(["claude"]);
      expect(readFileSync(join(elsewhere, "npx", "mcp-launcher.mjs"), "utf8")).toBe("// not ours\n");
      expect(readFileSync(join(elsewhere, "mcp-launcher.mjs"), "utf8")).toBe("// not ours\n");
      expect(existsSync(join(home, link))).toBe(true);
      expect(res.output).not.toContain("old launcher");
    });

    it("an install with no old launcher says nothing about it", () => {
      const home = makeTempHome();
      writeFileSync(claude(home), "{}", "utf8");
      const res = viaNpx(() => runInstall({ homeDir: home }));
      expect(res.output).not.toContain("old launcher");
    });
  });
});
