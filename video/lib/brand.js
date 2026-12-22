document.querySelector("defs").innerHTML = `        <radialGradient id="glow">
          <stop stop-color="#38faff" stop-opacity=".72" />
          <stop offset="1" stop-color="#0af" stop-opacity="0" />
        </radialGradient>
        <radialGradient id="errorGlow">
          <stop stop-color="#ff3156" stop-opacity=".68" />
          <stop offset="1" stop-color="#ff3156" stop-opacity="0" />
        </radialGradient>
        <radialGradient id="mintGlow">
          <stop stop-color="#2dffc0" stop-opacity=".6" />
          <stop offset="1" stop-color="#00c98f" stop-opacity="0" />
        </radialGradient>
        <radialGradient id="blueGlow">
          <stop stop-color="#2f9bff" stop-opacity=".68" />
          <stop offset="1" stop-color="#0a6cff" stop-opacity="0" />
        </radialGradient>
        <radialGradient id="vignette" r=".72">
          <stop offset=".55" stop-color="#01040a" stop-opacity="0" />
          <stop offset="1" stop-color="#01040a" stop-opacity=".72" />
        </radialGradient>
        <linearGradient id="blueToMint" gradientUnits="userSpaceOnUse" x1="92" x2="388">
          <stop offset=".3" stop-color="#2aa5ff" />
          <stop offset=".8" stop-color="#2be3ae" />
        </linearGradient>
        <linearGradient id="gloss" x2="0" y2="1">
          <stop stop-color="#fff" stop-opacity=".13" />
          <stop offset=".55" stop-color="#fff" stop-opacity="0" />
        </linearGradient>
        <linearGradient id="gleam" x2="0" y2="1">
          <stop stop-color="#fff" stop-opacity=".75" />
          <stop offset=".45" stop-color="#fff" stop-opacity=".12" />
          <stop offset="1" stop-color="#fff" stop-opacity=".04" />
        </linearGradient>
        <linearGradient id="button" x2="0" y2="1">
          <stop stop-color="#0879f1" />
          <stop offset="1" stop-color="#0064d5" />
        </linearGradient>
        <linearGradient id="g" x2="0" y2="1">
          <stop stop-color="#fff" />
          <stop offset=".55" stop-color="#ebf9ff" />
          <stop offset="1" stop-color="#98ceff" />
        </linearGradient>
        <g id="shell" class="robot">
          <rect x="-42" y="-9" width="84" height="21" rx="7" fill="var(--ear, #72caff)" />
          <rect x="-35" y="-28" width="70" height="59" rx="21" fill="url(#g)" />
          <rect x="-26" y="-17" width="52" height="34" rx="14" fill="#103668" stroke="#fff" />
          <path d="M-28-10Q-25-23-12-24H10" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" />
          <path d="M-31 15Q-26 28-13 29H13Q26 28 31 15" fill="none" stroke="var(--rim, #38b6ff)" stroke-width="3" stroke-linecap="round" />
          <path d="M-20-9Q-17-14-9-14" fill="none" stroke="#9fdcff" stroke-width="2.5" stroke-linecap="round" opacity=".7" />
        </g>
        <path id="low" pathLength="100" d="M92 64C160-6 180 134 240 64S340 15 388 64" />
        <path id="mid" pathLength="100" d="M92 64C158 122 178 6 240 64S322 44 388 64" />
        <path id="w" pathLength="100" d="M92 64C158 10 180 118 240 64S328 106 388 64" />
        <g id="lines" fill="none" stroke="var(--wire, #139eff)">
          <use href="#low" opacity=".3" />
          <path d="M92 64C154 149 200-4 240 64S322 103 388 64" opacity=".3" />
          <use href="#mid" stroke-width="2" opacity=".65" />
          <use href="#w" stroke-width="11" opacity=".16" />
          <use href="#w" stroke-width="3" />
        </g>
        <path id="s" d="M0-8Q1-1 7 0Q1 1 0 8Q-1 1-7 0Q-1-1 0-8" fill="var(--star, #0af)" />
        <path
          id="bolt"
          d="M247 39L222 68H237L232 89L258 59H242Z"
          fill="#078aff"
          stroke="#eff9ff"
          stroke-width="6"
          stroke-linejoin="round"
          paint-order="stroke"
        />
        <g
          id="BRAND_LINK"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M10 13a5 5 0 0 0 7 .5l4-4a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7-.5l-4 4a5 5 0 0 0 7 7l2-2" />
        </g>
        <g
          id="COPY_SVG"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path
            d="M9 11Q9 9 11 9H19Q21 9 21 11V19Q21 21 19 21H11Q9 21 9 19ZM15 5Q15 3 13 3H5Q3 3 3 5V13Q3 15 5 15"
          />
        </g>
        <g
          id="LOCK_SVG"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M6 10h12v10H6zM8 10V7a4 4 0 1 1 8 0v3M12 14v2" />
        </g>
        <path
          id="pointer"
          d="M0 0L12 61L25 46L39 70L52 62L38 39L59 36Z"
          stroke="white"
          stroke-linejoin="round"
          stroke-width="5"
        />
        <linearGradient id="night" x2="0" y2="1">
          <stop stop-color="#0b172a" />
          <stop offset="1" stop-color="#050b14" />
        </linearGradient>
        <linearGradient id="glass" x2=".7" y2="1">
          <stop stop-color="#225685" />
          <stop offset="1" stop-color="#08203a" />
        </linearGradient>
        <g
          id="shield"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linejoin="round"
          stroke-linecap="round"
        >
          <path d="M12 2l9 4v5q0 7-9 11Q3 18 3 11V6ZM8 12l3 3 5-6" />
        </g>
        <g
          id="paper"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linejoin="round"
          stroke-linecap="round"
        >
          <path d="M5 2h9l5 5v15H5ZM14 2v6h5M9 12h6M9 16h4" />
        </g>
`;
const ink = "#0d284a",
  blue = "#0070f3",
  sub = "#496582",
  green = "#007564",
  white = "#fff";
