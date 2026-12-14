import { build } from "esbuild";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const entry = resolve(here, "../src/ui/invite-client.ts");
const outTs = resolve(here, "../src/ui/invite-client.bundle.ts");

const INSTALL_CMD = "npx -y chnl-dev install";
const HOME_SCRIPT = `(()=>{const b=document.getElementById("cp"),c=${JSON.stringify(INSTALL_CMD)};if(!b)return;let t=0,o;b.addEventListener("click",async()=>{let ok=false;try{if(navigator.clipboard&&window.isSecureContext){await navigator.clipboard.writeText(c);ok=true}}catch{}if(!ok){const a=document.createElement("textarea");a.value=c;a.readOnly=true;document.body.appendChild(a);a.select();try{ok=document.execCommand("copy")}catch{}a.remove()}if(!ok){window.prompt("Copy manually",c);return}if(t)clearTimeout(t);else o=[...b.childNodes];b.className="ok";b.textContent="\\u2713 Copied";t=setTimeout(()=>{b.replaceChildren(...o);b.className="";t=0},2000)})})();`;

const BASE_CSS = `:root{color-scheme:light dark;--bg:#eff9ff;--ink:#0d284a;--sub:#496582;--blue:#0072e6;--line:#cce3f7;--card:#fff;--dot:#b1dbfc}@media(prefers-color-scheme:dark){:root{--bg:#08182b;--ink:#edf8ff;--sub:#abc5df;--blue:#62bfff;--line:#234565;--card:#0e243e;--dot:#30567d}}*{box-sizing:border-box}body{margin:auto;padding:36px 20px;min-height:100svh;display:flex;flex-direction:column;align-items:center;justify-content:space-evenly;text-align:center;background:radial-gradient(#59bdff20,#0000 70%),var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}body>a,button,footer,summary{display:flex;align-items:center;justify-content:center;gap:9px}body>a{color:inherit;text-decoration:none;font:bold 24px monospace;letter-spacing:-1.6px}body>a svg{color:var(--blue)}.ic{fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}main{width:100%}h1{letter-spacing:-.055em;line-height:1.11;margin:0;text-wrap:balance;overflow-wrap:anywhere}p,footer,summary{color:var(--sub)}footer{font-size:14px;flex-wrap:wrap}footer a{color:inherit;text-underline-offset:3px}textarea{position:fixed;opacity:0}.art{display:block;margin:auto;filter:drop-shadow(0 6px 6px #007bff1a)}figure{margin:0;position:relative;isolation:isolate}figure:before{content:"";position:absolute;inset:-30% 0;z-index:-1;background:radial-gradient(var(--dot) 1px,#0000 1.3px) center/16px 16px;mask:radial-gradient(#000 25%,#0000 72%)}button,summary{font:inherit;font-weight:600;cursor:pointer}button{background:linear-gradient(#0879f1,#0064d5);color:#fff;border:1px solid #006cde;border-radius:12px;box-shadow:inset 0 1px #fff5,0 4px 10px #017fff26}button:enabled:hover{filter:brightness(1.06)}button:enabled:active{filter:brightness(.9)}button:disabled{opacity:.48;cursor:not-allowed;filter:none}:is(a,button,summary):focus-visible{outline:2px solid var(--blue);outline-offset:2px}button.ok{background:#007564;border-color:transparent}@media(prefers-reduced-motion:no-preference){button:enabled:active{transform:scale(.98)}.pulse{animation:flow 3s linear infinite}@keyframes flow{to{stroke-dashoffset:-366}}button.ok{animation:pop .35s}@keyframes pop{50%{box-shadow:0 0 0 6px #0dc7a52b}}}`;
const HOME_CSS = `body{max-width:960px;gap:42px}h1{font-size:clamp(40px,7vw,72px)}h1 span,b,i{color:var(--blue)}p{font-size:19px;margin:20px auto 0;text-wrap:balance;letter-spacing:-.02em}p strong{font-size:1.3em;letter-spacing:-.035em;color:var(--ink)}figure{margin:24px auto 36px}.art,figcaption{width:min(100%,480px)}figcaption{display:flex;justify-content:space-between;margin:auto;padding:0 24px;font:600 15px monospace}.cmd{background:var(--card);border:1px solid var(--line);border-radius:18px;display:flex;align-items:center;justify-content:space-between;gap:12px;margin:auto;padding:8px 8px 8px 20px;max-width:600px;box-shadow:0 8px 30px #0861af10}code{font-size:14.5px;min-width:0;overflow-x:auto;white-space:nowrap;text-align:left;scrollbar-width:none}code::-webkit-scrollbar{display:none}button{flex:none;height:46px;width:112px}ol{display:flex;list-style:none;margin:0;padding:0;width:100%;position:relative}li{flex:1;color:var(--sub);font-size:15px;position:relative}li+li:before{content:'\\2192';position:absolute;left:-10px;color:#70b4ed;font-size:24px}strong{color:var(--ink);display:block;font-size:18px;margin-bottom:4px}i{display:inline-block;font:600 14px monospace;margin-right:8px}@media(max-width:660px){body{gap:30px;padding:24px 16px}h1{font-size:clamp(40px,11vw,56px)}span{display:block}p{font-size:16px;max-width:360px;margin-top:18px}figure{margin:18px auto 24px}figcaption{padding:0 3%;font-size:14px}.cmd{padding-left:14px;gap:8px}code{font-size:13px}button{width:64px;font-size:12px;padding:0}button:not(.ok){font-size:0;gap:0}ol{flex-direction:column;gap:15px;width:auto;text-align:left}li{padding-left:38px}i{position:absolute;left:0;top:4px}strong{margin:0;font-size:16px}li+li:before{display:none}footer{font-size:13px;gap:5px;letter-spacing:-.025em}}`;
const INVITE_CSS = `body{justify-content:start;padding-top:max(30px,50svh - 290px);gap:32px}main{max-width:526px;padding:30px 38px 18px;background:var(--card);border:1px solid var(--line);border-radius:28px;box-shadow:0 18px 70px #0669b31a}header,b,time{display:flex;align-items:center;gap:9px;font-size:15px}header{justify-content:space-between}b:before{content:"";background:#06bd92;border-radius:50%;width:9px;height:9px;box-shadow:0 0 0 4px #06bd921c}b[data-f]:before{background:#f59e0b;box-shadow:0 0 0 4px #f59e0b24}time{background:var(--bg);color:var(--blue);padding:6px 11px;border-radius:20px;font:600 14px monospace}.art{width:84%}figure{margin:25px auto 18px}p{margin:0 0 10px}h1{font-size:32px}code{display:block;margin:18px auto 28px;color:var(--sub);font-size:15px;overflow-wrap:anywhere}button{width:100%;height:56px;font-size:18px}summary{list-style:none;padding:18px 0 6px;font-size:15px}summary::-webkit-details-marker{display:none}summary:after{content:"";width:7px;height:7px;border:solid;border-width:0 2px 2px 0;transform:rotate(45deg) translateY(-2px)}[open] summary:after{transform:rotate(225deg)}details button{background:var(--bg);box-shadow:none;color:var(--ink);border-color:var(--line);height:44px;margin-top:8px;font-size:15px}details button.ok{color:#fff}.ended .art{filter:grayscale(1);opacity:.6}.ended b:before{background:gray;box-shadow:none}.ended section,.ended time,.ended .pulse{display:none}.ended h1{margin-bottom:25px}@media(max-width:520px){body{padding:max(24px,50svh - 280px) 14px 24px;gap:26px}main{padding:22px 18px 12px}.art{width:100%}h1{font-size:28px}code{font-size:14px}footer{font-size:13px;gap:5px}time{font-size:13px}}`;
const NOT_FOUND_CSS = `body{justify-content:center;gap:28px}main{max-width:480px;padding:32px 34px;background:var(--card);border:1px solid var(--line);border-radius:28px;box-shadow:0 18px 70px #0669b31a}h1{font-size:28px;margin-bottom:10px}p{margin:0 0 24px}.cta{display:flex;align-items:center;justify-content:center;text-decoration:none;width:100%;height:52px;font:600 16px system-ui,sans-serif;background:linear-gradient(#0879f1,#0064d5);color:#fff;border:1px solid #006cde;border-radius:12px;box-shadow:inset 0 1px #fff5,0 4px 10px #017fff26}`;

