# Evidence — `v0-6-0-local-guard-and-dlp`

## DLP Scanner Latency Benchmark (Measured)

Measured on local Node.js v22 over 2,000 typical developer debugging messages (warm JIT) plus a 120 KiB adversarial PEM payload:

| Metric | Measured | Target |
| --- | --- | --- |
| Typical message p50 | `0.0037 ms` | `< 1.0 ms` |
| Typical message p95 | `0.0057 ms` | `< 1.0 ms` |
| Typical message p99 | `0.0119 ms` | `< 1.0 ms` |
| Adversarial 112 KiB repeated unterminated PEM headers | `1.68 ms` | `< 40 ms` (linear O(N)) |
| Adversarial 120 KiB PEM body | `2.40 ms` | `< 50 ms` (ReDoS-proof) |

## Live Browser Visual & Interactive QA (MergeFoundry Session Browser)

Verified live against `WatchHttpServer` (`http://127.0.0.1:<port>/#<token>`) with hash-locked CSP, zero `innerHTML`, zero console errors, zero CSP errors, and zero horizontal overflow (`overflowX: false`):

- **Desktop Light (`1280×900`, `headerHeight: 65px`, `overflowX: false`):** [desktop-light.jpg](./desktop-light.jpg)
- **Desktop Dark (`1280×900`, `headerHeight: 65px`, `overflowX: false`):** [desktop-dark.jpg](./desktop-dark.jpg)
- **Mobile Light (`390×844`, `headerHeight: 97px`, 2-row header, `overflowX: false`):** [mobile-light.jpg](./mobile-light.jpg)
- **Mobile Dark (`390×844`, `headerHeight: 97px`, 2-row header, `overflowX: false`):** [mobile-dark.jpg](./mobile-dark.jpg)

Live interactive steps verified in the same browser session (6/6 passed, zero errors):
1. Clicked **Redact & Send** on the outbound secret hold card -> card dismissed, pending badge decremented `2 → 1`, message count updated `3 → 4` with `Redacted` badge.
2. Clicked **Approve** on the inbound approval card -> card dismissed, pending badge cleared, message count updated `4 → 5` with `⚠ 4 hidden chars stripped` badge.
3. Clicked **Shield: Strict** -> live toggled to **Shield: Standard** via authenticated `POST /guard`, appending `"Guard switched to Standard (outbound secret firewall)"`.