const clamp = (x) => Math.min(1, Math.max(0, x));
const smooth = (x) => x * x * (3 - 2 * x);
const ramp = (start, duration) => clamp((t - start) / duration);
const ease = (start, duration) => smooth(ramp(start, duration));
function spring(start, duration = 0.5) {
  const x = ramp(start, duration);
  return 1 - Math.exp(-6 * x) * (Math.cos(10 * x) + 0.6 * Math.sin(10 * x)) * (1 - x * x);
}
function group(x, y, content, scale = 1, angle = 0, alpha = 1, attrs = "") {
  if (alpha <= 0 || scale <= 0) return "";
  return `<g transform="translate(${x} ${y}) rotate(${angle}) scale(${scale})" opacity="${clamp(alpha)}" ${attrs}>${content}</g>`;
}
function label(x, y, str, size, color = ink, mono = false, weight = 700) {
  return `<text x="${x}" y="${y}" style="font-size:${size}px;fill:${color};font-weight:${weight};${mono ? "font-family:'JetBrains Mono',monospace;letter-spacing:-.04em" : `letter-spacing:${size < 60 ? -0.014 : -0.026}em`}">${str}</text>`;
}
const use = (id) => `<use href="#${id}"/>`;
const repeat = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join("");
const box = (w, h, r, fill = white, line = "#cce3f7") =>
  `<rect x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${line}" stroke-width="2"/>`;
