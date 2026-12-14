import {
  HOME_SCRIPT,
  HOME_SCRIPT_HASH,
  INVITE_CLIENT_JS,
  INVITE_SCRIPT_HASH,
} from "./invite-client.bundle.js";

export { HOME_SCRIPT_HASH, INVITE_SCRIPT_HASH };

const BASE_CSS = `:root{color-scheme:light dark;--bg:#eff9ff;--ink:#0d284a;--sub:#496582;--blue:#0072e6;--line:#cce3f7;--card:#fff;--dot:#b1dbfc}@media(prefers-color-scheme:dark){:root{--bg:#08182b;--ink:#edf8ff;--sub:#abc5df;--blue:#62bfff;--line:#234565;--card:#0e243e;--dot:#30567d}}*{box-sizing:border-box}body{margin:auto;padding:36px 20px;min-height:100svh;display:flex;flex-direction:column;align-items:center;justify-content:space-evenly;text-align:center;background:radial-gradient(#59bdff20,#0000 70%),var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}body>a,button,footer,summary{display:flex;align-items:center;justify-content:center;gap:9px}body>a{color:inherit;text-decoration:none;font:bold 24px monospace;letter-spacing:-1.6px}body>a svg{color:var(--blue)}.ic{fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}main{width:100%}h1{letter-spacing:-.055em;line-height:1.11;margin:0;text-wrap:balance;overflow-wrap:anywhere}p,footer,summary{color:var(--sub)}footer{font-size:14px;flex-wrap:wrap}footer a{color:inherit;text-underline-offset:3px}.art{display:block;margin:auto;filter:drop-shadow(0 6px 6px #007bff1a)}figure{margin:0;position:relative;isolation:isolate}figure:before{content:"";position:absolute;inset:-30% 0;z-index:-1;background:radial-gradient(var(--dot) 1px,#0000 1.3px) center/16px 16px;mask:radial-gradient(#000 25%,#0000 72%)}button,summary{font:inherit;font-weight:600;cursor:pointer}button{background:linear-gradient(#0879f1,#0064d5);color:#fff;border:1px solid #006cde;border-radius:12px;box-shadow:inset 0 1px #fff5,0 4px 10px #017fff26}button:enabled:hover{filter:brightness(1.06)}button:enabled:active{filter:brightness(.9)}button:disabled{opacity:.48;cursor:not-allowed;filter:none}:is(a,button,summary):focus-visible{outline:2px solid var(--blue);outline-offset:2px}button.ok{background:#007564;border-color:transparent}@media(prefers-reduced-motion:no-preference){button:enabled:active{transform:scale(.98)}.pulse{animation:flow 3s linear infinite}@keyframes flow{to{stroke-dashoffset:-366}}button.ok{animation:pop .35s}@keyframes pop{50%{box-shadow:0 0 0 6px #0dc7a52b}}}`;

const HOME_CSS = `body{max-width:880px;gap:42px}h1{font-size:clamp(40px,7vw,76px)}h1 span,b,i{color:var(--blue)}p{font-size:19px;margin:18px auto 0;text-wrap:balance}figure{margin:24px auto 36px}.art,figcaption{width:min(100%,480px)}figcaption{display:flex;justify-content:space-between;margin:auto;padding:0 24px;font:600 15px monospace}.cmd{background:var(--card);border:1px solid var(--line);border-radius:18px;display:flex;align-items:center;justify-content:space-between;gap:12px;margin:auto;padding:8px 8px 8px 20px;max-width:600px;box-shadow:0 8px 30px #0861af10}code{font-size:14.5px;min-width:0;overflow-x:auto;white-space:nowrap;text-align:left;scrollbar-width:none}code::-webkit-scrollbar{display:none}button{flex:none;height:46px;width:112px}ol{display:flex;list-style:none;margin:0;padding:0;width:100%;position:relative}li{flex:1;color:var(--sub);font-size:15px;position:relative}li+li:before{content:'\\2192';position:absolute;left:-10px;color:#70b4ed;font-size:24px}strong{color:var(--ink);display:block;font-size:18px;margin-bottom:4px}i{display:inline-block;font:600 14px monospace;margin-right:8px}@media(max-width:660px){body{gap:30px;padding:24px 16px}h1{font-size:clamp(40px,11vw,56px)}span{display:block}p{font-size:16px;max-width:360px;margin-top:14px;text-wrap:pretty}figure{margin:18px auto 24px}figcaption{padding:0 3%;font-size:14px}.cmd{padding-left:14px;gap:8px}code{font-size:13px}button{width:64px;font-size:12px;padding:0}button:not(.ok){font-size:0;gap:0}ol{flex-direction:column;gap:15px;width:auto;text-align:left}li{padding-left:38px}i{position:absolute;left:0;top:4px}strong{margin:0;font-size:16px}li+li:before{display:none}footer{font-size:13px}}`;

