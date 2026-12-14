import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseDurationMinutes, runInstall } from "../src/index.js";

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
});