const icon = (id, x, y, size, color) => group(x, y, `<use href="#${id}" x="-12" y="-12" color="${color}"/>`, size / 26);
const star = (x, y, s, angle = 0, color = "#0af") => group(x, y, `<use href="#s" style="--star:${color}"/>`, s, angle);
function burst(x, y, start, count = 10, reach = 140, color) {
  const a = ramp(start, 0.57),
    d = 30 + reach * (1 - (1 - a) ** 3);
  return repeat(count, (i) => {
    const b = (i * 2 * Math.PI) / count;
    return star(x + d * Math.cos(b), y + d * Math.sin(b), Math.sin(Math.PI * a) * (i % 2 ? 1.4 : 3.1), a * 95, color);
  });
}
const eyeShapes = {
  normal: "M-7 -5V3 M11 -5V3",
  awake: "M-9 -7v14 M9 -7v14",
  happy: "M-15 3Q-9 -9 -3 3 M3 3Q9 -9 15 3",
};
function bot(side, x, y, size, angle, expression = "normal", green = false) {
  const awake = expression !== "normal",
    eye = green ? (awake ? "#b8ffe6" : mint) : awake ? "#bcffff" : "#65efff",
    antenna = 3 * Math.sin(14 * t);
  const head = group(
    0,
    0,
    `
     <g stroke="${green ? "#08a37f" : "#127aee"}" stroke-width="2.5" transform="rotate(${antenna} 0 -25)"><path d="M0-25V-39"/><circle cy="-40" r="4" fill="${green ? mint : "#0af"}"/></g>
     ${use("shell")}
     <path d="${eyeShapes[expression]}" stroke="${eye}" stroke-width="${expression === "awake" ? 7 : 5}" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`,
    1,
    -7 * angle,
    1,
    `transform-origin="0 0" class="s"${green ? ` style="--ear:#63e8c4;--rim:${mint}"` : ""}`,
  );
  return group(x, y, `<g transform="scale(${-side} 1)">${head}</g>`, size);
}
function link(scale, progress = 1) {
  return group(
    0,
    0,
    group(
      -240,
      -64,
      use("lines") +
        `<use href="#w" fill="none" stroke="white" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="6 100" stroke-dashoffset="${-t * 85}"/>`,
    ) +
      group(0, 0, '<use href="#bolt" x="-240" y="-64"/>', progress) +
      star(-116, -38, 1) +
      star(-15, 14, 1) +
      '<circle cx="-82" cy="31" r="2" fill="#0af"/><circle cx="89" cy="-36" r="2" fill="#0af"/>',
    scale,
  );
}
let t;
const now = () => t;
const mint = "#54ffc7",
  cyan = "#58dbff",
  pale = "#bcdaff";

const tint = (s, c) => `<tspan fill="${c}">${s}</tspan>`;
const dot = (x, y, r, c) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${c}"/>`;
const aura = (x, y, w, h, a) =>
  `<ellipse stroke="none" cx="${x}" cy="${y}" rx="${w}" ry="${h}" fill="url(#glow)" opacity="${a}"/>`;
