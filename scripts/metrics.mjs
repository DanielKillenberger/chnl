#!/usr/bin/env node
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const DATASET = "chnl_telemetry";
const NPM_PACKAGE = "chnl-dev";
const GH_REPO = "DanielKillenberger/chnl";
const DEFAULT_DAYS = 7;
const MIN_DAYS = 1;
const MAX_DAYS = 90;

export function parseArgs(argv) {
  let days = DEFAULT_DAYS;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--days") {
      const next = argv[++i];
      days = parseDaysValue(next);
    } else if (arg.startsWith("--days=")) {
      days = parseDaysValue(arg.slice("--days=".length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { days, json, help };
}

function parseDaysValue(raw) {
  if (!raw || !/^\d+$/.test(raw)) {
    throw new Error(`--days must be an integer between ${MIN_DAYS} and ${MAX_DAYS}`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_DAYS || parsed > MAX_DAYS) {
    throw new Error(`--days must be an integer between ${MIN_DAYS} and ${MAX_DAYS}`);
  }
  return parsed;
}

function toNumber(value) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function summarizeErrorText(raw) {
  const lines = String(raw ?? "")
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/\b[a-f0-9]{32}\b/gi, "[redacted]")
    .split(/\r?\n/)
    .map((line) => line.replace(/^[│┌└◆\s]+/, "").trim())
    .filter((line) => line.length > 0 && line !== "Error");
  return lines.slice(0, 2).join(" ") || "unknown error";
}

function isMissingDatasetError(text) {
  return /unknown table|does(?:n't| not) exist|table .* not found|no such table/i.test(text);
}

function isAccountSelectionError(text) {
  return /CLOUDFLARE_ACCOUNT_ID|more than one account/i.test(text);
}

export function runSubprocess(command, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxBuffer = options.maxBuffer ?? 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env ?? process.env,
      windowsHide: true,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let totalBytes = 0;
    let settled = false;

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err.stdout = Buffer.concat(stdoutChunks).toString("utf8");
      err.stderr = Buffer.concat(stderrChunks).toString("utf8");
      reject(err);
    };

    let killTimer = null;
    const clearKillTimer = () => {
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const terminateChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill error if process already exited.
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (child.exitCode === null && child.signalCode === null && killTimer === null) {
        // Keep killTimer referenced until child exits or SIGKILL runs so Node cannot exit
        // early and leave an orphaned SIGTERM-ignoring subprocess behind.
        killTimer = setTimeout(() => {
          killTimer = null;
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already exited.
          }
        }, 200);
      }
      child.unref();
    };

    child.once("exit", clearKillTimer);

    const timer = setTimeout(() => {
      terminateChild();
      const err = new Error(`${command} timed out after ${timeoutMs}ms`);
      err.code = "ETIMEDOUT";
      finishError(err);
    }, timeoutMs);

    const onChunk = (target) => (chunk) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBuffer) {
        terminateChild();
        const err = new Error(`${command} output exceeded ${maxBuffer} byte limit`);
        err.code = "EMAXBUFFER";
        finishError(err);
        return;
      }
      target.push(chunk);
    };

    child.stdout.on("data", onChunk(stdoutChunks));
    child.stderr.on("data", onChunk(stderrChunks));

    child.on("error", (err) => {
      finishError(err);
    });

    child.on("close", (code, signal) => {
      clearKillTimer();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code !== 0) {
        const err = new Error(
          signal ? `${command} terminated by ${signal}` : `${command} exited with code ${code}`,
        );
        err.exitCode = code;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function runCfSql(sql) {
  let stdout = "";
  let stderr = "";
  try {
    const res = await runSubprocess(
      "cf",
      ["-q", "analytics-engine", "sql", "query", "--body", sql],
      { timeoutMs: 15_000, maxBuffer: 4 * 1024 * 1024 },
    );
    stdout = res.stdout ?? "";
    stderr = res.stderr ?? "";
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return { ok: false, status: "unavailable", reason: "cf CLI not found in PATH" };
    }
    const combined = `${err?.stdout ?? ""}\n${err?.stderr ?? ""}\n${err?.message ?? ""}`;
    if (isMissingDatasetError(combined)) {
      return { ok: false, status: "empty", reason: `Dataset ${DATASET} has no data yet` };
    }
    if (isAccountSelectionError(combined)) {
      return {
        ok: false,
        status: "unavailable",
        reason: "Multiple Cloudflare accounts available; set CLOUDFLARE_ACCOUNT_ID to query chnl_telemetry",
      };
    }
    return { ok: false, status: "unavailable", reason: summarizeErrorText(combined) };
  }

  const combined = `${stdout}\n${stderr}`;
  if (isMissingDatasetError(combined)) {
    return { ok: false, status: "empty", reason: `Dataset ${DATASET} has no data yet` };
  }
  if (isAccountSelectionError(combined)) {
    return {
      ok: false,
      status: "unavailable",
      reason: "Multiple Cloudflare accounts available; set CLOUDFLARE_ACCOUNT_ID to query chnl_telemetry",
    };
  }

  const trimmed = stdout.trim();
  if (!trimmed) {
    return { ok: true, rows: [] };
  }

  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed?.data)) {
      return { ok: true, rows: parsed.data };
    }
    if (Array.isArray(parsed)) {
      return { ok: true, rows: parsed };
    }
    if (parsed?.errors && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      const msg = parsed.errors.map((e) => e.message ?? String(e)).join("; ");
      if (isMissingDatasetError(msg)) {
        return { ok: false, status: "empty", reason: `Dataset ${DATASET} has no data yet` };
      }
      return { ok: false, status: "unavailable", reason: msg };
    }
    return { ok: true, rows: [] };
  } catch {
    return {
      ok: false,
      status: "unavailable",
      reason: summarizeErrorText(combined),
    };
  }
}