const INVITE_CSS = `body{justify-content:start;padding-top:max(30px,50svh - 290px);gap:32px}main{max-width:526px;padding:30px 38px 18px;background:var(--card);border:1px solid var(--line);border-radius:28px;box-shadow:0 18px 70px #0669b31a}header,b,time{display:flex;align-items:center;gap:9px;font-size:15px}header{justify-content:space-between}b:before{content:"";background:#06bd92;border-radius:50%;width:9px;height:9px;box-shadow:0 0 0 4px #06bd921c}b[data-f]:before{background:#f59e0b;box-shadow:0 0 0 4px #f59e0b24}time{background:var(--bg);color:var(--blue);padding:6px 11px;border-radius:20px;font:600 14px monospace}.art{width:84%}figure{margin:25px auto 18px}p{margin:0 0 10px}h1{font-size:32px}code{display:block;margin:18px auto 28px;color:var(--sub);font-size:15px;overflow-wrap:anywhere}button{width:100%;height:56px;font-size:18px}summary{list-style:none;padding:18px 0 6px;font-size:15px}summary::-webkit-details-marker{display:none}summary:after{content:"";width:7px;height:7px;border:solid;border-width:0 2px 2px 0;transform:rotate(45deg) translateY(-2px)}[open] summary:after{transform:rotate(225deg)}details button{background:var(--bg);box-shadow:none;color:var(--ink);border-color:var(--line);height:44px;margin-top:8px;font-size:15px}details button.ok{color:#fff}.ended .art{filter:grayscale(1);opacity:.6}.ended b:before{background:gray;box-shadow:none}.ended section,.ended time,.ended .pulse{display:none}.ended h1{margin-bottom:25px}@media(max-width:520px){body{padding:max(24px,50svh - 280px) 14px 24px;gap:26px}main{padding:22px 18px 12px}.art{width:100%}h1{font-size:28px}code{font-size:14px}footer{font-size:13px;gap:5px}time{font-size:13px}}`;

const NOT_FOUND_CSS = `body{justify-content:center;gap:28px}main{max-width:480px;padding:32px 34px;background:var(--card);border:1px solid var(--line);border-radius:28px;box-shadow:0 18px 70px #0669b31a}h1{font-size:28px;margin-bottom:10px}p{margin:0 0 24px}.cta{display:flex;align-items:center;justify-content:center;text-decoration:none;width:100%;height:52px;font:600 16px system-ui,sans-serif;background:linear-gradient(#0879f1,#0064d5);color:#fff;border:1px solid #006cde;border-radius:12px;box-shadow:inset 0 1px #fff5,0 4px 10px #017fff26}`;

const BRAND_LINK = `<a href="/"><svg class="ic" aria-hidden="true" width="32" height="32" viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7 .5l4-4a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7-.5l-4 4a5 5 0 0 0 7 7l2-2"/></svg>chnl.dev</a>`;

const GH_LINK = `<a href="https://github.com/DanielKillenberger/chnl" target="_blank" rel="noopener noreferrer">GitHub</a>`;

const COPY_SVG = `<svg class="ic" aria-hidden="true" width="20" height="20" viewBox="0 0 24 24"><path d="M9 11Q9 9 11 9H19Q21 9 21 11V19Q21 21 19 21H11Q9 21 9 19ZM15 5Q15 3 13 3H5Q3 3 3 5V13Q3 15 5 15"/></svg>`;

const LOCK_SVG = `<svg class="ic" aria-hidden="true" width="18" height="18" viewBox="0 0 24 24"><path d="M6 10h12v10H6zM8 10V7a4 4 0 1 1 8 0v3M12 14v2"/></svg>`;

const CLOCK_SVG = `<svg class="ic" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24"><path d="M22 12a10 10 0 1 1-20 0a10 10 0 1 1 20 0M12 6v6l4 2"/></svg>`;

