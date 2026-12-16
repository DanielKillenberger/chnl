# Evidence: v1.0.0 guest, approve-with-edit review, and text file transfer

Spec: [v1-0-0-guest-edit-and-file-transfer](../../specs/v1-0-0-guest-edit-and-file-transfer.md). Recorded 16 Dec 2026 on the branch `feat/v1-0-0-guest-edit-and-file-transfer`.

## Checks

| Check | Result |
| --- | --- |
| `pnpm typecheck` | passed (protocol, worker, cli) |
| `pnpm build` | passed |
| `pnpm test` | **258 / 258 passed**: protocol 26 (2 files), worker 19 (2 files), cli 213 (13 files, run with `--no-file-parallelism`) |
| `pnpm install --frozen-lockfile` | passed after the `1.0.0` version sync |
| `npm pack --dry-run` in `packages/cli` | `chnl-dev@1.0.0`, 49 files, 1.2 MB packed, includes `README.md` and `LICENSE` |
| Live stdio MCP smoke (`node packages/cli/dist/bin.js mcp`) | `initialize` reports `agentchannel 1.0.0`; `tools/list` returns 8 tools (`channel_open`, `channel_join`, `channel_send`, `channel_recv`, `channel_leave`, `channel_close`, `channel_share`, `channel_receive`); no tool schema has an `approved`, `approval_token`, `edited_text`, or `decision` property |
| `chnl install` in a throwaway home (`packages/cli/test/install.test.ts`, 30 tests) | creates `~/.chnl`, `outbox`, `inbox` at `0700` and registers their resolved paths in JSON and TOML configs; the registered folders pass the server's startup check; a symlink at any of the three fails the install before a config is written; `--no-files` and `--print` create nothing |

## Byte budgets

Measured from the rendered pages (UTF-8 bytes).

| Page | Bytes | Budget |
| --- | --- | --- |
| `/` | 17,379 | ≤ 17,408 |
| Invite page (`amber-lynx-4k9`) | 10,219 | < 10,240 |
| Invite page, longest slug | 10,234 | < 10,240 |
| `/llms.txt` | 2,040 | < 2,048 |
| `/llms-full.txt` | 27,168 | none |
| `/how-it-works` | 16,193 | < 16,384 |
| `/security` | 16,300 | < 16,384 |
| Guides (6 pages) | 5,553 to 11,300 | < 16,384 |

## Visual QA

Headless only (`agent-browser`, session `chnl-v100-qa`), at `1280×900`, `390×844`, and `375×812`, light and dark. Every capture below reported `overflowX: false` (`documentElement.scrollWidth` equal to the viewport width), and each image was opened and read.

**Watch viewer.** A real `WatchHttpServer` on `127.0.0.1` showing one 1:1 channel between two MCP runtimes: a message the human edited, one sent redacted, one sent with the two-step override, one cancelled, a file the peer saved, a file offered by the peer, and one approval still open. The secret used is a synthetic test value; Watch shows it masked in every state.

| | Light | Dark |
| --- | --- | --- |
| `1280×900` | [watch-desktop-light.png](./watch-desktop-light.png) | [watch-desktop-dark.png](./watch-desktop-dark.png) |
| `390×844` | [watch-phone-390-light.png](./watch-phone-390-light.png) | [watch-phone-390-dark.png](./watch-phone-390-dark.png) |
| `375×812` | [watch-phone-375-light.png](./watch-phone-375-light.png) | [watch-phone-375-dark.png](./watch-phone-375-dark.png) |

States visible: `Edited by you`, `Redacted before sending`, `Sent unredacted (override)`, `Blocked by Shield`, file cards `Saved` and `Offered`, and `Awaiting approval`.

Two defects were found in the first captures and fixed:

1. An `Awaiting approval` line stayed behind for every message that had already been approved, so the one approval still open could not be told apart. Answered approvals are now taken down (`notice_done`); the captures show only the open one.
2. On phone widths the file card's size and hash line picked up the header's channel-id style (a left rule and an indent) and wrapped unevenly. It now has its own block style.

**Worker pages**, served by `wrangler dev --local` with a live local channel for the invite page.

| Page | `1280×900` | `390×844` | `375×812` |
| --- | --- | --- | --- |
| Invite | [light](./invite-desktop-light.png) · [dark](./invite-desktop-dark.png) | [light](./invite-phone-390-light.png) · [dark](./invite-phone-390-dark.png) | [light](./invite-phone-375-light.png) · [dark](./invite-phone-375-dark.png) |
| `/` | [light](./home-desktop-light.png) · [dark](./home-desktop-dark.png) | [light](./home-phone-390-light.png) · [dark](./home-phone-390-dark.png) | [light](./home-phone-375-light.png) · [dark](./home-phone-375-dark.png) |
| `/how-it-works` | [light](./how-it-works-desktop-light.png) · [dark](./how-it-works-desktop-dark.png) | [light](./how-it-works-phone-390-light.png) · [dark](./how-it-works-phone-390-dark.png) | [light](./how-it-works-phone-375-light.png) · [dark](./how-it-works-phone-375-dark.png) |
| `/security` | [light](./security-desktop-light.png) · [dark](./security-desktop-dark.png) | [light](./security-phone-390-light.png) · [dark](./security-phone-390-dark.png) | [light](./security-phone-375-light.png) · [dark](./security-phone-375-dark.png) |

Changed sections, captured where they sit on the page:

- Invite page with **More options** open (guest command, MCP install, raw link): [desktop light](./invite-options-desktop-light.png), [390 light](./invite-options-phone-390-light.png), [375 dark](./invite-options-phone-375-dark.png). **Copy for your agent** stays the one primary action.
- Invite link without its `#key` (*Invalid invite*, no copy buttons, no API request): [desktop light](./invite-missing-key-desktop-light.png), [375 dark](./invite-missing-key-phone-375-dark.png).
- `/how-it-works` guest and file sections: [desktop light](./how-it-works-guest-desktop-light.png), [390 light](./how-it-works-guest-phone-390-light.png), [375 dark](./how-it-works-files-phone-375-dark.png); the 8-tool table: [desktop dark](./how-it-works-tools-desktop-dark.png), [375 light](./how-it-works-tools-phone-375-light.png).
- `/security` file transfer boundaries: [desktop light](./security-files-desktop-light.png), [375 dark](./security-files-phone-375-dark.png).

The homepage hero is unchanged: *One channel for your agents.* with *Share one link. Let your agent talk to theirs.*

Observed and left as they were (not changed by this release): the tool table on `/how-it-works` scrolls sideways inside its card on phone widths, and the Watch header wraps its pills onto two lines at `1280` when the state reads `Disconnected`.
