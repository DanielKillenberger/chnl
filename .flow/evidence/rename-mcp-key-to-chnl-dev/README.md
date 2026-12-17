# Evidence: rename-mcp-key-to-chnl-dev

Spec: `rename-mcp-key-to-chnl-dev` (issue #36). Recorded 17 Dec 2026 on Linux, Node 26, from the branch `rename-mcp-key-to-chnl-dev`.

## Live run of the built CLI (measured)

A throwaway `HOME` was seeded the way chnl-dev@1.1.0 leaves it: `~/.claude.json` with an `other` server plus an `agentchannel` entry at `--guard strict` / `CHNL_GUARD=strict`, `~/.codex/config.toml` with a comment, `[mcp_servers.agentchannel]` + `[mcp_servers.agentchannel.env]` and `[mcp_servers.other]`, and the old launcher at `~/.agentchannel/npx/mcp-launcher.mjs`. Then `packages/cli/dist/bin.js install` ran with `npm_command=exec` (what `npx -y chnl-dev install` sets). Absolute paths are shortened to `~`, `/path/to/node` and `<repo>`.

```text
$ npx -y chnl-dev install   (npm_command=exec)
Installed chnl-dev MCP server:
  ✓ Claude Code (~/.claude.json)
  ✓ Codex (~/.codex/config.toml)

File transfer folders: ~/.chnl/outbox (send) and ~/.chnl/inbox (receive). Every transfer asks you first; folders you configured yourself are kept. Use --no-files for chat only.

Removed the old launcher under ~/.agentchannel. If you added chnl-dev to an MCP config by hand, paste the entry from `chnl install --print` again.

Restart your agent harness to load the new channel_* MCP tools.

--- ~/.claude.json
{
  "mcpServers": {
    "other": { "command": "echo" },
    "chnl-dev": {
      "command": "/path/to/node",
      "args": ["~/.chnl/npx/mcp-launcher.mjs", "mcp", "--guard", "strict",
               "--export-dir", "~/.chnl/outbox", "--import-dir", "~/.chnl/inbox"],
      "env": { "CHNL_GUARD": "strict" }
    }
  }
}

--- ~/.codex/config.toml
# mine
model = "gpt-6.2-sol"

[mcp_servers.chnl-dev]
command = "/path/to/node"
args = ["~/.chnl/npx/mcp-launcher.mjs", "mcp", "--guard", "strict", "--export-dir", "~/.chnl/outbox", "--import-dir", "~/.chnl/inbox"]
env = { CHNL_GUARD = "strict" }

[mcp_servers.other]
command = "echo"

--- files under ~ (dot dirs)
.chnl/
.chnl/inbox/
.chnl/npx/
.chnl/npx/mcp-launcher.mjs
.chnl/outbox/

$ chnl install --print
Add chnl-dev to your MCP client config:

JSON (Claude Code, Cursor, Antigravity, OpenClaw):
{
  "mcpServers": {
    "chnl-dev": {
      "command": "/path/to/node",
      "args": ["<repo>/packages/cli/dist/bin.js", "mcp"]
    }
```

The legacy entry and tables are gone, `strict` survived in both forms, the sibling servers and the TOML comment are intact, and `~/.agentchannel` no longer exists.

## Checks (measured)

| Check | Result |
| --- | --- |
| `pnpm build && pnpm typecheck` | pass (re-run after the R12 plugin key change) |
| `node scripts/check-plugin-manifests.mjs` | `plugins/chnl (6 files, 94637 bytes), marketplace and server.json match chnl-dev@1.1.0` (plugin `.mcp.json` key `mcp`, R12) |
| `claude plugin validate --strict --profile directory plugins/chnl` | `Validation passed`, nothing to report |
| `vitest run test/install-rename.test.ts test/install.test.ts` | 49 / 49 pass (after review round 2 fixes) |
| `pnpm test` (after the R12 plugin key change) | pass: protocol 26 / 26, worker 60 / 60, CLI 240 / 240. An earlier run had 2 multiplayer P2P-upgrade timeouts under full-suite load that passed alone (37 / 37); this change does not touch P2P code. |

## Plugin key (R12)

`plugins/chnl/.mcp.json` registers the plugin's server as `mcp`, so Claude Code lists its tools as `mcp__plugin_chnl_mcp__channel_open` and so on, not `mcp__plugin_chnl_chnl-dev__*`. `scripts/check-plugin-manifests.mjs` asserts the `mcp` key, and `claude plugin validate --strict --profile directory plugins/chnl` passes with it. `chnl install` and `--print` still write `chnl-dev`.

## Release 1.1.1 (R13)

After the version bump: `pnpm install --frozen-lockfile` is clean; `node scripts/check-plugin-manifests.mjs` prints `plugins/chnl (6 files, 94637 bytes), marketplace and server.json match chnl-dev@1.1.1`; `claude plugin validate --strict --profile directory plugins/chnl` passes; `pnpm --filter @agentchannel/worker build:ui` generates `SOFTWARE_VERSION = "1.1.1"`; `pnpm typecheck` passes; `pnpm test` passes with protocol 26 / 26, worker 60 / 60 and CLI 240 / 240. The packed tarball, `dist/bin.js --version` and the MCP `serverInfo.version` all report `1.1.1` (checked in `install.test.ts`).

## What the new tests cover

`packages/cli/test/install-rename.test.ts`:

- a fresh npx install writes `chnl-dev` with the `~/.chnl/npx` launcher to Claude, Cursor, Codex and both Antigravity paths; `--print` JSON and TOML snippets parse to the `chnl-dev` entry;
- JSON migration for legacy-only strict, `chnl-dev` standard + legacy strict, and `chnl-dev` strict + legacy standard: the legacy key is removed, siblings and other top-level keys are kept, the guard ends `strict`, and a second run is byte-identical;
- folder flags move from the legacy entry, and a `chnl-dev` entry's own folders win;
- Codex TOML migration removes `[mcp_servers.agentchannel]` and `.env`, keeps comments (including one directly above the table after the removed one, and one at the end of the file), `[mcp_servers.other]` and `[profiles.fast]`, keeps `strict`, and is byte-identical on re-run; a quoted `"chnl-dev"` table plus a quoted legacy `.env` merge into one strict entry; an inline legacy entry fails without writing;
- legacy launcher: removed with its empty folders on npx and on global installs; `~/.agentchannel` with other files is kept; a symlink at `~/.agentchannel`, `~/.agentchannel/npx` or the launcher is never followed (target bytes intact); a launcher another config still runs is kept with a note and removed on the next install that moves that config; a JSON config naming it with escaped slashes (`\/`), or one that cannot be parsed, also keeps it.

## Retention

This file holds only redacted text output; there are no screenshots or binaries to expire.
