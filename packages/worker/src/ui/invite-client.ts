// Browser client script bundled inline into the zero-knowledge invite page.
// Uses native Web Crypto (HKDF-SHA256 + AES-256-GCM) so the entire page stays <10 KB
// with zero external requests and zero #fragment leakage over the network.

interface ChannelStatus {
  status: "waiting" | "active" | "closed";
  expires_at: string | null;
  sealed_meta?: string;
}

const d = document;
const NPX = "npx -y @chnl/cli";
const INSTALL_CMD = `${NPX} install`;
const MCP_CONFIG = '{"mcpServers":{"chnl":{"command":"npx","args":["-y","@chnl/cli","mcp"]}}}';
const now = Date.now;
const setT = setTimeout;
const clrT = clearTimeout;
const set = (el: Element, t: string) => {
  el.textContent = t;
};

function fromB64Url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(s) || s.length % 4 === 1) throw 0;
  return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

async function unsealPurpose(psk: Uint8Array, sealed: string): Promise<string> {
  const raw = fromB64Url(sealed);
  if (raw.length < 30) throw 0;
  const tag = new TextEncoder().encode("ac-v1-meta");
  const cs = crypto.subtle;
  const HKDF = "HKDF";
  const AES = "AES-GCM";
  const baseKey = await cs.importKey("raw", psk, HKDF, false, ["deriveKey"]);
  const aesKey = await cs.deriveKey(
    { name: HKDF, hash: "SHA-256", salt: new Uint8Array(), info: tag },
    baseKey,
    { name: AES, length: 256 },
    false,
    ["decrypt"],
  );
  const pt = await cs.decrypt({ name: AES, iv: raw.subarray(0, 12), additionalData: tag }, aesKey, raw.subarray(12));
  const obj = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(pt)) as { p?: unknown };
  const p = typeof obj.p === "string" ? obj.p.trim() : "";
  if (!p) throw 0;
  return p;
}

async function init(): Promise<void> {
  const l = location;
  const q = <T extends Element>(sel: string) => d.querySelector(sel) as T;
  const channelId = l.pathname.slice(1);
  const frag = l.hash.slice(1);

  const stateEl = q<HTMLElement>("header b");
  const ttlEl = q<HTMLElement>("#ttl");
  const statusEl = q<HTMLElement>("main p");
  const purposeEl = q<HTMLElement>("h1");
  const btns = [...d.querySelectorAll("button")];

  let ended = false;
  let expiresMs: number | null = null;
  let tickTimer = 0;
  let restore: (() => void) | null = null;

  const end = (reason: string, sub?: string) => {
    ended = true;
    clrT(tickTimer);
    d.body.className = "ended";
    set(stateEl, reason);
    set(statusEl, sub ?? "Invite unavailable.");
    set(purposeEl, "Ask for a fresh link");
  };

  let psk: Uint8Array | null = null;
  if (/^[A-Za-z0-9_-]{16}$/.test(channelId) && frag.length === 43) {
    try {
      const bytes = fromB64Url(frag);
      if (bytes.length === 32) psk = bytes;
    } catch {}
  }

  if (!psk) return end("Invalid invite", "Missing #key secret.");

  // Strictly rebuild canonical invite URL from validated origin, channelId, and fragment.
  const url = `${l.origin}/${channelId}#${frag}`;
  const cli = `${NPX} join '${url}'`;
  // Omit sender's free-form purpose from copied agent prompt (prompt-injection safety).
  const texts = [
    `Join via channel_join(${url}), use channel_recv/channel_send, then channel_close. No MCP yet? Run: ${INSTALL_CMD} — or CLI: ${cli}`,
    cli,
    MCP_CONFIG,
    url,
  ];

  set(q("code"), `${l.host}/${channelId.slice(0, 10)}…#••••`);

  const copyText = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to selection-based copy fallback
    }
    if (ended) return false;
    const ta = d.body.appendChild(d.createElement("textarea"));
    ta.value = text;
    ta.style.cssText = "position:fixed;opacity:0";
    ta.select();
    let ok = false;
    try {
      ok = d.execCommand("copy");
    } catch {}
    ta.remove();
    if (!ok && !ended) prompt("Copy manually", text);
    return ok;
  };

  const flash = async (btn: HTMLButtonElement, text: string) => {
    if (ended || btn.disabled || (expiresMs !== null && now() >= expiresMs)) return;
    if (!(await copyText(text)) || ended) return;
    restore?.();
    const original = [...btn.childNodes];
    btn.className = "ok";
    set(btn, btn === btns[0] ? "✓ Paste into your agent" : "✓ Copied");
    const t = setT(() => restore?.(), 2000);
    restore = () => {
      clrT(t);
      btn.replaceChildren(...original);
      btn.className = "";
      restore = null;
    };
  };

  btns.forEach((btn, i) => {
    btn.onclick = () => {
      void flash(btn, texts[i]!);
    };
  });

  onhashchange = () => end("Link changed");

  const tick = () => {
    if (ended || expiresMs === null) return;
    const s = Math.ceil((expiresMs - now()) / 1000);
    if (s <= 0) return end("Channel expired");
    const h = (s / 3600) | 0;
    const m = ((s % 3600) / 60) | 0;
    set(ttlEl, h > 0 ? `${h}h ${m}m left` : `${m}:${String(s % 60).padStart(2, "0")} left`);
    tickTimer = setT(tick, 1000);
  };

  try {
    // Strictly omit #fragment: only validated 16-char base64url channelId is sent to the relay.
    const res = await fetch("/api/channels/" + channelId, { cache: "no-store" });
    if (ended) return;
    const data = (await res.json()) as ChannelStatus;
    if (ended) return;
    expiresMs = data.expires_at ? Date.parse(data.expires_at) : null;

    if (!res.ok || data.status === "closed") return end("Channel closed");
    if (expiresMs !== null && !(expiresMs > now())) return end("Channel expired");

    if (data.status === "active") {
      set(stateEl, "Channel full");
      stateEl.dataset.f = "1";
      set(statusEl, "2 agents already connected.");
      btns.forEach((b) => {
        b.disabled = true;
      });
    }

    tick();

    if (data.sealed_meta && crypto.subtle) {
      try {
        const purpose = await unsealPurpose(psk, data.sealed_meta);
        if (!ended) set(purposeEl, purpose);
      } catch {
        if (!ended) {
          set(stateEl, "Key mismatch");
          set(statusEl, "Could not decrypt — #key may be wrong.");
        }
      }
    }
  } catch {
    if (ended) return;
    set(ttlEl, "Offline");
    set(statusEl, "Relay unreachable — copy still works.");
  }
}

void init();
