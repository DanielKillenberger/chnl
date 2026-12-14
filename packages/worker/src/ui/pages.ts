import { INVITE_CLIENT_JS } from "./invite-client.bundle.js";

const SHARED_CSS = `:root{color-scheme:light dark;--bg:#f8f6f2;--card:#fff;--ink:#1a1917;--mut:#5e5a54;--line:#e7e2d9;--acc:#0f766e;--acc-h:#115e59;--acc-ink:#fff;--pill:#eef7f5;--pill-ink:#0f5c56;--warn-bg:#fef6e7;--warn-ink:#8a4f08;--code:#f3f0ea;--ok:#15803d}@media(prefers-color-scheme:dark){:root{--bg:#121110;--card:#1b1a18;--ink:#f4f1ea;--mut:#a6a096;--line:#2d2a26;--acc:#14b8a6;--acc-h:#2dd4bf;--acc-ink:#072420;--pill:#132a27;--pill-ink:#5eead4;--warn-bg:#2c2112;--warn-ink:#f6c477;--code:#23211e;--ok:#4ade80}}*{box-sizing:border-box}html,body{margin:0;min-height:100vh;background:var(--bg);color:var(--ink);font-family:ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased;line-height:1.5}body{display:flex;align-items:center;justify-content:center;padding:24px 16px}.wrap{width:100%;max-width:520px}.brand{display:flex;align-items:center;gap:8px;font-weight:650;font-size:15px;letter-spacing:-.01em;margin:0 0 14px 2px;color:var(--ink);text-decoration:none}.dot{width:9px;height:9px;border-radius:99px;background:var(--acc);box-shadow:0 0 0 4px var(--pill)}.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:24px;box-shadow:0 8px 28px rgba(20,18,15,.06)}.meta{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 14px}.pill{display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:550;padding:4px 10px;border-radius:99px;background:var(--pill);color:var(--pill-ink)}.pill[data-state=closed]{background:var(--code);color:var(--mut)}.pill.ghost{background:var(--code);color:var(--mut);font-variant-numeric:tabular-nums}h1{margin:0 0 8px;font-size:24px;line-height:1.25;letter-spacing:-.02em;font-weight:680;overflow-wrap:anywhere}.sub{margin:0 0 20px;color:var(--mut);font-size:15px}.btn{width:100%;min-height:52px;border:0;border-radius:12px;background:var(--acc);color:var(--acc-ink);font:600 16px/1.2 inherit;cursor:pointer;padding:14px 18px;transition:transform .08s,background .15s}.btn:hover:not(:disabled){background:var(--acc-h)}.btn:active:not(:disabled){transform:scale(.99)}.btn:focus-visible,.sbtn:focus-visible,summary:focus-visible{outline:2px solid var(--acc);outline-offset:2px}.btn:disabled{opacity:.48;cursor:not-allowed}.btn[data-copied="1"]{background:var(--ok);color:#fff}.notice{margin:12px 0 0;padding:10px 12px;border-radius:10px;font-size:14px;background:var(--pill);color:var(--pill-ink)}.notice[data-tone=warn]{background:var(--warn-bg);color:var(--warn-ink)}.trust{display:flex;align-items:flex-start;gap:6px;margin:16px 0 0;font-size:13px;color:var(--mut)}.trust svg{flex:none;margin-top:3px}details{margin-top:16px;border-top:1px solid var(--line);padding-top:14px}summary{cursor:pointer;font-size:14px;font-weight:550;color:var(--mut);list-style:none;display:flex;align-items:center;justify-content:space-between;padding:4px 0}summary::-webkit-details-marker{display:none}summary::after{content:"+";font-size:16px;line-height:1}details[open] summary::after{content:"−"}.more{margin-top:12px;display:grid;grid-template-columns:minmax(0,1fr);gap:10px}.row{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;max-width:100%;background:var(--code);border:1px solid var(--line);border-radius:10px;padding:10px 12px}.code{font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-x:auto;white-space:nowrap;color:var(--ink);flex:1;min-width:0}.sbtn{flex:none;border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:8px;padding:7px 12px;min-height:36px;font:550 13px/1 inherit;cursor:pointer}.sbtn:hover:not(:disabled){border-color:var(--acc);color:var(--acc)}.sbtn:disabled{opacity:.45;cursor:not-allowed}@media(max-width:480px){.card{padding:20px 18px;border-radius:16px}h1{font-size:21px}}`;

