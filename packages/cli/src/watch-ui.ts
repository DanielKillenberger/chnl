import { createHash } from "node:crypto";

export const WATCH_STYLE = `:root{--bg:#eff9ff;--ink:#0d284a;--sub:#496582;--blue:#0072e6;--line:#cce3f7;--card:#fff;--dot:#b1dbfc;--red:#b32c44;--warn:#9a4408;--warn-bg:#fff8eb;--warn-line:#f0b85a}
.dark{color-scheme:dark;--bg:#08182b;--ink:#edf8ff;--sub:#abc5df;--blue:#62bfff;--line:#234565;--card:#0e243e;--dot:#30567d;--red:#ff98a8;--warn:#fbbf24;--warn-bg:#221b0d;--warn-line:#926417}
*{box-sizing:border-box}
body{margin:0;background:radial-gradient(#59bdff15,#0000 70%),var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif;display:flex;flex-direction:column;height:100dvh}
header,footer{background:var(--card);border-bottom:1px solid var(--line)}
section,button,strong,b,small,aside,figure,summary,i,time,em,.chips,.acts{display:flex;align-items:center;gap:7px}
section{max-width:1170px;padding:15px 24px;margin:auto;gap:12px;font-size:14px}
strong{font:bold 24px monospace;letter-spacing:-1.6px}
svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round;flex:none}
strong svg{color:var(--blue);width:28px;height:28px}
code{font:600 15px monospace;color:var(--sub)}
#state{margin-right:auto;gap:9px}
#state:before{content:"";width:9px;height:9px;background:#06bd92;box-shadow:0 0 0 4px #06bd921c;border-radius:50%}
#state.off:before{background:var(--sub);box-shadow:none}
button,i,time{font:600 14px system-ui;color:inherit;border:1px solid var(--line);background:var(--card);border-radius:12px;padding:8px 12px;cursor:pointer}
button:hover:enabled{border-color:var(--blue);color:var(--blue)}
button:disabled{opacity:.55;cursor:default}
i,time,#sas,#guard{border-radius:24px;background:var(--bg);padding:6px 11px}
i,time{color:var(--blue);cursor:default;border:none}
time,#sas{font:600 14px monospace}
#guard{border:1px solid var(--line);color:var(--ink)}
#guard svg{color:var(--blue)}
#guard.strict{background:var(--warn-bg);border-color:var(--warn-line);color:var(--warn)}
#guard.strict svg{color:var(--warn)}
#pbadge{background:var(--warn);color:#fff;font:700 12px monospace;border-radius:99px;padding:1px 7px;min-width:20px;justify-content:center}
.dark #pbadge{color:#1b1204}
#sas{position:relative}
#sas:after{content:attr(data-words) "\\A" attr(data-hex);white-space:pre;line-height:1.6;position:absolute;top:115%;left:50%;transform:translateX(-50%);background:var(--ink);color:var(--card);padding:8px;border-radius:10px;display:none;z-index:2}
#sas:is(:focus-visible,.show):after{display:block}@media(hover:hover){#sas:hover:after{display:block}}
#kill{color:var(--red);background:color-mix(in srgb,currentColor 6%,var(--card));border-color:color-mix(in srgb,currentColor 30%,var(--card))}
#kill:hover:enabled{background:var(--red);color:var(--card)}
main{overflow:auto;flex:1;scrollbar-width:thin;overflow-anchor:none}
div.wrap{max-width:828px;padding:0 24px;margin:auto}
figure{margin:0;gap:20px;padding:20px 0;position:relative;justify-content:center}
figure:before{content:"";position:absolute;inset:0;background:radial-gradient(var(--dot) 1px,#0000 1.3px) center/16px 16px;mask:linear-gradient(90deg,#0000,#000 20%,#0000 44%);z-index:-1}
.art{width:200px;height:auto;stroke:none;fill:initial}
h1{margin:0;font-size:20px;letter-spacing:-.035em;overflow-wrap:anywhere}
label{font:600 12px monospace;letter-spacing:.09em;color:var(--blue)}
aside,em{justify-content:center;color:var(--sub);font:500 14px/1.5 system-ui;text-align:center;text-wrap:balance;margin:16px 0}
aside:before,aside:after{content:"";height:1px;background:var(--line);flex:1}
aside svg,em{color:var(--blue)}
article{background:var(--card);border:1px solid var(--line);border-radius:6px 20px 20px;width:87%;margin:14px 0;padding:13px 20px 16px;box-shadow:0 5px 18px #0861af09;overflow-wrap:anywhere;white-space:pre-wrap}
.mine{margin-left:auto;border-radius:20px 6px 20px 20px;background:color-mix(in srgb,var(--blue) 9%,var(--card));border-color:var(--dot)}
small{font:13px monospace;color:var(--sub);margin-bottom:6px;flex-wrap:wrap}
small b{font:700 14px system-ui;color:var(--ink);margin-right:auto}
.mine b{color:var(--blue)}
small svg{width:29px;height:27px;stroke:none}
article:not(.mine) svg{transform:scaleX(-1);filter:hue-rotate(-38deg)}
.tag{font:600 12px system-ui;padding:2px 8px;border-radius:99px;border:1px solid var(--warn-line);background:var(--warn-bg);color:var(--warn)}
.tag.ok{border-color:var(--line);background:var(--bg);color:var(--blue)}
.appr{background:var(--warn-bg);border:1.5px solid var(--warn-line);border-radius:16px;margin:14px 0;padding:14px 18px;box-shadow:0 6px 20px #9a440814;white-space:normal}
.appr-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;font:600 13px monospace;color:var(--sub)}
.appr-title{font:700 14px system-ui;color:var(--warn);margin-right:auto;display:flex;align-items:center;gap:6px}
.chips{flex-wrap:wrap;gap:6px;margin:0 0 10px}
.chip{font:600 12px monospace;padding:3px 9px;border-radius:8px;background:var(--card);border:1px solid var(--warn-line);color:var(--ink);overflow-wrap:anywhere}
.aprev{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 14px;font:14px/1.5 system-ui;color:var(--ink);white-space:pre-wrap;overflow-wrap:anywhere;margin-bottom:12px}
.acts{flex-wrap:wrap;gap:8px}
.acts button{min-height:36px;padding:7px 14px;font:600 14px system-ui}
.btn-pri{background:var(--blue);border-color:var(--blue);color:#fff}
.dark .btn-pri{color:#051424}
.btn-pri:hover:enabled{filter:brightness(1.06);color:#fff}
.dark .btn-pri:hover:enabled{color:#051424}
.btn-del{color:var(--red);border-color:color-mix(in srgb,var(--red) 35%,var(--card))}
.btn-del:hover:enabled{background:var(--red);border-color:var(--red);color:#fff}
pre{background:#08182b;color:#edf8ff;border-radius:12px;padding:8px 14px 14px;margin:10px 0 0;font:14px/1.6 monospace;white-space:pre-wrap}
summary{color:#abc5df;justify-content:space-between;margin-bottom:6px}
summary button{font-size:13px;padding:4px 8px;background:#0e243e;border-color:#30567d}
em{padding-bottom:6px}
em:before{content:"•••";letter-spacing:3px}
footer{border-top:1px solid var(--line);border-bottom:0}
footer section{max-width:828px;padding-block:10px;color:var(--sub);gap:8px}
#count{margin-right:auto;font-weight:600}
#jump{position:fixed;bottom:76px;left:50%;transform:translateX(-50%);background:#0064d5;color:white;box-shadow:0 4px 12px #017fff26}
.off{color:var(--sub)}
.end{background:var(--card);border:1px solid var(--line);border-radius:30px;margin:18px auto;padding:7px 14px;width:fit-content;max-width:100%}
.end:before,.end:after{display:none}
.dark #theme svg:first-child,:root:not(.dark) #theme svg+svg,[hidden]{display:none}
@media(prefers-reduced-motion:no-preference){em:before,#state:not(.off):before{animation:beat 1.6s infinite}.pulse{animation:flow 3s linear infinite}@keyframes flow{to{stroke-dashoffset:-366}}@keyframes beat{50%{opacity:.45}}}
@media(max-width:1040px){section{flex-wrap:wrap;gap:8px;padding:10px 14px}#kill{order:-1;margin-left:auto}strong,code{order:-2}section:before{content:"";width:100%;height:0;order:0}footer section:before{display:none}#state{order:0}i{margin-left:auto}}
@media(max-width:650px){
section{gap:5px;padding:9px 10px;justify-content:space-between;font-size:13px}
strong{font-size:18px;gap:4px}strong svg{width:21px}code{font-size:13px;padding-left:8px;border-left:1px solid var(--line);margin-left:3px}
button{font-size:13px;padding:7px 9px;min-height:36px;gap:4px}
i,time,#sas,#guard{font-size:12px;padding:5px 6px;min-height:32px;gap:3px}
i svg,time svg,#guard svg{width:13px;height:13px}
#pbadge{font-size:11px;padding:0 5px;min-width:17px}
#state,i{margin:0}#state{margin-left:2px;font-size:12px;gap:5px}#sas span,#gprefix{display:none}
div.wrap{padding:0 12px}figure{gap:10px;padding:12px 0 2px}.art{width:105px}h1{font-size:16px;line-height:1.3}
article{width:95%;padding:9px 13px 12px;font-size:15px;margin:12px 0}.appr{padding:12px 13px}.acts button{flex:1 1 auto;justify-content:center}aside{font-size:13px;gap:4px;margin:12px 0}aside:before,aside:after{display:none}pre{padding:8px 10px 12px;font-size:13px}
}
@media(max-width:370px){code{font-size:11px;padding-left:2px;margin:0}i svg{display:none}#kill{font-size:12px}section{padding-inline:7px}}`;

