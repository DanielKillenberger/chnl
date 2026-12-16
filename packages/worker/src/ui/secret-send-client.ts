// Sender page for live secret links (/s). The secret stays in this tab: nothing derived from it
// is sent until the recipient's READY frame proves they hold the #key (spec invariants 2, 15).

import { MAX_SECRET_BYTES, SECRET_KEY_BYTES, toBase64Url, utf8 } from "./secret-link.js";
import { loadSecretLib, type SecretLib } from "./secret-load.js";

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
// The crypto asset: undefined while it loads, null if it failed to.
let lib: SecretLib | null | undefined;
let ws: WebSocket | undefined;
let key: Uint8Array | undefined;
let padded: Uint8Array | undefined;
let ack: CryptoKey | undefined;
let channelId = "";
let work = Promise.resolve();

const show = (id: string) => {
  for (const s of d.querySelectorAll("section")) s.hidden = s.id !== id;
};

const measure = () => {
  const n = utf8.encode(text.value).length;
  const over = n - MAX_SECRET_BYTES;
  size.textContent =
    lib === null
      ? "This page didn't load completely. Check your connection and reload."
      : over > 0
        ? `${over} B over 32 KiB`
        : `${n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`} / 32 KiB`;
  size.className = over > 0 || lib === null ? "bad" : "";
  create.disabled = stage !== "edit" || !lib || !n || over > 0;
};

/** Overwrites the #key and the padded secret and drops the link: after SECRET went out, and on every final state. */
const wipe = () => {
  key?.fill(0);
  padded?.fill(0);
  key = padded = undefined;
  link.value = "";
};

/** Closes the socket and drops its handlers, along with the secret, the link and the keys. */
const release = () => {
  if (ws) {
    ws.onopen = ws.onmessage = ws.onclose = null;
    ws.close();
  }
  wipe();
  ws = ack = undefined;
};

/** Every outcome after the wait ends here: socket closed, secret and link dropped from the page. */
const finish = (cls: string, heading: string, body: string) => {
  if (stage === "done") return;
  stage = "done";
  release();
  text.value = "";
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
    let sealed;
    try {
      sealed = await lib!.sealSecret(key!, channelId, frame, padded!);
    } catch {
      return finish("no", "Used up, nothing sent", "Someone opened the link but failed the key check. Nothing was sent. Create a new link.");
    }
    // A socket that closed meanwhile sends nothing: its close event, queued behind this, reports it.
    if (stage !== "proving" || ws!.readyState !== 1) return;
    ws!.send(sealed.frame);
    stage = "sent";
    ack = sealed.ack;
    wipe();
    // The link is gone from the field, so there is nothing left to copy.
    copy.disabled = true;
    return;
  }
  if (stage !== "sent") return;
  try {
    await lib!.openAck(ack!, channelId, frame);
  } catch {
    return unconfirmed();
  }
  finish("ok", "Delivered & burned", "The recipient opened it. This link can never be opened again.");
};

const unconfirmed = () =>
  finish("no", "Sent, not confirmed", "The secret was sent, but its delivery was never confirmed. The link is used up.");

const failedToStart = () => {
  stage = "edit";
  release();
  text.readOnly = false;
  measure();
  size.className = "bad";
  size.textContent = "Couldn't create a link. Check your connection and try again.";
};

const closed = (code: number) => {
  if (stage === "creating") failedToStart();
  else if (stage === "sent") unconfirmed();
  else if (code === 4008) finish("no", "Expired", "Nobody opened the link within 60 minutes. Nothing was sent.");
  else finish("no", "Connection lost", "The link no longer works. Nothing was sent.");
};

create.onclick = async () => {
  stage = "creating";
  create.disabled = true;
  // The link carries the secret as it was at the click: the field is frozen until the link exists.
  text.readOnly = true;
  padded = lib!.padSecret(utf8.encode(text.value));
  key = crypto.getRandomValues(new Uint8Array(SECRET_KEY_BYTES));
  try {
    const res = await fetch("/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"ttl_seconds":3600}',
    });
    channelId = ((await res.json()) as { channel_id: string }).channel_id;
    if (!res.ok || !/^[\w-]{16}$/.test(channelId)) throw 0;
  } catch {
    return stage === "creating" ? failedToStart() : undefined;
  }
  // The page may have been closed while the link was made: a closed page opens nothing.
  if (stage !== "creating") return;
  // Held by the hidden field only, so that wipe() drops it: no handler keeps a copy.
  link.value = `${l.origin}/s/${channelId}#${toBase64Url(key)}`;

  ws = new WebSocket(`${l.origin.replace(/^http/, "ws")}/ws/${channelId}`);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    text.value = "";
    stage = "waiting";
    show("live");
  };
  ws.onmessage = (ev) => {
    work = work.then(() => receive(ev.data)).catch(() => ws?.close());
  };
  // A close waits its turn behind frames already received, so a verified ACK is never overtaken.
  ws.onclose = (ev) => {
    work = work.then(() => closed(ev.code));
  };
};

const cancel = () => (stage === "sent" ? unconfirmed() : finish("no", "Cancelled", "The link is burned. Nothing was sent."));

$("x").onclick = cancel;

$("again").onclick = () => l.reload();

copy.onclick = async () => {
  link.select();
  let ok = true;
  try {
    await navigator.clipboard.writeText(link.value);
  } catch {
    ok = d.execCommand("copy");
  }
  // Never claim a copy that did not happen: the link is selected, ready to copy by hand.
  copy.textContent = ok ? "✓ Copied" : "Not copied: copy it by hand";
  setTimeout(() => (copy.textContent = "Copy link"), ok ? 2000 : 6000);
};

mask.onclick = () => {
  mask.textContent = text.classList.toggle("mask") ? "Show" : "Hide";
};

text.oninput = measure;
measure();
loadSecretLib()
  .then(
    (loaded) => (lib = loaded),
    () => (lib = null),
  )
  .then(measure);

// A page that is leaving keeps nothing: a draft is cleared; a link is burned, its key and secret overwritten.
onpagehide = () => {
  if (stage !== "edit") return cancel();
  text.value = "";
  measure();
};

onbeforeunload = (ev) => {
  if (/waiting|proving|sent/.test(stage)) {
    ev.preventDefault();
    ev.returnValue = "";
  }
};