function dev(
  b,
  { shirt = b ? "#138791" : "#1879ee", grin = 0, failed = false, slump = 0, joy = 0, still = false } = {},
) {
  const skin = b ? "#ce825b" : "#ffcb9b",
    rim = failed ? "#ff526b" : b || grin ? mint : cyan;
  // A still developer holds one pose, eyes open, with no typing or idle bob.
  const t = still ? 0 : now();
  const blink = Math.abs(t - (b ? 2.65 : 1.53)) < 0.055 || Math.abs(t - (b ? 4.71 : 6.06)) < 0.05;
  const glasses = repeat(2, (i) =>
    group(
      i * 43 - 14,
      1,
      (b
        ? '<rect x="-20" y="-18" width="40" height="36" rx="11" fill="url(#glass)"/>'
        : '<circle r="20" fill="url(#glass)"/>') +
        `<path d="M-14 -5l6-7m-6 13 10-12" stroke="#c3faff" stroke-width="2"/>
   <g opacity="${0.5 + 0.3 * Math.sin(7 * t + i)}" stroke-width="1.5" stroke="${rim}">${repeat(4, (j) => `<path d="M-10 ${-6 + j * 4 + ((t * 12) % 4)}h${3 + (j % 2) * 3}m3 0h${6 - j}"/>`)}</g>
   <path d="${joy ? "M-9 5Q2-13 12 5" : blink ? "M1 6h10" : "M-1 -2l12-2M7 1v7"}" stroke="white" stroke-width="${joy ? 5 : 4}" fill="none"/>`,
    ),
  );
  const head = group(
    -6,
    -18 + 9 * slump - 4 * joy + 1.4 * Math.sin(3 * t + Number(b)),
    `<rect x="-48" y="-59" width="96" height="104" rx="43" fill="${skin}"/>
 ${
   b
     ? `<path fill="#1b2c45" d="M-50 0Q-68-55-37-63Q-18-80 28-74L20-68 52-74 46-62Q72-51 42-20L28-40Q-7-26-29-39Z"/>
 <path d="M-52 0C-70-103 45-107 48-32" stroke="#091226" fill="none" stroke-width="12"/>
 <path d="M-52 0C-70-103 45-107 48-32" stroke="${mint}" fill="none" stroke-width="3"/>
 <rect x="-65" y="-19" width="25" height="47" rx="11" fill="#294c73"/><path d="M-54-7V16" stroke="${mint}"/>
 <path d="M-29 24l2 3m10 1 2 3m-8 2 2 3m10 0 2 3m8-2 1 3m29-13 -2 4m-6 2-2 2" stroke="#683e37" stroke-width="2"/>`
     : `<path d="M-49 3Q-70-10-58-33L-68-30 -54-51Q-70-76-31-68L-36-82 -14-75Q4-98 15-77Q45-86 45-62Q77-55 52-31L55-20 29-39 31-29Q-3-28-23-45L-30-23 -34-30Z" fill="#773f30"/>
 <path d="M-41-56q9-7 19-3m9-6q8-5 14-2" fill="none" stroke="#b96942"/>
 <path d="M-49 0q-18-1-9 15l13 5" fill="${skin}"/>`
 }
 <path d="${joy ? "M-30-27q11-9 22-2m24-1q9-8 19-1" : slump ? "M-31-19l24-8m25 0 18 7" : "M-29-24l23 5m25 0 17-7"}M6 1h4M-35-3l-9-5"/>${glasses}
 ${
   joy
     ? '<path d="M-5 25Q11 30 26 22Q25 41 11 42Q-2 42-5 25Z" fill="#7a2331" stroke-width="3.6"/><path d="M-1 28Q11 32 22 26L21 31Q11 35 1 33Z" fill="white" stroke="none"/>'
     : slump
       ? '<path d="M3 34q9-8 18-1" fill="none" stroke-width="3.6"/>'
       : `<path d="M2 29q9 ${grin * 11 - 2} 19 ${-grin * 4}" fill="none" stroke-width="3.6"/>`
 }`,
    1,
    11 - grin * 4 + 5 * slump - 5 * joy,
  );
  const cup = group(
    -98,
    54,
    (b
      ? `<rect x="-14" y="-25" width="28" height="54" rx="6" fill="#53e6c7"/><path d="M-9-20H9M2-10l-9 13H4L-2 15" stroke-width="3" fill="none"/>`
      : `<path d="M-19 -10q-28 -2 -9 21h10" fill="none"/><path fill="white" d="M-22 -13h44v22q0 20-22 20T-22 9Z"/><path d="M-14 -6h28" stroke="#844927"/>
 ${group(0, 0, `<path d="M-9-20q5-6 1-11t2-13M5-21q5-6 1-10t2-10" stroke-width="2.4" stroke="#b5e6ff" fill="none"/>`, 1, 0, 0.6 + 0.3 * Math.cos(5 * t))}`) +
      `<circle cx="-17" cy="9" r="10" fill="${skin}"/>`,
    0.92,
    0,
  );
  return group(
    0,
    54,
    `<g transform="scale(${b ? -1 : 1} 1)" class="character">
 <path d="M-86 82Q-90-7-28-12Q29-15 52 82Z" fill="${shirt}"/>
 <path d="M-40 38l10 29m13-27 6 26" stroke="white" stroke-width="3"/>
 <path d="M-79 2q-40 28 17 47l49-32Z" fill="${shirt}"/><path d="M-82 7q-30 22 19 36" stroke="${rim}" fill="none" stroke-width="3"/>
 ${head}
 <path d="M-60 55Q-53 73-12 69" fill="none" stroke="${shirt}" stroke-width="20"/>
 ${group(-7, 64 + 3 * Math.sin(t * 17 + Number(b)), `<path d="M-15 6q-1-19 18-12L17 2q4 13-9 8H-10Z" fill="${skin}"/>`)}
 ${cup}${failed ? '<ellipse cx="70" cy="44" rx="110" ry="97" fill="url(#errorGlow)" stroke="none"/>' : aura(50, 20, 95, 85, 0.53)}
 <path d="M-31 76h55l16-54q1-6 9-6h70q8 0 6 9l-15 53q-1 6-9 6H-25Z" fill="#42648c"/>
 <path d="M36 24L23 69M46 21H116" stroke="${rim}" stroke-width="3"/>
 <path d="M77 34l-13 16h9l-3 11 16-17h-10Z" fill="white" stroke="none"/>
 <rect x="-133" y="84" width="268" height="10" rx="5" fill="${rim}"/></g>`,
    1.8,
  );
}
function pair(y, k, start, hero = false) {
  const p = ease(start, 0.27),
    q = spring(start + 0.1, 0.39);
  return group(
    480,
    y,
    group(0, 0, link(k, q), p) +
      repeat(2, (i) =>
        bot(
          2 * i - 1,
          (2 * i - 1) * 183 * k,
          hero ? 0 : 7 * Math.sin(t * 5 + i),
          k * (0.74 + 0.26 * spring(start, 0.4)),
          1,
          hero ? "normal" : "awake",
        ),
      ) +
      burst(0, 0, start + 0.11, 12, 122),
    1,
    0,
    p,
  );
}
function pointer(x, y, at) {
  const move = 1 - ease(at - 0.3, 0.28),
    tap = ramp(at, 0.24);
  return group(
    x + 147 * move,
    y + 98 * move,
    `<circle r="${62 * tap}" fill="none" stroke="white" stroke-width="5" opacity="${1 - tap}"/>` + use("pointer"),
    0.57 - 0.09 * Math.sin(tap * Math.PI),
    -6,
    ease(at - 0.31, 0.1) - ease(at + 0.15, 0.14),
  );
}
const line = (x, y, s, size, color = ink) =>
  `<text x="${x}" y="${y}" style="text-anchor:start;font-size:${size}px;fill:${color};font-weight:600;letter-spacing:-.012em">${s}</text>`;
