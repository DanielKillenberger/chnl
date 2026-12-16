import { build } from "esbuild";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const uiDir = resolve(here, "../src/ui");
const outTs = resolve(here, "../src/ui/invite-client.bundle.ts");

const INSTALL_CMD = "npx -y chnl-dev install";
const HOME_SCRIPT = `(()=>{const $=s=>document.querySelector(s);function copy(b,c){let t=0,o;b.addEventListener("click",async()=>{let ok=false;try{if(navigator.clipboard&&window.isSecureContext){await navigator.clipboard.writeText(c);ok=true}}catch{}if(!ok){const a=document.createElement("textarea");a.value=c;a.readOnly=true;document.body.appendChild(a);a.select();try{ok=document.execCommand("copy")}catch{}a.remove()}if(!ok){window.prompt("Copy manually",c);return}if(t)clearTimeout(t);else o=[...b.childNodes];b.className="ok";b.textContent="\\u2713 Copied";t=setTimeout(()=>{b.replaceChildren(...o);b.className="";t=0},2000)})}
copy($("#cp"),${JSON.stringify(INSTALL_CMD)});
copy($("#clip"),$("pre code").textContent);
const stop=$("#stop");
stop.onclick=()=>{
 const closed=$("#demo").classList.toggle("closed");
 stop.textContent=closed?"Replay demo":"Close channel";
 stop.setAttribute("aria-label",closed?"Replay demo":"Close channel in demo");
}
})();`;