export function buildTelemetryQueries(days) {
  const validDays = parseDaysValue(String(days));
  return {
    events: `SELECT blob1 AS event, blob2 AS route, blob3 AS client_kind, blob7 AS detail, SUM(_sample_interval) AS total FROM ${DATASET} WHERE timestamp >= NOW() - INTERVAL '${validDays}' DAY GROUP BY event, route, client_kind, detail FORMAT JSON`,
    referrers: `SELECT blob4 AS referer_host, SUM(_sample_interval) AS total FROM ${DATASET} WHERE timestamp >= NOW() - INTERVAL '${validDays}' DAY AND blob1 = 'page_view' AND blob4 != '' GROUP BY referer_host ORDER BY total DESC LIMIT 10 FORMAT JSON`,
    geo: `SELECT blob5 AS country, blob1 AS event, blob3 AS client_kind, SUM(_sample_interval) AS total FROM ${DATASET} WHERE timestamp >= NOW() - INTERVAL '${validDays}' DAY GROUP BY country, event, client_kind FORMAT JSON`,
  };
}

export function aggregateTelemetry(eventRows, referrerRows, geoRows) {
  const pageViewsByClientKind = {
    browser_nav: 0,
    agent_text: 0,
    verified_bot: 0,
    cli_node: 0,
    bot_or_script: 0,
  };
  const browserNavByRoute = new Map();
  const agentTextByRoute = new Map();
  const inviteViews = { total: 0, browser_nav: 0, agent_text: 0 };
  const secretViews = { total: 0, browser_nav: 0, agent_text: 0 };
  const channelCreates = { total: 0, "1to1": 0, room: 0, legacy_secret: 0 };
  const wsAttach = {
    total: 0,
    "1to1_peer1": 0,
    "1to1_peer2": 0,
    room_peer1: 0,
    room_peer2: 0,
    room_peer3plus: 0,
  };

  let totalEvents = 0;

  for (const row of eventRows) {
    const count = Math.round(toNumber(row.total));
    if (count <= 0) continue;
    totalEvents += count;

    const event = String(row.event ?? "");
    const route = String(row.route ?? "");
    const clientKind = String(row.client_kind ?? "");
    const detail = String(row.detail ?? "");

    if (event === "page_view") {
      if (clientKind in pageViewsByClientKind) {
        pageViewsByClientKind[clientKind] += count;
      } else {
        pageViewsByClientKind.bot_or_script += count;
      }
      if (clientKind === "browser_nav") {
        browserNavByRoute.set(route, (browserNavByRoute.get(route) ?? 0) + count);
      } else if (clientKind === "agent_text") {
        agentTextByRoute.set(route, (agentTextByRoute.get(route) ?? 0) + count);
      }
    } else if (event === "invite_view") {
      inviteViews.total += count;
      if (clientKind === "browser_nav") inviteViews.browser_nav += count;
      if (clientKind === "agent_text") inviteViews.agent_text += count;
    } else if (event === "secret_view") {
      secretViews.total += count;
      if (clientKind === "browser_nav") secretViews.browser_nav += count;
      if (clientKind === "agent_text") secretViews.agent_text += count;
    } else if (event === "channel_create") {
      channelCreates.total += count;
      if (detail === "1to1" || detail === "room" || detail === "legacy_secret") {
        channelCreates[detail] += count;
      }
    } else if (event === "ws_attach") {
      wsAttach.total += count;
      if (detail in wsAttach && detail !== "total") {
        wsAttach[detail] += count;
      }
    }
  }

  const topReferrers =
    referrerRows === null
      ? null
      : referrerRows
          .map((r) => ({
            host: String(r.referer_host ?? ""),
            count: Math.round(toNumber(r.total)),
          }))
          .filter((r) => r.host.length > 0 && r.count > 0)
          .sort((a, b) => b.count - a.count)
          .slice(0, 10);

  let geo = null;
  if (geoRows !== null) {
    let geoCh = 0;
    let geoExternal = 0;
    let geoUnknown = 0;
    const countryTotals = new Map();

    for (const row of geoRows) {
      const count = Math.round(toNumber(row.total));
      if (count <= 0) continue;
      const country = String(row.country ?? "XX").toUpperCase();
      countryTotals.set(country, (countryTotals.get(country) ?? 0) + count);
      if (country === "CH") {
        geoCh += count;
      } else if (country === "XX" || country === "") {
        geoUnknown += count;
      } else {
        geoExternal += count;
      }
    }

    const topCountries = [...countryTotals.entries()]
      .map(([country, count]) => ({ country, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    geo = {
      ch: geoCh,
      external: geoExternal,
      unknown: geoUnknown,
      top_countries: topCountries,
    };
  }

  // Anonymous events have no channel ID, so channels spanning the window edge can make
  // peer2 exceed peer1; report this as a windowed attach ratio rather than cohort completion.
  const windowedPeer2ToPeer1Ratio =
    wsAttach["1to1_peer1"] > 0
      ? Number((wsAttach["1to1_peer2"] / wsAttach["1to1_peer1"]).toFixed(3))
      : null;

  return {
    total_events: totalEvents,
    page_views: {
      total: Object.values(pageViewsByClientKind).reduce((a, b) => a + b, 0),
      by_client_kind: pageViewsByClientKind,
      browser_nav_by_route: Object.fromEntries(
        [...browserNavByRoute.entries()].sort((a, b) => b[1] - a[1]),
      ),
      agent_text_by_route: Object.fromEntries(
        [...agentTextByRoute.entries()].sort((a, b) => b[1] - a[1]),
      ),
    },
    top_referrers: topReferrers,
    geo,
    funnel: {
      channel_creates: channelCreates,
      invite_views: inviteViews,
      secret_views: secretViews,
      ws_attach: wsAttach,
      windowed_peer2_to_peer1_ratio: windowedPeer2ToPeer1Ratio,
    },
  };
}

export async function fetchTelemetry(days, sqlRunner = runCfSql) {
  const queries = buildTelemetryQueries(days);
  const first = await sqlRunner(queries.events);
  if (!first.ok) {
    return {
      status: first.status,
      note: first.reason,
      data: first.status === "empty" ? aggregateTelemetry([], [], []) : null,
    };
  }

  const [refRes, geoRes] = await Promise.all([
    sqlRunner(queries.referrers),
    sqlRunner(queries.geo),
  ]);

  const sectionErrors = {};
  if (!refRes.ok) {
    sectionErrors.referrers = refRes.reason ?? "referrers query failed";
  }
  if (!geoRes.ok) {
    sectionErrors.geo = geoRes.reason ?? "geo query failed";
  }

  const data = aggregateTelemetry(
    first.rows,
    refRes.ok ? refRes.rows : null,
    geoRes.ok ? geoRes.rows : null,
  );

  const hasSectionErrors = Object.keys(sectionErrors).length > 0;

  if (data.total_events === 0 && !hasSectionErrors) {
    return {
      status: "empty",
      note: `No events recorded in ${DATASET} over the last ${days} day(s).`,
      data,
    };
  }

  if (hasSectionErrors) {
    return {
      status: "partial",
      note: `Partial query failure (${Object.keys(sectionErrors).join(", ")} unavailable).`,
      section_errors: sectionErrors,
      data,
    };
  }

  return { status: "ok", data };
}

function isoDateDaysAgo(daysAgo) {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  return d.toISOString().slice(0, 10);
}

async function fetchNpmPoint(period) {
  const url = `https://api.npmjs.org/downloads/point/${period}/${encodeURIComponent(NPM_PACKAGE)}`;
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const body = await res.json();
  return toNumber(body?.downloads);
}

async function fetchNpmStats(days) {
  try {
    const tasks = [
      fetchNpmPoint("last-day"),
      fetchNpmPoint("last-week"),
      fetchNpmPoint("last-month"),
    ];
    const needCustomWindow = days !== 1 && days !== 7 && days !== 30;
    if (needCustomWindow) {
      const range = `${isoDateDaysAgo(days)}:${isoDateDaysAgo(1)}`;
      tasks.push(fetchNpmPoint(range));
    }
    const results = await Promise.all(tasks);
    return {
      status: "ok",
      package: NPM_PACKAGE,
      last_day: results[0],
      last_7d: results[1],
      last_30d: results[2],
      window_days: days,
      window_downloads:
        days === 1 ? results[0] : days === 7 ? results[1] : days === 30 ? results[2] : results[3],
    };
  } catch (err) {
    return {
      status: "unavailable",
      package: NPM_PACKAGE,
      note: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runGhApi(endpoint) {
  const res = await runSubprocess("gh", ["api", endpoint], {
    timeoutMs: 10_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return JSON.parse(res.stdout);
}

async function fetchGitHubStats() {
  try {
    const repo = await runGhApi(`repos/${GH_REPO}`);
    const [views, clones] = await Promise.all([
      runGhApi(`repos/${GH_REPO}/traffic/views`).catch(() => null),
      runGhApi(`repos/${GH_REPO}/traffic/clones`).catch(() => null),
    ]);
    return {
      status: "ok",
      repo: GH_REPO,
      stars: toNumber(repo?.stargazers_count),
      forks: toNumber(repo?.forks_count),
      watchers: toNumber(repo?.subscribers_count),
      open_issues: toNumber(repo?.open_issues_count),
      traffic_14d:
        views || clones
          ? {
              views: views ? toNumber(views.count) : null,
              unique_views: views ? toNumber(views.uniques) : null,
              clones: clones ? toNumber(clones.count) : null,
              unique_clones: clones ? toNumber(clones.uniques) : null,
            }
          : null,
    };
  } catch (err) {
    const note =
      err && typeof err === "object" && "code" in err && err.code === "ENOENT"
        ? "gh CLI not found in PATH"
        : summarizeErrorText(`${err?.stderr ?? ""}\n${err?.message ?? ""}`);
    return {
      status: "unavailable",
      repo: GH_REPO,
      note,
    };
  }
}

export function formatTextReport(report) {
  const lines = [];
  lines.push(`chnl.dev metrics — last ${report.window_days} day(s) (${report.generated_at})`);
  lines.push("");

  lines.push(`Edge Telemetry (${DATASET})`);
  if (report.telemetry.status !== "ok" && report.telemetry.status !== "partial") {
    lines.push(`  [${report.telemetry.status}] ${report.telemetry.note}`);
  } else {
    if (report.telemetry.status === "partial") {
      lines.push(`  [partial] ${report.telemetry.note}`);
    }
    const t = report.telemetry.data;
    const pv = t.page_views;
    lines.push(
      `  Page views: ${pv.total} total (browser_nav: ${pv.by_client_kind.browser_nav}, agent_text: ${pv.by_client_kind.agent_text}, verified_bot: ${pv.by_client_kind.verified_bot}, cli_node: ${pv.by_client_kind.cli_node}, bot_or_script: ${pv.by_client_kind.bot_or_script})`,
    );

    const navRoutes = Object.entries(pv.browser_nav_by_route).slice(0, 8);
    if (navRoutes.length > 0) {
      lines.push(
        `  Browser nav routes: ${navRoutes.map(([r, c]) => `${r} (${c})`).join(", ")}`,
      );
    }

    if (t.top_referrers === null) {
      lines.push(
        `  Top external referrers: [unavailable] ${report.telemetry.section_errors?.referrers ?? "query failed"}`,
      );
    } else if (t.top_referrers.length > 0) {
      lines.push(
        `  Top external referrers: ${t.top_referrers.slice(0, 8).map((r) => `${r.host} (${r.count})`).join(", ")}`,
      );
    } else {
      lines.push("  Top external referrers: none");
    }

    if (t.geo === null) {
      lines.push(
        `  Geo split: [unavailable] ${report.telemetry.section_errors?.geo ?? "query failed"}`,
      );
    } else {
      const geoTotal = t.geo.ch + t.geo.external + t.geo.unknown;
      const chPct = geoTotal > 0 ? ((t.geo.ch / geoTotal) * 100).toFixed(1) : "0.0";
      const extPct = geoTotal > 0 ? ((t.geo.external / geoTotal) * 100).toFixed(1) : "0.0";
      const topGeo = t.geo.top_countries
        .slice(0, 6)
        .map((c) => `${c.country}:${c.count}`)
        .join(", ");
      lines.push(
        `  Geo split: CH ${t.geo.ch} (${chPct}%) vs external ${t.geo.external} (${extPct}%)${t.geo.unknown > 0 ? `, unknown ${t.geo.unknown}` : ""}${topGeo ? ` — top: ${topGeo}` : ""}`,
      );
    }

    const f = t.funnel;
    lines.push(
      `  Channel creates: ${f.channel_creates.total} (1to1: ${f.channel_creates["1to1"]}, room: ${f.channel_creates.room}, legacy_secret: ${f.channel_creates.legacy_secret})`,
    );
    lines.push(
      `  Link views: invite_view ${f.invite_views.total} (browser: ${f.invite_views.browser_nav}, agent_text: ${f.invite_views.agent_text}) | secret_view ${f.secret_views.total} (browser: ${f.secret_views.browser_nav}, agent_text: ${f.secret_views.agent_text})`,
    );
    const ratioLabel =
      f.windowed_peer2_to_peer1_ratio !== null
        ? ` (windowed peer2/peer1 ratio: ${f.windowed_peer2_to_peer1_ratio.toFixed(2)}x)`
        : "";
    lines.push(
      `  WS attaches: 1:1 peer1=${f.ws_attach["1to1_peer1"]}, peer2=${f.ws_attach["1to1_peer2"]}${ratioLabel} | rooms peer1=${f.ws_attach.room_peer1}, peer2=${f.ws_attach.room_peer2}, peer3+=${f.ws_attach.room_peer3plus}`,
    );
  }

  lines.push("");
  lines.push(`npm (${NPM_PACKAGE})`);
  if (report.npm.status !== "ok") {
    lines.push(`  [unavailable] ${report.npm.note}`);
  } else {
    const extra =
      report.npm.window_days !== 1 && report.npm.window_days !== 7 && report.npm.window_days !== 30
        ? ` | last ${report.npm.window_days}d: ${report.npm.window_downloads}`
        : "";
    lines.push(
      `  Downloads: 1d=${report.npm.last_day} | 7d=${report.npm.last_7d} | 30d=${report.npm.last_30d}${extra}`,
    );
  }

  lines.push("");
  lines.push(`GitHub (${GH_REPO})`);
  if (report.github.status !== "ok") {
    lines.push(`  [unavailable] ${report.github.note}`);
  } else {
    const g = report.github;
    lines.push(
      `  Stars: ${g.stars} | Forks: ${g.forks} | Watchers: ${g.watchers} | Open issues: ${g.open_issues}`,
    );
    if (g.traffic_14d) {
      lines.push(
        `  Traffic (14d): views=${g.traffic_14d.views ?? "n/a"} (unique ${g.traffic_14d.unique_views ?? "n/a"}) | clones=${g.traffic_14d.clones ?? "n/a"} (unique ${g.traffic_14d.unique_clones ?? "n/a"})`,
      );
    }
  }

  return lines.join("\n");
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error("Usage: pnpm metrics [--days <1-90>] [--json]");
    process.exitCode = 1;
    return;
  }

  if (opts.help) {
    console.log("Usage: pnpm metrics [--days <1-90>] [--json]");
    console.log("  --days <N>  Lookback window in days (default: 7, max: 90)");
    console.log("  --json      Emit machine-readable JSON");
    console.log("  Env:        CLOUDFLARE_ACCOUNT_ID for cf analytics-engine sql query");
    return;
  }

  const [telemetry, npm, github] = await Promise.all([
    fetchTelemetry(opts.days),
    fetchNpmStats(opts.days),
    fetchGitHubStats(),
  ]);

  const report = {
    generated_at: new Date().toISOString(),
    window_days: opts.days,
    telemetry,
    npm,
    github,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTextReport(report));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
