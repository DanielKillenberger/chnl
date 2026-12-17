---
id: rename-mcp-key-to-chnl-dev
title: Register the MCP server as chnl-dev and move the npx launcher to ~/.chnl/npx
tracker:
  identifier: "#36"
  url: "https://github.com/DanielKillenberger/chnl/issues/36"
after: [secret-open-reveal-cta]
---

## Goal

`npx -y chnl-dev install` (chnl-dev@1.1.0) still registers the server under the old name: it prints `Installed agentchannel MCP server:`, writes an `agentchannel` key into every harness config, and puts its launcher in `~/.agentchannel/npx/`. Users see one product name, `chnl-dev`, everywhere, and upgrading from 1.1.0 by re-running `install` leaves exactly one `chnl-dev` registration with the same guard.

## Acceptance Criteria

- **R1:** `install` registers the server under the key `chnl-dev`: `mcpServers["chnl-dev"]` in `~/.claude.json`, `~/.cursor/mcp.json`, `~/.gemini/config/mcp_config.json`, the legacy `~/.gemini/antigravity/mcp_config.json` and the `--print` JSON snippet; `[mcp_servers.chnl-dev]` (env inline) in `~/.codex/config.toml` and the `--print` TOML snippet. The written TOML parses back to the expected entry.
- **R2:** Output reads `Installed chnl-dev MCP server:` and `Add chnl-dev to your MCP client config:`.
- **R3:** The isolated npx launcher is `~/.chnl/npx/mcp-launcher.mjs` (prefix `~/.chnl/npx`), created with the same private-directory checks as before (real 0700 directories owned by the user, symlinks refused, atomic 0600 write).
- **R4:** Re-running `install` on a config with a legacy `agentchannel` entry removes that entry (JSON key, or the TOML table and its sub-tables such as `[mcp_servers.agentchannel.env]`), keeps every other server, key, table and comment (comment lines directly above the next table, or at the end of the file, stay), and is idempotent.
- **R5:** The guard never goes down: when the `chnl-dev` entry, the legacy entry, or both name a guard (`--guard` / `--guard=` / `CHNL_GUARD`), the result keeps the stronger one; `strict` anywhere stays `strict`, and the arg and env forms never disagree.
- **R6:** Hand-set file-transfer folders (`--export-dir`, `--import-dir`, `CHNL_EXPORT_DIR`, `CHNL_IMPORT_DIR`) move from the legacy entry, with a `chnl-dev` entry's own folders taking precedence. `[inferred]`
- **R7:** After a successful non-`--print` install (npx or global), the old `~/.agentchannel/npx/mcp-launcher.mjs` is deleted when it is a regular file owned by the user inside real (non-symlink) `~/.agentchannel` and `~/.agentchannel/npx` directories; those two directories are then removed only if empty. Cleanup never fails the install and never deletes through a symlink.
- **R8:** The old launcher is kept, with a one-line note, while any known harness config (including ones this run did not select, such as Codex under `--target claude`) still references it in any parsed string value, or cannot be read or parsed to tell, so an untouched registration does not break. `[inferred]`
- **R9:** A Codex config whose legacy entry cannot be removed line-by-line (an inline `agentchannel = {…}` under `[mcp_servers]`) fails the install for that file without writing it, rather than leaving two registrations. `[inferred]`
- **R10:** The MCP `serverInfo.name` and logging `logger` are `chnl-dev`; `chnl --help`, `chnl watch` messages, the plugin `.mcp.json`, plugin README, both `SKILL.md` copies (the plugin `.mcp.json` and plugin README part is superseded by R12), `README.md`, `docs/architecture.md`, and the site (`/`, `/guides/claude-code-to-codex`, `/llms-full.txt`) name the `chnl-dev` key and `~/.chnl/npx/` path, and README and `/llms-full.txt` explain the upgrade.
- **R11:** The `agentchannel` CLI bin alias, the `@agentchannel/*` workspace package names, the `AGENTCHANNEL_*` environment variables and all package versions (`1.1.0`) are unchanged. (The version part is superseded by R13.)
- **R12:** The Claude Code plugin registers its server under the key `mcp` in `plugins/chnl/.mcp.json`, so Claude Code lists the tools as `mcp__plugin_chnl_mcp__*` instead of `mcp__plugin_chnl_chnl-dev__*`. The plugin README and `scripts/check-plugin-manifests.mjs` match, and both `SKILL.md` copies name `chnl-dev` for `chnl install` and `mcp` inside the plugin. `chnl install` targets, `--print`, CLI output, `serverInfo.name`, README installer docs and the site keep `chnl-dev`.
- **R13:** The change ships as `1.1.1`. The version moves from `1.1.0` in every synchronised file: `packages/cli/package.json` (version and the five `chnl-dev-*` optional dependencies), `PACKAGE_VERSION` in `packages/cli/src/config.ts`, the five `packages/p2p-bin/chnl-dev-*` manifests, `server.json`, `.claude-plugin/marketplace.json`, `plugins/chnl/.claude-plugin/plugin.json`, the pinned `chnl-dev@` in `plugins/chnl/.mcp.json`, the plugin README, both `SKILL.md` copies, `README.md`, the `pnpm-lock.yaml` specifiers, and the version-pinned tests. The Worker's `SOFTWARE_VERSION` is generated from `packages/cli/package.json` at build time. Mentions of `1.1.0` as the release being upgraded from stay. `crates/chnl-p2p` (`0.5.0`) is versioned separately and does not change.

