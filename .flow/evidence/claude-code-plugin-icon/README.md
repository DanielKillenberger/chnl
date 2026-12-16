# Evidence: claude-code-plugin-icon

All runs on omarchy, 16 Dec 2026, Claude Code 2.1.346, Node 22.

## Icon file (measured)

`.claude-plugin/icon.png` is copied verbatim from the operator-approved Option A preview (`icon-fullbleed.png`); `cmp` reports no difference.

```
PNG image data, 1024 x 1024, 8-bit/color RGB, non-interlaced
size: 81414 bytes
sha256: 60998f2c5b6b652cdb8398e733496bfe1845fead7fa6ac56c6f45c85057dc761
```

## `claude plugin validate --strict --profile directory .` (measured)

Before (`origin/main` b0b64d9): exit 1, one warning `ICON_MISSING`, `✘ Validation failed (--profile directory with --strict treats the plugin directory's warnings as errors)`.

After (this branch): exit 0.

```
Validating marketplace manifest: <repo>/.claude-plugin/marketplace.json

Provides:

  ❯ mcpServers: agentchannel stdio npx ["-y","chnl-dev@1.0.0","mcp"]
  ❯ skills: chnl:chnl

Hosts not read for: mcpServers (1), skills (1)
Hosts not declared: list what these parts reach under "network.hosts" in plugin.json

Plugin directory checks for <repo>. The plugin directory is the catalog that plugins are submitted to; this is a subset of what it runs.

About these checks:

  ❯ This folder also holds a marketplace manifest. The plugin directory treats such a folder as a plugin, so these checks cover only the plugin in this folder. To check another plugin that the marketplace lists, run validate on that plugin's folder.

✔ These checks found nothing to report

The directory also runs a safety scan and a policy review that this command does not.

✔ Validation passed
```

The two `Hosts` lines are informational and print identically on `origin/main`; they are not warnings or problems.

## `node scripts/check-plugin-manifests.mjs` (measured)

```
plugin manifests, .mcp.json and server.json match chnl-dev@1.0.0
```

Exit 0. Against a temp copy of the manifests with the icon replaced, it exits 1 for each case:

```
missing   exit=1 Error: ENOENT: no such file or directory, open '…/.claude-plugin/icon.png'
nonsquare exit=1 AssertionError [ERR_ASSERTION]: .claude-plugin/icon.png is square            (1024×512 IHDR)
small     exit=1 AssertionError [ERR_ASSERTION]: .claude-plugin/icon.png is 512–2048 px (got 256)
notpng    exit=1 AssertionError [ERR_ASSERTION]: .claude-plugin/icon.png has a PNG signature  (GIF header)
big       exit=1 AssertionError [ERR_ASSERTION]: .claude-plugin/icon.png is under 2 MiB       (icon + 2 MiB padding)
truncated24 exit=1 AssertionError [ERR_ASSERTION]: .claude-plugin/icon.png starts with a complete IHDR chunk  (file ends after height)
ihdrlen0  exit=1 AssertionError [ERR_ASSERTION]: .claude-plugin/icon.png starts with a complete IHDR chunk  (IHDR length 0)
ok        exit=0                                                                             (approved icon)
```

The synthetic fixtures are a full 33-byte signature + IHDR chunk (length 13, CRC bytes zeroed) except where the case breaks that on purpose.

## `pnpm test` (measured)

Exit 0: manifest check as above, then protocol 26/26, worker 19/19, CLI 213/213 (13 files). The CLI P2P tests need `crates/chnl-p2p` built (`cargo build --release --manifest-path crates/chnl-p2p/Cargo.toml`); the first run in this fresh worktree failed only those 3 tests with `chnl-p2p binary not found`, as CI builds the helper before testing.
