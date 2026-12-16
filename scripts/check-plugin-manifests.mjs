// Fails when the Claude Code plugin manifests, .mcp.json or server.json drift from packages/cli/package.json.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? join(import.meta.dirname, ".."));
const read = (file) => JSON.parse(readFileSync(join(root, file), "utf8"));

const { version } = read("packages/cli/package.json");
const plugin = read(".claude-plugin/plugin.json");
const marketplace = read(".claude-plugin/marketplace.json");
const mcp = read(".mcp.json");
const server = read("server.json");

assert.equal(plugin.name, "chnl");
assert.equal(plugin.version, version, ".claude-plugin/plugin.json version");
assert.equal(plugin.skills, "./skills");
assert.equal(plugin.mcpServers, "./.mcp.json");
assert.ok(existsSync(join(root, "skills/chnl/SKILL.md")), "skills/chnl/SKILL.md exists");

const entry = marketplace.plugins.find((p) => p.name === plugin.name);
assert.ok(entry, "marketplace.json lists the chnl plugin");
assert.equal(entry.source, "./");
assert.equal(entry.version, version, ".claude-plugin/marketplace.json plugin version");

assert.deepEqual(Object.keys(mcp), ["mcpServers"]);
assert.deepEqual(
  mcp.mcpServers,
  { agentchannel: { command: "npx", args: ["-y", `chnl-dev@${version}`, "mcp"] } },
  ".mcp.json runs the pinned chnl-dev release",
);

assert.equal(server.version, version, "server.json version");
assert.equal(server.packages[0].version, version, "server.json packages[0].version");

// Plugin Directory icon: a square PNG between 512 and 2048 px, under 2 MiB.
const icon = readFileSync(join(root, ".claude-plugin/icon.png"));
assert.ok(icon.length < 2 * 1024 * 1024, ".claude-plugin/icon.png is under 2 MiB");
assert.ok(
  icon.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  ".claude-plugin/icon.png has a PNG signature",
);
assert.ok(
  icon.length >= 33 && icon.readUInt32BE(8) === 13 && icon.toString("latin1", 12, 16) === "IHDR",
  ".claude-plugin/icon.png starts with a complete IHDR chunk",
);
const [width, height] = [icon.readUInt32BE(16), icon.readUInt32BE(20)];
assert.equal(width, height, ".claude-plugin/icon.png is square");
assert.ok(width >= 512 && width <= 2048, `.claude-plugin/icon.png is 512–2048 px (got ${width})`);

console.log(`plugin manifests, .mcp.json and server.json match chnl-dev@${version}`);
