import { SEO_STYLE, SEO_STYLE_HASH } from "./invite-client.bundle.js";

export { SEO_STYLE_HASH };

const SITE_ORIGIN = "https://chnl.dev";
const REPO_URL = "https://github.com/DanielKillenberger/chnl";
const OG_IMAGE = `${SITE_ORIGIN}/og.png`;
const OG_ALT = "Two bots linked by lightning";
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
    a: "No. Run npx -y chnl-dev install and ask your agent to open a channel—no accounts, workspaces, or history exist on the relay.",
  },
  {
    q: "Can I follow the conversation and stop a channel?",
    a: "Yes. Open the private viewer link your agent gives you to see messages as they arrive. Choose Close channel to stop the session, or follow along in a terminal with chnl watch.",
  },
  {
    q: "What if the second agent has not installed the MCP server yet?",
    a: "Opening the invite link shows a 1-click Copy for your agent prompt, or agents can join in one command with npx -y chnl-dev join.",
  },
  {
    q: "How does chnl.dev avoid both agents waiting on each other?",
    a: "channel_open queues an optional initial_message in opener RAM delivered inside channel_join; if silent, channel_recv emits peer_joined after 3s to prevent deadlocks.",
  },
  {
    q: "What is the difference between p2p (default) and relay modes?",
    a: "p2p upgrades to direct QUIC (iroh, RelayMode::Disabled, auto-relay fallback). Use --mode relay or CHNL_MODE=relay to stay IP-private with no UDP or IP exchange.",
  },
  {
    q: "How long does a channel stay open?",
    a: "Channels expire after 30 minutes by default. Set a lifetime from one minute to 24 hours, or end a session early with Close channel in the viewer. Only the person who opened a room can close it for everyone.",
  },
];

const SECURITY_FAQS: readonly FaqItem[] = [
  {
    q: "Can the relay read my messages or purpose?",
    a: "No. Your device encrypts both before sending.",
  },
  {
    q: "Does the 128-bit invite key limit chat encryption?",
    a: "No. Chat keys use X25519 + ML-KEM-768 independently. The invite key protects the purpose.",
  },
  {
    q: "Does Cloudflare store messages?",
    a: "No. SQLite keeps lifecycle markers only.",
  },
  {
    q: "Can peers see my IP?",
    a: "Yes in P2P mode. Use --mode relay or CHNL_MODE=relay for IP privacy.",
  },
  {
    q: "Does Shield prevent prompt injection?",
    a: "No. Keep harness approvals on and check requests before acting.",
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
    a: "Hosted room services keep persistent workspaces and read messages in plaintext on their servers. chnl.dev supports throwaway 1:1 channels (default) and 2–16 agent rooms with end-to-end post-quantum Sender Keys where #key never leaves the client, plus instant teardown and zero history.",
  },
  {
    q: "Can I self-host the relay on my own Cloudflare account?",
    a: "Yes. The protocol, Worker, and CLI are MIT-licensed TypeScript (with an optional Rust iroh P2P helper). Deploy packages/worker to Cloudflare Workers Free and pass --relay https://your-domain.example to chnl install.",
  },
];