// All coordinates are on the 960 × 540 design grid.
const focus = (content) => `<g data-focus>${content}</g>`;
const quiet = (content) => `<g class="whisper">${content}</g>`;
// The backdrop overhangs the frame so an impact shake never exposes the page behind it.
const night = ["night", "vignette"]
  .map((id) => `<rect x="-24" y="-24" width="1008" height="588" fill="url(#${id})"/>`)
  .join("");
// A tall pool of light behind whoever has the floor, plus a tighter pool on the desk.
const spotlight = (x, y, tone, level = 1) =>
  `<g fill="url(#${tone}Glow)"><ellipse cx="${x}" cy="${y - 34}" rx="350" ry="290" opacity="${0.42 * level}"/><ellipse cx="${x}" cy="${y + 124}" rx="250" ry="46" opacity="${0.55 * level}"/></g>`;
function developer(right, { dots = false, grin = 0, size = 0.54, ...mood } = {}) {
  const color = grin || right ? mint : cyan;
  return (
    aura(0, 4, 178, 148, grin ? 0.45 : 0.2) +
    group(0, 0, dev(right, { shirt: right ? "#838960" : "#1879ee", grin, ...mood }), size) +
    (dots ? repeat(3, (j) => dot(26 * (j - 1), 158, 6, color)) : "")
  );
}
const seated = (right, options) => group(right ? 674 : 286, 317, developer(right, options));
function developers(headline, size, options = {}) {
  return (
    night +
    spotlight(286, 317, options.grin ? "mint" : "blue", 0.6) +
    spotlight(674, 317, "mint", 0.6) +
    group(0, 0, seated(false, options) + seated(true, options), 1, 0, 0.76) +
    focus(label(480, 134, headline, size, options.grin ? mint : white))
  );
}
function dialogue(speaker, speech, { history = "", failed = false } = {}) {
  const right = speaker === "right";
  return (
    night +
    spotlight(right ? 674 : 286, 317, failed ? "error" : right ? "mint" : "blue") +
    group(0, 0, seated(!right) + history, 1, 0, 0.25) +
    focus(seated(right, { failed }) + speech)
  );
}
function speechBox(w, h, color, tailX = 0, tail = 1) {
  const x = w / 2,
    y = h / 2,
    r = Math.min(34, y);
  // One outline for body and tail keeps the rim light unbroken.
  const outline = `M${r - x} ${-y}H${x - r}Q${x} ${-y} ${x} ${r - y}V${y - r}Q${x} ${y} ${x - r} ${y}H${tailX + 26 * tail}Q${tailX + 8 * tail} ${y + 30 * tail} ${tailX} ${y + 39 * tail}Q${tailX - 8 * tail} ${y + 30 * tail} ${tailX - 26 * tail} ${y}H${r - x}Q${-x} ${y} ${-x} ${y - r}V${r - y}Q${-x} ${-y} ${r - x} ${-y}Z`;
  return `<g class="bubble"><path d="${outline}" fill="${color}"/><path d="${outline}" fill="url(#gloss)" stroke="url(#gleam)" stroke-width="2"/></g>`;
}
// Speech grows out of the speaker. The tail tip is the pivot, so it never leaves them.
function speak(x, y, w, h, color, content, { tailX = 0, at, scale = 1 } = {}) {
  const tip = h / 2 + 39,
    grow = at === undefined ? 1 : 0.62 + 0.38 * spring(at, 0.42);
  return group(
    x + tailX,
    y + tip,
    group(-tailX, -tip, speechBox(w, h, color, tailX) + content),
    scale * grow,
    0,
    at === undefined ? 1 : 0.4 + 0.6 * ramp(at, 0.05),
  );
}
// A decaying knock for impacts. It settles to exactly zero.
const knock = (at, reach, duration = 0.36) =>
  t < at ? 0 : reach * (1 - ramp(at, duration)) ** 2 * Math.cos((t - at) * 74);
