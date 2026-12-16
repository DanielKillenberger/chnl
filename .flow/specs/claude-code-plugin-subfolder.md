---
id: claude-code-plugin-subfolder
title: Claude Code plugin in a lean plugins/chnl subfolder
after: claude-code-plugin-icon
---

## Goal

The Plugin Directory form at `claude.ai/directory/manage` validates the chnl plugin with **Plugin path = `plugins/chnl`** in seconds, instead of timing out while it scans the 28 MB, 316-file repository root (`.flow/evidence/`, lockfiles, packages). The plugin moves into `plugins/chnl/` (6 files, 94,500 bytes); the repo-root marketplace keeps `/plugin marketplace add DanielKillenberger/chnl` → `/plugin install chnl@chnl-dev` working unchanged. Evidence: [`.flow/evidence/claude-code-plugin-subfolder/`](../evidence/claude-code-plugin-subfolder/README.md).

## Acceptance Criteria

- **R1:** `plugins/chnl/` holds exactly six regular files, no symlinks: `.claude-plugin/plugin.json` (moved; `name: "chnl"`, `version: "1.1.0"`, `skills: "./skills"`, `mcpServers: "./.mcp.json"`, no `network` key), `.claude-plugin/icon.png` (moved, sha256 `60998f2c…dc761`), `.mcp.json` (moved), `skills/chnl/SKILL.md` and `LICENSE` (byte-identical copies of the root files, which stay), and a new `README.md` describing chnl.dev, the eight MCP tools, Shield, Watch, file transfer, guest mode, `https://chnl.dev/s` and data handling for v1.1.0.
- **R2:** Root `.claude-plugin/marketplace.json` stays, with the `chnl` entry's `source: "./plugins/chnl"`. Root `.claude-plugin/plugin.json`, `.claude-plugin/icon.png` and `.mcp.json` are deleted, so there is one plugin manifest.
- **R3:** `scripts/check-plugin-manifests.mjs` (run first by `pnpm test`) fails when: the plugin manifest, `.mcp.json` or icon under `plugins/chnl/` is missing or drifts (version, pinned `npx -y chnl-dev@<version> mcp`, PNG limits); the marketplace `source` is not `./plugins/chnl`; `plugins/chnl/skills/chnl/SKILL.md` or `plugins/chnl/LICENSE` differ by a byte from the root originals; `plugins/chnl/README.md` has fewer than 40 words; `plugins/chnl/` holds any file other than the six, any symlink, or 512 KiB or more in total.
- **R4:** `claude plugin validate --strict --profile directory plugins/chnl` and `claude plugin validate .claude-plugin/marketplace.json` both end in `✔ Validation passed`.
- **R5:** In a clean `CLAUDE_CONFIG_DIR`, adding the repo as a marketplace and installing `chnl@chnl-dev` reads the plugin from `plugins/chnl`, and `claude mcp list` shows `plugin:chnl:agentchannel` connected.
- **R6:** `packages/**`, `crates/**` and `server.json` are unchanged; version stays `1.1.0`; no npm publish and no Worker deploy.

## Boundaries

- No chnl.dev page change and no README install change: the install commands (`/plugin marketplace add DanielKillenberger/chnl`, `/plugin install chnl@chnl-dev`) and every capability are unchanged. `README.md` gains one `## Layout` line for `plugins/chnl`; no page names the plugin's file layout.
- No Plugin Directory submission (owner step, now with Plugin path `plugins/chnl`).
- No threat model: the launched command, its pinned version and its default guard are unchanged (the check still enforces them); only file locations move. Contributors opening the repo in Claude Code are no longer asked to enable a project `agentchannel` server, since the root `.mcp.json` is gone.

## Decision Context

- **Plain copies over symlinks** for `SKILL.md` and `LICENSE`: GitHub zip and API downloads and Windows checkouts do not follow symlinks the same way, so the check enforces byte equality with the root files instead. The root `skills/chnl/SKILL.md` stays (the request keeps it so existing skill-install paths keep working, and `README.md` names it there).
- **No `network.hosts` in `plugin.json`:** the SchemaStore `claude-code-plugin-manifest.json` schema (fetched 16 Dec 2026) declares no `network` key. The validator's `Hosts not declared` line is informational and the strict directory profile passes without it.
- **Exact file list over a deny-list** in the check: listing the six expected files catches any stray lockfile, `.flow/` folder or build output without naming each.
- **`claude plugin marketplace add ./`, not `.`:** Claude Code 2.1.346 rejects a bare `.` (`✘ Invalid marketplace source format. Try: owner/repo, https://..., or ./path`); the evidence uses `./`.