// The hero-art rules sit between the two halves so pages without the art (the secret pages) can omit them.
const BASE_HEAD = `:root{color-scheme:light dark;--bg:#eff9ff;--ink:#0d284a;--sub:#496582;--blue:#0072e6;--line:#cce3f7;--card:#fff;--dot:#b1dbfc}@media(prefers-color-scheme:dark){:root{--bg:#08182b;--ink:#edf8ff;--sub:#abc5df;--blue:#62bfff;--line:#234565;--card:#0e243e;--dot:#30567d}}*{box-sizing:border-box}body,body>a,button,footer,summary{display:flex;align-items:center}body{margin:auto;padding:36px 20px;min-height:100svh;flex-direction:column;justify-content:space-evenly;text-align:center;background:radial-gradient(#59bdff20,#0000 70%),var(--bg);color:var(--ink);font:16px/1.5 system-ui}body>a,button,footer,summary{justify-content:center;gap:9px}body>a{color:inherit;text-decoration:none;font:bold 24px monospace;letter-spacing:-1.6px}body>a svg{color:var(--blue)}.ic{fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}main{width:100%}h1{letter-spacing:-.055em;line-height:1.11;margin:0;text-wrap:balance;overflow-wrap:anywhere}p,footer,summary{color:var(--sub)}footer{font-size:14px;flex-wrap:wrap}footer a{color:inherit;text-underline-offset:3px}`;
const BASE_ART = `textarea{position:fixed;opacity:0}.art{display:block;margin:auto;filter:drop-shadow(0 6px 6px #007bff1a)}figure{margin:0;position:relative;isolation:isolate}figure:before{content:"";position:absolute;inset:-30% 0;z-index:-1;background:radial-gradient(var(--dot) 1px,#0000 1.3px) center/16px 16px;mask:radial-gradient(#000 25%,#0000 72%)}`;
const CONTROLS = `button,summary{font:inherit;font-weight:600;cursor:pointer}button{background:linear-gradient(#0879f1,#0064d5);color:#fff;border:1px solid #006cde;border-radius:12px;box-shadow:inset 0 1px #fff5,0 4px 10px #017fff26}button:enabled:hover{filter:brightness(1.06)}button:enabled:active{filter:brightness(.9)}button:disabled{opacity:.48;cursor:not-allowed;filter:none}:is(a,button,summary):focus-visible{outline:2px solid var(--blue);outline-offset:2px}`;
const BASE_TAIL = `${CONTROLS}button.ok{background:#007564;border-color:#0000}@media(prefers-reduced-motion:no-preference){button:enabled:active{transform:scale(.98)}.pulse{animation:flow 3s linear infinite}@keyframes flow{to{stroke-dashoffset:-366}}button.ok{animation:pop .35s}@keyframes pop{50%{box-shadow:0 0 0 6px #0dc7a52b}}}`;
const BASE_CSS = `${BASE_HEAD}${BASE_ART}${BASE_TAIL}`;
const HOME_CSS = `body{max-width:960px;gap:42px}h1{font-size:clamp(40px,7vw,72px)}h1 span,b,i{color:var(--blue)}p{font-size:19px;margin:20px auto 0;text-wrap:balance;letter-spacing:-.02em}p strong{font-size:1.3em;letter-spacing:-.035em;color:var(--ink)}.hw{font-size:15px}figure{margin:24px auto 36px}.art,figcaption{width:min(100%,480px)}figcaption{display:flex;justify-content:space-between;margin:auto;padding:0 24px;font:600 15px monospace}.cmd{background:var(--card);border:1px solid var(--line);border-radius:18px;display:flex;align-items:center;justify-content:space-between;gap:12px;margin:auto;padding:8px 8px 8px 20px;max-width:600px;box-shadow:0 8px 30px #0861af10}code{font-size:14.5px;min-width:0;overflow-x:auto;white-space:nowrap;text-align:left;scrollbar-width:none}code::-webkit-scrollbar{display:none}button{flex:none;height:46px;width:112px}ol{display:flex;list-style:none;margin:0;padding:0;width:100%}li{flex:1;color:var(--sub);font-size:15px;position:relative}li+li:before{content:'\\2192';position:absolute;left:-10px;color:#70b4ed;font-size:24px}strong{color:var(--ink);display:block;font-size:18px;margin-bottom:4px}i{display:inline-block;font:600 14px monospace;margin-right:8px}footer{flex-direction:column;gap:10px}footer :is(nav,div){display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:6px 16px}footer div{gap:6px 8px}footer nav a{color:var(--blue);text-decoration:none;font-weight:500}footer nav a:hover{text-decoration:underline}`;
const INVITE_CSS = `body{justify-content:start;padding-top:max(30px,50svh - 290px);gap:32px}main{max-width:526px;padding:30px 38px 18px;background:var(--card);border:1px solid var(--line);border-radius:28px;box-shadow:0 18px 70px #0669b31a}header,b,time{display:flex;align-items:center;gap:9px;font-size:15px}header{justify-content:space-between}b:before{content:"";background:#06bd92;border-radius:50%;width:9px;height:9px;box-shadow:0 0 0 4px #06bd921c}b[data-f]:before{background:#f59e0b;box-shadow:0 0 0 4px #f59e0b24}time{background:var(--bg);color:var(--blue);padding:6px 11px;border-radius:20px;font:600 14px monospace}.art{width:84%}figure{margin:25px auto 18px}p{margin:0 0 10px}h1{font-size:32px}code{display:block;margin:18px auto 28px;color:var(--sub);font-size:15px;overflow-wrap:anywhere}button{width:100%;height:56px;font-size:18px}summary{list-style:none;padding:18px 0 6px;font-size:15px}summary::-webkit-details-marker{display:none}summary:after{content:"";width:7px;height:7px;border:solid;border-width:0 2px 2px 0;transform:rotate(45deg) translateY(-2px)}[open] summary:after{transform:rotate(225deg)}details button{background:var(--bg);box-shadow:none;color:var(--ink);border-color:var(--line);height:44px;margin-top:8px;font-size:15px}details button.ok{color:#fff}.ended .art{filter:grayscale(1);opacity:.6}.ended b:before{background:gray;box-shadow:none}.ended :is(section,time,.pulse){display:none}.ended h1{margin-bottom:25px}@media(max-width:520px){body{padding:max(24px,50svh - 280px) 14px;gap:26px}main{padding:22px 18px 12px}.art{width:100%}h1{font-size:28px}code{font-size:14px}footer,time{font-size:13px}footer{gap:5px}}`;
const NOT_FOUND_CSS = `body{justify-content:center;gap:28px}main{max-width:480px;padding:32px 34px;background:var(--card);border:1px solid var(--line);border-radius:28px;box-shadow:0 18px 70px #0669b31a}h1{font-size:28px;margin-bottom:10px}p{margin:0 0 24px}.cta{display:flex;align-items:center;justify-content:center;text-decoration:none;width:100%;height:52px;font:600 16px system-ui,sans-serif;background:linear-gradient(#0879f1,#0064d5);color:#fff;border:1px solid #006cde;border-radius:12px;box-shadow:inset 0 1px #fff5,0 4px 10px #017fff26}`;
const SECRET_CSS = `body{justify-content:start;padding:max(28px,50svh - 338px) 14px 28px;gap:26px}
body:has(#out){padding-top:max(28px,50svh - 275px)}::placeholder{color:var(--sub);opacity:1}
main{max-width:560px;padding:clamp(24px,5vw,40px) clamp(18px,5vw,40px) 24px;background:var(--card);border:1px solid var(--line);border-radius:28px;box-shadow:0 18px 70px #0669b31a}
h1{font-size:clamp(30px,7vw,44px)}h1 span,li::marker{color:var(--blue)}p{margin:14px 0 24px;text-wrap:pretty}
textarea,input{display:block;width:100%;background:var(--bg);color:inherit;border:1px solid var(--line);border-radius:14px;padding:14px;font:16px/1.5 monospace}
textarea{height:152px;resize:vertical}input{margin-bottom:14px}:is(textarea,input):focus{outline:2px solid var(--blue)}
.mask{-webkit-text-security:disc}@supports not (-webkit-text-security:disc){.mask{filter:blur(5px)}}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:4px 0 14px;font-size:14px;color:var(--sub);text-align:left;text-wrap:balance}.bad{color:light-dark(#b21e40,#ff98a8)}
button{width:100%;height:54px;font-size:18px}button:disabled{opacity:1;background:var(--line);border:0;color:var(--sub);box-shadow:none}
.s{background:var(--bg);color:inherit;border-color:var(--line);height:46px;margin-top:10px}.s,.t{box-shadow:none;font-size:16px}
.t{width:auto;height:40px;background:none;border:0;color:var(--blue)}
b{display:inline-block;background:var(--bg);padding:6px 14px;border-radius:24px;margin-top:20px}
b:before{content:"";display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:9px;background:#f59e0b}.ok:before{background:#06bd92}.no:before{background:gray}
details,small{display:block;margin-top:22px;border-top:1px solid var(--line);font-size:15px;color:var(--sub)}summary,small{padding-top:18px}
summary::-webkit-details-marker{display:none}summary:after{content:"";width:7px;height:7px;border:solid;border-width:0 2px 2px 0;transform:rotate(45deg)}[open] summary:after{transform:rotate(225deg)}
ul{text-align:left;padding-left:20px;margin-bottom:0}li{margin-top:14px}
footer{gap:10px 20px}footer div{width:100%;text-wrap:balance}footer svg{vertical-align:middle;margin-right:6px}[hidden]{display:none!important}`.replaceAll("\n", "");
const SEO_STYLE = `:root{color-scheme:light dark;--bg:#eff9ff;--ink:#0d284a;--sub:#496582;--blue:#0072e6;--line:#cce3f7;--card:#fff;--code:#f5fbff}@media(prefers-color-scheme:dark){:root{--bg:#08182b;--ink:#edf8ff;--sub:#abc5df;--blue:#62bfff;--line:#234565;--card:#0e243e;--code:#0a1c31}}*{box-sizing:border-box}body{margin:0 auto;padding:28px 20px 44px;max-width:820px;min-height:100svh;display:flex;flex-direction:column;gap:28px;background:radial-gradient(circle at top,#59bdff1c,#0000 55%),var(--bg);color:var(--ink);font:16px/1.62 system-ui,sans-serif}.ic{fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 20px;padding-bottom:12px;border-bottom:1px solid var(--line)}.brand{display:inline-flex;align-items:center;gap:8px;color:inherit;text-decoration:none;font:700 22px monospace;letter-spacing:-1.4px}.brand svg{color:var(--blue)}header nav{display:flex;flex-wrap:wrap;gap:0 18px;font-size:15px}header nav a{color:var(--sub);text-decoration:none;padding:8px 0}header nav a:hover,header nav a[aria-current]{color:var(--blue)}header nav a[aria-current]{font-weight:600;box-shadow:inset 0 -2px var(--blue)}:is(a,summary):focus-visible{outline:2px solid var(--blue);outline-offset:2px;border-radius:4px}main{display:flex;flex-direction:column;gap:22px}.hero{display:flex;flex-direction:column;gap:10px}.eyebrow{margin:0;color:var(--blue);font:600 13px monospace;letter-spacing:.04em;text-transform:uppercase}h1{margin:0;font-size:clamp(30px,5.2vw,44px);line-height:1.14;letter-spacing:-.04em;text-wrap:balance}.lead{margin:0;font-size:18px;color:var(--sub);max-width:65ch}section{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:22px 24px;box-shadow:0 10px 32px #0669b30d}h2{margin:0 0 12px;font-size:21px;line-height:1.25;letter-spacing:-.025em}h3{margin:16px 0 6px;font-size:16.5px}p{margin:0 0 12px;color:var(--sub)}p:last-child,ul:last-child,ol:last-child,pre:last-child{margin-bottom:0}strong{color:var(--ink)}ul,ol{margin:0 0 12px;padding-left:20px;color:var(--sub)}li{margin:6px 0}code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9em;background:var(--code);border:1px solid var(--line);border-radius:6px;padding:1px 5px;color:var(--ink);overflow-wrap:anywhere}#local-guard code{display:inline-block}pre{margin:10px 0 12px;padding:14px 16px;background:var(--code);border:1px solid var(--line);border-radius:14px;overflow-x:auto;max-width:100%;line-height:1.48}pre code{background:none;border:0;padding:0;font-size:13.5px;white-space:pre;overflow-wrap:normal}.wrap code{white-space:pre-wrap;overflow-wrap:anywhere}.tw{overflow-x:auto;max-width:100%;margin:8px 0 4px}table{width:100%;border-collapse:collapse;font-size:14.5px;min-width:520px}th,td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--line);vertical-align:top}td:first-child,td:first-child code{white-space:nowrap}th{color:var(--ink);font-weight:600}td{color:var(--sub)}.cmp{min-width:0;font-size:15px;line-height:1.5}.cmp :is(th,td){padding:12px;min-width:0;overflow-wrap:anywhere}.cmp td:first-child{white-space:normal}.cmp tbody th{font-size:16px;width:19%;overflow-wrap:normal}.cta{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:14px;background:linear-gradient(135deg,#0072e612,#0072e605),var(--card)}.cta a{display:inline-flex;align-items:center;justify-content:center;padding:10px 18px;border-radius:12px;background:linear-gradient(#0879f1,#0064d5);color:#fff;text-decoration:none;font-weight:600;border:1px solid #006cde;box-shadow:inset 0 1px #fff5,0 4px 10px #017fff26}.cta a:hover{filter:brightness(1.06)}.faq dt{font-weight:600;color:var(--ink);margin-top:14px}.faq dt:first-child{margin-top:0}.faq dd{margin:4px 0 0;color:var(--sub)}a{color:var(--blue);text-underline-offset:3px}.grp{background:none;border:0;box-shadow:none;padding:0}.cards{display:grid;grid-template-columns:1fr 1fr;gap:16px}.cards a{display:block;padding:20px;background:var(--card);border:1px solid var(--line);border-radius:18px;box-shadow:0 10px 32px #0669b30d;color:inherit;text-decoration:none}.cards a:hover{border-color:var(--blue)}.cards h3{margin:0 0 6px;font-size:17px;color:var(--blue)}.cards p{margin:0;font-size:15px}footer{margin-top:auto;padding-top:18px;border-top:1px solid var(--line);font-size:14px;color:var(--sub)}footer div{display:grid;grid-template-columns:repeat(3,1fr);gap:18px 24px}footer nav{display:flex;flex-direction:column;align-items:flex-start;gap:2px}footer b{color:var(--ink);font-size:13px;letter-spacing:.04em;text-transform:uppercase}footer a{color:inherit;padding:3px 0}footer p{display:flex;align-items:center;gap:8px;margin:16px 0 0}@media(max-width:680px){.cards{grid-template-columns:1fr}.cmp thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}.cmp,.cmp :is(tbody,tr,th,td){display:block}.cmp tr{border:1px solid var(--line);border-radius:14px;padding:4px 16px 8px;margin:0 0 12px}.cmp :is(th,td){padding:8px 0;border:0}.cmp tbody th{font-size:17px;width:auto;border-bottom:1px solid var(--line);padding:10px 0}.cmp td:before{content:attr(data-label);display:block;color:var(--ink);font-weight:600;font-size:13.5px}footer div{grid-template-columns:1fr 1fr}}@media(max-width:600px){body{padding:20px 14px 32px;gap:20px}header{flex-direction:column;align-items:flex-start}header nav{gap:0 16px}section{padding:18px 16px;border-radius:16px}.lead{font-size:16px}h2{font-size:19px}pre{padding:12px}pre code{font-size:12.5px}table{font-size:13.5px}.cmp{font-size:15px}}`;