## Threat Model & Invariants

**Adversary.** A prompt-injected agent with full MCP tool and return access plus local loopback HTTP and shell access as the same user, and an untrusted repository in the agent's working directory (shadowing `node`, `npx`, `chnl-dev` on `PATH`). A same-user shell attacker can already edit any config; this change must not give a weaker adversary (MCP tools only, or a planted repository) a new path, and must not weaken the human's guard choice.

**Trusted authority.** The human who runs `chnl install` and the harness configs they own. The server guard floor (`--guard` / `CHNL_GUARD`) is chosen by the human at registration time.

**Invariants.**

- I1: Re-install never lowers the guard floor (R5). Before this change, re-install read only `agentchannel`; now it reads both keys and keeps the stronger guard, so a stale or hand-added `chnl-dev` entry with `standard` cannot override a strict legacy entry, and vice versa.
- I2: No new MCP tool, argument, or Watch UI endpoint reads or writes harness configs or the launcher. Install runs only from the human's CLI.
- I3: The launcher keeps its anti-shadowing design (absolute Node, pinned `chnl-dev@<version>`, sanitized `PATH`, cwd = private prefix). The new prefix `~/.chnl/npx` passes the same `ensureSafePrivateDir` checks as before.
- I4: `~/.chnl/npx` is a sibling of `~/.chnl/outbox` and `~/.chnl/inbox`, not inside them. `channel_receive` writes only flat, generated names with text extensions via `O_CREAT|O_EXCL|O_NOFOLLOW`, and `channel_share` reads only flat outbox names, so no file-transfer path can read or replace `mcp-launcher.mjs`.
- I5: Legacy cleanup deletes at most one regular file the user owns plus two empty directories, never following a symlink and never deleting a launcher a known config still runs (R7, R8).

**Inputs and outputs this change touches.** No wire field changes: no protocol frame, relay request, or encrypted payload is added or altered.

| Item | Direction | Change |
| --- | --- | --- |
| Harness config JSON `mcpServers` key | local file write | `agentchannel` → `chnl-dev`; legacy key deleted |
| Codex TOML `[mcp_servers.<key>]` table and sub-tables | local file write | `agentchannel` → `chnl-dev`; legacy tables removed |
| `--guard`, `CHNL_GUARD`, folder flags/env | local file write | read from both keys, merged monotonic |
| Isolated launcher path | local file write | `~/.agentchannel/npx/` → `~/.chnl/npx/` |
| Legacy launcher and its directories | local delete | removed under R7/R8 conditions |
| MCP `initialize` `serverInfo.name`, `notifications/message` `logger` | stdio to the local harness | `agentchannel` → `chnl-dev` |
| Relay / P2P wire (`purpose`, `name`, `initial_message`, reasons, frames) | network | unchanged |

**Exploit-regression tests.** `packages/cli/test/install-rename.test.ts` proves no downgrade across key combinations (JSON and TOML), symlink refusal at each of `~/.agentchannel`, `~/.agentchannel/npx` and the launcher file (target bytes intact), refusal to leave a legacy inline entry, and keeping a launcher another config still runs. The existing H2 launcher test (`install.test.ts`) still proves decoy `node`/`npx`/`chnl-dev`/`.npmrc` in an untrusted repository cannot run through the persisted launcher at its new path.

## Boundaries

- No publishing by hand: GitHub Actions deploys the Worker and publishes the CLI on merge; the owner publishes to the MCP Registry.
- No rename of the `agentchannel` CLI alias, `@agentchannel/*` workspace packages, `AGENTCHANNEL_*` env vars, the watch socket directory, or product wording in tool descriptions.
- No change to OpenClaw's `mcp.servers` entries: the installer never wrote them, so users re-run `openclaw mcp set chnl-dev …` by hand as the docs show.
- Configs added by hand in harnesses the installer does not know cannot be detected; the removal note tells the user to re-paste from `chnl install --print`.

## Decision Context

- Codex env stays an inline `env = { … }` table, as the installer already wrote it; the issue text's `[mcp_servers.chnl-dev.env]` form is still recognised and replaced when found. Both parse to the same TOML entry.
- The TOML rewrite now trims trailing blank lines after the inserted block. Without it, re-installing when the managed table sat mid-file added one newline per run; the migration places the new table where the legacy table was, which made that case common.
- Rejected: deleting the old launcher unconditionally. `chnl install --target claude` on a machine whose Codex still ran the old launcher would have broken Codex silently (R8).
- Plugin key `mcp` (R12): Daniel chose it on 17 Dec 2026 ("Option B") to avoid the double `chnl` in Claude Code plugin tool names (`mcp__plugin_chnl_chnl-dev__*`). The standalone install keeps `chnl-dev`, because there the key is the only product name the harness shows.
- Release `1.1.1` (R13): Daniel approved shipping this change as `1.1.1` on 17 Dec 2026, after the review reached SHIP.
- Evidence: `.flow/evidence/rename-mcp-key-to-chnl-dev/README.md`.