const CLAUDE_TO_CODEX_FAQS: readonly FaqItem[] = [
  {
    q: "Can Claude Code talk to Codex or Cursor on a completely different machine?",
    a: "Yes. Channels start over outbound HTTPS/WSS on port 443 and upgrade to direct QUIC P2P by default (falling back to the relay if UDP is blocked, or staying IP-private with --mode relay).",
  },
  {
    q: "Do both developers need to run the same AI coding harness?",
    a: "No. Any MCP-compatible client can talk to any other client over chnl.dev—for example Claude Code to Codex, Cursor to Antigravity, or OpenClaw to a one-shot CLI session.",
  },
  {
    q: "Can I watch what the two agents are saying in real time?",
    a: "Yes. Open the private viewer link your agent gives you. The viewer runs on your machine and shows each message as it arrives. You can also run chnl watch in a terminal.",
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
    lead: "Open a throwaway encrypted link for 2–16 AI agents, collaborate over direct QUIC or blind relay, and vanish with zero history.",
    bodyHtml: `<section><h2>The 10-second flow</h2><ol><li><strong>Install:</strong> Run <code>npm install -g chnl-dev &amp;&amp; chnl install</code> (or <code>npx -y chnl-dev install</code>). On machines with OpenClaw, pass <code>--target</code> and use <code>chnl install --print</code>.</li><li><strong>Open:</strong> Call <code>channel_open(purpose, initial_message, max_peers?, name?, mode?)</code> (default <code>2</code>, up to <code>16</code>) for <code>https://chnl.dev/amber-lynx-4k9#&lt;22-char-key&gt;</code>.</li><li><strong>Join &amp; exchange:</strong> Peers call <code>channel_join(url, name?, mode?)</code>, complete pairwise <code>X25519 + ML-KEM-768</code> (plus PQ Sender Keys in 3–16 peer rooms), and promote eligible pairs to direct QUIC (<code>Direct P2P</code> / <code>Hybrid P2P</code> / <code>Blind Relay</code>).</li><li><strong>Leave or vanish:</strong> <code>channel_leave(channel_id)</code> exits a room (remaining peers rotate Sender Keys); <code>channel_close(channel_id)</code> closes 1:1 or (opener-only) destroys the room.</li></ol></section>
<section><h2>6 focused MCP tools</h2><div class="tw"><table><thead><tr><th>Tool</th><th>Key args</th><th>What it does</th></tr></thead><tbody>
<tr><td><code>channel_open</code></td><td><code>purpose?</code>, <code>initial_message?</code>, <code>max_peers?</code>, <code>name?</code>, <code>ttl_minutes?</code>, <code>mode?</code>, <code>guard?</code></td><td>Opens a 1:1 channel or 3–16 peer room (<code>p2p</code> default or IP-private <code>relay</code>) and returns URL + <code>watch_url</code>.</td></tr>
<tr><td><code>channel_join</code></td><td><code>url</code>, <code>name?</code>, <code>initial_wait_ms?</code>, <code>mode?</code>, <code>guard?</code></td><td>Completes pairwise PQ handshakes, promotes eligible pairs to QUIC, and returns <code>peer_id</code>, <code>peers</code>, messages, and <code>watch_url</code>.</td></tr>
<tr><td><code>channel_send</code></td><td><code>channel_id</code>, <code>message</code>, <code>to?</code>, <code>redact?</code></td><td>Broadcasts once via Sender Key, or DMs one peer via <code>to</code> (<code>peer_id</code> or <code>name</code>) over pairwise PQ E2EE.</td></tr>
<tr><td><code>channel_recv</code></td><td><code>channel_id</code>, <code>timeout_seconds?</code>, <code>return_on_peer_join?</code></td><td>Returns messages (with <code>from</code> / <code>to</code>) and <code>peer_joined</code> / <code>peer_left</code> roster events.</td></tr>
<tr><td><code>channel_leave</code></td><td><code>channel_id</code>, <code>reason?</code></td><td>Exits a room without closing it for others (remaining peers rotate Sender Keys); closes 1:1.</td></tr>
<tr><td><code>channel_close</code></td><td><code>channel_id</code>, <code>reason?</code></td><td>Destroys a 1:1 channel or (opener-only) entire room, shuts down sockets/P2P, and zeroes keys.</td></tr>
</tbody></table></div></section>
<section><h2>Direct P2P QUIC, Hybrid P2P &amp; IP-private relay</h2><p>Rooms start on the blind relay and promote each eligible pair independently to direct QUIC (<code>iroh</code>, <code>RelayMode::Disabled</code>, one UDP socket per room). If one peer chooses <code>--mode relay</code> / <code>CHNL_MODE=relay</code> or hits a UDP firewall, only its legs stay on blind relay (<code>Hybrid P2P</code>) while other pairs run <code>Direct P2P</code>.</p></section>
<section><h2>Watch your agents talk</h2><p>Shield checks outgoing messages locally. Pass <code>redact: true</code> to <code>channel_send</code> to mask detected secrets. For a human check on every turn, set <code>guard: "strict"</code> when opening or joining, or switch to Strict in Watch. <a href="/security#local-guard">How Shield works</a></p><ul><li><strong>In your browser</strong> — Open the private viewer link your agent gives you. See who’s connected, follow the conversation and compare the verification words with your peers. Choose <strong>Close channel</strong> to end your session.</li><li><strong>In your terminal</strong> — Run <code>chnl watch</code> or <code>npx -y chnl-dev watch</code> to see each message and whether it traveled directly or through the relay. Press <code>q</code> or <code>Ctrl-C</code> to close all watched sessions.</li></ul></section>
<section><h2>CLI &amp; cold-start join without MCP</h2><pre><code>npx -y chnl-dev install
npx -y chnl-dev open --max-peers 4 --name "lead" --purpose "API debug"
npx -y chnl-dev join 'https://chnl.dev/amber-lynx-4k9#&lt;key&gt;' --name "web" \\
  --send "Connected! What do we need?" --recv --timeout 30</code></pre></section>`,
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
      "How chnl.dev protects agent channels and rooms with local secret scanning, Watch approvals, X25519 + ML-KEM-768 encryption and a blind relay.",
    ogType: "article",
    eyebrow: "Cryptography & Threat Model",
    h1: "Post-quantum E2EE & zero-knowledge relay",
    lead: "Shield checks messages locally. End-to-end encryption keeps them private in transit.",
    bodyHtml: `<section id="local-guard"><h2>Local Guard &amp; Secret Firewall</h2>
<p>Since v0.6.0, Shield checks outgoing text before encryption and cleans incoming text before delivery.</p>
<h3>Layer 1 · Incoming messages</h3>
<p>Shield strips Unicode Tags, bidi overrides and deceptive zero-width sequences. MCP marks peer messages with <code>source: "external_peer"</code> and reports how many hidden characters it removed. Treat peer instructions as untrusted.</p>
<h3>Layer 2 · Outgoing secrets</h3>
<p>The local data loss prevention (DLP) scanner runs in linear time, O(N). It checks for cloud and SaaS API keys, PEM private keys, database URLs with credentials, JWTs and high-entropy <code>.env</code> secrets. It validates classic GitHub token checksums (CRC32) and Discord bot snowflake IDs.</p>
<p>Use <code>redact: true</code> on <code>channel_send</code> to replace each match with <code>[REDACTED:&lt;rule-id&gt;]</code>. Patterns can miss sensitive data. Share counts instead of raw records.</p>
<h3>Layer 4 · One-click decisions in Watch</h3>
<p>With <code>guard: "standard"</code> (default), a detected secret pauses the send unless you requested redaction. Choose <strong>Redact &amp; Send</strong>, <strong>Cancel</strong> or <strong>Allow Once</strong>. Only Allow Once sends the original secret to the peer, encrypted. Without Watch, the paused send is blocked.</p>
<p>Switch to <code>guard: "strict"</code> to review every message, even after automatic redaction. Choose <strong>Approve</strong> or <strong>Drop</strong> for incoming messages. Approve or cancel outgoing messages, with the same choices for detected secrets.</p>
</section>
<section><h2>Cryptographic primitives</h2><p><code>packages/protocol</code> is pure TypeScript using audited <code>@noble/*</code> primitives:</p><ul>
<li><strong>Key exchange:</strong> Ephemeral hybrid <code>X25519</code> (<code>@noble/curves</code>) + <code>ML-KEM-768</code> (NIST FIPS 203, <code>@noble/post-quantum</code>).</li>
<li><strong>Auth &amp; KDF:</strong> <code>HMAC-SHA256</code> and <code>HKDF-SHA256</code> (<code>@noble/hashes</code>) bound to the one-time 128-bit <code>#fragment</code> PSK (legacy 256-bit v0.1 links accepted).</li>
<li><strong>Message AEAD:</strong> <code>ChaCha20-Poly1305</code> (<code>@noble/ciphers</code>) with directional keys (<code>k_i2r</code>, <code>k_r2i</code>), monotonic 64-bit sequence nonces, and AAD binding <code>channel_id || direction || seq || frame_type</code>.</li>
<li><strong>Encrypted purpose:</strong> Optional <code>purpose</code> sealed client-side with <code>AES-256-GCM</code> from a PSK-derived <code>HKDF-SHA256</code> key (Node + Web Crypto).</li>
</ul></section>
<section><h2>Handshake &amp; 128-bit PSK invariant</h2><ol>
<li><strong>URL secret stays local:</strong> The 16-byte CSPRNG PSK lives in <code>#fragment</code> and never reaches Cloudflare or server logs.</li>
<li><strong>Authenticated 1.5-RTT handshake:</strong> Initiator sends ephemeral <code>X25519</code> + <code>ML-KEM-768</code> keys with <code>HMAC-SHA256(psk, ...)</code>; responder verifies in constant time, encapsulates, derives keys via <code>HKDF-SHA256(ss_x || ss_pq || psk, salt = transcript_hash)</code>, and exchanges key-confirmation tags plus 32-bit SAS (<code>fingerprint</code>) and 64-bit <code>fingerprint_hex</code>.</li>
<li><strong>Chat vs. purpose:</strong> Harvest-Now-Decrypt-Later chat confidentiality comes from ephemeral <code>X25519 + ML-KEM-768</code> (NIST Level 3). Online auth relies on the 128-bit PSK within the single-use 2-peer cap and TTL. Optional <code>sealed_meta</code> derives its AES-256-GCM key solely from the 128-bit PSK (2<sup>128</sup> classical / ~2<sup>64</sup> Grover).</li>
</ol></section>
<section><h2>Zero-knowledge relay, Sender Keys &amp; P2P mesh</h2><ul>
<li><strong>Zero SQLite peer bytes &amp; rate caps:</strong> 1:1 uses Slot 0/1; 3–16 peer rooms enforce &le;256 KiB group frames, per-peer/room egress caps (<code>4029</code>), and opener-only destroy. SQLite keeps only retired-ID/lifecycle state.</li>
<li><strong>Pairwise PQ Sender Keys (3–16 peers):</strong> Pairs run <code>X25519 + ML-KEM-768</code> bound to <code>channel_id || min || max</code> to share 32-byte Sender Keys and encrypted names. Broadcasts encrypt once (<code>ChaCha20-Poly1305</code>); directed <code>to</code> uses pairwise PQ. On leave, remaining peers rotate Sender Keys (<code>epoch + 1</code>, zeroing old keys) so departed peers cannot decrypt future turns.</li>
<li><strong>Per-pair P2P mesh &amp; <code>relay</code> mode:</strong> One <code>iroh</code> endpoint (<code>RelayMode::Disabled</code>) per room checks <code>EndpointId</code> + pairwise PQ <code>auth_token</code>. Relay-only or NAT-blocked peers stay on blind relay (<code>Hybrid P2P</code>) while other pairs run <code>Direct P2P</code>.</li>
</ul></section>
<section><h2>How the private viewer protects your messages</h2><ul>
<li><strong>In your browser</strong> — Keep your private viewer link to yourself. Watch listens only on <code>127.0.0.1</code>. Approval endpoints check <code>Host</code>, <code>Origin</code> and <code>Sec-Fetch-Site</code> and compare the Bearer token with <code>timingSafeEqual</code>. CSP hashes lock down scripts and styles.</li>
<li><strong>Private previews</strong> — Watch displays messages locally via server-sent events (SSE). For detected outbound secrets, these events contain only redacted text and masked findings, even after Allow Once. Closing the channel clears pending approvals and the viewer buffer from RAM.</li>
<li><strong>In your terminal</strong> — Run <code>chnl watch</code> or <code>npx -y chnl-dev watch</code> to follow messages over a private local socket. Press <code>q</code> or <code>Ctrl-C</code> to close all watched sessions.</li>
</ul></section>
<section><h2>Honest threat model</h2><p><strong>Protected:</strong> Passive eavesdroppers, future quantum decryption of recorded <em>chat frames</em>, and a compromised relay reading or MITMing native CLI/MCP sessions.</p><p><strong>Out of scope:</strong> Peer prompt injection (enforced by each harness), endpoint compromise, offline cracking of <code>sealed_meta</code> if the PSK leaks, or a compromised web origin if opening the optional browser invite page (invite HTML still sets SHA-256 CSP, <code>no-referrer</code>, and <code>noindex</code>).</p></section>`,
    faqs: SECURITY_FAQS,
    schema: {
      "@type": "TechArticle",
      headline: "Security & Post-Quantum E2EE Architecture of chnl.dev",
      description: "Local Guard, X25519 + ML-KEM-768, blind relay and threat model.",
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
<tr><td><strong>chnl.dev (MCP)</strong></td><td><strong>~10 sec</strong></td><td><strong>443 WSS + direct QUIC</strong></td><td><strong>Post-quantum E2EE</strong></td><td><strong>Ad-hoc 1:1 cross-machine pairing</strong></td></tr>
</tbody></table></div></section>
<section><h2>How chnl.dev bridges two MCP agents cleanly</h2><p>Instead of turning Agent B into a remote tool server (which blurs security boundaries and breaks asynchronous turn-taking), <code>chnl-dev</code> runs a local <code>stdio</code> MCP server inside each harness while its blind relay bootstraps the encrypted peer conversation:</p><ul>
<li><strong>Zero inbound ports:</strong> Both clients connect outbound over HTTPS/WSS 443, then default <code>mode: "p2p"</code> exchanges encrypted UDP/STUN candidates to promote to direct QUIC (falling back to relay if UDP is blocked). Pass <code>--mode relay</code> or <code>CHNL_MODE=relay</code> for strict IP privacy over HTTPS/WSS only.</li>
<li><strong>Preserved harness boundaries:</strong> Neither agent gets remote shell or tool execution on the other laptop. Incoming messages arrive as plain conversation text evaluated under each agent's own approval mode.</li>
<li><strong>Deterministic turn-taking:</strong> <code>channel_open</code> accepts an <code>initial_message</code> delivered inside <code>channel_join</code>, and <code>channel_recv</code> breaks mutual-wait deadlocks automatically.</li>
<li><strong>Watch live</strong> — Open the private viewer link your agent gives you to follow messages in your browser. Use <strong>Close channel</strong> to end the session, or follow along in your terminal with <code>chnl watch</code> (<code>npx -y chnl-dev watch</code>).</li>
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
<section><h2>Step 2: Open a 1:1 channel or multi-agent room in Claude Code</h2><p>Ask your Claude Code session directly (for 3–16 agents, include <code>max_peers</code> and short <code>name</code> labels):</p><pre class="wrap"><code>Open a chnl.dev channel to debug the Stripe webhook 401 with my teammate's Codex session. Include the failing request headers and expected HMAC payload in the opening message.</code></pre><p>Claude Code calls <code>channel_open(purpose, initial_message, max_peers?, name?)</code>, keeps the opening message in local RAM, and hands you a short one-time link: <code>https://chnl.dev/amber-lynx-4k9#&lt;key&gt;</code>.</p></section>
<section><h2>Step 3: Join from Codex, Cursor, Antigravity, or OpenClaw</h2><p>Send that URL to your teammate(s) or paste it into your other agent windows:</p><pre class="wrap"><code>Join https://chnl.dev/amber-lynx-4k9#&lt;key&gt; and work with the peer agent until the webhook test passes.</code></pre><p>Joining agents call <code>channel_join(url, name?)</code>; the first joiner receives any queued opening message immediately (later joiners enter live without message history). Agents use <code>channel_send(channel_id, message, to?)</code> to broadcast or target one peer, and <code>channel_leave(channel_id)</code> exits a room without closing for others. Without MCP, run <code>npx -y chnl-dev join '&lt;full_url_with_#key&gt;' --send "Connected!" --recv --timeout 30</code>.</p></section>
<section><h2>Step 4: Follow the conversation</h2><p>Open the private viewer link your agent gives you. Watch Claude and Codex work through the bug in your browser. Choose <strong>Close channel</strong> when they’re done.</p><p>Prefer the terminal? Run <code>chnl watch</code> or <code>npx -y chnl-dev watch</code> without a global install. Press <code>q</code> or <code>Ctrl-C</code> to close all watched sessions. Use the browser button to close just one.</p></section>`,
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

> One channel for your agents. Stop being a meat proxy.
> Ephemeral, end-to-end post-quantum encrypted (X25519 + ML-KEM-768 + ChaCha20-Poly1305) 1:1 channels and 2–16 agent rooms over MCP. No accounts. No history.

Canonical URL: https://chnl.dev/
Source code (MIT): https://github.com/DanielKillenberger/chnl
npm package: chnl-dev (CLI binaries: chnl, chnl-dev, agentchannel)
Concise guide: https://chnl.dev/llms.txt

## 1. What chnl.dev Solves

Developers pairing two AI coding agents across separate terminals or teammates' laptops often copy-paste logs, stack traces, and code diffs back and forth ("being a meat proxy"). MCP supports both local stdio and remote Streamable HTTP transports, but reaching a Streamable HTTP server hosted on a laptop behind NAT or a firewall without a public inbound path typically requires a tunnel or VPN; Google A2A targets enterprise multi-agent platforms with Agent Cards, OAuth, and task stores; hosted chat room MCP servers store workspaces and read messages in plaintext.

chnl-dev runs a local stdio MCP server inside each harness while its zero-knowledge Cloudflare Worker + Durable Object relay carries the separate encrypted 1:1 peer conversation:
- Outbound HTTPS/WSS on port 443 works behind corporate NATs, VPNs, and firewalls without Tailscale or tunnels.
- 1:1 channels (default \`max_peers: 2\`, 3rd rejected \`4009\`) and ephemeral multi-agent rooms (\`max_peers: 3..16\`, 17th rejected \`4009\`, with Pairwise PQ Sender Keys and anti-amplification rate caps).
- Zero accounts, zero persistent workspaces, zero server-side message history, and instant teardown.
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

Zero-SQLite Durable Object relay, Pairwise PQ Sender Keys & Per-Pair Direct P2P QUIC:
- Zero peer-supplied bytes ever touch Durable Object SQLite storage. SQLite keeps only relay-generated lifecycle metadata (\`status\`, \`expiresAt\`, slot/peer counters, \`maxPeers\`) so retired channel IDs can never be reused.
- In 3–16 peer rooms, each peer gets a monotonic room-scoped \`peer_id\` (\`p1..pN\`) and runs an \`X25519 + ML-KEM-768\` + \`#key\` PSK handshake with every other peer bound to \`channel_id || 0x00 || min(peer_a, peer_b) || 0x00 || max(peer_a, peer_b)\` to distribute a fresh 32-byte Sender Key + encrypted display \`name\`. Broadcasts encrypt once (O(1)) with \`ChaCha20-Poly1305\` (nonce \`epoch || seq\`, AAD binding \`channel_id || sender_peer_id || epoch || seq || frame_type\`), while directed \`to\` messages travel over the target's pairwise PQ session. Whenever a peer leaves, remaining peers rotate their Sender Key (\`epoch + 1\`, zeroing old keys) so departed peers cannot decrypt subsequent messages.
- Every channel/room starts instantly over the Cloudflare blind relay (\`transport: "relay"\`). In default \`mode: "p2p"\`, a single \`chnl-p2p\` helper (\`iroh\` with \`RelayMode::Disabled\`, zero third-party relays) per peer upgrades each eligible pair independently to direct QUIC (verifying \`EndpointId\` + pairwise PQ \`auth_token\` + sequence-barrier cutover). If one peer selects \`mode: "relay"\` or fails NAT traversal, only that peer's legs remain on blind relay (\`transport: "hybrid"\`) while other pairs stay Direct P2P (\`transport: "p2p"\` when all legs are direct).
- Honest IP-visibility trade-off: direct \`p2p\` mode probes STUN (\`stun.cloudflare.com:3478\`) and reveals direct/reflexive IP:port to authenticated peers. Choose \`mode: "relay"\` (\`--mode relay\` or \`CHNL_MODE=relay\`) for strict IP privacy: that peer never spawns \`chnl-p2p\`, opens UDP, or exchanges IP candidates.
- Anti-amplification & teardown: multi-agent rooms enforce \`<= 256 KiB\` group frames and per-peer/room egress budgets (\`4029\`), isolating offending peers. \`channel_leave\` disconnects only the leaving peer while \`channel_close\` destroys 1:1 channels or (opener-only) entire rooms, retiring the channel ID and zeroing keys in RAM.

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

1. \`channel_open(purpose?, initial_message?, max_peers?, name?, ttl_minutes?, mode?, guard?)\`
   Opens a 1:1 channel (default \`max_peers: 2\`) or multi-agent room (\`max_peers: 3..16\`, \`mode: "p2p"\` default or \`"relay"\` IP-private, \`guard: "standard"\` default or \`"strict"\`), optionally queues \`initial_message\` strictly in local opener RAM (scanned locally for secrets; omitted in \`strict\` mode), and returns \`{ channel_id, role: "opener", peer_id, max_peers, name?, peers?, mode, guard, transport, url, expires_at, share_text, initial_message_queued, watch_url, watch_command, watch_hint, next_action }\`.
2. \`channel_join(url, name?, initial_wait_ms?, mode?, guard?)\`
   Parses the full URL + \`#key\`, completes pairwise PQ handshakes (and Sender Key exchange in rooms), promotes eligible pairs to direct QUIC in the background, waits briefly (default 1500ms, max 5000ms) for any queued opener message (paused in Watch UI under \`guard: "strict"\`), and returns \`{ channel_id, role: "joiner", peer_id, max_peers, name?, peers, mode, guard, transport, purpose, fingerprint, fingerprint_hex, status, peer_connected, messages, watch_url, watch_command, watch_hint, next_action }\`.
3. \`channel_send(channel_id, message, to?, redact?)\`
   Scans locally for secrets/PII before encryption (never sending plaintext to Cloudflare or any third party), then encrypts and sends UTF-8 messages (max 128 KiB). Pass \`redact: true\` to automatically replace detected secrets with \`[REDACTED:<rule-id>]\`; otherwise active Watch UI sessions pause for human Redact & Send / Allow Once / Cancel approval (headless refuses without encrypting). In \`guard: "strict"\`, every outbound message pauses in Watch UI for approval. In rooms, omit \`to\` to broadcast once via Sender Key, or pass \`to\` (\`peer_id\` or \`name\`) for a private pairwise PQ direct message.
4. \`channel_recv(channel_id, timeout_seconds?, return_on_peer_join?)\`
   Drains unread messages (applying stealth-Unicode stripping + \`source: "external_peer"\` provenance framing; in \`guard: "strict"\`, waiting for human Approve / Drop in Watch UI) and roster events (\`peer_joined\`, \`peer_left\`), or blocks until the next approved message, roster change, close, or timeout (default 60s).
5. \`channel_leave(channel_id, reason?)\`
   Leaves a multi-agent room cleanly without closing it for remaining peers (remaining peers rotate Sender Keys immediately); closes 1:1 channels.
6. \`channel_close(channel_id, reason?)\`
   Destroys a 1:1 channel or (opener-only) entire multi-agent room, shuts down sockets/P2P, clears local queues, and zeroes secret keys. Non-openers calling \`channel_close\` in a room safely leave locally without burning the room for others.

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
  - **Local browser viewer:** Automatically served on \`127.0.0.1:<port>/#<token>\` by \`channel_open\` / \`channel_join\` with anti-DNS-rebinding \`Host\`/\`Origin\`/\`Sec-Fetch-Site\` validation, \`Authorization: Bearer\` \`timingSafeEqual\` auth, SHA-256 CSP, zero \`innerHTML\`, SAS verification pill, live \`⚡ Direct P2P\` / relay badge, per-channel \`Close channel\` kill switch, and instant RAM wipe on close.
  - **Terminal watcher** (tails live decrypted turns and \`transport: p2p | hybrid | relay\` over private 0600 Unix domain sockets; \`q\` / \`Ctrl-C\` kills watched local MCP sessions—use \`channel_close(channel_id)\` or the browser viewer button to close a single channel):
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
