// Fails when the Claude Code plugin (plugins/chnl), the marketplace, or server.json drift from packages/cli/package.json,
// or when the plugin folder gains files beyond its six.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const root = resolve(process.argv[2] ?? join(import.meta.dirname, ".."));
const pluginDir = join(root, "plugins/chnl");
const read = (file) => JSON.parse(readFileSync(join(root, file), "utf8"));

const { version } = read("packages/cli/package.json");
const plugin = read("plugins/chnl/.claude-plugin/plugin.json");
const marketplace = read(".claude-plugin/marketplace.json");
const mcp = read("plugins/chnl/.mcp.json");
const server = read("server.json");

assert.equal(plugin.name, "chnl");
assert.equal(plugin.version, version, "plugins/chnl/.claude-plugin/plugin.json version");
assert.equal(plugin.skills, "./skills");
assert.equal(plugin.mcpServers, "./.mcp.json");

const entry = marketplace.plugins.find((p) => p.name === plugin.name);
assert.ok(entry, "marketplace.json lists the chnl plugin");
assert.equal(entry.source, "./plugins/chnl");
assert.equal(entry.version, version, ".claude-plugin/marketplace.json plugin version");

assert.deepEqual(Object.keys(mcp), ["mcpServers"]);
assert.deepEqual(
  mcp.mcpServers,
  { agentchannel: { command: "npx", args: ["-y", `chnl-dev@${version}`, "mcp"] } },
  "plugins/chnl/.mcp.json runs the pinned chnl-dev release",
);

assert.equal(server.version, version, "server.json version");
assert.equal(server.packages[0].version, version, "server.json packages[0].version");

// The plugin folder holds exactly these six regular files (no symlinks, lockfiles or .flow/), under 512 KiB in total.
const expected = [
  ".claude-plugin/icon.png",
  ".claude-plugin/plugin.json",
  ".mcp.json",
  "LICENSE",
  "README.md",
  "skills/chnl/SKILL.md",
];
const files = readdirSync(pluginDir, { recursive: true, withFileTypes: true })
  .filter((d) => !d.isDirectory())
  .map((d) => {
    const path = relative(pluginDir, join(d.parentPath, d.name)).split(sep).join("/");
    assert.ok(d.isFile(), `plugins/chnl/${path} is a regular file`);
    return path;
  })
  .sort();
assert.deepEqual(files, expected, "plugins/chnl holds only the plugin files");
const total = files.reduce((sum, f) => sum + statSync(join(pluginDir, f)).size, 0);
assert.ok(total < 512 * 1024, `plugins/chnl is under 512 KiB (got ${total} bytes)`);

// Copies that must never drift from their root originals.
for (const [copy, original] of [
  ["plugins/chnl/skills/chnl/SKILL.md", "skills/chnl/SKILL.md"],
  ["plugins/chnl/LICENSE", "LICENSE"],
]) {
  assert.ok(readFileSync(join(root, copy)).equals(readFileSync(join(root, original))), `${copy} is identical to ${original}`);
}

const words = readFileSync(join(pluginDir, "README.md"), "utf8").split(/\s+/).filter(Boolean).length;
assert.ok(words >= 40, `plugins/chnl/README.md has at least 40 words (got ${words})`);

// Plugin Directory icon: a square PNG between 512 and 2048 px, under 2 MiB.
const iconPath = "plugins/chnl/.claude-plugin/icon.png";
const icon = readFileSync(join(root, iconPath));
assert.ok(icon.length < 2 * 1024 * 1024, `${iconPath} is under 2 MiB`);
assert.ok(
  icon.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  `${iconPath} has a PNG signature`,
);
assert.ok(
  icon.length >= 33 && icon.readUInt32BE(8) === 13 && icon.toString("latin1", 12, 16) === "IHDR",
  `${iconPath} starts with a complete IHDR chunk`,
);
const [width, height] = [icon.readUInt32BE(16), icon.readUInt32BE(20)];
assert.equal(width, height, `${iconPath} is square`);
assert.ok(width >= 512 && width <= 2048, `${iconPath} is 512–2048 px (got ${width})`);

console.log(`plugins/chnl (${files.length} files, ${total} bytes), marketplace and server.json match chnl-dev@${version}`);
