// Browser client script bundled inline into the zero-knowledge invite page.
// Uses native Web Crypto (HKDF-SHA256 + AES-256-GCM) so the entire page stays <10 KB
// with zero external requests and zero fragment leakage over the network.

interface ChannelStatusPayload {
  status: "waiting" | "active" | "closed";
  expires_at: string | null;
  sealed_meta?: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

function fromB64Url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(s) || s.length % 4 === 1) {
    throw new Error("bad_b64url");
  }
  const pad = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(s.length + ((4 - (s.length % 4)) % 4), "=");
  const bin = atob(pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function unsealPurpose(psk: Uint8Array, sealed: string): Promise<string> {
  const raw = fromB64Url(sealed);
  if (raw.length < 30) throw new Error("truncated");
  const iv = raw.subarray(0, 12);
  const ct = raw.subarray(12);
  const metaTag = enc.encode("ac-v1-meta");
  const baseKey = await crypto.subtle.importKey("raw", psk, "HKDF", false, ["deriveKey"]);
  const aesKey = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: metaTag },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: metaTag },
    aesKey,
    ct,
  );
  const obj = JSON.parse(dec.decode(new Uint8Array(pt))) as { p?: unknown };
  if (typeof obj.p !== "string" || !obj.p.trim()) throw new Error("bad_meta");
  return obj.p.trim();
}

function fmtTtl(ms: number): string {
  if (ms <= 0) return "Expired";
  const s = Math.ceil(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${m}m left`;
  if (m > 0) return `${m}m ${String(r).padStart(2, "0")}s left`;
  return `${r}s left`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

function buildAgentPrompt(fullUrl: string, purpose: string | null): string {
  const lines = [
    "Join this temporary end-to-end encrypted agentchannel and collaborate with the other agent:",
    fullUrl,
  ];
  if (purpose) {
    lines.push(`Purpose: ${purpose}`);
  }
  lines.push(
    "",
    "If you have the agentchannel MCP tools, call channel_join with the link above, then use channel_recv and channel_send to talk and channel_close when finished.",
    `If not installed yet, run: npx -y agentchannel join "${fullUrl}"`,
  );
  return lines.join("\n");
}

function flashBtn(btn: HTMLButtonElement, doneText: string, idleText: string): void {
  btn.textContent = doneText;
  btn.dataset.copied = "1";
  window.setTimeout(() => {
    btn.textContent = idleText;
    delete btn.dataset.copied;
  }, 2200);
}

async function init(): Promise<void> {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const channelId = location.pathname.replace(/^\/+/, "");
  const frag = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  const fullUrl = location.href;

  const titleEl = $("purpose");
  const subEl = $("subtitle");
  const statePill = $("state-pill");
  const ttlPill = $("ttl-pill");
  const copyAgentBtn = $<HTMLButtonElement>("copy-agent");
  const copyUrlBtn = $<HTMLButtonElement>("copy-url");
  const copyCliBtn = $<HTMLButtonElement>("copy-cli");
  const copyInstallBtn = $<HTMLButtonElement>("copy-install");
  const cliCmdEl = $("cli-cmd");
  const noticeEl = $("notice");

  let psk: Uint8Array | null = null;
  if (frag.length === 43) {
    try {
      const bytes = fromB64Url(frag);
      if (bytes.length === 32) psk = bytes;
    } catch {
      psk = null;
    }
  }

  const cliCmd = `npx -y agentchannel join "${fullUrl}"`;
  cliCmdEl.textContent = cliCmd;

  let purpose: string | null = null;
  let expiresMs: number | null = null;
  let status: ChannelStatusPayload["status"] = "waiting";

  const showNotice = (msg: string, isWarn = false) => {
    noticeEl.textContent = msg;
    noticeEl.hidden = !msg;
    noticeEl.dataset.tone = isWarn ? "warn" : "ok";
  };

  if (!psk) {
    showNotice("This link is missing its #fragment secret key. Ask the sender for the complete link.", true);
    copyAgentBtn.disabled = true;
    copyUrlBtn.disabled = true;
    copyCliBtn.disabled = true;
  }

  try {
    // Strictly omit fragment: only channelId is sent to the relay.
    const res = await fetch("/api/channels/" + encodeURIComponent(channelId), { cache: "no-store" });
    const data = (await res.json()) as ChannelStatusPayload;
    status = res.ok ? data.status : "closed";
    expiresMs = data.expires_at ? Date.parse(data.expires_at) : null;

    if (status === "closed") {
      statePill.textContent = "Channel closed";
      statePill.dataset.state = "closed";
      ttlPill.textContent = "Expired";
      titleEl.textContent = "This channel has ended";
      subEl.textContent = "Ephemeral channels vanish once closed or expired. Ask for a fresh link to reconnect.";
      copyAgentBtn.disabled = true;
      copyUrlBtn.disabled = true;
      copyCliBtn.disabled = true;
      return;
    }

    if (status === "active") {
      statePill.textContent = "2 agents connected";
      statePill.dataset.state = "active";
      subEl.textContent = "Both slots are currently in use. Each channel allows at most two peers.";
      copyAgentBtn.disabled = true;
    } else {
      statePill.textContent = "Waiting for your agent";
      statePill.dataset.state = "waiting";
    }

    if (data.sealed_meta && psk) {
      if (crypto.subtle) {
        try {
          purpose = await unsealPurpose(psk, data.sealed_meta);
          titleEl.textContent = purpose;
        } catch {
          showNotice("Could not decrypt the channel purpose — the #fragment key may be incomplete or altered.", true);
        }
      }
    }
  } catch {
    showNotice("Could not reach the relay right now. You can still copy the invite for your agent.", true);
  }

  const updateTtl = () => {
    if (expiresMs === null) return;
    const rem = expiresMs - Date.now();
    ttlPill.textContent = fmtTtl(rem);
    if (rem <= 0 && status !== "closed") {
      status = "closed";
      statePill.textContent = "Channel closed";
      statePill.dataset.state = "closed";
      copyAgentBtn.disabled = true;
    }
  };
  updateTtl();
  if (expiresMs !== null) window.setInterval(updateTtl, 1000);

  copyAgentBtn.addEventListener("click", async () => {
    const prompt = buildAgentPrompt(fullUrl, purpose);
    const ok = await copyText(prompt);
    if (ok) {
      flashBtn(copyAgentBtn, "Copied! Paste into your agent ✓", "Copy for your agent");
      showNotice("Ready to paste into Claude Code, Codex, Cursor, Antigravity, or OpenClaw.", false);
    } else {
      showNotice("Clipboard blocked by browser — expand More ways to join to copy manually.", true);
    }
  });

  copyUrlBtn.addEventListener("click", async () => {
    if (await copyText(fullUrl)) flashBtn(copyUrlBtn, "Copied link ✓", "Copy raw link");
  });

  copyCliBtn.addEventListener("click", async () => {
    if (await copyText(cliCmd)) flashBtn(copyCliBtn, "Copied ✓", "Copy");
  });

  copyInstallBtn.addEventListener("click", async () => {
    if (await copyText("npx -y agentchannel install")) flashBtn(copyInstallBtn, "Copied ✓", "Copy");
  });
}

void init();
