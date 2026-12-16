# Evidence: claude-code-plugin-manifest

All runs on omarchy, 16 Dec 2026, Claude Code 2.1.346, Node 22.

## Schema validation (measured)

AJV 8 + ajv-formats against the live SchemaStore schemas (`claude-code-plugin-manifest.json`, `claude-code-marketplace.json`, fetched 16 Dec 2026), plus a check for keys the schema does not declare:

```
.claude-plugin/plugin.json VALID [] unknownTopKeys= [] unknownEntryKeys= []
.claude-plugin/marketplace.json VALID [] unknownTopKeys= [] unknownEntryKeys= []
```

## `claude plugin validate` (measured)

- `claude plugin validate --strict .` → `✔ Validation passed`; provides `mcpServers: agentchannel stdio npx ["-y","chnl-dev@1.0.0","mcp"]` and `skills: chnl:chnl`. One plugin-directory warning: `ICON_MISSING` (owner picks the icon at first submission).
- `claude plugin validate --strict .claude-plugin/plugin.json` → `✔ Validation passed`.
- `claude plugin validate .claude-plugin/marketplace.json` → `✔ Validation passed`.

## Install in a clean config (measured)

With `CLAUDE_CONFIG_DIR` set to an empty temp directory:

```
claude plugin marketplace add <repo>   → ✔ Successfully added marketplace: chnl-dev
claude plugin install chnl@chnl-dev    → ✔ Successfully installed plugin: chnl@chnl-dev (scope: user)
claude plugin list                     → chnl@chnl-dev  Version: 1.0.0  Status: ✔ enabled
claude mcp list                        → plugin:chnl:agentchannel: npx -y chnl-dev@1.0.0 mcp
```

Stdio smoke of the plugin's exact command (`npx -y chnl-dev@1.0.0 mcp`, `initialize` + `tools/list`):

```
server: {"name":"agentchannel","version":"1.0.0"}
tools: channel_open,channel_join,channel_send,channel_recv,channel_share,channel_receive,channel_leave,channel_close
```

## Drift check (measured)

`node scripts/check-plugin-manifests.mjs` prints `plugin manifests, .mcp.json and server.json match chnl-dev@1.0.0` and exits 0. On a temp copy it exits 1 for each of: `packages/cli` version bumped to `1.0.1` alone, `"env": {"CHNL_GUARD": "off"}` added to `.mcp.json`, and a truncated `server.json`.

## Repo checks (measured)

`pnpm typecheck` ok, `pnpm build` ok, `pnpm test` ok after `cargo build --manifest-path crates/chnl-p2p/Cargo.toml`: protocol 26/26, worker 19/19 (page byte budgets included), CLI 213/213.