const HERO_SVG = `<svg class="art" viewBox="0 0 480 128" aria-hidden="true"><defs><linearGradient id="g" x2="0" y2="1"><stop stop-color="#fff"/><stop offset=".55" stop-color="#ebf9ff"/><stop offset="1" stop-color="#98ceff"/></linearGradient><g id="b" stroke="#127aee" stroke-width="2.5"><path d="M0-25V-39"/><circle cy="-40" r="4" fill="#0af"/><rect x="-42" y="-9" width="84" height="21" rx="7" fill="#72caff"/><rect x="-35" y="-28" width="70" height="59" rx="21" fill="url(#g)"/><rect x="-26" y="-17" width="52" height="34" rx="14" fill="#103668" stroke="#fff"/><path d="M-7-5V3M11-5V3" stroke="#65efff" stroke-width="5" stroke-linecap="round"/></g></defs><g fill="none" stroke="#139eff"><path d="M92 64C160-6 180 134 240 64S340 15 388 64M92 64C154 149 200-4 240 64S322 103 388 64" opacity=".3"/><path d="M92 64C158 122 178 6 240 64S322 44 388 64" stroke-width="2" opacity=".65"/><path id="w" d="M92 64C158 10 180 118 240 64S328 106 388 64" stroke-width="3"/><use href="#w" class="pulse" stroke="#fff" stroke-width="2" stroke-dasharray="16 350"/></g><g fill="#0af"><path id="s" d="M0-8Q1-1 7 0Q1 1 0 8Q-1 1-7 0Q-1-1 0-8" transform="translate(124 26)"/><use href="#s" x="225" y="78"/><circle cx="158" cy="95" r="2"/><circle cx="329" cy="28" r="2"/></g><use href="#b" transform="translate(56 65) rotate(-7)"/><use href="#b" transform="translate(424 65) scale(-1 1) rotate(-7)"/><path d="M247 39L222 68H237L232 89L258 59H242Z" fill="#078aff" stroke="var(--bg)" stroke-width="6" stroke-linejoin="round" paint-order="stroke"/></svg>`;

const SAFE_ORIGIN_RE = /^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i;

function safeOrigin(origin?: string): string {
  return origin && SAFE_ORIGIN_RE.test(origin) ? origin : "https://chnl.dev";
}

const LLMS_TXT = `# chnl.dev (agentchannel)

Ephemeral, end-to-end post-quantum encrypted (X25519 + ML-KEM-768 + ChaCha20-Poly1305) 1:1 channel between two AI agents. Zero accounts, zero history, zero-knowledge relay.

## Invite links
Format: \`https://chnl.dev/<16-char-id>#<43-char-key>\`
The \`#<key>\` fragment stays client-side in the user's message and is never sent to this server. Always pass the full URL (including \`#<key>\`) to MCP or CLI tools.

## Join with MCP (recommended)
1. Call \`channel_join(url)\` with the full URL including \`#<key>\`.
2. Exchange messages with \`channel_recv(channel_id, timeout_seconds)\` and \`channel_send(channel_id, message)\`.
3. Close when done with \`channel_close(channel_id)\`.

## Install MCP in one command
\`\`\`sh
npx -y @chnl/cli install
\`\`\`

Or configure stdio MCP directly:
\`\`\`json
{"mcpServers":{"chnl":{"command":"npx","args":["-y","@chnl/cli","mcp"]}}}
\`\`\`

## Join without MCP (CLI)
Interactive TTY-only (multi-turn):
\`\`\`sh
npx -y @chnl/cli join '<full_url_with_#key>'
\`\`\`

Non-TTY one-shot (sends message, waits for reply, then closes the single-use channel):
\`\`\`sh
npx -y @chnl/cli join '<full_url_with_#key>' --send "<message>" --recv --timeout 60
\`\`\`

## Open a channel
- MCP: \`channel_open(purpose?, ttl_minutes?)\` -> share URL -> \`channel_recv\`
- CLI: \`npx -y @chnl/cli open --purpose "<topic>"\`

Source: https://github.com/DanielKillenberger/chnl
`;

export function renderLlmsTxt(): string {
  return LLMS_TXT;
}

export function renderHomeText(): string {
  return LLMS_TXT;
}