const PREVIEW_CSS = `section{width:min(1080px,100vw - 64px);border-top:1px solid var(--line);padding-top:42px;margin-top:12px}
h2{margin:0;font-size:clamp(28px,4vw,38px);line-height:1.18;letter-spacing:-.05em;text-wrap:balance}
h2 span{color:var(--blue)}
section p{max-width:600px;font-size:17px;margin:12px auto 26px}
section code{font-weight:600;color:var(--ink)}
section p a{color:var(--blue)}
#demo{border:1px solid var(--line);border-radius:22px;background:var(--bg);box-shadow:0 12px 42px #0861af14;overflow:hidden;position:relative}
header,.brand,.badges,header time,small,small b,aside,pre span{display:flex;align-items:center;gap:7px}
header{flex-wrap:wrap;padding:14px 16px;background:var(--card);border-bottom:1px solid var(--line);gap:12px;font-size:14px}
.brand{font:bold 20px monospace;letter-spacing:-1.4px}
.brand svg{width:24px;height:24px;color:var(--blue)}
header code{color:var(--sub);flex:none}
.badges{flex-wrap:wrap;flex:auto;justify-content:space-between;font-weight:600;white-space:nowrap}
.badges div{margin:0 auto 0 5px}
.badges div:before{content:"";display:inline-block;width:9px;height:9px;border-radius:50%;background:#06bd92;box-shadow:0 0 0 4px #06bd921c;margin-right:8px}
.badges :is(b,samp,time){padding:6px 9px;background:var(--bg);border-radius:24px}
.badges a{color:var(--ink);text-underline-offset:3px}
samp,time{font:600 14px monospace}
samp{border:1px solid var(--line)}
time{color:var(--blue)}
section button{height:36px;width:auto;font:600 14px system-ui;box-shadow:none;padding:0 10px}
#stop{color:#b32c44;background:#fff4f6;border-color:#edc8cf}
#demo:not(.closed) #stop:hover{background:#b32c44;color:#fff}
.chat{max-width:828px;margin:auto;padding:22px 24px 12px;text-align:left}
aside,.hint{color:var(--sub);font-size:14px}
.hint{margin-top:16px}
aside{gap:14px}
aside:before,aside:after{content:"";height:1px;background:var(--line);flex:1}
article{border:1px solid var(--line);border-radius:6px 20px 20px;width:87%;margin:14px 0;padding:13px 20px 16px;background:var(--card);box-shadow:0 5px 18px #0861af09}
.mine{margin-left:auto;border-radius:20px 6px 20px 20px;background:color-mix(in srgb,var(--blue) 9%,var(--card));border-color:var(--dot)}
small{font:13px monospace;color:var(--sub);margin-bottom:6px}
small b{font:700 14px system-ui;margin-right:auto;color:var(--ink)}
.mine b{color:var(--blue)}
small svg{width:29px;height:27px}
article:not(.mine) svg{transform:scaleX(-1);filter:hue-rotate(-38deg)}
pre{background:#08182b;color:#edf8ff;border-radius:12px;padding:8px 14px 14px;margin:10px 0 0;font:14px/1.6 monospace;white-space:pre-wrap;overflow-wrap:anywhere}
pre span{color:#abc5df;justify-content:space-between;margin-bottom:6px}
pre code{color:inherit;font:inherit;white-space:inherit}
#clip{font-size:13px;height:34px}
#clip:not(.ok){background:#0e243e;border-color:#30567d}
#clip:hover{border-color:#62bfff}
.closed .chat,.closed .badges{visibility:hidden}
.ended{display:none}
.closed .ended{position:absolute;inset:50% 0 auto;display:flex;gap:7px;align-items:center;justify-content:center;color:var(--sub);font-size:15px}
.closed #stop{color:var(--blue);background:var(--bg);border-color:var(--line)}
@media(prefers-color-scheme:dark){#demo:not(.closed) #stop:not(:hover){color:#ff98a8;background:#311e31;border-color:#77354a}}
@media(max-width:1110px){.badges{order:1;flex-basis:100%}#stop{margin-left:auto}}
@media(max-width:660px){
.hw{font-size:14px}body{gap:30px;padding:24px 16px}h1{font-size:clamp(40px,11vw,56px)}h1 span{display:block}p{font-size:16px;max-width:360px;margin-top:18px}figure{margin:18px auto 24px}figcaption{padding:0 3%;font-size:14px}.cmd{padding-left:14px;gap:8px}code{font-size:13px}button{width:64px;font-size:12px;padding:0}#cp:not(.ok){font-size:0;gap:0}ol{flex-direction:column;gap:15px;width:auto;text-align:left}li{padding-left:38px}i{position:absolute;left:0;top:4px}strong{margin:0;font-size:16px}li+li:before{display:none}footer{font-size:13px;gap:8px;letter-spacing:-.025em}footer nav{gap:6px 12px}
section{padding-top:30px;width:100%}
section p{font-size:16px;margin-bottom:20px}
header{padding:12px 10px;gap:6px;font-size:13px;justify-content:space-between}
.brand{font-size:17px;gap:4px}.brand svg{width:19px}
#stop{font-size:13px;padding:0 7px}
.badges{gap:6px 12px;margin-top:5px}
.badges div{margin-right:0}
aside{text-align:center;text-wrap:balance}
.badges :is(b,samp,time){font-size:13px;padding:5px 7px}
.chat{padding:14px 10px 2px}
article{width:95%;padding:10px 12px 12px;font-size:15px}
pre{font-size:13px;padding:8px 10px 12px}
}
`;
const HOME_STYLE = `${BASE_CSS}${HOME_CSS}${PREVIEW_CSS.replaceAll("\n", "")}`;
const INVITE_STYLE = `${BASE_CSS}${INVITE_CSS}`;
const NOT_FOUND_STYLE = `${BASE_CSS}${NOT_FOUND_CSS}`;
const SECRET_STYLE = `${BASE_HEAD}${CONTROLS}${SECRET_CSS}`;

