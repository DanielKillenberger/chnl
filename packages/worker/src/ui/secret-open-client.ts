// Recipient page for live secret links (/s/<id>#<key>). Loading the page never connects:
// only the Reveal click opens the socket, which is what uses the link up (spec invariants 4, 5).

import {
  decodeSecret,
  deriveSecretKeys,
  FRAME_ACK,
  FRAME_READY,
  FRAME_SECRET,
  keyFromFragment,
  openFrame,
  sealFrame,
  type SecretKeys,
  unpadSecret,
} from "./secret-crypto.js";

const d = document;
const l = location;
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

// gate -> opening -> shown | done
let stage = "gate";
let keys: SecretKeys | undefined;

/** A final state: nothing can be revealed any more, so the keys and any shown secret are dropped. */
const end = (heading: string, body: string) => {
  stage = "done";
  keys = undefined;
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

const open = () => {
  if (stage !== "gate") return;
  stage = "opening";
  reveal.disabled = true;
  reveal.textContent = "Opening…";
  title.textContent = gateTitle;
  let attached = false;
  const ws = new WebSocket(`${l.origin.replace(/^http/, "ws")}/ws/${channelId}`);
  ws.binaryType = "arraybuffer";
  ws.onopen = async () => {
    attached = true;
    ws.send(await sealFrame(keys!.open, channelId, FRAME_READY));
  };
  ws.onmessage = async (ev) => {
    if (stage !== "opening") return;
    stage = "decrypting";
    let text: string;
    try {
      const frame = new Uint8Array(ev.data instanceof ArrayBuffer ? ev.data : 0);
      text = decodeSecret(unpadSecret(await openFrame(keys!.seal, channelId, FRAME_SECRET, frame)));
    } catch {
      ws.close();
      return failed();
    }
    if (stage !== "decrypting") return;
    stage = "shown";
    secret.value = text;
    reveal.hidden = agentNote.hidden = true;
    $("out").hidden = false;
    title.textContent = "Here's your secret";
    detail.textContent = "Copy it now. It's gone when you leave this page.";
    try {
      ws.send(await sealFrame(keys!.open, channelId, FRAME_ACK));
    } catch {
      // The sender then reports "Sent, not confirmed", which is accurate.
    }
    keys = undefined;
    ws.close();
  };
  ws.onclose = (ev) => {
    if (stage !== "opening") return;
    if (!attached) {
      // The socket never opened, so the page cannot know whether the relay counted the attempt.
      stage = "gate";
      reveal.disabled = false;
      reveal.textContent = "Try again";
      title.textContent = "Could not connect";
      detail.textContent = "Nothing was revealed, and the link may still work. Check your connection and try again.";
    } else if ([4004, 4008, 4009, 4010].includes(ev.code)) gone();
    else failed();
  };
};

void (async () => {
  const key = keyFromFragment(l.hash.slice(1));
  // Keep the key out of the address bar and history before anything touches the network.
  history.replaceState(null, "", l.pathname);
  if (!key)
    return end("This link is incomplete", "The private part after # is missing or damaged. Open the complete link again, or ask the sender for it.");
  let derived: SecretKeys;
  try {
    derived = await deriveSecretKeys(key, channelId);
  } finally {
    key.fill(0);
  }
  // The page may have been closed while the keys were derived: a closed page keeps nothing.
  if (stage !== "gate") return;
  keys = derived;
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