export const WATCH_SCRIPT = `"use strict";
const $=s=>document.querySelector(s),main=$("main"),log=$("nav"),approvalsEl=$("#approvals"),cid=$("#cid"),kill=$("#kill"),stream=$("#stream"),state=$("#state"),jump=$("#jump"),sas=$("#sas"),ttl=$("#ttl"),route=$("#route"),count=$("#count"),listen=$("em"),guardBtn=$("#guard"),glabel=$("#glabel"),pbadge=$("#pbadge");
const make=(tag,text="",cls="")=>{let n=document.createElement(tag);if(text)n.textContent=text;if(cls)n.className=cls;return n};
function icon(path){
 let svg=$("strong svg").cloneNode(true);
 svg.firstChild.setAttribute("d",path);
 return svg
}
const lock="M6 10h12v10H6zM8 10V7a4 4 0 1 1 8 0v3M12 14v2",bolt="M14 2 4 14h7l-1 8 10-12h-7Z",pausePath="M8 5v14M16 5v14",shield="M12 2 4 5v6c0 5.5 3.4 10.3 8 11 4.6-.7 8-5.5 8-11V5Z";
const scheme=matchMedia("(prefers-color-scheme:dark)"),dark=on=>document.documentElement.classList.toggle("dark",on);
dark(scheme.matches);
scheme.onchange=e=>dark(e.matches);
$("#theme").onclick=()=>document.documentElement.classList.toggle("dark");
sas.onclick=()=>sas.classList.toggle("show");
sas.onblur=()=>sas.classList.remove("show");
function latest(){main.scrollTop=main.scrollHeight;jump.hidden=true}
main.onscroll=()=>jump.hidden=main.scrollHeight-main.clientHeight-main.scrollTop<26;
jump.onclick=latest;
function snippet(lang,code){
 let pre=make("pre"),head=make("summary",lang||"code"),copy=make("button","Copy");
 copy.onclick=async()=>{
  try{await navigator.clipboard.writeText(code);copy.textContent="Copied"}
  catch{prompt("Copy code",code)}
  setTimeout(()=>copy.textContent="Copy",1400)
 };
 head.append(copy);pre.append(head,document.createTextNode(code));return pre
}
function appendFormattedText(target,text){
 let str=typeof text==="string"?text:"",start=0;
 for(let m of str.matchAll(/^\`\`\`([^\\n\\x60]*)\\n([\\s\\S]*?)\\n\`\`\`[ \\t]*\\r?$/gm)){
  target.append(str.slice(start,m.index).replace(/\\n$/,""),snippet(m[1],m[2]));
  start=m.index+m[0].length
 }
 target.append(str.slice(start))
}
function fmtTime(iso){
 if(!iso)return"";
 let d=new Date(iso);
 return Number.isNaN(d.getTime())?"":d.toTimeString().slice(0,8)
}
function fmtHex(hex){
 if(!hex)return"";
 return String(hex).replace(/\\s+/g,"").replace(/(.{4})(?=.)/g,"$1 ")
}
function setSas(info){
 if(!info||typeof info!=="object")return;
 let w=typeof info.words==="string"?info.words:"",e=typeof info.emoji==="string"?info.emoji:"",h=fmtHex(info.hex||"");
 if(!w&&!e&&!h)return;
 sas.dataset.words=w;sas.dataset.hex=h;
 sas.replaceChildren(make("span",w),document.createTextNode(e));
 sas.setAttribute("aria-label",[w,h].filter(Boolean).join(" · "));
 sas.hidden=false
}
function eventLine(text,path){
 let line=make("aside",text);
 line.prepend(icon(path));log.append(line);
 return line
}
let n=0,expires=0,closed=false,paused=false,handshakeShown=false,curRoute="relay",maxPeers=2,peerCount=1,guardMode="standard",guardBusy=false;
const pending=[];
const approvalCards=new Map();
const streamAbort=new AbortController();
addEventListener("hashchange",()=>{streamAbort.abort();location.reload()});
function updateGuardUi(){
 let isStrict=guardMode==="strict";
 guardBtn.classList.toggle("strict",isStrict);
 glabel.textContent=isStrict?"Strict":"Standard";
 guardBtn.disabled=closed||guardBusy;
 let cnt=approvalCards.size;
 pbadge.textContent=String(cnt);
 pbadge.hidden=cnt===0;
 guardBtn.setAttribute("aria-label","Shield: "+(isStrict?"Strict":"Standard")+(cnt?" ("+cnt+" pending)":""))
}
function updateLiveState(status){
 if(closed)return;
 if(status==="connected"){
  state.textContent=maxPeers>2?"Live · "+peerCount+"/"+maxPeers+" peers":"Live";
  state.className="";route.parentNode.className="";
 }else if(status==="waiting"){
  state.textContent=maxPeers>2?"Waiting · "+peerCount+"/"+maxPeers+" peers":"Waiting for peer";
  state.className="";route.parentNode.className="";
 }
}
function setRoute(kind){
 let next=kind==="direct"||kind==="hybrid"?kind:"relay";
 curRoute=next;
 if(next==="direct"){
  route.textContent="Direct P2P";
  route.previousSibling.replaceWith(icon(bolt));
 }else if(next==="hybrid"){
  route.textContent="Hybrid P2P";
  route.previousSibling.replaceWith(icon(bolt));
 }else{
  route.textContent="Blind Relay";
  route.previousSibling.replaceWith(icon(lock));
 }
}
function setStreamUi(){
 if(closed){stream.disabled=true;stream.textContent="Ended";return}
 stream.disabled=false;
 if(paused){
  stream.textContent=pending.length?"▶ Stream ("+pending.length+")":"▶ Stream"
 }else{
  stream.replaceChildren(icon(pausePath),"Pause")
 }
}
function renderMessage(ev){
 let mine=ev.direction==="out"||ev.type==="message_out";
 let baseLabel=typeof ev.sender==="string"&&ev.sender?ev.sender:(mine?"Your agent":"Peer agent");
 let label=typeof ev.to==="string"&&ev.to?baseLabel+" → "+ev.to:baseLabel;
 let card=make("article"),head=make("small",fmtTime(ev.at)),name=make("b",label);
 if(mine)card.className="mine";
 name.prepend($("template").content.cloneNode(true));
 head.prepend(name);
 if(typeof ev.sanitized_hidden_chars==="number"&&ev.sanitized_hidden_chars>0){
  head.append(make("span","⚠ "+ev.sanitized_hidden_chars+" hidden char"+(ev.sanitized_hidden_chars===1?"":"s")+" stripped","tag"))
 }
 if(ev.redacted===true){
  head.append(make("span","Redacted","tag ok"))
 }
 card.append(head);
 appendFormattedText(card,ev.text);
 log.append(card);
 count.textContent=++n+" message"+(n===1?"":"s")
}
async function resolveApproval(id,action,card,btns){
 if(closed||!token)return;
 for(let b of btns)b.disabled=true;
 try{
  let res=await fetch("/approvals/"+encodeURIComponent(id),{
   method:"POST",
   headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
   body:JSON.stringify({action}),
   cache:"no-store"
  });
  await res.text().catch(()=>{});
  if(res.ok){
   removeApprovalCard(id)
  }else if(res.status===404){
   removeApprovalCard(id)
  }else if(!closed){
   for(let b of btns)b.disabled=false;
   eventLine("Approval action failed (HTTP "+res.status+")",shield)
  }
 }catch{
  if(!closed){
   for(let b of btns)b.disabled=false;
   eventLine("Approval request failed · local server unreachable",shield)
  }
 }
}
function removeApprovalCard(id){
 let el=approvalCards.get(id);
 if(el){el.remove();approvalCards.delete(id)}
 updateGuardUi()
}
function renderApprovalCard(item){
 if(!item||typeof item!=="object"||typeof item.id!=="string")return;
 if(approvalCards.has(item.id))return;
 let card=make("div","","appr");
 card.dataset.approvalId=item.id;
 let head=make("div","","appr-head");
 let isOut=item.direction==="out";
 let hasFindings=Array.isArray(item.findings)&&item.findings.length>0;
 let titleText=isOut?(hasFindings?"Outbound held · Secret detected":"Outbound · Approval needed"):"Inbound · Approval needed";
 let title=make("span",titleText,"appr-title");
 title.prepend(icon(shield));
 head.append(title);
 let who=typeof item.sender==="string"&&item.sender?item.sender:(isOut?"Your agent":"Peer agent");
 if(typeof item.to==="string"&&item.to)who+=" → "+item.to;
 head.append(make("span",who));
 if(item.at)head.append(make("span",fmtTime(item.at)));
 card.append(head);
 let chips=make("div","","chips");
 if(hasFindings){
  for(let f of item.findings){
   if(!f||typeof f!=="object")continue;
   let lbl=typeof f.label==="string"?f.label:(typeof f.rule_id==="string"?f.rule_id:"Secret");
   let mp=typeof f.masked_preview==="string"&&f.masked_preview?" · "+f.masked_preview:"";
   chips.append(make("span",lbl+mp,"chip"))
  }
 }
 if(typeof item.sanitized_hidden_chars==="number"&&item.sanitized_hidden_chars>0){
  chips.append(make("span","⚠ "+item.sanitized_hidden_chars+" hidden char"+(item.sanitized_hidden_chars===1?"":"s")+" stripped","chip"))
 }
 if(chips.childNodes.length>0)card.append(chips);
 let prev=make("div","","aprev");
 appendFormattedText(prev,item.preview);
 card.append(prev);
 let acts=make("div","","acts"),btns=[];
 const addBtn=(label,action,cls)=>{
  let b=make("button",label,cls);
  b.type="button";
  b.onclick=()=>resolveApproval(item.id,action,card,btns);
  btns.push(b);acts.append(b)
 };
 if(isOut&&item.can_redact){
  addBtn("Redact & Send","redact","btn-pri");
  addBtn("Allow Once","allow","");
  addBtn("Cancel","cancel","btn-del")
 }else if(isOut){
  addBtn("Approve","allow","btn-pri");
  addBtn("Cancel","cancel","btn-del")
 }else{
  addBtn("Approve","allow","btn-pri");
  addBtn("Drop","drop","btn-del")
 }
 card.append(acts);
 approvalCards.set(item.id,card);
 approvalsEl.append(card);
 updateGuardUi()
}
function renderClosed(){
 if(closed)return;
 closed=true;paused=false;pending.length=0;
 approvalCards.clear();approvalsEl.replaceChildren();
 kill.disabled=true;kill.textContent="Closed";
 state.textContent="Closed";state.className="off";
 route.parentNode.className="off";
 listen.hidden=true;ttl.textContent="--:--";
 updateGuardUi();
 eventLine("Channel closed · Keys zeroed · Nothing saved",lock).className="end";
 setStreamUi();latest()
}
function renderUnavailable(label,msg){
 if(closed)return;
 closed=true;paused=false;pending.length=0;
 approvalCards.clear();approvalsEl.replaceChildren();
 kill.disabled=true;kill.textContent="Close channel";
 state.textContent=label;state.className="off";
 route.parentNode.className="off";
 listen.hidden=true;ttl.textContent="--:--";
 stream.disabled=true;stream.textContent="Ended";
 updateGuardUi();
 eventLine(msg,lock).className="end";
 latest()
}
function applyEvent(ev){
 if(closed||!ev||typeof ev!=="object")return;
 let follow=main.scrollHeight-main.clientHeight-main.scrollTop<26;
 if(ev.type==="snapshot"){
  n=0;handshakeShown=false;log.replaceChildren();approvalCards.clear();approvalsEl.replaceChildren();count.textContent="0 messages";
  cid.textContent=typeof ev.channel_id==="string"?ev.channel_id:"";
  if(cid.textContent)document.title=cid.textContent+" · Watch · chnl.dev";
  let p=typeof ev.purpose==="string"?ev.purpose:"";
  $("h1").textContent=p;$("figure").hidden=!p;
  expires=ev.expires_at?Date.parse(ev.expires_at):0;tick();
  maxPeers=typeof ev.max_peers==="number"&&ev.max_peers>=2?ev.max_peers:2;
  peerCount=typeof ev.peer_count==="number"&&ev.peer_count>=0?ev.peer_count:(ev.status==="connected"?2:1);
  guardMode=ev.guard==="strict"?"strict":"standard";
  setRoute(ev.transport);
  sas.hidden=true;
  if(ev.status==="connected"){
   setSas(ev.sas);
   updateLiveState("connected");
   kill.disabled=false;kill.textContent="Close channel";listen.hidden=false;
   handshakeShown=true;eventLine(maxPeers>2?"PQ room active · Pairwise X25519 + ML-KEM-768 + Sender Keys":"PQ handshake complete · X25519 + ML-KEM-768",lock);
   if(ev.transport==="direct")eventLine(maxPeers>2?"All peers on Direct P2P QUIC":"Upgraded to Direct P2P QUIC · Cloudflare WS closed",bolt);
   else if(ev.transport==="hybrid")eventLine("Hybrid P2P active · Direct QUIC + Blind Relay fallback",bolt)
  }else if(ev.status==="waiting"){
   updateLiveState("waiting");
   kill.disabled=false;kill.textContent="Close channel";listen.hidden=false
  }
  if(Array.isArray(ev.messages)){for(let m of ev.messages)renderMessage(m)}
  if(Array.isArray(ev.pending_approvals)){for(let a of ev.pending_approvals)renderApprovalCard(a)}
  updateGuardUi();
  if(ev.status==="closed"){renderClosed();return}
  setStreamUi();follow=true
 }else if(ev.type==="purpose"){
  let p=typeof ev.purpose==="string"?ev.purpose:"";
  $("h1").textContent=p;$("figure").hidden=!p
 }else if(ev.type==="guard"){
  guardMode=ev.mode==="strict"?"strict":"standard";
  updateGuardUi();
  eventLine("Guard switched to "+(guardMode==="strict"?"Strict (every message requires approval)":"Standard (outbound secret firewall)"),shield)
 }else if(ev.type==="approval_pending"){
  renderApprovalCard(ev.approval);
  follow=true
 }else if(ev.type==="approval_resolved"){
  if(typeof ev.id==="string")removeApprovalCard(ev.id);
  if(ev.action==="cancel"||ev.action==="drop"||ev.action==="timeout"){
   let dir=ev.direction==="out"?"Outbound":"Inbound";
   let why=ev.action==="timeout"?"timed out":(ev.action==="drop"?"dropped":"cancelled");
   eventLine(dir+" message "+why,shield)
  }
 }else if(ev.type==="connected"||ev.type==="live"){
  if(typeof ev.purpose==="string"&&ev.purpose){$("h1").textContent=ev.purpose;$("figure").hidden=false}
  if(ev.expires_at){expires=Date.parse(ev.expires_at);tick()}
  if(typeof ev.max_peers==="number"&&ev.max_peers>=2)maxPeers=ev.max_peers;
  if(typeof ev.peer_count==="number"&&ev.peer_count>=0)peerCount=ev.peer_count;
  setSas(ev.sas);
  updateLiveState("connected");
  kill.disabled=false;listen.hidden=false;
  if(!handshakeShown){handshakeShown=true;eventLine(maxPeers>2?"PQ room active · Pairwise X25519 + ML-KEM-768 + Sender Keys":"PQ handshake complete · X25519 + ML-KEM-768",lock)}
  if(ev.transport&&ev.transport!==curRoute){
   setRoute(ev.transport);
   if(ev.transport==="direct")eventLine(maxPeers>2?"All peers on Direct P2P QUIC":"Upgraded to Direct P2P QUIC · Cloudflare WS closed",bolt);
   else if(ev.transport==="hybrid")eventLine("Hybrid P2P active · Direct QUIC + Blind Relay fallback",bolt)
  }
 }else if(ev.type==="direct"||ev.type==="transport"){
  let next=ev.type==="direct"?"direct":ev.transport;
  if(next&&next!==curRoute){
   setRoute(next);
   if(next==="direct")eventLine(maxPeers>2?"All peers on Direct P2P QUIC":"Upgraded to Direct P2P QUIC · Cloudflare WS closed",bolt);
   else if(next==="hybrid")eventLine("Hybrid P2P active · Direct QUIC + Blind Relay fallback",bolt);
   else eventLine("Using Blind Relay transport",lock)
  }
 }else if(ev.type==="peer_joined"||ev.type==="peer_left"){
  if(typeof ev.max_peers==="number"&&ev.max_peers>=2)maxPeers=ev.max_peers;
  if(typeof ev.peer_count==="number"&&ev.peer_count>=0)peerCount=ev.peer_count;
  let who=typeof ev.name==="string"&&ev.name?ev.name+" ("+ev.peer_id+")":(ev.peer_id||"Peer");
  updateLiveState(peerCount>=2?"connected":"waiting");
  eventLine(ev.type==="peer_joined"?who+" joined the room ("+peerCount+"/"+maxPeers+")":who+" left the room · Sender Keys rotated ("+peerCount+"/"+maxPeers+")",lock)
 }else if(ev.type==="message_in"||ev.type==="message_out"){
  renderMessage(ev)
 }else if(ev.type==="closed"){
  renderClosed();return
 }
 if(follow)latest()
}
function onEvent(ev){
 if(!ev||typeof ev!=="object")return;
 if(ev.type==="closed"){
  if(pending.length){let q=pending.splice(0);paused=false;for(let e of q)applyEvent(e)}
  applyEvent(ev);return
 }
 if(ev.type==="approval_pending"||ev.type==="approval_resolved"||ev.type==="guard"){
  applyEvent(ev);return
 }
 if(paused&&ev.type!=="snapshot"){pending.push(ev);setStreamUi();return}
 applyEvent(ev)
}
function tick(){
 if(closed||!expires||!Number.isFinite(expires))return;
 let t=Math.ceil((expires-Date.now())/1000);
 if(t<=0){ttl.textContent="0:00";return}
 if(t>=3600){
  let h=Math.floor(t/3600),m=Math.floor((t%3600)/60),s=t%60;
  ttl.textContent=h+":"+String(m).padStart(2,"0")+":"+String(s).padStart(2,"0")
 }else{
  ttl.textContent=Math.floor(t/60)+":"+String(t%60).padStart(2,"0")
 }
}
setInterval(tick,500);
stream.onclick=()=>{
 if(closed)return;
 paused=!paused;
 if(!paused&&pending.length){let q=pending.splice(0);for(let e of q)applyEvent(e);latest()}
 setStreamUi()
};
const token=location.hash.slice(1).trim();
guardBtn.onclick=async()=>{
 if(closed||guardBusy||!token)return;
 let next=guardMode==="strict"?"standard":"strict";
 guardBusy=true;updateGuardUi();
 try{
  let res=await fetch("/guard",{
   method:"POST",
   headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
   body:JSON.stringify({mode:next}),
   cache:"no-store"
  });
  await res.text().catch(()=>{});
  if(!res.ok&&!closed){eventLine("Guard switch failed (HTTP "+res.status+")",shield)}
 }catch{
  if(!closed)eventLine("Guard switch failed · local server unreachable",shield)
 }finally{
  guardBusy=false;updateGuardUi()
 }
};
kill.onclick=async()=>{
 if(closed||kill.disabled||!token)return;
 kill.disabled=true;kill.textContent="Closing…";
 try{
  let res=await fetch("/close",{method:"POST",headers:{Authorization:"Bearer "+token},cache:"no-store"});
  await res.text().catch(()=>{});
  if(res.ok){renderClosed()}
  else if(!closed){kill.disabled=false;kill.textContent="Close channel";eventLine("Close failed (HTTP "+res.status+")",lock)}
 }catch{
  if(!closed){kill.disabled=false;kill.textContent="Close channel";eventLine("Close request failed · local server unreachable",lock)}
 }
};
async function connect(){
 if(!token){
  renderUnavailable("No token","Missing channel token in URL fragment (#token). Open the watch_url shared by your agent.");
  return
 }
 try{
  let res=await fetch("/events",{headers:{Authorization:"Bearer "+token,Accept:"text/event-stream"},cache:"no-store",signal:streamAbort.signal});
  if(!res.ok||!res.body){
   await res.text().catch(()=>{});
   if(res.status===401)renderUnavailable("Expired","Invalid or expired watch token. Ask your agent for the active watch_url.");
   else if(res.status===429||res.status===503)renderUnavailable("Busy","Too many watch tabs open. Close another tab and reload.");
   else renderUnavailable("Error","Unable to connect to local watch server (HTTP "+res.status+").");
   return
  }
  let reader=res.body.getReader(),dec=new TextDecoder(),buf="";
  while(true){
   let{done,value}=await reader.read();
   if(done)break;
   buf+=dec.decode(value,{stream:true});
   let parts=buf.split(/\\r?\\n\\r?\\n/);
   buf=parts.pop()||"";
   for(let block of parts){
    let dataLines=[];
    for(let line of block.split(/\\r?\\n/)){
     if(line.startsWith("data:"))dataLines.push(line.slice(5).trimStart())
    }
    if(!dataLines.length)continue;
    try{onEvent(JSON.parse(dataLines.join("\\n")))}catch{}
   }
  }
  if(!closed)renderUnavailable("Disconnected","Stream disconnected · Local MCP server stopped or channel ended")
 }catch{
  if(!closed)renderUnavailable("Disconnected","Stream disconnected · Local MCP server stopped or channel ended")
 }
}
connect();`;