function shockwave(x, y, at, reach, color, duration = 0.5) {
  const p = ramp(at, duration),
    r = reach * (0.3 + 0.7 * (1 - (1 - p) ** 3));
  return p > 0 && p < 1
    ? `<circle cx="${x}" cy="${y}" r="${r}" fill="none" stroke="${color}" stroke-width="${9 * (1 - p)}" opacity="${0.6 * (1 - p)}"/>`
    : "";
}
function connected(at, peers, route, linkText) {
  const y = linkText ? 285 : 257;
  return (
    focus(label(480, 119, linkText || peers, linkText ? 46 : 68, ink, !!linkText) + pair(y, 1.44, at - 0.11)) +
    quiet(
      (linkText ? label(480, 393, peers, 32) : "") + label(480, linkText ? 448 : 404, route + " · PQ E2EE", 31, sub),
    )
  );
}
function watchHeader(transport) {
  return `<g class="watch-header">${label(286, 55, "chnl.dev", 26, ink, true) + dot(448, 55, 7, green) + label(491, 55, "Live", 26, green) + label(664, 55, transport, 26)}</g>`;
}
function bubble({ name, lines, attachment, result }, right = false) {
  const color = right ? green : blue;
  const h = 116 + lines.length * 45 + (attachment || result ? 76 : 0);
  const top = -h / 2;
  return group(
    0,
    0,
    box(756, h, 32, right ? "#e2f7f2" : white, right ? "#bce6dd" : "#d8e9fb") +
      bot(right ? 1 : -1, -311, top + 52, 0.62, 0, "awake") +
      line(-267, top + 52, name, 29, color) +
      lines.map((s, i) => line(-334, top + 112 + 45 * i, s, 38)).join("") +
      (attachment
        ? group(
            -131,
            h / 2 - 52,
            box(405, 62, 22, "#e6f3ff", "none") +
              icon("paper", -166, 0, 36, blue) +
              label(20, 0, attachment, 27, ink, true),
          )
        : "") +
      (result
        ? group(
            -334 + result.length * 6.7 + 22,
            h / 2 - 52,
            box(result.length * 13.4 + 44, 62, 31, green, "none") + label(0, 0, result, 30, white),
          )
        : ""),
    1,
    0,
    1,
    'class="card"',
  );
}
function shieldSpotlight({ source, title, example, action, confirm, click, approval }, block) {
  const ok = t >= click;
  return focus(
    group(
      480,
      275,
      box(802, 304, 42, white, "#f4dbaf") +
        icon("shield", approval ? -76 : -136, -108, 37, "#aa5100") +
        label(18, -108, source, 26, "#914000") +
        label(0, -49, title, 46) +
        label(0, 15, example, 30, sub, true) +
        group(
          0,
          94,
          box(approval ? 380 : 590, 72, 30, ok ? green : approval ? blue : "#984300", "none") +
            label(0, 0, ok ? confirm : action, 32, white, !approval && !ok),
          1 - 0.045 * Math.sin(Math.PI * ramp(click, 0.16)),
        ) +
        (approval ? pointer(147, 112, click) : ""),
      0.96 + 0.04 * ease(block, 0.16),
      0,
      1,
      'class="card"',
    ),
  );
}
function watch({ route, at, first, shield, reply, last }) {
  const [question, block, answer, close] = at;
  const header = watchHeader(route);
  const firstBubble = bubble(first);
  if (t < block) {
    return (
      header +
      focus(group(443, 274, firstBubble, 0.96 + 0.04 * ease(question, 0.2), 0, 1 - 0.84 * ease(block - 0.18, 0.18)))
    );
  }
  if (t < answer) {
    return (
      `<g class="shield-backdrop">${header + group(443, 274, firstBubble)}</g><rect class="scrim" width="960" height="540"/>` +
      shieldSpotlight(shield, block)
    );
  }
  const closing = t >= close;
  const previous = closing ? bubble(reply, true) : firstBubble;
  const current = closing ? bubble(last) : bubble(reply, true);
  const p = ease(closing ? close : answer, 0.21);
  const dim = closing ? 0 : ease(close - 0.18, 0.18);
  return (
    header +
    group(
      closing ? 540 : 420,
      146,
      previous,
      0.61,
      0,
      1,
      dim ? `style="opacity:${0.22 * (1 - dim)}"` : 'class="is-dim"',
    ) +
    focus(
      group(
        closing ? 444 : 516 + 24 * dim,
        343 + 14 * (1 - p) - 197 * dim,
        current,
        0.97 + 0.03 * p - 0.39 * dim,
        0,
        1 - 0.78 * dim,
      ),
    )
  );
}
function install(at, enter = false) {
  const clicked = t >= at;
  return (
    box(744, 103, 30, white, "#d0e5fa") +
    label(-84, 0, tint("$ ", blue) + "npx -y chnl-dev install", 34, ink, true, 600) +
    group(
      275,
      0,
      box(162, 73, 22, clicked ? green : blue, "none") +
        label(0, 0, enter ? (clicked ? "Enter ✓" : "Enter") : clicked ? "Copied ✓" : "Copy", 28, white),
      1 - 0.05 * Math.sin(Math.PI * ramp(at, 0.16)),
    ) +
    pointer(331, 24, at)
  );
}
function hero(headline, whisper) {
  const action = t >= 21.65;
  const title = label(480, 148, headline, 68);
  const command = group(480, 376, install(22.2), 1, 0, action ? 1 : 0.57);
  return (
    quiet(group(480, 59, icon("BRAND_LINK", -87, 0, 41, blue) + label(20, 0, "chnl.dev", 34, ink, true))) +
    (action ? quiet(title) : focus(title)) +
    group(0, 0, pair(257, 1.02, 20.2, true), 1, 0, 0.67) +
    (action ? focus(command) : command) +
    quiet(label(480, 487, whisper, 26, sub))
  );
}
const renderMode = new URLSearchParams(location.search).has("render");
document.body.classList.toggle("render", renderMode);
function preview() {
  window.__renderAt(0);
  if (!renderMode) {
    let playing = false,
      start = 0;
    function draw() {
      const pos = Number(seek.value);
      window.__renderAt(pos);
      elapsed.value = pos.toFixed(1) + " / " + seek.max;
    }
    seek.oninput = () => {
      start = performance.now() - seek.value * 1000;
      draw();
    };
    let frame;
    function tick() {
      let pos = (performance.now() - start) / 1000;
      if (pos >= Number(seek.max)) {
        if (loop.getAttribute("aria-pressed") === "true") {
          pos %= Number(seek.max);
          start = performance.now() - pos * 1000;
        } else {
          playing = false;
          play.textContent = "Play";
        }
      }
      seek.value = pos;
      draw();
      if (playing) frame = requestAnimationFrame(tick);
    }
    play.onclick = () => {
      playing = !playing;
      play.textContent = playing ? "Pause" : "Play";
      if (!playing) return cancelAnimationFrame(frame);
      if (seek.value >= Number(seek.max)) seek.value = 0;
      seek.oninput();
      tick();
    };
    loop.onclick = () => loop.setAttribute("aria-pressed", loop.getAttribute("aria-pressed") !== "true");
  }
}
