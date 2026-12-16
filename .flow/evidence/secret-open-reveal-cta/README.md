# Post-reveal caption QA

[Spec](../../specs/secret-open-reveal-cta.md) · 16 Dec 2026 · Chromium against local Wrangler with sample text

The recipient response measured **9,127 UTF-8 bytes**, up 128 from 8,999 and 1,113 below the 10,240-byte limit.

| Revealed state | Light | Dark |
| --- | --- | --- |
| Desktop 1280×900 | [Light](1280-light.jpg) | [Dark](1280-dark.jpg) |
| Phone 390×844 | [Light](390-light.jpg) | [Dark](390-dark.jpg) |

Inspected both themes at these sizes and 375×812. Copy remains prominent. The caption fits on one line on desktop and the link stays together on its own line on phones. The document width matched each viewport. No console errors, page errors or failed requests appeared.

Worker tests checked placement inside hidden `#out` and the byte limit. Both browser profiles confirmed the link was hidden before reveal and opened `/` in a separate tab afterward with no opener or referrer. The original tab retained the revealed text.
