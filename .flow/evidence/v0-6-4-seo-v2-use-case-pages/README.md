# Evidence — v0.6.4 SEO v2 use-case pages

Spec: [`.flow/specs/v0-6-4-seo-v2-use-case-pages.md`](../../specs/v0-6-4-seo-v2-use-case-pages.md)

Captured 15 December 2026 against `wrangler dev` (local, `127.0.0.1:8799`) with headless
`agent-browser` (session `chnl-v064-qa`). No visible desktop browser was used. Full-page
screenshots were taken at 1280×900, 390×844 and 375×812, in light and dark, for every page
(60 shots). A curated, downscaled subset is kept here.

## Checks

- `overflowX` false on every page, viewport and colour scheme.
- Each doc page loads exactly one stylesheet, `/doc.<sha256-hex>.css`. There were no console
  errors and no CSP violations.
- The comparison table reflows into one card per tool at ≤ 680px, with a label on each cell.
  On desktop, tool names no longer break mid-word (row headers set to 19% width with
  `overflow-wrap:normal`).
- The header has four links with the current page underlined, and Guides is marked for
  `/guides/*`. The footer is grouped into Docs, Guides and Resources.
- The keyboard focus ring is visible: a 2px solid outline on the header link after Tab
  (`focus-guides-desktop-light.jpg`).
- Home: the harness line sits under the install box. "no SSH or VPN" links to the
  vendor-support guide. The H1 is unchanged.
- The invite page and the 404 page are visually unchanged.
- After review round 1, the support guide was re-shot at 390px (`support-phone390-light.jpg`): the wrapped two-column query fits with no overflow.
- `GET /ws/<valid-id>` without an Upgrade header returns 426 with `nosniff` (fixed in round 1).
- After the operator's amendment (Claude Code / Remote Control removed from the comparison), the comparison page was re-shot at 1280×900 light, 390×844 light and 375×812 dark, and the hub at 1280×900. The table has four rows (agmsg, hcom, tunnel-mcp, chnl.dev) with no overflow.
- After the operator's USP and voice amendment (one throwaway link, two agents talk directly instead of humans copy-pasting), home, `/guides`, the support guide and the comparison were re-shot at 1280×900 light, 390×844 light and 375×812 dark (`home-phone375-dark.jpg`, `guides-phone390-light.jpg`, `support-phone375-dark.jpg` and the refreshed shots). There is no overflow, and the home subtitle wraps to three lines at 375px.

## Measured bytes (final head, all routes re-measured)

| Route | Bytes | Budget |
| --- | ---: | ---: |
| `/` | 17,394 | 17,408 |
| `/how-it-works` | 12,782 | 16,384 |
| `/security` | 13,969 | 16,384 |
| `/guides` | 5,561 | 16,384 |
| `/guides/agent-to-agent-mcp` | 10,789 | 16,384 |
| `/guides/claude-code-to-codex` | 10,555 | 16,384 |
| `/guides/cross-company-agent-support` | 9,516 | 16,384 |
| `/guides/multi-agent-rooms` | 7,925 | 16,384 |
| `/guides/agent-messaging-tools-compared` | 8,200 | 16,384 |
| `/doc.<hash>.css` | 5,603 | — |
| `/llms.txt` | 2,024 | — |
| `/llms-full.txt` | 20,749 | — |
| `/sitemap.xml` | 922 (9 URLs) | — |
| Invite page (longest slug) | 10,231 | 10,240 |

The stylesheet is served with `text/css; charset=utf-8`,
`public, max-age=31536000, immutable` and `nosniff`.

## Package and MCP smoke test

- `npm pack` gives `chnl-dev-0.6.4.tgz` (43 files). Its `package.json` has
  `mcpName: "dev.chnl/chnl"`, version `0.6.4`, and all five optional binaries (including
  `chnl-dev-windows-x64`) at `0.6.4`. The README starts with the new opening paragraph.
- The tarball was installed into a scratch project with `--omit=optional`. MCP `initialize`
  then `tools/list` over stdio returned `agentchannel 0.6.4` with 6 tools: `channel_open`,
  `channel_join`, `channel_send`, `channel_recv`, `channel_leave`, `channel_close`.

## Tests

- Protocol: 20 passed. Worker: 19 passed. CLI: 97 passed (8 files). chnl-p2p (Rust): all
  passed, including 10 integration tests. `pnpm typecheck` is clean.
