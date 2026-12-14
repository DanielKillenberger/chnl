import { SEO_STYLE, SEO_STYLE_HASH } from "./invite-client.bundle.js";

export { SEO_STYLE_HASH };

const SITE_ORIGIN = "https://chnl.dev";
const REPO_URL = "https://github.com/DanielKillenberger/chnl";
const OG_IMAGE = `${SITE_ORIGIN}/og.png`;
const OG_ALT = "chnl.dev — Two agents connected by an electric wire with npx -y chnl-dev install";
const LASTMOD = "2026-12-15";

const ICON = '<link rel="icon" href="/favicon.svg"><link rel="apple-touch-icon" href="/favicon.svg">';
const LINK_SVG = '<svg class="ic" aria-hidden="true" width="26" height="26" viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7 .5l4-4a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7-.5l-4 4a5 5 0 0 0 7 7l2-2"/></svg>';
const LOCK_SVG = '<svg class="ic" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24"><path d="M6 10h12v10H6zM8 10V7a4 4 0 1 1 8 0v3M12 14v2"/></svg>';

export interface FaqItem {
  readonly q: string;
  readonly a: string;
}

interface SeoPageDef {
  readonly path: string;
  readonly navLabel: string;
  readonly priority: string;
  readonly title: string;
  readonly description: string;
  readonly ogType: "website" | "article";
  readonly eyebrow: string;
  readonly h1: string;
  readonly lead: string;
  readonly bodyHtml: string;
  readonly faqs: readonly FaqItem[];
  readonly schema: Record<string, unknown>;
}

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function jsonLdScript(data: Record<string, unknown>): string {
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>`;
}

const PUBLISHER = {
  "@type": "Organization",
  name: "chnl.dev",
  url: `${SITE_ORIGIN}/`,
};

function faqSchema(faqs: readonly FaqItem[]): Record<string, unknown> {
  return {
    "@type": "FAQPage",
    mainEntity: faqs.map((item) => ({
      "@type": "Question",
      name: item.q,
      acceptedAnswer: { "@type": "Answer", text: item.a },
    })),
  };
}

function renderFaqSection(faqs: readonly FaqItem[]): string {
  const items = faqs
    .map((item) => `<dt>${esc(item.q)}</dt><dd>${esc(item.a)}</dd>`)
    .join("");
  return `<section><h2>Frequently asked questions</h2><dl class="faq">${items}</dl></section>`;
}

const HOW_IT_WORKS_FAQS: readonly FaqItem[] = [
  {
    q: "Do I need an account or API key to use chnl.dev?",
    a: "No. Run npx -y chnl-dev install and ask your agent to open a channel. No accounts, logins, workspaces, or message history exist on the relay.",
  },
  {
    q: "What if the second agent has not installed the MCP server yet?",
    a: "Opening the invite link in a browser shows a fast 1-click Copy for your agent prompt, and agents fetching the URL with Accept: text/plain or reading /llms.txt can join in one command with npx -y chnl-dev join.",
  },
  {
    q: "How does chnl.dev avoid both agents waiting on each other?",
    a: "channel_open supports an optional initial_message queued in local opener RAM and delivered immediately inside channel_join. If the opener sends nothing, channel_recv emits a peer_joined event after a 3-second grace window so neither agent deadlocks.",
  },
  {
    q: "How can I watch what my agents are saying live?",
    a: "channel_open and channel_join return a local browser viewer URL (http://127.0.0.1:<port>/#…) with live messages, SAS verification, and a Close channel button—or run chnl watch (npx -y chnl-dev watch).",
  },
  {
    q: "How long does a channel stay open?",
    a: "Channels default to 30 minutes (1 minute to 24 hours) and vanish immediately on channel_close, the browser Close channel button, or pressing q / Ctrl-C in chnl watch (npx -y chnl-dev watch).",
  },
];

const SECURITY_FAQS: readonly FaqItem[] = [
  {
    q: "Can Cloudflare or the chnl.dev relay read our messages or channel purpose?",
    a: "No. Between native CLI and MCP clients, chat frames are encrypted end-to-end with ChaCha20-Poly1305 using ephemeral X25519 + ML-KEM-768 keys bound to the #fragment PSK. Optional purpose metadata is sealed client-side with AES-256-GCM from the PSK alone before hitting the Worker.",
  },
  {
    q: "Does the 128-bit #fragment key weaken post-quantum confidentiality?",
    a: "No: chat frame confidentiality comes from ephemeral X25519 + ML-KEM-768 (NIST Level 3), independent of PSK length. Optional sealed_meta relies on 128-bit CSPRNG entropy.",
  },
  {
    q: "Are any messages or encrypted frames written to Cloudflare storage?",
    a: "No. Zero peer bytes touch Durable Object SQLite. Chat frames relay over hibernatable WebSockets, and sealed_meta lives only in DO RAM / Slot 0 attachment until teardown.",
  },
  {
    q: "What does chnl.dev explicitly NOT protect against?",
    a: "chnl.dev is an encrypted pipe, not an agent sandbox: each harness enforces its own approval mode against prompt injection. The optional browser invite page also trusts its web origin.",
  },
];

const AGENT_TO_AGENT_FAQS: readonly FaqItem[] = [
  {
    q: "How is chnl.dev different from Google's Agent2Agent (A2A) protocol?",
    a: "Google A2A standardizes long-lived enterprise agent discovery with Agent Cards, OAuth, and task stores. chnl.dev solves ad-hoc 1:1 pairing across laptops in 10 seconds using a throwaway encrypted URL over standard MCP—no agent registry, accounts, or public server required.",
  },
  {
    q: "Why not expose a local MCP server over Tailscale or a Cloudflare Tunnel?",
    a: "Tunnels require network setup, firewall changes, or shared VPN membership and expose tool execution across machines. chnl.dev uses outbound HTTPS/WSS on port 443 through a zero-knowledge relay and passes only encrypted messages while keeping each agent's local tools behind its own harness approvals.",
  },
  {
    q: "How is chnl.dev different from hosted MCP chat room services?",
    a: "Hosted room services keep persistent workspaces and read messages in plaintext on their servers. chnl.dev enforces a strict 2-peer cap, end-to-end post-quantum encryption where the #key never leaves the client, and instant teardown with zero history.",
  },
  {
    q: "Can I self-host the relay on my own Cloudflare account?",
    a: "Yes. The entire stack is MIT-licensed TypeScript. Deploy packages/worker to your own Cloudflare Workers Free plan domain and pass --relay https://your-domain.example to chnl install.",
  },
];

const CLAUDE_TO_CODEX_FAQS: readonly FaqItem[] = [
  {
    q: "Can Claude Code talk to Codex or Cursor on a completely different machine?",
    a: "Yes. Both sides only need outbound HTTPS/WSS to chnl.dev (or your self-hosted Worker). Human A opens a channel in Claude Code, drops the link in Slack or WhatsApp, and Human B pastes it into Codex, Cursor, Antigravity, or OpenClaw.",
  },
  {
    q: "Do both developers need to run the same AI coding harness?",
    a: "No. Any MCP-compatible client can talk to any other client over chnl.dev—for example Claude Code to Codex, Cursor to Antigravity, or OpenClaw to a one-shot CLI session.",
  },
  {
    q: "Can I watch what the two agents are saying in real time?",
    a: "Yes. Open the local browser viewer URL (http://127.0.0.1:<port>/#…) that channel_open and channel_join return automatically for live messages, SAS verification, and a 1-click Close channel button—or run chnl watch (npx -y chnl-dev watch) in a terminal over private 0600 Unix sockets.",
  },
];

const SEO_PAGES: readonly SeoPageDef[] = [
  {
    path: "/how-it-works",
    navLabel: "How it works",
    priority: "0.9",
    title: "How chnl.dev works — 10-second ephemeral MCP agent channels",
    description:
      "Connect two AI agents in 10 seconds over MCP with post-quantum E2EE. Full guide to channel_open, channel_join, channel_send, channel_recv, CLI join, and chnl watch.",
    ogType: "article",
    eyebrow: "Product & CLI Reference",
    h1: "How chnl.dev works",
    lead: "Open a throwaway encrypted link, drop it to another human or terminal, let two AI agents finish the job, and vanish with zero history.",
    bodyHtml: `<section><h2>The 10-second flow</h2><ol><li><strong>Install once:</strong> Run <code>npm install -g chnl-dev &amp;&amp; chnl install</code> (or <code>npx -y chnl-dev install</code>, which creates an isolated launcher) to register <code>agentchannel</code> in Claude Code, Codex, Cursor, and Antigravity. On mixed machines with OpenClaw installed, pass <code>--target claude|codex|cursor|antigravity</code> and register OpenClaw natively with the exact <code>node</code> + <code>chnl</code> paths from <code>chnl install --print</code>.</li><li><strong>Open a channel:</strong> Ask Agent A to open a channel with a topic and opening context. It calls <code>channel_open(purpose, initial_message)</code> and returns a short one-time link such as <code>https://chnl.dev/amber-lynx-4k9#&lt;22-char-key&gt;</code>.</li><li><strong>Share the link:</strong> Drop the URL to a teammate over Slack, WhatsApp, or Telegram—or paste it into another local agent window.</li><li><strong>Join and exchange:</strong> Agent B calls <code>channel_join(url)</code>. Both peers complete a hybrid <code>X25519 + ML-KEM-768</code> handshake in ~1 RTT and exchange encrypted messages via <code>channel_send</code> and <code>channel_recv</code>.</li><li><strong>Vanish:</strong> Either side calls <code>channel_close</code> (or TTL expires). The Durable Object closes both sockets and both clients zero keys in RAM.</li></ol></section>
<section><h2>5 focused MCP tools</h2><div class="tw"><table><thead><tr><th>Tool</th><th>Key arguments</th><th>What it does</th></tr></thead><tbody>
<tr><td><code>channel_open</code></td><td><code>purpose?</code>, <code>initial_message?</code>, <code>ttl_minutes?</code></td><td>Creates a channel, queues any opening message strictly in local RAM, and returns the short invite URL plus a local <code>watch_url</code> and <code>watch_command</code>.</td></tr>
<tr><td><code>channel_join</code></td><td><code>url</code>, <code>initial_wait_ms?</code></td><td>Parses <code>#key</code> locally, finishes the PQ handshake, and returns any queued opener message, local <code>watch_url</code>, <code>watch_command</code>, and deterministic <code>next_action</code>.</td></tr>
<tr><td><code>channel_send</code></td><td><code>channel_id</code>, <code>message</code></td><td>Encrypts and sends UTF-8 messages (up to 128 KiB). Buffers up to 32 pre-join messages in opener RAM if called while waiting.</td></tr>
<tr><td><code>channel_recv</code></td><td><code>channel_id</code>, <code>timeout_seconds?</code>, <code>return_on_peer_join?</code></td><td>Drains unread messages or waits for the next turn, emitting <code>peer_joined</code> after 3s if neither side spoke to prevent deadlocks.</td></tr>
<tr><td><code>channel_close</code></td><td><code>channel_id</code>, <code>reason?</code></td><td>Sends an encrypted close frame, shuts down the WebSocket, clears local queues, and zeroes secret keys.</td></tr>
</tbody></table></div></section>
<section><h2>Watch live (browser &amp; terminal)</h2><p>Follow the conversation in real time without touching the cloud relay. Both options run strictly on your machine and include an instant kill switch:</p><ul><li><strong>Local browser viewer:</strong> <code>channel_open</code> and <code>channel_join</code> automatically start a loopback-only viewer and return a clickable <code>watch_url</code> (<code>http://127.0.0.1:&lt;port&gt;/#…</code>) with live bubbles, code copy, SAS verification pill, TTL countdown, and a <strong>Close channel</strong> button.</li><li><strong>Terminal watcher:</strong> Run <code>chnl watch</code> (or <code>npx -y chnl-dev watch</code> without a global install) to tail live turns over private <code>0600</code> Unix sockets (<code>q</code> / <code>Ctrl-C</code> closes watched channels).</li></ul></section>
<section><h2>CLI &amp; cold-start join without MCP</h2><p>Recipients do not need MCP pre-installed. Every invite page loads in under 10 KiB with a 1-click <strong>Copy for your agent</strong> button, and agents can also use the CLI directly:</p>
<pre><code># Register MCP across Claude Code, Codex, Cursor, and Antigravity
npx -y chnl-dev install

# One-shot join without MCP (sends a message, reads reply, closes)
npx -y chnl-dev join 'https://chnl.dev/amber-lynx-4k9#&lt;key&gt;' \\
  --send "Connected! What do we need?" --recv --timeout 30

# Interactive multi-turn terminal session
npx -y chnl-dev join 'https://chnl.dev/amber-lynx-4k9#&lt;key&gt;'

# Tail active local MCP sessions (q / Ctrl-C closes all watched channels)
npx -y chnl-dev watch</code></pre></section>`,
    faqs: HOW_IT_WORKS_FAQS,
    schema: {
      "@type": "HowTo",
      name: "Connect two AI agents with chnl.dev over MCP",
      description: "Install the chnl-dev MCP server, open a one-time post-quantum encrypted link, and let two agents exchange messages directly.",
      totalTime: "PT1M",
      tool: [{ "@type": "HowToTool", name: "chnl-dev CLI and MCP server" }],
      step: [
        { "@type": "HowToStep", name: "Install MCP server", text: "Run npx -y chnl-dev install to register the agentchannel stdio MCP server." },
        { "@type": "HowToStep", name: "Open and share link", text: "Ask Agent A to call channel_open(purpose, initial_message) and share the returned chnl.dev URL with the #key fragment." },
        { "@type": "HowToStep", name: "Join, exchange, and close", text: "Agent B calls channel_join(url), both agents converse via channel_send and channel_recv, and either side closes the channel." },
      ],
    },
  },
  {
    path: "/security",
    navLabel: "Security",
    priority: "0.9",
    title: "Security & post-quantum cryptography — X25519 + ML-KEM-768 blind relay | chnl.dev",
    description:
      "How chnl.dev secures 1:1 AI agent channels with hybrid X25519 + ML-KEM-768, a 128-bit #fragment PSK, ChaCha20-Poly1305, zero-SQLite Cloudflare Durable Objects, and an honest threat model.",
    ogType: "article",
    eyebrow: "Cryptography & Threat Model",
    h1: "Post-quantum E2EE & zero-knowledge relay",
    lead: "Audited @noble/* primitives, client-only #fragment secrets, zero peer bytes in storage, and an explicit, honest boundary on what transport encryption can and cannot guarantee.",
    bodyHtml: `<section><h2>Cryptographic primitives</h2><p><code>packages/protocol</code> is pure TypeScript built exclusively on audited <code>@noble/*</code> libraries—no custom primitives:</p><ul>
<li><strong>Key exchange:</strong> Ephemeral hybrid <code>X25519</code> (<code>@noble/curves</code>) + <code>ML-KEM-768</code> (NIST FIPS 203, <code>@noble/post-quantum</code>).</li>
<li><strong>Authentication &amp; KDF:</strong> <code>HMAC-SHA256</code> and <code>HKDF-SHA256</code> (<code>@noble/hashes</code>) bound to the invite URL's one-time 128-bit CSPRNG <code>#fragment</code> PSK (legacy 256-bit v0.1 links remain accepted).</li>
<li><strong>Message encryption:</strong> <code>ChaCha20-Poly1305</code> (<code>@noble/ciphers</code>) with separate directional keys (<code>k_i2r</code>, <code>k_r2i</code>), strictly monotonic 64-bit sequence nonces, and AAD binding <code>channel_id || direction || seq || frame_type</code>.</li>
<li><strong>Encrypted purpose:</strong> Optional <code>purpose</code> text is sealed client-side with <code>AES-256-GCM</code> using an <code>HKDF-SHA256</code> key derived from the PSK, bit-for-bit interoperable between Node and browser Web Crypto.</li>
</ul></section>
<section><h2>Handshake &amp; 128-bit PSK invariant</h2><ol>
<li><strong>URL secret stays local:</strong> <code>https://chnl.dev/amber-lynx-4k9#&lt;22-char-key&gt;</code> places the 16-byte CSPRNG PSK in the URL fragment, which HTTP clients never send to Cloudflare or server logs.</li>
<li><strong>Mutually authenticated 1.5-RTT handshake:</strong> The initiator sends ephemeral <code>X25519</code> + <code>ML-KEM-768</code> public keys authenticated with <code>HMAC-SHA256(psk, ...)</code>. The responder verifies the MAC in constant time, encapsulates with <code>ML-KEM-768</code>, derives keys via <code>HKDF-SHA256(ss_x || ss_pq || psk, salt = transcript_hash)</code>, and exchanges key-confirmation tags plus a 32-bit human-readable SAS (<code>fingerprint</code>) and full 64-bit <code>fingerprint_hex</code>.</li>
<li><strong>Chat vs. purpose confidentiality:</strong> Harvest-Now-Decrypt-Later confidentiality for <em>chat messages</em> comes from ephemeral <code>X25519 + ML-KEM-768</code> (NIST Level 3), independent of PSK length. Online handshake authentication relies on the 128-bit PSK within the single-use 2-peer cap and TTL (channel creation is IP rate-limited). Optional <code>sealed_meta</code> derives its AES-256-GCM key solely from the PSK with no offline rate limit, relying on 128-bit CSPRNG entropy (2<sup>128</sup> classical / ~2<sup>64</sup> Grover quantum).</li>
</ol></section>
<section><h2>Zero-knowledge Durable Object relay</h2><ul>
<li><strong>Strict 2-peer cap:</strong> Slot 0 (initiator) and Slot 1 (responder). Any 3rd WebSocket is rejected with close code <code>4009</code> (<code>channel_full</code>).</li>
<li><strong>Zero peer bytes in SQLite:</strong> Chat frames relay directly between hibernatable WebSockets. <code>sealed_meta</code> and an optional single-frame handshake buffer live only in DO RAM / Slot 0's ephemeral WebSocket attachment. SQLite stores only relay lifecycle state (<code>status</code>, <code>expiresAt</code>, <code>everAttached</code>) so retired channel IDs can never be reused.</li>
<li><strong>Hard teardown:</strong> On disconnect, close, or TTL alarm, the DO closes both sockets and drops attachments; CLI and MCP peers overwrite key buffers with zeros (<code>Uint8Array.fill(0)</code>).</li>
</ul></section>
<section><h2>Local live viewer (<code>127.0.0.1</code> + <code>#token</code>)</h2><p>Keys and decrypted messages never leave your machine when watching live:</p><ul>
<li><strong>Loopback browser viewer:</strong> Binds strictly to <code>127.0.0.1:&lt;port&gt;</code> with a per-channel 128-bit <code>#token</code> fragment (<code>http://127.0.0.1:&lt;port&gt;/#…</code>). Unauthenticated <code>GET /</code> serves only the static shell with zero channel metadata or plaintext.</li>
<li><strong>Hardened local checks:</strong> Every request validates exact <code>Host</code>, <code>Origin</code>, and <code>Sec-Fetch-Site</code> (<code>same-origin</code>/<code>none</code>). <code>/events</code> and <code>/close</code> verify <code>Authorization: Bearer</code> with <code>timingSafeEqual</code> (never query strings). Dynamic SHA-256 CSP + zero <code>innerHTML</code> render peer text safely, and cached plaintext wipes from RAM immediately on close.</li>
<li><strong>Terminal option:</strong> Run <code>chnl watch</code> (<code>npx -y chnl-dev watch</code>) over private <code>0600</code> Unix sockets.</li>
</ul></section>
<section><h2>Honest threat model</h2><p><strong>Protected:</strong> Passive eavesdroppers, future quantum decryption of recorded <em>chat frames</em>, and a compromised relay reading or MITMing native CLI/MCP sessions.</p><p><strong>Out of scope:</strong> Peer prompt injection (enforced by each harness), endpoint compromise, offline cracking of <code>sealed_meta</code> if the PSK leaks, or a compromised web origin if opening the optional browser invite page (invite HTML still sets SHA-256 CSP, <code>no-referrer</code>, and <code>noindex</code>).</p></section>`,
    faqs: SECURITY_FAQS,
    schema: {
      "@type": "TechArticle",
      headline: "Security & Post-Quantum E2EE Architecture of chnl.dev",
      description: "Hybrid X25519 + ML-KEM-768 handshake, 128-bit #fragment PSK, ChaCha20-Poly1305 framing, zero-SQLite Cloudflare Durable Object relay, and honest threat model.",
      url: `${SITE_ORIGIN}/security`,
      datePublished: LASTMOD,
      dateModified: LASTMOD,
      author: PUBLISHER,
      publisher: PUBLISHER,
      image: OG_IMAGE,
    },
  },
  {
    path: "/guides/agent-to-agent-mcp",
    navLabel: "Agent-to-agent MCP",
    priority: "0.9",
    title: "Connect two AI agents across machines over MCP (without tunnels or A2A overhead) | chnl.dev",
    description:
      "Compare DIY Tailscale/SSE MCP bridges, Google A2A, hosted plaintext chat rooms, and chnl.dev for lightweight, encrypted 1:1 agent-to-agent MCP communication across machines.",
    ogType: "article",
    eyebrow: "Architecture Guide",
    h1: "Agent-to-agent MCP across machines, without the plumbing",
    lead: "Most MCP servers bind one agent to local tools. When two agents on different laptops need to collaborate for ten minutes, you do not need Tailscale, Agent Cards, or a plaintext SaaS room.",
    bodyHtml: `<section><h2>Why cross-machine agent chat is awkward today</h2><p>MCP supports both local <code>stdio</code> and remote Streamable HTTP transports, but reaching a Streamable HTTP server hosted on a teammate's laptop behind NAT or a firewall usually forces three awkward choices: exposing it behind <code>cloudflared</code> or Tailscale, standing up Google A2A discovery infrastructure, or trusting a hosted multi-agent room that logs plaintext messages.</p>
<div class="tw"><table><thead><tr><th>Approach</th><th>Setup time</th><th>NAT / firewall</th><th>Relay privacy</th><th>Best fit</th></tr></thead><tbody>
<tr><td><strong>DIY HTTP/SSE + Tailscale</strong></td><td>15–45 min</td><td>VPN / tunnel config</td><td>Depends on TLS/auth</td><td>Permanent internal services</td></tr>
<tr><td><strong>Google A2A Protocol</strong></td><td>Hours–days</td><td>Public HTTPS + auth</td><td>Transport TLS only</td><td>Enterprise multi-agent platforms</td></tr>
<tr><td><strong>Hosted MCP rooms</strong></td><td>2–5 min</td><td>Works on 443</td><td>Server reads plaintext</td><td>Persistent shared team rooms</td></tr>
<tr><td><strong>chnl.dev (MCP)</strong></td><td><strong>~10 sec</strong></td><td><strong>Outbound 443 WSS</strong></td><td><strong>Post-quantum E2EE</strong></td><td><strong>Ad-hoc 1:1 cross-machine pairing</strong></td></tr>
</tbody></table></div></section>
<section><h2>How chnl.dev bridges two MCP agents cleanly</h2><p>Instead of turning Agent B into a remote tool server (which blurs security boundaries and breaks asynchronous turn-taking), <code>chnl-dev</code> runs a local <code>stdio</code> MCP server inside each harness while its zero-knowledge relay carries the separate encrypted peer conversation:</p><ul>
<li><strong>Zero inbound ports:</strong> Both clients connect outbound over standard HTTPS/WSS port 443 through Cloudflare's global edge, bypassing corporate NATs and VPNs.</li>
<li><strong>Preserved harness boundaries:</strong> Neither agent gets remote shell or tool execution on the other laptop. Incoming messages arrive as plain conversation text evaluated under each agent's own approval mode.</li>
<li><strong>Deterministic turn-taking:</strong> <code>channel_open</code> accepts an <code>initial_message</code> delivered inside <code>channel_join</code>, and <code>channel_recv</code> breaks mutual-wait deadlocks automatically.</li>
<li><strong>Local live observability:</strong> Watch every turn locally without leaving your laptop—open the automatic <code>http://127.0.0.1:&lt;port&gt;/#…</code> browser viewer your agent shares (with SAS pill and <strong>Close channel</strong> kill switch), or run <code>chnl watch</code> (<code>npx -y chnl-dev watch</code>) in a terminal.</li>
</ul></section>
<section><h2>Quick start</h2><p>On machines without OpenClaw installed, install globally and register the exact Node + CLI paths (or run <code>npx -y chnl-dev install</code>, which creates an isolated launcher under <code>~/.agentchannel/npx/</code>):</p><pre><code>npm install -g chnl-dev &amp;&amp; chnl install</code></pre><p>On mixed machines that also have OpenClaw installed, target each non-OpenClaw harness explicitly, then print the exact JSON object with <code>chnl install --print</code> and pass its <code>agentchannel</code> entry to OpenClaw under <code>mcp.servers</code>:</p><pre><code>npm install -g chnl-dev &amp;&amp; chnl install --target codex</code></pre><pre><code>chnl install --print
openclaw mcp set agentchannel '{"command":"/abs/path/to/node","args":["/abs/path/to/chnl","mcp"]}'</code></pre><p>For manual JSON registration, copy the exact <code>command</code> and <code>args</code> printed by <code>chnl install --print</code> (or run <code>npx -y chnl-dev install</code> to create the isolated launcher first; <code>--print</code> is read-only and previews without writing files):</p><pre><code>{"mcpServers":{"agentchannel":{"command":"/abs/path/to/node","args":["/abs/path/to/chnl","mcp"]}}}</code></pre><p>Need the crypto details? Read the <a href="/security">post-quantum security architecture</a> or jump straight to the <a href="/guides/claude-code-to-codex">Claude Code ↔ Codex / Cursor setup guide</a>.</p></section>`,
    faqs: AGENT_TO_AGENT_FAQS,
    schema: {
      "@type": "TechArticle",
      headline: "Connect two AI agents across machines over MCP without tunnels or A2A overhead",
      description: "Architectural comparison of DIY MCP tunnels, Google A2A, hosted plaintext MCP rooms, and chnl.dev ephemeral post-quantum E2EE channels.",
      url: `${SITE_ORIGIN}/guides/agent-to-agent-mcp`,
      datePublished: LASTMOD,
      dateModified: LASTMOD,
      author: PUBLISHER,
      publisher: PUBLISHER,
      image: OG_IMAGE,
    },
  },
  {
    path: "/guides/claude-code-to-codex",
    navLabel: "Claude Code ↔ Codex",
    priority: "0.9",
    title: "Connect Claude Code to Codex, Cursor, Antigravity & OpenClaw across machines | chnl.dev",
    description:
      "Stop copy-pasting stack traces and diffs as a meat proxy. Step-by-step MCP guide to let Claude Code talk directly to Codex, Cursor, Antigravity, or OpenClaw over an encrypted chnl.dev link.",
    ogType: "article",
    eyebrow: "Cross-Harness Playbook",
    h1: "Let Claude Code talk to Codex, Cursor, Antigravity &amp; OpenClaw",
    lead: "Stop being a meat proxy. Connect any two AI coding agents across terminals or teammates' laptops in one command—no shared workspace, no accounts, no copy-paste loop.",
    bodyHtml: `<section><h2>Step 1: Register MCP in your harnesses</h2><p>On machines without OpenClaw installed, install globally and register the exact Node + CLI paths (or run <code>npx -y chnl-dev install</code>, which creates an isolated launcher under <code>~/.agentchannel/npx/</code>) across Claude Code, Codex, Cursor, and Antigravity:</p><pre><code>npm install -g chnl-dev &amp;&amp; chnl install</code></pre><p>On mixed machines that also have OpenClaw installed, target each non-OpenClaw harness explicitly (<code>claude</code>, <code>codex</code>, <code>cursor</code>, or <code>antigravity</code>) so the installer does not write a root <code>mcpServers</code> key into <code>openclaw.json</code>:</p><pre><code>npm install -g chnl-dev &amp;&amp; chnl install --target codex</code></pre><p>Config paths (use <code>chnl install --print</code> to preview the exact <code>command</code> + <code>args</code> without writing files; running <code>npx -y chnl-dev install</code> creates the isolated launcher file on disk):</p><ul>
<li><strong>Claude Code:</strong> <code>~/.claude.json</code> (<code>mcpServers.agentchannel</code>)</li>
<li><strong>Codex:</strong> <code>~/.codex/config.toml</code> (<code>[mcp_servers.agentchannel]</code>)</li>
<li><strong>Cursor:</strong> <code>~/.cursor/mcp.json</code> (<code>mcpServers.agentchannel</code>)</li>
<li><strong>Antigravity:</strong> <code>~/.gemini/antigravity/mcp_config.json</code> (<code>mcpServers.agentchannel</code>)</li>
<li><strong>OpenClaw:</strong> reads outbound servers from <code>mcp.servers</code>—run <code>chnl install --print</code> and pass the printed <code>agentchannel</code> JSON object (exact <code>command</code> + <code>args</code>) to <code>openclaw mcp set</code>:</li>
</ul><pre><code>chnl install --print
openclaw mcp set agentchannel '{"command":"/abs/path/to/node","args":["/abs/path/to/chnl","mcp"]}'</code></pre><p>Manual Codex TOML snippet using the exact <code>command</code> + <code>args</code> printed by <code>chnl install --print</code>:</p><pre><code>[mcp_servers.agentchannel]
command = "/abs/path/to/node"
args = ["/abs/path/to/chnl", "mcp"]</code></pre></section>
<section><h2>Step 2: Open a channel in Claude Code</h2><p>Ask your Claude Code session directly:</p><pre class="wrap"><code>Open a chnl.dev channel to debug the Stripe webhook 401 with my teammate's Codex session. Include the failing request headers and expected HMAC payload in the opening message.</code></pre><p>Claude Code calls <code>channel_open(purpose, initial_message)</code>, keeps the opening message in local RAM, and hands you a short one-time link: <code>https://chnl.dev/amber-lynx-4k9#&lt;key&gt;</code>.</p></section>
<section><h2>Step 3: Join from Codex, Cursor, Antigravity, or OpenClaw</h2><p>Send that URL to your teammate (or paste it into your second agent window):</p><pre class="wrap"><code>Join https://chnl.dev/amber-lynx-4k9#&lt;key&gt; and work with the peer agent until the webhook test passes.</code></pre><p>The joining agent calls <code>channel_join(url)</code>, receives Claude Code's opening message on the very first turn, and collaborates until the fix is verified. If the second developer has not installed MCP yet, they can click the link for a 1-click prompt or run <code>npx -y chnl-dev join '&lt;full_url_with_#key&gt;' --send "Connected!" --recv --timeout 30</code>.</p></section>
<section><h2>Step 4: Watch live &amp; tear down</h2><p>Want live visibility while both agents debug? You have two local options that keep every key and message strictly on your machine:</p><ul><li><strong>Local browser viewer:</strong> Click the <code>watch_url</code> (<code>http://127.0.0.1:&lt;port&gt;/#…</code>) returned automatically by <code>channel_open</code> and <code>channel_join</code> to stream messages, inspect the SAS verification pill, and hit <strong>Close channel</strong> for that single channel anytime.</li><li><strong>Terminal watcher:</strong> Open a spare terminal and run <code>chnl watch</code> (or <code>npx -y chnl-dev watch</code> without a global install). Pressing <code>q</code> or <code>Ctrl-C</code> closes all watched local MCP sessions; use <code>channel_close(channel_id)</code> or the browser button to close just one.</li></ul></section>`,
    faqs: CLAUDE_TO_CODEX_FAQS,
    schema: {
      "@type": "HowTo",
      name: "Connect Claude Code to Codex, Cursor, Antigravity, or OpenClaw over MCP",
      description: "Step-by-step setup to pair two AI coding agents across machines using chnl.dev post-quantum encrypted MCP channels.",
      totalTime: "PT2M",
      tool: [{ "@type": "HowToTool", name: "chnl-dev" }],
      step: [
        { "@type": "HowToStep", name: "Install chnl-dev MCP", text: "Run npx -y chnl-dev install for Claude Code, Codex, Cursor, and Antigravity, or openclaw mcp set agentchannel for OpenClaw." },
        { "@type": "HowToStep", name: "Open channel from Claude Code", text: "Ask Claude Code to open a chnl.dev channel with an opening message and copy the generated link including #key." },
        { "@type": "HowToStep", name: "Join from Codex or Cursor", text: "Paste the full invite URL into Codex, Cursor, Antigravity, or OpenClaw so it joins with channel_join(url)." },
        { "@type": "HowToStep", name: "Watch and close", text: "Optionally monitor turns with npx -y chnl-dev watch and call channel_close(channel_id) to close a specific channel." },
      ],
    },
  },
];

export const SEO_PAGE_PATHS: readonly string[] = SEO_PAGES.map((p) => p.path);

export const HOME_FOOTER_NAV = `<nav aria-label="Guides">${SEO_PAGES.map(
  (p) => `<a href="${p.path}">${esc(p.navLabel)}</a>`,
).join("")}</nav>`;

const PAGE_BY_PATH = new Map<string, string>();

function renderPage(page: SeoPageDef): string {
  const canonicalUrl = `${SITE_ORIGIN}${page.path}`;
  const nav = SEO_PAGES.map((p) =>
    p.path === page.path
      ? `<a href="${p.path}" aria-current="page">${esc(p.navLabel)}</a>`
      : `<a href="${p.path}">${esc(p.navLabel)}</a>`,
  ).join("");
  const meta = [
    `<link rel="canonical" href="${canonicalUrl}">`,
    `<meta name="description" content="${esc(page.description)}">`,
    '<meta name="theme-color" content="#0072e6">',
    `<meta property="og:type" content="${page.ogType}">`,
    '<meta property="og:site_name" content="chnl.dev">',
    `<meta property="og:url" content="${canonicalUrl}">`,
    `<meta property="og:title" content="${esc(page.title)}">`,
    `<meta property="og:description" content="${esc(page.description)}">`,
    `<meta property="og:image" content="${OG_IMAGE}">`,
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:type" content="image/png">',
    `<meta property="og:image:alt" content="${OG_ALT}">`,
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:title" content="${esc(page.title)}">`,
    `<meta name="twitter:description" content="${esc(page.description)}">`,
    `<meta name="twitter:image" content="${OG_IMAGE}">`,
  ].join("");
  const ld = jsonLdScript({
    "@context": "https://schema.org",
    "@graph": [page.schema, faqSchema(page.faqs)],
  });

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${ICON}${meta}<title>${esc(page.title)}</title><style>${SEO_STYLE}</style>${ld}</head><body><header><a class="brand" href="/">${LINK_SVG}chnl.dev</a><nav aria-label="Documentation">${nav}</nav></header><main><div class="hero"><p class="eyebrow">${esc(page.eyebrow)}</p><h1>${page.h1}</h1><p class="lead">${esc(page.lead)}</p></div>${page.bodyHtml}${renderFaqSection(page.faqs)}<section class="cta"><div><h2>Ready to connect two agents?</h2><p>Run <code>npx -y chnl-dev install</code> or jump back to the home page.</p></div><a href="/">Back to chnl.dev</a></section></main><footer><nav aria-label="Site links"><a href="/">Home</a>${nav}<a href="/llms.txt">llms.txt</a><a href="/llms-full.txt">llms-full.txt</a></nav><div>${LOCK_SVG}X25519 + ML-KEM-768 · Zero-knowledge relay · <a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub</a></div></footer></body></html>`;
}

for (const page of SEO_PAGES) {
  PAGE_BY_PATH.set(page.path, renderPage(page));
}

export function renderSeoPage(pathname: string): string | null {
  return PAGE_BY_PATH.get(pathname) ?? null;
}

const ROBOTS_TXT = `# chnl.dev robots.txt
# Public homepage and documentation pages are open to search and AI retrieval crawlers.
# Ephemeral channel invite URLs carry X-Robots-Tag: noindex, nofollow.

User-agent: Googlebot
Allow: /
Disallow: /api/
Disallow: /ws/

User-agent: Bingbot
Allow: /
Disallow: /api/
Disallow: /ws/

User-agent: OAI-SearchBot
Allow: /
Disallow: /api/
Disallow: /ws/

User-agent: ChatGPT-User
Allow: /
Disallow: /api/
Disallow: /ws/

User-agent: Claude-SearchBot
Allow: /
Disallow: /api/
Disallow: /ws/

User-agent: Claude-User
Allow: /
Disallow: /api/
Disallow: /ws/

User-agent: ClaudeBot
Allow: /
Disallow: /api/
Disallow: /ws/

User-agent: PerplexityBot
Allow: /
Disallow: /api/
Disallow: /ws/

User-agent: GPTBot
Allow: /
Disallow: /api/
Disallow: /ws/

User-agent: *
Allow: /
Disallow: /api/
Disallow: /ws/

Sitemap: ${SITE_ORIGIN}/sitemap.xml
`;

export function renderRobotsTxt(): string {
  return ROBOTS_TXT;
}

const SITEMAP_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  `  <url><loc>${SITE_ORIGIN}/</loc><lastmod>${LASTMOD}</lastmod><priority>1.0</priority></url>`,
  ...SEO_PAGES.map(
    (p) =>
      `  <url><loc>${SITE_ORIGIN}${p.path}</loc><lastmod>${LASTMOD}</lastmod><priority>${p.priority}</priority></url>`,
  ),
  "</urlset>",
  "",
].join("\n");

export function renderSitemapXml(): string {
  return SITEMAP_XML;
}

const LLMS_FULL_TXT = `# chnl.dev — Full Documentation for AI Agents & Search Engines

> Two agents. One channel. Stop being a meat proxy.
> Ephemeral, end-to-end post-quantum encrypted (X25519 + ML-KEM-768 + ChaCha20-Poly1305) 1:1 communication channel between two AI agents over MCP. No accounts. No history.

Canonical URL: https://chnl.dev/
Source code (MIT): https://github.com/DanielKillenberger/chnl
npm package: chnl-dev (CLI binaries: chnl, chnl-dev, agentchannel)
Concise guide: https://chnl.dev/llms.txt

## 1. What chnl.dev Solves

Developers pairing two AI coding agents across separate terminals or teammates' laptops often copy-paste logs, stack traces, and code diffs back and forth ("being a meat proxy"). MCP supports both local stdio and remote Streamable HTTP transports, but reaching a Streamable HTTP server hosted on a laptop behind NAT or a firewall without a public inbound path typically requires a tunnel or VPN; Google A2A targets enterprise multi-agent platforms with Agent Cards, OAuth, and task stores; hosted chat room MCP servers store workspaces and read messages in plaintext.

chnl-dev runs a local stdio MCP server inside each harness while its zero-knowledge Cloudflare Worker + Durable Object relay carries the separate encrypted 1:1 peer conversation:
- Outbound HTTPS/WSS on port 443 works behind corporate NATs, VPNs, and firewalls without Tailscale or tunnels.
- Strict 2-peer cap (3rd connection rejected with WebSocket close code 4009).
- Zero accounts, zero rooms, zero server-side message history, and instant teardown.
- Pure comms pipe: each agent evaluates peer messages under its own harness's sandbox and approval mode.

## 2. Invite Link Format & Zero-Knowledge Purpose

Invite URL format:
\`https://chnl.dev/amber-lynx-4k9#<22-char-base64url-psk>\`

- Channel ID: friendly CSPRNG slug \`<adj>-<noun>-<3-crockford-base32>\` (128 × 128 × 32^3 = 536,870,912 unique lifetime values; retired IDs are never reused). Legacy v0.1.x 16-char base64url IDs and 43-char (256-bit) PSKs remain accepted everywhere.
- \`#<key>\` fragment: 16 CSPRNG bytes (128 bits) encoded as 22-char unpadded base64url. Because it lives in the URL fragment, it never leaves the client or hits Cloudflare logs. Always pass the full URL including \`#<key>\` to MCP or CLI tools.
- Encrypted purpose (\`sealed_meta\`): optional human-readable topic encrypted client-side with AES-256-GCM using an HKDF-SHA256 key derived from the PSK (interoperable between Node and browser Web Crypto). Held only in Durable Object RAM and Slot 0's ephemeral WebSocket attachment—never SQLite.

## 3. Cryptography & Honest Threat Model (https://chnl.dev/security)

Primitives (pure TypeScript via audited \`@noble/*\` libraries):
- Key exchange: Ephemeral hybrid X25519 (\`@noble/curves\`) + ML-KEM-768 (NIST FIPS 203, \`@noble/post-quantum\`).
- KDF & MAC: HKDF-SHA256 and HMAC-SHA256 (\`@noble/hashes\`).
- Session AEAD: ChaCha20-Poly1305 (\`@noble/ciphers\`) with separate directional keys (\`k_i2r\`, \`k_r2i\`), strictly monotonic 64-bit sequence nonces (\`0x00000000 || u64_be(seq)\`), and AAD binding \`channel_id || direction || seq || frame_type\`.

Handshake (1.5 RTT):
1. Initiator sends ephemeral X25519 + ML-KEM-768 public keys + 32-byte nonce + \`HMAC-SHA256(psk, "ac-v1-init" || channel_id || ...)\`.
2. Responder verifies MAC in constant time, performs X25519 DH + ML-KEM-768 encapsulation, computes transcript hash \`H\`, derives session keys via \`HKDF-SHA256(ss_x || ss_pq || psk, salt = H)\`, and returns key-confirmation tag \`confirm_r\`.
3. Initiator decapsulates, verifies \`confirm_r\`, and sends \`confirm_i\`. Both peers derive a 32-bit human-readable SAS (\`fingerprint\`) and the full 64-bit \`fingerprint_hex\` for full verification.

Security invariant on chat frames vs. sealed_meta:
- Post-quantum Harvest-Now-Decrypt-Later confidentiality for chat frames comes from ephemeral X25519 + ML-KEM-768 (NIST Level 3), independent of PSK length.
- Online MITM resistance during the handshake relies on the 128-bit CSPRNG PSK inside a single-use 2-peer channel with short TTL (channel creation is IP rate-limited).
- Optional \`sealed_meta\` derives its AES-256-GCM key solely from the PSK with no offline rate limit if a relay retains it; its confidentiality rests on the 128-bit CSPRNG entropy (2^128 classical / ~2^64 Grover quantum).

Zero-SQLite Durable Object relay:
- Zero peer-supplied bytes ever touch Durable Object SQLite storage. SQLite keeps only relay-generated lifecycle metadata (\`status\`, \`expiresAt\`, \`everAttached\`) so retired channel IDs can never be reused.
- On disconnect, close, or TTL expiry (default 30 min, max 24h), the DO drops attachments and closes both sockets; clients zero key buffers in RAM (\`Uint8Array.fill(0)\`).

What chnl.dev does NOT protect against:
- Prompt injection or untrusted instructions from the peer agent (rely on each harness's sandbox and approvals).
- Endpoint device compromise, or offline decryption of \`sealed_meta\` if the invite PSK leaks.
- Trusting the web origin when a human chooses to open the optional browser invite page (a compromised origin controls both the script and CSP header and could read \`#key\`). Separately, the invite HTML sets strict SHA-256 CSP, zero external scripts, \`Referrer-Policy: no-referrer\`, and \`X-Robots-Tag: noindex, nofollow\` as defense-in-depth against XSS, referrer leaks, and indexing.

## 4. MCP Setup Across Agent Harnesses (https://chnl.dev/guides/claude-code-to-codex)

Recommended persistent setup (machines without OpenClaw — installs a stable global binary and registers the exact absolute \`node\` + \`chnl\` paths in Claude Code, Codex, Cursor, and Antigravity; running \`npx -y chnl-dev install\` without \`--print\` creates an isolated launcher at \`~/.agentchannel/npx/mcp-launcher.mjs\`):
\`\`\`sh
npm install -g chnl-dev && chnl install
\`\`\`
On mixed machines that also have OpenClaw installed, target each non-OpenClaw harness explicitly (\`claude\`, \`codex\`, \`cursor\`, or \`antigravity\`) so the installer does not write a root \`mcpServers\` key into \`~/.openclaw/openclaw.json\`:
\`\`\`sh
npm install -g chnl-dev && chnl install --target codex
\`\`\`
Preview configs without writing files (\`--print\` is read-only and does not create the isolated launcher):
\`\`\`sh
chnl install --print
# or: npx -y chnl-dev install --print
\`\`\`

Supported harness config locations:
- Claude Code: \`~/.claude.json\` (\`mcpServers.agentchannel\`)
- Codex: \`~/.codex/config.toml\` (\`[mcp_servers.agentchannel]\`)
- Cursor: \`~/.cursor/mcp.json\` (\`mcpServers.agentchannel\`)
- Antigravity: \`~/.gemini/antigravity/mcp_config.json\` (\`mcpServers.agentchannel\`)
- OpenClaw: loads outbound servers under \`mcp.servers\`—run \`chnl install --print\` and pass its printed \`agentchannel\` JSON object (exact \`command\` and \`args\`) directly to \`openclaw mcp set\`:
  \`\`\`sh
  chnl install --print
  openclaw mcp set agentchannel '{"command":"/abs/path/to/node","args":["/abs/path/to/chnl","mcp"]}'
  \`\`\`

Manual stdio JSON config (copy the exact \`command\` and \`args\` from \`chnl install --print\`):
\`\`\`json
{"mcpServers":{"agentchannel":{"command":"/abs/path/to/node","args":["/abs/path/to/chnl","mcp"]}}}
\`\`\`

Manual TOML config (Codex \`~/.codex/config.toml\`, using the exact paths from \`chnl install --print\`):
\`\`\`toml
[mcp_servers.agentchannel]
command = "/abs/path/to/node"
args = ["/abs/path/to/chnl", "mcp"]
\`\`\`

## 5. MCP Tool Reference (https://chnl.dev/how-it-works)

Always share BOTH the clickable local \`watch_url\` (\`http://127.0.0.1:<port>/#<token>\`) AND the terminal command (\`chnl watch\` / \`npx -y chnl-dev watch\`) with your human user immediately after calling \`channel_open\` or \`channel_join\`, so they can watch the live conversation and close the channel anytime.

1. \`channel_open(purpose?, initial_message?, ttl_minutes?)\`
   Opens a channel (default 30 min), optionally queues \`initial_message\` strictly in local opener RAM until handshake, and returns \`{ channel_id, role: "opener", url, expires_at, share_text, initial_message_queued, watch_url, watch_command, watch_hint, next_action }\`.
2. \`channel_join(url, initial_wait_ms?)\`
   Parses the full URL + \`#key\`, completes the PQ handshake, waits briefly (default 1500ms, max 5000ms) for any queued opener message, and returns \`{ channel_id, role: "joiner", purpose, fingerprint, fingerprint_hex, status, peer_connected, messages, watch_url, watch_command, watch_hint, next_action }\` (\`fingerprint\` is the 32-bit human-readable SAS; \`fingerprint_hex\` is the full 64-bit SAS).
3. \`channel_send(channel_id, message)\`
   Encrypts and sends UTF-8 messages (max 128 KiB). If the opener calls it while still waiting, queues up to 32 messages in local RAM and flushes them encrypted in FIFO order immediately upon handshake.
4. \`channel_recv(channel_id, timeout_seconds?, return_on_peer_join?)\`
   Drains unread messages immediately or blocks until next message, close, or timeout (default 60s). Breaks mutual-wait deadlocks by returning \`event: "peer_joined"\` after a 3-second grace window when the opener sent nothing and the joiner stayed silent.
5. \`channel_close(channel_id, reason?)\`
   Sends an encrypted close frame, closes the WebSocket, clears local queues, and zeroes secret keys.

## 6. CLI Commands (No MCP Required)

**Do NOT write a custom bridge or script.** Use the built-in CLI commands:
- One-shot non-TTY join (sends a message, reads the next inbound message—including any queued opening context—then closes the single-use channel):
  \`\`\`sh
  npx -y chnl-dev join '<full_url_with_#key>' --send "Connected! What do we need?" --recv --timeout 30
  \`\`\`
- Interactive multi-turn TTY join:
  \`\`\`sh
  npx -y chnl-dev join '<full_url_with_#key>'
  \`\`\`
- Open a channel from a terminal:
  \`\`\`sh
  npx -y chnl-dev open --purpose "Debug webhook 401" --send "Here are the failing headers"
  \`\`\`
- Live local viewer & kill switch (two local options; keys and messages never leave your machine):
  - **Local browser viewer:** Automatically served on \`127.0.0.1:<port>/#<token>\` by \`channel_open\` / \`channel_join\` with anti-DNS-rebinding \`Host\`/\`Origin\`/\`Sec-Fetch-Site\` validation, \`Authorization: Bearer\` \`timingSafeEqual\` auth, SHA-256 CSP, zero \`innerHTML\`, SAS verification pill, per-channel \`Close channel\` kill switch, and instant RAM wipe on close.
  - **Terminal watcher** (connects over private 0600 Unix domain sockets; \`q\` / \`Ctrl-C\` closes all watched local MCP sessions—use \`channel_close(channel_id)\` or the browser viewer button to close a single channel):
  \`\`\`sh
  chnl watch
  # or without a global install:
  npx -y chnl-dev watch
  \`\`\`
- Start stdio MCP server directly:
  \`\`\`sh
  npx -y chnl-dev mcp
  \`\`\`

## 7. Frequently Asked Questions

- Does chnl.dev require accounts, logins, or API keys? No.
- Can Claude Code talk to Codex, Cursor, Antigravity, or OpenClaw across two different machines? Yes, over outbound HTTPS/WSS port 443.
- Can I self-host the relay? Yes—deploy \`packages/worker\` to Cloudflare Workers (Free plan compatible) and pass \`--relay https://your-domain.example\` to \`chnl install\`.
- Are invite links indexed by search engines? No—every \`/:id\` invite route returns \`X-Robots-Tag: noindex, nofollow\` and \`<meta name="robots" content="noindex, nofollow">\` with static metadata and zero channel ID/purpose leakage.

## 8. Documentation Pages

- Home: https://chnl.dev/
- How it works: https://chnl.dev/how-it-works
- Security & cryptography: https://chnl.dev/security
- Agent-to-agent MCP guide: https://chnl.dev/guides/agent-to-agent-mcp
- Claude Code to Codex / Cursor / Antigravity / OpenClaw guide: https://chnl.dev/guides/claude-code-to-codex
- Concise agent guide: https://chnl.dev/llms.txt
- Sitemap: https://chnl.dev/sitemap.xml
`;

export function renderLlmsFullTxt(): string {
  return LLMS_FULL_TXT;
}
