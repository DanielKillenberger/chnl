---
id: v0-6-3-install-antigravity-config-path
title: Install into Antigravity 2.0's ~/.gemini/config/mcp_config.json
after: v0-6-2-group-capacity-consistency
---

## Goal

`npx -y chnl-dev install` missed Antigravity 2.0 (`agy` CLI and ACP) in live harness testing, because `packages/cli/src/install.ts` only probed the legacy Antigravity IDE path `~/.gemini/antigravity/mcp_config.json`. Antigravity 2.0 reads `~/.gemini/config/mcp_config.json`. This change makes the installer detect and write that path, keeps the legacy path working on machines that still have it, and reports each path under its own label.

## Threat Model & Invariants

### Adversary

- A prompt-injected agent or untrusted repository that can run `chnl install` (or wait for the person to run it) and can pre-create files and symlinks under the person's home directory, aiming to (a) downgrade an existing strict guard floor through a re-install, (b) make the installer overwrite an unrelated file through a symlinked config path, or (c) drop the person's other MCP servers.

### Trusted authority

- The person running `chnl install`, and the existing config files they own. The installer adds no network or wire surface; no field crosses the wire in this change.

### Invariants

1. **Guard floor survives re-install on every Antigravity path.** An existing `--guard strict` arg or `CHNL_GUARD=strict` env in `mcpServers.agentchannel` is preserved on both `~/.gemini/config/mcp_config.json` and `~/.gemini/antigravity/mcp_config.json`, through the same `upsertJsonConfig` → `extractExistingGuardConfig` path (v0.6.1 B9) every JSON harness uses.
2. **No clobbering.** Only `mcpServers.agentchannel` is replaced; sibling `mcpServers` entries and other top-level keys stay as they were. An existing `mcpServers` that is not a JSON object (for example an array) is refused and the file left unchanged, rather than silently replaced.
3. **No symlink or path traversal writes.** Both paths go through `assertSafeConfigTarget`: a symlinked or foreign-owned config directory or `mcp_config.json` is refused before any write, and writes stay atomic with `0600` mode.
4. **No surprise directories.** Auto-detection creates `~/.gemini/config/` only when Antigravity 2.0 is present (`~/.gemini/config`, `~/.gemini/antigravity-cli` or `~/.gemini/antigravity-acp` exists) or `--target antigravity` names it; a bare `~/.gemini` (Gemini CLI) does not count. The legacy directory is never created.
5. **Legacy keeps working.** The legacy config is written before the 2.0 config, so an unreadable 2.0 config still fails the install but cannot stop the legacy config from being updated as it was on v0.6.2.

### Egress inventory

| Surface | Field | Change |
| --- | --- | --- |
| Local file `~/.gemini/config/mcp_config.json` | `mcpServers.agentchannel` (`command`, `args`, `env`) | New write target, same JSON writer as every other JSON harness. |
| Local file `~/.gemini/antigravity/mcp_config.json` | `mcpServers.agentchannel` | Unchanged; written only when that directory or file exists. |
| Relay / P2P wire | — | None. |

## Acceptance Criteria

- **R1:** Auto-detection writes `~/.gemini/config/mcp_config.json` when `~/.gemini/config`, `~/.gemini/antigravity-cli`, `~/.gemini/antigravity-acp` or that file exists, and does not create `~/.gemini/antigravity/`.
- **R2:** A machine with only `~/.gemini/antigravity/` keeps working as before and does not gain `~/.gemini/config/`.
- **R3:** With both present, one install writes both files once each; the output labels them `Antigravity` and `Antigravity (legacy IDE)` with their paths, and `updated` lists `antigravity` once.
- **R4:** `--target antigravity` always writes the Antigravity 2.0 path, plus the legacy path only when it is present. Unknown-target errors list each id once.
- **R5:** On both paths, re-install (auto-detect and `--target antigravity`) keeps `--guard strict`, `CHNL_GUARD=strict` and sibling `mcpServers`, and a second run changes nothing.
- **R6:** A symlinked `~/.gemini/config` directory or `mcp_config.json` is refused without writing through it.
- **R7:** `[inferred]` A bare `~/.gemini` directory is not detected as Antigravity.
- **R9:** `[inferred]` (review round 1) A malformed 2.0 config does not stop a valid legacy config from being updated, and a non-object `mcpServers` in any JSON harness config is refused without changing the file.
- **R8:** All six npm packages, `PACKAGE_VERSION`, `pnpm-lock.yaml` and version assertions move to `0.6.3`; `README.md` and `/guides/claude-code-to-codex` + `/llms-full.txt` name `~/.gemini/config/mcp_config.json`, within the existing size budgets.

## Boundaries

- No uninstall command: `install.ts` has none today, so "uninstall" in the request has nothing to cover; adding one is new scope (see Decision Context).
- No change to `.github/workflows/publish-npm.yml`, the wire protocol, the Worker runtime, or the other harnesses.
- A symlinked `~/.gemini` parent directory is not newly checked; this matches every other harness, whose parent directories are not checked either.

## Decision Context

- **Two entries share id `antigravity`** rather than adding a new id (`antigravity-legacy`): `--target antigravity` keeps meaning "Antigravity" for people and scripts, and legacy machines keep getting updated. Rejected: switching to the new path only, which would leave legacy IDE users with a stale entry.
- **Order instead of per-target error collection (review round 1, S1):** listing the legacy entry before the 2.0 entry restores v0.6.2 behaviour for legacy users without changing the installer's stop-at-first-error behaviour for every other harness.
- **Explicit target selects the current (last-listed) config + present siblings** so `--target antigravity` on a machine with neither directory installs where Antigravity 2.0 will look, without creating the legacy directory.
- **Uninstall:** the request asked for install/update/uninstall tests, but `chnl install` has no uninstall mode (checked `install.ts` and `cli.ts` on `de0c1a8`). Tests cover install and update; uninstall is left for the owner to request as its own spec.
- **Reproduction:** the new tests in `packages/cli/test/install.test.ts` failed on `de0c1a8` (9 of 10; only the bare-`~/.gemini` test passed) and pass after the fix.