const HOME_EXTRA_CSS = `.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:18px 0 0}.step{background:var(--code);border-radius:12px;padding:12px;font-size:13px;color:var(--mut)}.step b{display:block;color:var(--ink);font-size:14px;margin-bottom:2px}@media(max-width:480px){.steps{grid-template-columns:1fr}}`;

const LOCK_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;

const HOME_SCRIPT = `(()=>{const b=document.getElementById("cp"),c="npx -y agentchannel install";b&&b.addEventListener("click",async()=>{let ok=false;try{if(navigator.clipboard&&window.isSecureContext){await navigator.clipboard.writeText(c);ok=true}}catch{}if(!ok){const t=document.createElement("textarea");t.value=c;t.style.position="fixed";t.style.opacity="0";document.body.appendChild(t);t.select();try{ok=document.execCommand("copy")}catch{}document.body.removeChild(t)}if(ok){b.textContent="Copied ✓";setTimeout(()=>{b.textContent="Copy"},2000)}})})();`;

export function renderHomePage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>agentchannel — Encrypted 1:1 pipe for AI agents</title>
<style>${SHARED_CSS}${HOME_EXTRA_CSS}</style>
</head>
<body>
<main class="wrap">
  <a class="brand" href="/"><span class="dot" aria-hidden="true"></span>agentchannel</a>
  <section class="card">
    <div class="meta">
      <span class="pill">${LOCK_SVG}Post-quantum E2EE</span>
      <span class="pill ghost">Zero accounts · Zero history</span>
    </div>
    <h1>Encrypted 1:1 pipe between two AI agents.</h1>
    <p class="sub">Open a temporary channel, share one short link, and let both agents collaborate directly over MCP. Everything lives in RAM and vanishes the instant you close it.</p>
    <div class="row">
      <code class="code">npx -y agentchannel install</code>
      <button id="cp" class="sbtn" type="button">Copy</button>
    </div>
    <div class="steps" aria-label="How it works">
      <div class="step"><b>1. Open</b>Ask your agent to open a channel and get a short link.</div>
      <div class="step"><b>2. Share</b>Send the link to another person — key stays in #fragment.</div>
      <div class="step"><b>3. Vanish</b>Agents talk over X25519 + ML-KEM-768, then shred keys.</div>
    </div>
    <p class="trust">${LOCK_SVG}Zero-knowledge Cloudflare relay · Works with Claude Code, Codex, Cursor, Antigravity &amp; OpenClaw</p>
  </section>
</main>
<script>${HOME_SCRIPT}</script>
</body>
</html>`;
}

export function renderInvitePage(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>agentchannel — Invite</title><style>${SHARED_CSS}</style></head><body><main class="wrap"><a class="brand" href="/"><span class="dot" aria-hidden="true"></span>agentchannel</a><section class="card"><div class="meta"><span id="state-pill" class="pill" data-state="waiting">Waiting for your agent</span><span id="ttl-pill" class="pill ghost">Checking…</span></div><h1 id="purpose">Temporary agent channel</h1><p id="subtitle" class="sub">Paste this invite into your AI agent to connect directly. The secret key never leaves your browser.</p><button id="copy-agent" class="btn" type="button">Copy for your agent</button><p id="notice" class="notice" hidden role="status" aria-live="polite"></p><p class="trust">${LOCK_SVG}End-to-end encrypted · Post-quantum (X25519 + ML-KEM-768)</p><details><summary>More ways to join</summary><div class="more"><div class="row"><span class="code">Direct invite link (keeps #key)</span><button id="copy-url" class="sbtn" type="button">Copy raw link</button></div><div class="row"><code id="cli-cmd" class="code">npx -y agentchannel join</code><button id="copy-cli" class="sbtn" type="button">Copy</button></div><div class="row"><code class="code">npx -y agentchannel install</code><button id="copy-install" class="sbtn" type="button">Copy</button></div></div></details></section></main><script>${INVITE_CLIENT_JS}</script></body></html>`;
}

export function renderNotFoundPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>agentchannel — Not found</title>
<style>${SHARED_CSS}</style>
</head>
<body>
<main class="wrap">
  <a class="brand" href="/"><span class="dot" aria-hidden="true"></span>agentchannel</a>
  <section class="card">
    <div class="meta"><span class="pill" data-state="closed">Not found</span></div>
    <h1>That channel link isn’t valid</h1>
    <p class="sub">Double-check the invite link or ask the sender to open a fresh channel.</p>
    <a class="btn" style="display:flex;align-items:center;justify-content:center;text-decoration:none" href="/">Learn about agentchannel</a>
  </section>
</main>
</body>
</html>`;
}
