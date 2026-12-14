---
id: v0-1-1-mit-and-github-link
title: "v0.1.1 — MIT license, public repo metadata, GitHub footer link on chnl.dev, and S22 clipboard race guard"
after: v0-1-core-channel-worker-and-mcp
---

## Goal

Prepare the repository for open-source MIT publication at `https://github.com/DanielKillenberger/chnl` and add a subtle GitHub footer link on `chnl.dev` (`GET /`, `GET /:id`, and `404`) while preserving the `< 10 KB` raw budget, strict hash-based CSP, and Astra 6.3 aesthetic.

## Acceptance Criteria

- **R1:** Root `LICENSE` contains the MIT License (`Copyright (c) 2026 Daniel Killenberger`), and `package.json` across root and all workspace packages (`protocol`, `worker`, `cli`) declares `"license": "MIT"`, `"homepage": "https://chnl.dev"`, and `"repository": { "type": "git", "url": "https://github.com/DanielKillenberger/chnl.git" }`.
- **R2:** `GET /`, `GET /:id`, and `404` on `packages/worker` include a calm footer link to `https://github.com/DanielKillenberger/chnl` with `target="_blank" rel="noopener noreferrer"`, keeping both `GET /` and `GET /:id` strictly `< 10,240` bytes raw with zero CSP regressions or overflow on desktop (`1280×900`) and phone (`390×844`).
- **R3:** `README.md` and `AGENTS.md` reflect open-source MIT licensing and `https://github.com/DanielKillenberger/chnl` (removing private-repo phrasing).
- **R4:** Round 8 nit `S22` is resolved: `invite-client.ts` rechecks `ended` after `navigator.clipboard.writeText()` rejects before running the selection-based fallback or `prompt()`.

## Boundaries

- Do not rename the GitHub repository or change its visibility from this branch (handled by the coordinator after merge).
- No changes to the wire protocol, Durable Object relay invariants, or CLI runtime behavior.

## Decision Context

- Operator explicitly requested MIT licensing, repository alignment to `https://github.com/DanielKillenberger/chnl`, and a subtle footer link on `chnl.dev` across `GET /` and `GET /:id`.

## Open Questions

None.
