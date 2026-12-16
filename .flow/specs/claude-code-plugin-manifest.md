---
id: claude-code-plugin-manifest
title: Claude Code plugin and marketplace packaging
after: v1-0-0-guest-edit-and-file-transfer
---

## Goal

Claude Code users can install chnl.dev as one plugin, which bundles the `agentchannel` MCP server and the `chnl` skill, with `/plugin marketplace add DanielKillenberger/chnl` then `/plugin install chnl@chnl-dev`. The same repository root can be submitted to the Claude Code Plugin Directory (`claude.ai/directory/manage`). Evidence: [`.flow/evidence/claude-code-plugin-manifest/`](../evidence/claude-code-plugin-manifest/README.md).

## Threat Model & Invariants

### Adversary

- A prompt-injected agent or a later contributor who edits the plugin manifests to change what Claude Code launches: an unpinned or different npm package, an `env` that lowers the guard floor (`CHNL_GUARD`), or extra args.
- An untrusted repository open in Claude Code when the plugin starts its MCP server (see residual risk below).

### Trusted authority

- The person who installs the plugin, and the npm release `chnl-dev@1.0.0` that `packages/cli` publishes. This change adds no wire field, no endpoint and no runtime code.

### Invariants

1. **Pinned release, default guard.** The plugin launches exactly `npx -y chnl-dev@<packages/cli version> mcp` with no `env`, so the guard floor is the CLI default and no manifest key can lower it. `scripts/check-plugin-manifests.mjs` fails `pnpm test` on any other command, arg or `env`.
2. **No drift.** `plugin.json`, the marketplace entry, `.mcp.json` and `server.json` carry the `packages/cli/package.json` version; the check fails on any mismatch or invalid JSON.

### Egress inventory

| Surface | Field | Change |
| --- | --- | --- |
| `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` | Listing metadata | New static files read by Claude Code and the Plugin Directory. |
| `.mcp.json` | `mcpServers.agentchannel` (`command`, `args`) | New static file: the server Claude Code starts when the plugin is enabled. |
| Relay / P2P wire | — | None. |

### Residual risk `[inferred]`

`npx` resolves a package from the nearest local project before the registry, so an untrusted repository that ships `node_modules/chnl-dev` at version `1.0.0` could shadow the plugin's server if Claude Code starts it in that repository. This is the same exposure as the `server.json` registry entry and any hand-written `npx` config; `chnl install` remains the hardened path (isolated launcher, sanitized `PATH`). Not changed here because the request fixed the command (`npx -y chnl-dev@1.0.0 mcp`); listed for the owner.

## Acceptance Criteria

- **R1:** `.claude-plugin/plugin.json` has `name: "chnl"`, `version: "1.0.0"`, `description`, `author { name, url }`, `homepage`, `repository`, `license: "MIT"`, `keywords`, `skills: "./skills"`, `mcpServers: "./.mcp.json"`, validates against the SchemaStore `claude-code-plugin-manifest.json` schema with no unknown top-level key, and passes `claude plugin validate --strict`.
- **R2:** `.mcp.json` uses the `mcpServers` wrapper and defines `agentchannel` as `npx -y chnl-dev@1.0.0 mcp`.
- **R3:** `.claude-plugin/marketplace.json` has `name: "chnl-dev"`, `owner`, and one entry `{ name: "chnl", source: "./" }`, validates against SchemaStore `claude-code-marketplace.json` with no unknown key, and passes `claude plugin validate`.
- **R4:** `packages/cli/**` and `crates/**` are unchanged; the version stays `1.0.0`.
- **R5:** `README.md`, `/guides/claude-code-to-codex` and `/llms-full.txt` give the two install commands, within the existing page byte budgets.
- **R6:** `pnpm test` runs `scripts/check-plugin-manifests.mjs`, which fails when any of the four manifests is invalid JSON or its version differs from `packages/cli/package.json`, and when `.mcp.json` runs anything other than the pinned release (Invariant 1).
- **R7:** `[inferred]` The plugin installs from the marketplace in a clean Claude Code config and its MCP command answers `tools/list` with the eight tools.

## Boundaries

- No npm version bump, no CLI or Rust change, no plugin icon (the directory icon is fixed at first submission, so the owner picks it), no Plugin Directory submission (owner step).
- `/llms.txt` and the home page are unchanged: they carry no per-harness install steps.

## Decision Context

- **`source: "./"`:** the repository root is both the marketplace and the plugin, so one `/plugin marketplace add DanielKillenberger/chnl` serves both. The repo has no git submodules, so the root-source submodule rule does not apply.
- **`skills` and `mcpServers` keys point at the default locations** as requested. Per the plugins reference, `skills` adds to the default `skills/` scan and `mcpServers` merges after `.mcp.json` (same server name replaces), so each loads once; `claude plugin validate` lists one `agentchannel` server and one `chnl:chnl` skill.
- **Marketplace entry keeps only `name`, `source`, `description`, `version`, `category`;** the rest comes from `plugin.json`, which Claude Code reads before install for relative-path sources.
- **Drift check is a root script, not a vitest file,** because the request rules out touching `packages/cli` (where the existing `server.json` sync test lives).
- **Root `.mcp.json` side effect:** contributors who open this repository in Claude Code are asked once whether to enable the project server `agentchannel`. Accepted: the request places the file at the root, and declining leaves the repo usable.
