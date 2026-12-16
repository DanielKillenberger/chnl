# Evidence: claude-code-plugin-subfolder

All runs on omarchy, 16 Dec 2026, Claude Code 2.1.346, Node 26.13.1 (CI uses Node 22). `<repo>` stands for the worktree path and `<cfg>` for a fresh temporary `CLAUDE_CONFIG_DIR`.

## `plugins/chnl/` contents (measured)

Six regular files, 94,485 bytes in total. The repository has 316 tracked files, about 27.6 MB.

| File | Bytes |
| --- | ---: |
| `.claude-plugin/icon.png` | 81,414 |
| `.claude-plugin/plugin.json` | 710 |
| `.mcp.json` | 124 |
| `LICENSE` | 1,076 |
| `README.md` | 3,248 |
| `skills/chnl/SKILL.md` | 7,913 |

`icon.png` sha256 is still `60998f2c5b6b652cdb8398e733496bfe1845fead7fa6ac56c6f45c85057dc761` (git records it as a 100% rename). `README.md` has 487 words.

## `claude plugin validate --strict --profile directory plugins/chnl` (measured, exit 0)

```
Validating plugin manifest: <repo>/plugins/chnl/.claude-plugin/plugin.json

Provides:

  ❯ mcpServers: agentchannel stdio npx ["-y","chnl-dev@1.1.0","mcp"]
  ❯ skills: chnl:chnl

Hosts not read for: mcpServers (1), skills (1)
Hosts not declared: list what these parts reach under "network.hosts" in plugin.json

Plugin directory checks for <repo>/plugins/chnl. The plugin directory is the catalog that plugins are submitted to; this is a subset of what it runs.

✔ These checks found nothing to report

The directory also runs a safety scan and a policy review that this command does not.

✔ Validation passed
```

The two `Hosts` lines are informational (they printed the same for the root plugin in `claude-code-plugin-icon`). `network.hosts` is not added: the SchemaStore `claude-code-plugin-manifest.json` schema, fetched 16 Dec 2026, declares no `network` property (its keys: `$schema agents author channels commands dependencies description homepage hooks keywords license lspServers mcpServers monitors name outputStyles repository settings skills themes userConfig version`).

## `claude plugin validate .claude-plugin/marketplace.json` (measured, exit 0)

```
Validating marketplace manifest: <repo>/.claude-plugin/marketplace.json

✔ Validation passed
```

## Live install in a clean `CLAUDE_CONFIG_DIR` (measured)

`claude plugin marketplace add .` (bare dot) is rejected by this Claude Code version with `✘ Invalid marketplace source format. Try: owner/repo, https://..., or ./path`, so the run uses `./`:

```
$ claude plugin marketplace add ./
Adding marketplace…✔ Successfully added marketplace: chnl-dev (declared in user settings)
$ claude plugin install chnl@chnl-dev
Installing plugin "chnl@chnl-dev"...✔ Successfully installed plugin: chnl@chnl-dev (scope: user)
$ claude plugin list
Installed plugins:

  ❯ chnl@chnl-dev
    Version: 1.1.0
    Read from: <repo>/plugins/chnl
    Scope: user
```

The install cache holds only the six plugin files:

```
<cfg>/plugins/cache/chnl-dev/chnl/1.1.0/README.md
<cfg>/plugins/cache/chnl-dev/chnl/1.1.0/LICENSE
<cfg>/plugins/cache/chnl-dev/chnl/1.1.0/.mcp.json
<cfg>/plugins/cache/chnl-dev/chnl/1.1.0/.claude-plugin/icon.png
<cfg>/plugins/cache/chnl-dev/chnl/1.1.0/.claude-plugin/plugin.json
<cfg>/plugins/cache/chnl-dev/chnl/1.1.0/skills/chnl/SKILL.md
```

`claude mcp list`, run from an empty temporary folder. Before that folder was trusted it printed `plugin:chnl:agentchannel: npx -y chnl-dev@1.1.0 mcp - - Not checked (folder not trusted; run \`claude\` here)`; after `hasTrustDialogAccepted` was set for it in `<cfg>/.claude.json`:

```
Checking MCP server health…

plugin:chnl:agentchannel: npx -y chnl-dev@1.1.0 mcp - ✔ Connected
```

## `node scripts/check-plugin-manifests.mjs` (measured)

```
plugins/chnl (6 files, 94485 bytes), marketplace and server.json match chnl-dev@1.1.0
```

Exit 0. Against temporary copies of the repository files, each broken case exits 1 with this first error:

```
skill-drift    AssertionError: plugins/chnl/skills/chnl/SKILL.md is identical to skills/chnl/SKILL.md
license-drift  AssertionError: plugins/chnl/LICENSE is identical to LICENSE
stray-lockfile AssertionError: plugins/chnl holds only the plugin files          (pnpm-lock.yaml added)
stray-flow     AssertionError: plugins/chnl holds only the plugin files          (.flow/x added)
symlink        AssertionError: plugins/chnl/LICENSE is a regular file            (LICENSE as symlink to ../../LICENSE)
short-readme   AssertionError: plugins/chnl/README.md has at least 40 words (got 2)
old-source     AssertionError: Expected values to be strictly equal              (marketplace source "./")
oversize       AssertionError: plugins/chnl is under 512 KiB (got 901764 bytes)
missing-mcp    Error: ENOENT … plugins/chnl/.mcp.json
```

## `pnpm typecheck && pnpm build && pnpm test` (measured)

- `pnpm typecheck`: passed. `pnpm build`: passed.
- `pnpm test`: `check-plugin-manifests.mjs` passed, protocol 26/26 and worker 46/46 passed. The CLI suite failed locally only in live direct-P2P QUIC tests, and a different set each run:
  - run 1 (fresh worktree, `chnl-p2p` not yet built): 4 failed, 3 of them `chnl-p2p binary not found`;
  - run 2 (after `cargo build --release`): 219 passed, 2 failed (`Timed out waiting for peer p1 transport=p2p (got relay)`, `Timed out waiting for condition`);
  - run 3 (those three files only): 48 passed, 3 failed, again P2P upgrade timeouts, in different tests.

  No CLI test reads `.mcp.json`, `.claude-plugin/` or `plugins/` (`git grep` finds those paths only in `scripts/check-plugin-manifests.mjs`), and `packages/**` and `crates/**` are unchanged, so these failures are unrelated to this change (inferred). GitHub Actions CI, which builds `chnl-p2p` and runs the same `pnpm test`, is the result of record on the PR.