const HOME_STYLE = `${BASE_CSS}${HOME_CSS}`;
const INVITE_STYLE = `${BASE_CSS}${INVITE_CSS}`;
const NOT_FOUND_STYLE = `${BASE_CSS}${NOT_FOUND_CSS}`;

function cspSha256(text) {
  const digest = createHash("sha256").update(text, "utf8").digest("base64");
  return `'sha256-${digest}'`;
}

const result = await build({
  entryPoints: [entry],
  bundle: true,
  minify: true,
  charset: "utf8",
  format: "iife",
  target: "es2022",
  write: false,
});

const js = result.outputFiles[0].text.trim();
// Escape </script> defensively so inline script embedding is always safe
const safeJs = js.replace(/<\/script/gi, "<\\/script");

const fileContent = [
  "// Auto-generated by scripts/build-ui.mjs — do not edit directly.",
  `export const INVITE_CLIENT_JS = ${JSON.stringify(safeJs)};`,
  `export const INVITE_SCRIPT_HASH = ${JSON.stringify(cspSha256(safeJs))};`,
  `export const HOME_SCRIPT = ${JSON.stringify(HOME_SCRIPT)};`,
  `export const HOME_SCRIPT_HASH = ${JSON.stringify(cspSha256(HOME_SCRIPT))};`,
  `export const HOME_STYLE = ${JSON.stringify(HOME_STYLE)};`,
  `export const HOME_STYLE_HASH = ${JSON.stringify(cspSha256(HOME_STYLE))};`,
  `export const INVITE_STYLE = ${JSON.stringify(INVITE_STYLE)};`,
  `export const INVITE_STYLE_HASH = ${JSON.stringify(cspSha256(INVITE_STYLE))};`,
  `export const NOT_FOUND_STYLE = ${JSON.stringify(NOT_FOUND_STYLE)};`,
  `export const NOT_FOUND_STYLE_HASH = ${JSON.stringify(cspSha256(NOT_FOUND_STYLE))};`,
  "",
].join("\n");

await writeFile(outTs, fileContent, "utf8");
console.log(`Built invite client script: ${Buffer.byteLength(safeJs, "utf8")} bytes`);
