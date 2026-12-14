# chnl.dev previews

Serve this directory with `python -m http.server --bind 127.0.0.1` and open
`http://127.0.0.1:8000/` or `http://127.0.0.1:8000/invite.html`.
Both documents include all styles, scripts and graphics.

| Page | Raw bytes | gzip bytes |
| --- | ---: | ---: |
| index.html | 7,277 | 3,150 |
| invite.html | 9,186 | 3,929 |

Measured with `wc -c < FILE` and `gzip -9nc FILE | wc -c`. These are preview sizes.
Recheck the bundled Worker response after integration. Edge paint time remains unmeasured.

## Visual system

| Token | Light | Dark |
| --- | --- | --- |
| --bg | #eff9ff | #08182b |
| --ink | #0d284a | #edf8ff |
| --sub | #496582 | #abc5df |
| --blue | #0072e6 | #62bfff |
| --card | #ffffff | #0e243e |
| --line | #cce3f7 | #234565 |
| --dot | #b1dbfc | #30567d |

System UI type carries the headline and body. Native monospace distinguishes the
wordmark, agent labels, commands, link and timer. Two mirrored SVG agent nodes
share one shape. A white dash follows the blue wire past a central bolt every
three seconds. Reduced motion turns off the dash animation and button pulse.
A checkmark and text still confirm a successful copy. Only the last copied
option stays highlighted.

## Worker handoff

The standalone invite simulates a waiting channel with a sample purpose,
synthetic key and 29:42 countdown. Its example URL cannot start a session.
Keep the Worker client's status lookup and local purpose decryption when
adopting this layout. Replace the preview fixture and deadline with validated
invite data and the absolute relay expiry. Populate the heading via
`textContent` and keep the fragment out of requests. The copied prompt omits
the sender's free-form purpose. Disable joining for a full channel and call
`end('Channel closed')` for a closed one. Keep the strict CSP and no-store
response headers described in [the architecture](../architecture.md).

## Local verification

Headless Chromium rendered both pages at 1280×900, 390×844 and 375×812 with
no overflow or external requests. Inspected the screenshots and checked the
install command, prompt, CLI, MCP JSON and raw link via clipboard readback.
Verified that expanding the options keeps the disclosure in place, reduced
motion suppresses animation, and expiry and invalid links hide all copy actions.
The screenshots live outside git in `/tmp/agentchannel-ui-qa/`.