const cliPkg = JSON.parse(await readFile(resolve(here, "../../cli/package.json"), "utf8"));

function cspSha256(text) {
  const digest = createHash("sha256").update(text, "utf8").digest("base64");
  return `'sha256-${digest}'`;
}

async function bundle(name, options) {
  const result = await build({
    entryPoints: [resolve(uiDir, `${name}.ts`)],
    bundle: true,
    minify: true,
    charset: "utf8",
    format: "iife",
    target: "es2022",
    write: false,
    ...options,
  });
  return result.outputFiles[0].text.trim();
}

// The crypto for the secret pages (ML-KEM-768 and the chnl.dev/s v2 protocol) is one external,
// content-addressed script. The inline page scripts load it by path with this integrity value.
const secretLibJs = await bundle("secret-crypto", { globalName: "chnlSecret" });
const secretLibDigest = createHash("sha256").update(secretLibJs, "utf8").digest();
const secretLibPath = `/secret.${secretLibDigest.toString("hex")}.js`;

async function bundleClient(name) {
  const js = await bundle(name, {
    define: {
      __CHNL_VERSION__: JSON.stringify(cliPkg.version),
      __SECRET_LIB_PATH__: JSON.stringify(secretLibPath),
      __SECRET_LIB_INTEGRITY__: JSON.stringify(`sha256-${secretLibDigest.toString("base64")}`),
    },
  });
  // Escape </script> defensively so inline script embedding is always safe
  return js.replace(/<\/script/gi, "<\\/script");
}