function sha256Csp(content: string): string {
  return `'sha256-${createHash("sha256").update(content, "utf8").digest("base64")}'`;
}

export const WATCH_STYLE_HASH = sha256Csp(WATCH_STYLE);
export const WATCH_SCRIPT_HASH = sha256Csp(WATCH_SCRIPT);
export const WATCH_CSP = `default-src 'none'; script-src ${WATCH_SCRIPT_HASH}; style-src ${WATCH_STYLE_HASH}; img-src data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;

export const WATCH_HTML = `<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><link rel=icon href="data:,"><title>Watch · chnl.dev</title><style>${WATCH_STYLE}</style><body>
<header><section><strong><svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7 .5l4-4a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7-.5l-4 4a5 5 0 0 0 7 7l2-2"/></svg>chnl.dev</strong><code id=cid></code><b id=state role=status>Connecting</b><i><svg viewBox="0 0 24 24"><path d="M6 10h12v10H6zM8 10V7a4 4 0 1 1 8 0v3M12 14v2"/></svg><span id=route>Blind Relay</span></i><button id=guard type=button disabled title="Toggle guard mode (Standard / Strict)"><svg viewBox="0 0 24 24"><path d="M12 2 4 5v6c0 5.5 3.4 10.3 8 11 4.6-.7 8-5.5 8-11V5Z"/></svg><span id=gprefix>Shield:</span><span id=glabel>Standard</span><b id=pbadge hidden>0</b></button><button hidden id=sas data-words="" data-hex=""><span></span></button><time><svg viewBox="0 0 24 24"><path d="M22 12a10 10 0 1 1-20 0a10 10 0 1 1 20 0M12 6v6l4 2"/></svg><span id=ttl>--:--</span></time><button id=kill disabled>Close channel</button></section></header>
<main><div class=wrap><figure hidden><svg class=art viewBox="0 0 480 128" aria-hidden=true><defs><linearGradient id=g x2=0 y2=1><stop stop-color=#fff /><stop offset=.55 stop-color=#ebf9ff /><stop offset=1 stop-color=#98ceff /></linearGradient><g id=b stroke=#127aee stroke-width=2.5><path d=M0-25V-39 /><circle cy=-40 r=4 fill=#0af /><rect x=-42 y=-9 width=84 height=21 rx=7 fill=#72caff /><rect x=-35 y=-28 width=70 height=59 rx=21 fill=url(#g) /><rect x=-26 y=-17 width=52 height=34 rx=14 fill=#103668 stroke=#fff /><path d=M-7-5V3M11-5V3 stroke=#65efff stroke-width=5 stroke-linecap="round" /></g></defs><g fill=none stroke=#139eff><path d="M92 64C158 122 178 6 240 64S322 44 388 64" stroke-width=2 opacity=.65 /><path id=w d="M92 64C158 10 180 118 240 64S328 106 388 64" stroke-width=3 /><use href=#w class=pulse stroke=#fff stroke-width=2 stroke-dasharray="16 350"/></g><g fill=#0af><path id=s d="M0-8Q1-1 7 0Q1 1 0 8Q-1 1-7 0Q-1-1 0-8" transform="translate(124 26)"/><use href=#s x=225 y=78 /><circle cx=158 cy=95 r=2 /><circle cx=329 cy=28 r=2 /></g><use href=#b transform="translate(56 65) rotate(-7)"/><use href=#b transform="translate(424 65) scale(-1 1) rotate(-7)"/><path d="M247 39L222 68H237L232 89L258 59H242Z" fill=#078aff stroke=var(--bg) stroke-width=6 stroke-linejoin=round paint-order=stroke /></svg><span><label>PURPOSE</label><h1></h1></span></figure><nav role=log></nav><div id=approvals aria-live=polite></div><em hidden>Listening for messages</em></div></main>
<button hidden id=jump>↓ Jump to latest</button>
<footer><section><span id=count>0 messages</span><button id=stream disabled></button><button id=theme title="Toggle theme" aria-label="Toggle theme"><svg viewBox="0 0 24 24"><path d="M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z"/></svg><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1"/></svg></button></section></footer>
<template><svg viewBox="-46 -46 92 84"><use href="#b"/></svg></template>
<script>${WATCH_SCRIPT}</script></body></html>`;
