---
id: v0-6-1-landing-shield-and-docs-rule
title: Show v0.6.0 Shield in customer support and keep the site in sync
after: [v0-6-0-local-guard-and-dlp]
---

## Goal

Show how a customer can debug with a vendor’s support agent while keeping raw records local.

## Acceptance Criteria

- **R1** Document the 2–16 agent architecture, local protections, mandatory Astra 6.3 security review and README + site parity in AGENTS.md. Delegate routine placement and reserve positioning, hero and major layout decisions for the owner.
- **R2** Keep the approved hero and interactive Watch demo. Show Shield and synthetic customer ↔ support debugging without SSH, VPN or raw records. Mirror the example in README.md.
- **R3** Explain inbound Unicode hygiene and provenance, outbound linear scanning, redaction, Watch approval choices and loopback protections on /security. Include guard and redact in /how-it-works.
- **R4** Inspect both themes at 1280×900 and 390×844 for readable pages, working controls, no horizontal overflow and clean console and CSP. Pass typecheck, build, tests, cross-family Flow review and GitHub CI.

## Boundaries

Worker UI and documentation only. No release, npm version changes, publish workflow changes or merge.

## Decision Context

Keep the support example in the existing viewer and link to the firewall details. A detected secret stays out of Watch events. Allow Once can send the original to the peer under encryption. The scanner matches specific patterns and cannot guarantee anonymity.

[Visual QA and reproduction](../evidence/v0-6-1-landing-shield-and-docs-rule/README.md)

## Digest

No inferred requirements. Show local control in the existing support demo, document the safeguards and keep README and site aligned. R1–R4 cover guidance, copy, controls and verification. Release work stays separate. No open questions.
