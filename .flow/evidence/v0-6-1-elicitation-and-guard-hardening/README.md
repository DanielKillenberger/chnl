# Evidence: v0.6.1 Native MCP Elicitation & Guard Hardening

## Test Suite Verification

- `pnpm typecheck` — passed across `@agentchannel/protocol`, `@agentchannel/worker`, and `chnl-dev`.
- `pnpm build` — passed (protocol, worker dry-run `191.59 KiB` / `92.35 KiB` gzip, CLI bundle).
- `pnpm test` — **108/108 passed**:
  - `@agentchannel/protocol`: 20/20 passed (including `id` & calendar-validated canonical ISO-8601 `sent_at` checks)
  - `@agentchannel/worker`: 17/17 passed (including `< 10 KB` invite page with full stealth-Unicode & context-aware joiner `purpose` hygiene, `/llms.txt` `< 2 KiB`, and `/security` `< 16 KiB` budgets)
  - `chnl-dev` (`packages/cli`): 71/71 passed across 8 test files, including `install.test.ts` (10 tests, preserving strict guard config on re-install), `guard-dlp.test.ts` (10 tests), and `guard-adversarial.test.ts` (19 exploit-regression suites covering `watch_url` self-approval/downgrade, strict guard floor enforcement, 7-field canary sweep with zero-egress HTTP/WS instrumentation, strict covert-channel sweep, inbound metadata hygiene, elicitation fail-closed edge cases, invite URL/origin secret & external-relay gating, mid-token stealth-Unicode DLP offsets, strict inbound secret masking, immediate remote-close elicitation abort, non-destructive MCP request cancellation, omission of affirmative elicitation defaults / `form.applyDefaults` fail-closed, duplicate/empty `--guard` flag rejection, consolidated strict connection approval & integer `ttl_minutes`, sanitized/bounded MCP errors, inbound `id`/`sent_at` pre-ACK validation, room sender-departure approval invalidation including early join-buffered messages, and post-upgrade pre-handshake WebSocket close reason suppression).

## Live Browser & Visual QA

Live interactive verification ran in the MergeFoundry session browser (`browser_open` / `browser_run`, verifying zero console errors, zero horizontal overflow at `1280×900` and `390×844`, non-interactive `<span id="guard" role="status">` pill, zero `#approvals` container, and `/` → `/security#local-guard` link navigation). Static PNG evidence captures below were taken with headless `agent-browser` (because `browser_open`/`browser_run` returns accessibility text rather than writing PNG files to disk) and visually inspected:

- Watch UI (`1280×900` & `390×844`, light & dark):
  - [watch-desktop-light.png](./watch-desktop-light.png)
  - [watch-desktop-dark.png](./watch-desktop-dark.png)
  - [watch-phone-light.png](./watch-phone-light.png)
  - [watch-phone-dark.png](./watch-phone-dark.png)
- Homepage `/` (`1280×900` & `390×844`, light & dark):
  - [home-desktop-light.png](./home-desktop-light.png)
  - [home-desktop-dark.png](./home-desktop-dark.png)
  - [home-phone-light.png](./home-phone-light.png)
  - [home-phone-dark.png](./home-phone-dark.png)
- Security page `/security` (`1280×900` & `390×844`, light & dark):
  - [security-desktop-light.png](./security-desktop-light.png)
  - [security-desktop-dark.png](./security-desktop-dark.png)
  - [security-phone-light.png](./security-phone-light.png)
  - [security-phone-dark.png](./security-phone-dark.png)
