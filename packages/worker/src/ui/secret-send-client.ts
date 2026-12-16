// Sender page for live secret links (/s). The secret stays in this tab: nothing derived from it
// is sent until the recipient's READY frame proves they hold the #key (spec invariant 2).

import {
  deriveSecretKeys,
  FRAME_ACK,
  FRAME_READY,
  FRAME_SECRET,
  MAX_SECRET_BYTES,
  openFrame,
  padSecret,
  sealFrame,
  type SecretKeys,
  SECRET_KEY_BYTES,
  toBase64Url,
  utf8,
} from "./secret-crypto.js";

const d = document;
const l = location;
const $ = <T extends HTMLElement>(id: string) => d.getElementById(id) as T;

const text = $<HTMLTextAreaElement>("t");
const size = $("n");
const mask = $<HTMLButtonElement>("m");
const create = $<HTMLButtonElement>("go");
const link = $<HTMLInputElement>("u");
const copy = $<HTMLButtonElement>("cp");
const title = $("st");
const detail = $("sub");

// edit -> creating -> waiting -> proving -> sent -> done
let stage = "edit";
let ws: WebSocket | undefined;
let keys: SecretKeys | undefined;
let padded: Uint8Array | undefined;
let channelId = "";
let work = Promise.resolve();

const show = (id: string) => {
  for (const s of d.querySelectorAll("section")) s.hidden = s.id !== id;
};

const measure = () => {
  const n = utf8.encode(text.value).length;
  size.textContent = `${n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`} / 32 KiB`;
  size.className = n > MAX_SECRET_BYTES ? "bad" : "";
  create.disabled = stage !== "edit" || !n || n > MAX_SECRET_BYTES;
};

/** Every outcome after the wait ends here: socket closed, secret and link dropped from the page. */
const finish = (cls: string, heading: string, body: string) => {
  if (stage === "done") return;
  stage = "done";
  ws?.close();
  padded?.fill(0);
  padded = keys = undefined;
  link.value = text.value = "";
  title.className = cls;
  title.textContent = heading;
  detail.textContent = body;
  show("end");
};

const receive = async (data: unknown) => {
  const frame = new Uint8Array(data instanceof ArrayBuffer ? data : 0);
  // The relay's own one-byte notice that an opener attached. Authenticated frames follow.
  if (stage === "waiting" && frame.length === 1 && !frame[0]) return;
  if (stage === "waiting") {
    stage = "proving";
    try {
      await openFrame(keys!.open, channelId, FRAME_READY, frame);
    } catch {
      return finish("no", "Used up, nothing sent", "Someone opened the link without the right key. Nothing was sent. Create a new link.");
    }
    if (stage !== "proving") return;
    const sealed = await sealFrame(keys!.seal, channelId, FRAME_SECRET, padded!);
    if (stage !== "proving") return;
    ws!.send(sealed);
    stage = "sent";
    padded!.fill(0);
    return;
  }
  if (stage !== "sent") return;
  try {
    await openFrame(keys!.open, channelId, FRAME_ACK, frame);
  } catch {
    return unconfirmed();
  }
  finish("ok", "Delivered & burned", "The recipient opened it. This link can never be opened again.");
};

const unconfirmed = () =>
  finish("no", "Sent, not confirmed", "The secret was sent, but the recipient disconnected before confirming. The link is used up.");

const failedToStart = () => {
  stage = "edit";
  if (ws) {
    ws.onclose = null;
    ws.close();
  }
  keys = undefined;
  measure();
  size.className = "bad";
  size.textContent = "Couldn't create a link. Check your connection and try again.";
};

create.onclick = async () => {
  stage = "creating";
  create.disabled = true;
  const key = crypto.getRandomValues(new Uint8Array(SECRET_KEY_BYTES));
  try {
    const res = await fetch("/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"ttl_seconds":3600}',
    });
    channelId = ((await res.json()) as { channel_id: string }).channel_id;
    if (!res.ok || !/^[\w-]{16}$/.test(channelId)) throw 0;
    keys = await deriveSecretKeys(key, channelId);
  } catch {
    key.fill(0);
    return failedToStart();
  }
  const url = `${l.origin}/s/${channelId}#${toBase64Url(key)}`;
  key.fill(0);

  ws = new WebSocket(`${l.origin.replace(/^http/, "ws")}/ws/${channelId}`);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    padded = padSecret(utf8.encode(text.value));
    text.value = "";
    link.value = url;
    stage = "waiting";
    show("live");
  };
  ws.onmessage = (ev) => {
    work = work.then(() => receive(ev.data)).catch(() => ws!.close());
  };
  ws.onclose = (ev) => {
    if (stage === "creating") failedToStart();
    else if (stage === "sent") unconfirmed();
    else if (ev.code === 4008) finish("no", "Expired", "Nobody opened the link within 60 minutes. Nothing was sent.");
    else finish("no", "Connection lost", "The link no longer works. Nothing was sent.");
  };
};

$("x").onclick = () =>
  stage === "sent" ? unconfirmed() : finish("no", "Cancelled", "The link is burned. Nothing was sent.");

$("again").onclick = () => l.reload();

copy.onclick = async () => {
  link.select();
  try {
    await navigator.clipboard.writeText(link.value);
  } catch {
    d.execCommand("copy");
  }
  copy.textContent = "✓ Copied";
  setTimeout(() => (copy.textContent = "Copy link"), 2000);
};

mask.onclick = () => {
  mask.textContent = text.classList.toggle("mask") ? "Show" : "Hide";
};

text.oninput = measure;
measure();

onbeforeunload = (ev) => {
  if (/waiting|proving|sent/.test(stage)) {
    ev.preventDefault();
    ev.returnValue = "";
  }
};