const safeJs = await bundleClient("invite-client");
const secretSendJs = await bundleClient("secret-send-client");
const secretOpenJs = await bundleClient("secret-open-client");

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
  `export const SECRET_SEND_JS = ${JSON.stringify(secretSendJs)};`,
  `export const SECRET_SEND_SCRIPT_HASH = ${JSON.stringify(cspSha256(secretSendJs))};`,
  `export const SECRET_OPEN_JS = ${JSON.stringify(secretOpenJs)};`,
  `export const SECRET_OPEN_SCRIPT_HASH = ${JSON.stringify(cspSha256(secretOpenJs))};`,
  `export const SECRET_LIB_JS = ${JSON.stringify(secretLibJs)};`,
  `export const SECRET_LIB_PATH = ${JSON.stringify(secretLibPath)};`,
  `export const SECRET_STYLE = ${JSON.stringify(SECRET_STYLE)};`,
  `export const SECRET_STYLE_HASH = ${JSON.stringify(cspSha256(SECRET_STYLE))};`,
  `export const SEO_STYLE = ${JSON.stringify(SEO_STYLE)};`,
  `export const SEO_STYLE_PATH = ${JSON.stringify(`/doc.${createHash("sha256").update(SEO_STYLE, "utf8").digest("hex")}.css`)};`,
  `export const SOFTWARE_VERSION = ${JSON.stringify(cliPkg.version)};`,
  "",
].join("\n");

await writeFile(outTs, fileContent, "utf8");
console.log(
  `Built client scripts: invite ${Buffer.byteLength(safeJs, "utf8")}, secret send ${Buffer.byteLength(secretSendJs, "utf8")}, secret open ${Buffer.byteLength(secretOpenJs, "utf8")}, secret crypto asset ${Buffer.byteLength(secretLibJs, "utf8")} bytes`,
);
