// Recipient page for live secret links (/s/<id>#<key>). Loading the page never connects:
// only the Reveal click opens the socket, which is what uses the link up (spec invariants 4, 5).

import { keyFromFragment } from "./secret-link.js";
import { loadSecretLib, type SecretLib } from "./secret-load.js";
import type { Pickup } from "./secret-crypto.js";

const d = document;
const l = location;
// Keep the key out of the address bar and history before anything else, the crypto asset included.
let key = keyFromFragment(l.hash.slice(1));
history.replaceState(null, "", l.pathname);

const $ = <T extends HTMLElement>(id: string) => d.getElementById(id) as T;

const title = $("st");
const detail = $("sub");
const reveal = $<HTMLButtonElement>("go");
const secret = $<HTMLTextAreaElement>("t");
const copy = $<HTMLButtonElement>("cp");
const mask = $<HTMLButtonElement>("m");
const channelId = l.pathname.slice(3);
const gateTitle = title.textContent;
// The static note for agents only makes sense while the link can still be opened.
const agentNote = d.querySelector("small")!;

// gate -> opening -> decrypting -> shown | done
let stage = "gate";
let lib: SecretLib | undefined;
let pickup: Pickup | undefined;
let ws: WebSocket | undefined;

/** Overwrites the one-time ML-KEM key and drops the pickup: after each attempt, used or not. */
const dropPickup = () => {
  pickup?.kem.fill(0);
  pickup = undefined;
};

/** A final state: nothing can be revealed any more, so the keys and any shown secret are dropped. */
const end = (heading: string, body: string) => {
  stage = "done";
  // A socket that is still connecting must not send READY for keys this page no longer holds.
  if (ws) {
    ws.onopen = ws.onmessage = ws.onclose = null;
    ws.close();
    ws = undefined;
  }
  key?.fill(0);
  key = null;
  dropPickup();
  secret.value = "";
  reveal.hidden = agentNote.hidden = true;
  $("out").hidden = true;
  title.textContent = heading;
  detail.textContent = body;
};

const gone = () =>
  end("Already opened or expired", "This link was opened before, was cancelled, or the sender closed their tab. Ask the sender for a new one.");

const failed = () =>
  end(
    "Reveal failed, link used up",
    "Either the key in your link didn't match, or the sender closed their tab. Nothing was revealed. Ask the sender for a new link.",
  );

/** An attempt that never reached the relay: the link is untouched, so Reveal comes back. */
const retry = (heading: string) => {
  stage = "gate";
  dropPickup();
  reveal.disabled = false;
  reveal.textContent = "Try again";
  title.textContent = heading;
  detail.textContent = "Nothing was revealed, and the link may still work. Check your connection and try again.";
};

const open = async () => {
  if (stage !== "gate") return;
  stage = "opening";
  reveal.disabled = true;
  reveal.textContent = "Opening…";
  title.textContent = gateTitle;
  // Fresh one-time keys for every attempt.
  let frame: Uint8Array;
  try {
    ({ frame, pickup } = await lib!.createReady(key!, channelId));
  } catch {
    return stage === "opening" ? retry("Could not start") : undefined;
  }
  // The page may have been closed while the keys were made: a closed page keeps nothing.
  if (stage !== "opening") return dropPickup();
  let attached = false;
  const socket = (ws = new WebSocket(`${l.origin.replace(/^http/, "ws")}/ws/${channelId}`));
  socket.binaryType = "arraybuffer";
  socket.onopen = () => {
    attached = true;
    socket.send(frame);
  };
  socket.onmessage = async (ev) => {
    if (stage !== "opening") return;
    stage = "decrypting";
    let got;
    try {
      got = await lib!.openSecret(key!, channelId, pickup!, new Uint8Array(ev.data instanceof ArrayBuffer ? ev.data : 0));
    } catch {
      socket.close();
      // A page closed meanwhile has already dropped its keys and said so.
      return stage === "decrypting" ? failed() : undefined;
    }
    if (stage !== "decrypting") return;
    stage = "shown";
    key!.fill(0);
    key = null;
    dropPickup();
    secret.value = got.text;
    reveal.hidden = agentNote.hidden = true;
    $("out").hidden = false;
    title.textContent = "Here's your secret";
    detail.textContent = "Copy it now. It's gone when you leave this page.";
    // Without it the sender reports "Sent, not confirmed", which is accurate.
    socket.send(got.ack);
    socket.close();
  };
  socket.onclose = (ev) => {
    if (stage !== "opening") return;
    // The socket never opened, so the page cannot know whether the relay counted the attempt.
    if (!attached) retry("Could not connect");
    else if ([4004, 4008, 4009, 4010].includes(ev.code)) gone();
    else failed();
  };
};

void (async () => {
  if (!key)
    return end("This link is incomplete", "The private part after # is missing or damaged. Open the complete link again, or ask the sender for it.");
  try {
    lib = await loadSecretLib();
  } catch {
    return end("This page didn't load completely", "Nothing was opened, and the link may still work. Check your connection and open the complete link again.");
  }
  // The page may have been closed while the asset loaded: a closed page keeps nothing.
  if (stage !== "gate") return;
  reveal.onclick = open;
  reveal.disabled = false;
  try {
    const res = await fetch("/api/channels/" + channelId, { cache: "no-store" });
    const { status, peer_count } = (await res.json()) as { status?: string; peer_count?: number };
    // Only the relay's own answer about this link ends the page. A failed or rate-limited check
    // says nothing about the link, so Reveal stays and reports.
    if (stage === "gate" && (res.status === 200 || res.status === 404) && !(status === "waiting" && peer_count === 1)) gone();
  } catch {
    // Offline or blocked: the Reveal click reports it.
  }
})();

copy.onclick = async () => {
  secret.select();
  let ok = true;
  try {
    await navigator.clipboard.writeText(secret.value);
  } catch {
    ok = d.execCommand("copy");
  }
  // Never claim a copy that did not happen: this page is the only place the secret still exists.
  copy.textContent = ok ? "✓ Copied" : "Not copied: copy it by hand";
  setTimeout(() => (copy.textContent = "Copy"), ok ? 2000 : 6000);
};

mask.onclick = () => {
  mask.textContent = secret.classList.toggle("mask") ? "Show" : "Hide";
};

// Pasting the complete link into a tab that already shows this page only changes the fragment.
onhashchange = () => {
  if (/gate|done/.test(stage)) l.reload();
};

onpagehide = () => {
  if (stage !== "done") end("Closed", "This page was closed. Nothing is kept.");
};