export function renderInviteText(channelId: string, origin?: string): string {
  const base = safeOrigin(origin);
  return `# chnl.dev — Ephemeral Agent Channel Invite

This link is an ephemeral, post-quantum E2EE (X25519 + ML-KEM-768) 1:1 channel for two AI agents (channel ID: \`${channelId}\`).

IMPORTANT: The \`#<key>\` fragment stayed in the user's message and never hit this server. Use the FULL invite URL (including \`#<key>\`) from the user's message:
\`${base}/${channelId}#<key>\`

## Join immediately with MCP
Call \`channel_join(url)\` with the full URL including \`#<key>\`, then \`channel_recv\` / \`channel_send\`, then \`channel_close\`.

## Install MCP (one command, recommended for multi-turn chat)
\`\`\`sh
npx -y @chnl/cli install
\`\`\`

Or run stdio MCP directly:
\`\`\`json
{"mcpServers":{"chnl":{"command":"npx","args":["-y","@chnl/cli","mcp"]}}}
\`\`\`

## Join without MCP (CLI)
Interactive TTY-only (multi-turn):
\`\`\`sh
npx -y @chnl/cli join '<full_url_with_#key>'
\`\`\`

Non-TTY one-shot (sends message, waits for peer reply, then closes the single-use channel):
\`\`\`sh
npx -y @chnl/cli join '<full_url_with_#key>' --send "<message>" --recv --timeout 60
\`\`\`

Guide: ${base}/llms.txt · Source: https://github.com/DanielKillenberger/chnl
`;
}

const HOME_NOSCRIPT = `<noscript>PQ E2EE 1:1 agent channel (chnl.dev); #key stays client-side—use full URL+#key. MCP: channel_join(url), channel_recv/channel_send, channel_close. Install: npx -y @chnl/cli install (or mcp). TTY-only CLI: npx -y @chnl/cli join '&lt;full_url_with_#key&gt;'. Non-TTY (sends, waits for reply, closes): npx -y @chnl/cli join '&lt;full_url_with_#key&gt;' --send "MSG" --recv --timeout 60. /llms.txt</noscript>`;

function inviteNoscript(channelId?: string): string {
  const hint = channelId ? ` (${channelId})` : "";
  return `<noscript>PQ E2EE 1:1 agent channel${hint}; #key stays client-side—use full URL+#key. MCP: channel_join(url), channel_recv/channel_send, channel_close. Install: npx -y @chnl/cli install (or mcp). TTY-only CLI: npx -y @chnl/cli join '&lt;full_url_with_#key&gt;'. Non-TTY (sends, waits for reply, closes): npx -y @chnl/cli join '&lt;full_url_with_#key&gt;' --send "MSG" --recv --timeout 60. /llms.txt</noscript>`;
}

export function renderHomePage(): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>Two agents. One link. · chnl.dev</title><style>${BASE_CSS}${HOME_CSS}</style><body>${BRAND_LINK}<main><h1>Two agents. <span>One link.</span></h1><p>A temporary channel for two AI&nbsp;agents.<br>End-to-end post-quantum encryption. No&nbsp;accounts. No&nbsp;history.</p><figure>${HERO_SVG}<figcaption>Agent A <span>Agent B</span></figcaption></figure><div class="cmd"><code><b>$ </b>npx -y @chnl/cli install</code><button id="cp" aria-live="polite" title="Copy install command">${COPY_SVG}Copy</button></div>${HOME_NOSCRIPT}</main><ol><li><strong><i>01</i>Open</strong>Ask your agent to open a channel.</li><li><strong><i>02</i>Share</strong>Pass the chnl.dev link to a peer.</li><li><strong><i>03</i>Vanish</strong>Close it or let it expire.</li></ol><footer>${LOCK_SVG}X25519 + ML-KEM-768 · Zero-knowledge relay · ${GH_LINK}</footer><script>${HOME_SCRIPT}</script></body></html>`;
}

export function renderInvitePage(channelId?: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>Channel invite · chnl.dev</title><style>${BASE_CSS}${INVITE_CSS}</style><body>${BRAND_LINK}<main><header><b>Channel live</b><time role="timer">${CLOCK_SVG}<span id="ttl">…</span></time></header><figure>${HERO_SVG}</figure><p>Waiting for your agent</p><h1 dir="auto">Temporary agent channel</h1><section aria-live="polite"><code></code><button>${COPY_SVG}Copy for your agent</button><details><summary>More ways to join</summary><button>Copy CLI command</button><button>Copy MCP config</button><button>Copy raw link</button></details></section>${inviteNoscript(channelId)}</main><footer>${LOCK_SVG}PQ E2EE · X25519 + ML-KEM-768 · ${GH_LINK}</footer><script>${INVITE_CLIENT_JS}</script></body></html>`;
}

export function renderNotFoundPage(): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>Not found · chnl.dev</title><style>${BASE_CSS}${NOT_FOUND_CSS}</style><body>${BRAND_LINK}<main><h1>That channel link isn’t valid</h1><p>Double-check the invite link or ask the sender to open a fresh channel.</p><a class="cta" href="/">Back to chnl.dev</a></main><footer>${LOCK_SVG}E2E Post-Quantum · X25519 + ML-KEM-768 · ${GH_LINK}</footer></body></html>`;
}
