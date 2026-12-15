# Evidence: SEO v2 use-case pages

Spec: [`.flow/specs/seo-v2-use-case-pages.md`](../../specs/seo-v2-use-case-pages.md)

Captured 15 December 2026 against `wrangler dev` (local, `127.0.0.1:8799`) with headless
`agent-browser` (session `chnl-v064-qa`). No visible desktop browser was used. Full-page
screenshots were taken at 1280×900 light, 390×844 light and 375×812 dark. A curated,
downscaled subset is kept here.

## Final operator amendments (latest pass)

After the final operator-approved amendments (new USP, new metadata, the support-guide
rewrite, the Agent Tunnels / tunnel-mcp / Magpie comparison, hub order, and no version bump),
these pages were re-shot at all three viewports: home, `/guides`, the support guide, the
comparison and the Claude Code to Codex guide.

- `overflowX` is false on all 15 shots.
- Home (`home-desktop-light.jpg`, `home-phone390-light.jpg`, `home-phone375-dark.jpg`): the H1,
  hero art and "Stop being a meat proxy" stay, followed by "Share one link. Let your agent talk
  to theirs." The harness line sits under the install box. The Watch intro links "without SSH
  or a VPN" to the support guide.
- `/guides` (`guides-*.jpg`): the "Debug customer issues" and "Connect Claude Code to Codex"
  cards lead.
- The support guide (`support-*.jpg`) opens with the before/after scenario under the four
  task-shaped H2s. The long query wraps inside its code box at 375px.
- The comparison (`compare-*.jpg`) shows four equal-weight rows (chnl.dev, Agent Tunnels,
  tunnel-mcp, Magpie) across five columns on desktop. At ≤ 680px each row becomes a labelled
  card. agmsg and hcom appear only in the "Adjacent alternatives" paragraph.
- The Codex guide (`codex-*.jpg`) shows the new FAQ "Can I connect my Claude Code agent to
  someone else’s Codex?" and no Remote Control FAQ.
- The footer guide list starts with "Customer debugging".

## Earlier checks (still valid; those pages changed only in the shared footer)

- Each doc page loads exactly one stylesheet, `/doc.<sha256-hex>.css`. There were no console
  errors and no CSP violations.
- The header has four links with the current page underlined, and Guides is marked for
  `/guides/*`. The footer is grouped into Docs, Guides and Resources.
- The keyboard focus ring is visible: a 2px solid outline on the header link after Tab
  (`focus-guides-desktop-light.jpg`).
- The invite page and the 404 page are visually unchanged (`invite-phone390-light.jpg`).
- `GET /ws/<valid-id>` without an Upgrade header returns 426 with `nosniff` (fixed in review
  round 1).
- Also kept: `how-desktop-light.jpg`, `security-desktop-light.jpg`, `security-phone390-dark.jpg`,
  `rooms-desktop-dark.jpg` and `a2a-phone375-light.jpg`.

## Measured bytes (final head, all routes re-measured)

| Route | Bytes | Budget |
| --- | ---: | ---: |
| `/` | 17,336 | 17,408 |
| `/how-it-works` | 12,786 | 16,384 |
| `/security` | 13,973 | 16,384 |
| `/guides` | 5,553 | 16,384 |
| `/guides/agent-to-agent-mcp` | 10,793 | 16,384 |
| `/guides/claude-code-to-codex` | 11,300 | 16,384 |
| `/guides/cross-company-agent-support` | 10,241 | 16,384 |
| `/guides/multi-agent-rooms` | 7,929 | 16,384 |
| `/guides/agent-messaging-tools-compared` | 9,186 | 16,384 |
| `/doc.<hash>.css` | 5,603 | — |
| `/llms.txt` | 2,031 | 2,048 |
| `/llms-full.txt` | 22,578 | — |
| `/sitemap.xml` | 922 (9 URLs) | — |
| Invite page | < 10,240 (asserted for the longest slug in `worker.test.ts`) | 10,240 |

The stylesheet is served with `text/css; charset=utf-8`,
`public, max-age=31536000, immutable` and `nosniff`.

## Scope

No package versions changed. `packages/cli/**`, `packages/p2p-bin/**`, `pnpm-lock.yaml` and
`server.json` match `origin/main`, so this PR runs no npm pack, `server.json` or CLI stdio
check. Those belong to the parallel `fix/v0-6-4-join-expected-max-peers` PR.
`softwareVersion` in the home JSON-LD is read from `packages/cli/package.json` at build time
(currently `0.6.3`).

## Tests

`pnpm typecheck && pnpm build && pnpm test`: Protocol 20 passed, Worker 19 passed, CLI 97
passed (8 files).

## Review round 8 fixes

The README puts the OpenClaw install caveat directly under the first install command, and the
comparison and `llms-full.txt` note that OpenClaw needs a manual `mcp.servers` entry. The
comparison was re-measured (9,186 bytes) and re-checked at 375×812 dark: no overflow.
