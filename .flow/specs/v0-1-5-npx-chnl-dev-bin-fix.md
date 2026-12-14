---
id: v0-1-5-npx-chnl-dev-bin-fix
title: "v0.1.5 — Add chnl-dev bin entry and normalize CLI package.json metadata for npm publish"
after: v0-1-3-chnl-dev-and-readme-hero
---

## Goal

Fix `npx -y chnl-dev install` resolution by adding a `"chnl-dev"` entry to `packages/cli/package.json`'s `"bin"` map, and normalize `"bin"` paths and `"repository.url"` so `npm publish --dry-run` emits zero `npm warn publish` / `npm pkg fix` warnings.

## Acceptance Criteria

- **R1 (`packages/cli/package.json` `bin` and `repository.url`):**
  - `"bin"` maps `"chnl-dev"`, `"chnl"`, and `"agentchannel"` all to `"dist/bin.js"` (no leading `./`).
  - `"repository.url"` is `"git+https://github.com/DanielKillenberger/chnl.git"`.

- **R2 (Pack test coverage in `packages/cli/test/install.test.ts`):**
  - The tarball pack test asserts `packedPkg.bin` equals `{ "chnl-dev": "dist/bin.js", chnl: "dist/bin.js", agentchannel: "dist/bin.js" }` and `packedPkg.repository?.url === "git+https://github.com/DanielKillenberger/chnl.git"`.
  - Existing `install.ts` resolution behavior remains intact and all `install.test.ts` cases pass.

- **R3 (Verification):**
  - `pnpm typecheck && pnpm build && pnpm test` passes cleanly.
  - `cd packages/cli && npm publish --dry-run` completes with zero `npm warn publish` / `npm pkg fix` warnings.

## Boundaries

- Do **not** touch `.github/**` or `.flow/specs/v0-1-4-ci-cd-deploy-and-publish.md` (owned by parallel worker `s-862`).
- Only touch `packages/cli/package.json`, `packages/cli/test/install.test.ts`, and `.flow/specs/v0-1-5-npx-chnl-dev-bin-fix.md`.
- Do **not** run `npm publish` or `wrangler deploy`.

## Decision Context

- Under npm 9/10/11 (`libnpmexec`), a package with multiple `bin` entries and none matching the package name (`chnl-dev`) fails `npx -y chnl-dev install` with `could not determine executable to run`. Adding `"chnl-dev": "dist/bin.js"` resolves the default executable directly while keeping `"chnl"` and `"agentchannel"` aliases.
- Checked `packages/cli/src/install.ts`: `isGlobalBinOnPath` checks for `chnl` on `PATH` and `resolveMcpInvocation` emits `npx -y chnl-dev mcp` under `npx`/`dlx`/`bunx`; adding the `chnl-dev` bin entry requires no changes to `install.ts`.

## Open Questions

None.
