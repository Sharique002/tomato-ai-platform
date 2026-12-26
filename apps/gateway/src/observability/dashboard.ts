export const DASHBOARD_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * Lightweight, zero-dependency, self-contained HTML dashboard for M7 observability.
 * - API key stays strictly in JavaScript page memory (password input only; never web storage,
 *   cookies, URL fragments, or query strings).
 * - All dynamic values are rendered via `document.createElement` and `textContent` only.
 */
export function renderObservabilityDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Tomato AI — Observability &amp; Spend Dashboard</title>
<style>
  :root {
    --bg: #0f1117;
    --surface: #161a23;
    --surface-2: #1e2430;
    --border: #2a3140;
    --text: #eef1f6;
    --muted: #98a2b3;
    --accent: #ef4444;
    --ok: #22c55e;
    --warn: #f59e0b;
    --info: #3b82f6;
    --radius: 10px;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 14px;
    line-height: 1.45;
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 16px 24px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }
  .brand { font-size: 18px; font-weight: 700; letter-spacing: -0.02em; }
  .brand span { color: var(--accent); }
  .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    background: var(--surface-2);
    color: var(--muted);
    border: 1px solid var(--border);
  }
  .auth-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  input, select, button {
    background: var(--surface-2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 7px 10px;
    font-size: 13px;
  }
  input[type="password"] { width: 240px; }
  button { cursor: pointer; font-weight: 600; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  main { max-width: 1320px; margin: 0 auto; padding: 20px 24px 40px; }
  .controls {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    margin-bottom: 16px;
  }
  .notice {
    padding: 10px 14px;
    border-radius: 8px;
    margin-bottom: 16px;
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--muted);
    font-size: 12px;
  }
  .notice.error { border-color: var(--accent); color: #fecaca; background: #2a1215; }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 12px;
    margin-bottom: 20px;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 14px 16px;
  }
  .kpi-label { color: var(--muted); font-size: 12px; margin-bottom: 4px; }
  .kpi-value { font-size: 22px; font-weight: 700; }
  .kpi-sub { color: var(--muted); font-size: 11px; margin-top: 2px; }
  .charts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
    gap: 14px;
    margin-bottom: 20px;
  }
  .section {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 16px;
    margin-bottom: 20px;
    overflow-x: auto;
  }
  .section h2 { margin: 0 0 12px; font-size: 15px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td {
    text-align: left;
    padding: 8px 10px;
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
  }
  th { color: var(--muted); font-weight: 600; }
  tr.clickable { cursor: pointer; }
  tr.clickable:hover { background: var(--surface-2); }
  .bar-track {
    width: 100%;
    height: 10px;
    background: var(--surface-2);
    border-radius: 999px;
    overflow: hidden;
    margin-top: 6px;
  }
  .bar-fill { height: 100%; background: var(--ok); }
  .bar-fill.warn { background: var(--warn); }
  .bar-fill.danger { background: var(--accent); }
  .budget-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: 14px;
  }
  .pill {
    display: inline-block;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
  }
  .pill.success { background: #102a1a; color: #86efac; }
  .pill.error { background: #2a1215; color: #fca5a5; }
  .pill.warn { background: #2e210a; color: #fcd34d; }
  .pill.info { background: #10223d; color: #93c5fd; }
  .hidden { display: none; }
  .detail-panel {
    margin-top: 12px;
    padding: 12px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
  }
  svg.chart { width: 100%; height: 180px; display: block; }
</style>
</head>
<body>
<header>
  <div>
    <div class="brand"><span>Tomato</span> AI Observability</div>
    <span class="badge">Zero-cost PostgreSQL tracing · Eventually consistent async</span>
  </div>
  <div class="auth-bar">
    <select id="modeSelect" aria-label="Dashboard mode">
      <option value="team">Team View</option>
      <option value="admin">Platform Admin</option>
    </select>
    <input id="apiKeyInput" type="password" autocomplete="off" spellcheck="false" placeholder="Bearer API key (kept in memory only)" aria-label="API Key" />
    <button id="connectBtn" class="primary" type="button">Connect</button>
    <button id="clearBtn" type="button">Clear Key</button>
  </div>
</header>
<main>
  <div id="statusNotice" class="notice">
    Enter a team API key (tmt_...) for team-scoped observability or the platform admin key for cross-team visibility. Keys remain strictly in page memory and are never saved to browser storage or URLs.
  </div>
  <div class="controls">
    <select id="windowSelect" aria-label="Time window">
      <option value="1">Last 24 hours</option>
      <option value="7">Last 7 days</option>
      <option value="30">Last 30 days</option>
    </select>
    <select id="providerFilter" aria-label="Provider filter">
      <option value="">All providers</option>
      <option value="groq">groq</option>
      <option value="cloudflare-workers-ai">cloudflare-workers-ai</option>
    </select>
    <input id="modelFilter" type="text" placeholder="Filter model (optional)" aria-label="Model filter" />
    <input id="statusFilter" type="text" placeholder="HTTP status (e.g. 200, 429)" aria-label="HTTP status filter" />
    <button id="refreshBtn" type="button" disabled>Refresh</button>
  </div>

  <div id="kpiGrid" class="grid"></div>

  <div class="charts">
    <div class="section">
      <h2>Traffic &amp; Errors</h2>
      <div id="trafficChart"></div>
    </div>
    <div class="section">
      <h2>Latency (P50 / P95 ms)</h2>
      <div id="latencyChart"></div>
    </div>
  </div>

  <div id="budgetSection" class="section hidden">
    <h2>Budget &amp; Spend Visibility (Authoritative Accounting)</h2>
    <div id="budgetMeta" class="kpi-sub" style="margin-bottom:10px"></div>
    <div id="budgetCards" class="budget-grid"></div>
  </div>

  <div id="adminTeamsSection" class="section hidden">
    <h2>All Teams Usage &amp; Spend (Platform Admin)</h2>
    <div id="adminTeamsTable"></div>
  </div>

  <div class="section">
    <h2>Provider Performance</h2>
    <div id="providerTable"></div>
  </div>

  <div class="section">
    <h2>Model Performance</h2>
    <div id="modelTable"></div>
  </div>

  <div class="section">
    <h2>Recent Traces</h2>
    <div id="tracesTable"></div>
    <div id="traceDetail" class="detail-panel hidden"></div>
  </div>
</main>
<script>
(function() {
  "use strict";
  let activeKey = "";
  let activeMode = "team";

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };
  const clear = (node) => { while (node.firstChild) node.removeChild(node.firstChild); };
  const byId = (id) => document.getElementById(id);

  function setNotice(message, isError) {
    const n = byId("statusNotice");
    n.textContent = message;
    n.className = isError ? "notice error" : "notice";
  }

  function formatNum(v) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "—";
    return Number(v).toLocaleString();
  }

  function formatMs(v) {
    if (v === null || v === undefined) return "—";
    return Number(v).toFixed(1) + " ms";
  }

  function formatInrCoverage(value, coverage, unpricedCount) {
    if (coverage === "complete" && value !== null && value !== undefined) {
      return "INR " + Number(value).toFixed(4);
    }
    if (coverage === "partial") {
      const suffix = unpricedCount ? " (" + unpricedCount + " unpriced)" : "";
      return "Partial — some provider usage is unpriced" + suffix;
    }
    return "Unavailable — pricing configuration or usage data missing";
  }

  function formatCoverageSub(coverage, unpricedCount) {
    if (coverage === "complete") return "Estimate from configured rates (complete)";
    if (coverage === "partial") {
      return "Partial — some provider usage is unpriced" + (unpricedCount ? " (" + unpricedCount + ")" : "");
    }
    return "Unavailable — pricing configuration or usage data missing";
  }

  function buildQuery() {
    const days = Number(byId("windowSelect").value || "1");
    const end = new Date();
    const start = new Date(end.getTime() - days * 86400000);
    const params = new URLSearchParams();
    params.set("start", start.toISOString());
    params.set("end", end.toISOString());
    const provider = byId("providerFilter").value.trim();
    const model = byId("modelFilter").value.trim();
    const status = byId("statusFilter").value.trim();
    if (provider) params.set("provider", provider);
    if (model) params.set("model", model);
    if (status) params.set("status_code", status);
    return params.toString();
  }

  async function apiGet(path) {
    const res = await fetch(path, {
      method: "GET",
      headers: { "authorization": "Bearer " + activeKey }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (data && data.error && data.error.message) ? data.error.message : ("HTTP " + res.status);
      throw new Error(msg);
    }
    return data;
  }

  function renderKpis(overview) {
    const grid = byId("kpiGrid");
    clear(grid);
    const items = [
      ["Total Requests", formatNum(overview.total_requests), formatNum(overview.requests_per_minute) + " req/min"],
      ["Success Rate", overview.success_rate_pct.toFixed(1) + "%", formatNum(overview.successful_requests) + " ok / " + formatNum(overview.failed_requests) + " err"],
      ["Error Rate", overview.error_rate_pct.toFixed(1) + "%", "429: " + overview.rate_limit_rejections + " · budget: " + overview.budget_rejections],
      ["Latency P50 / P95", formatMs(overview.p50_latency_ms), "P95: " + formatMs(overview.p95_latency_ms)],
      ["Avg TTFD (Stream)", formatMs(overview.avg_ttfd_ms), "Retry: " + overview.retry_rate_pct.toFixed(1) + "% · Fallback: " + overview.fallback_rate_pct.toFixed(1) + "%"],
      ["Cache Hit Rate", overview.cache_hit_rate_pct.toFixed(1) + "%", "H:" + overview.cache_hits + " M:" + overview.cache_misses + " B:" + overview.cache_bypasses],
      ["Tokens (Reported)", formatNum(overview.total_tokens), "In:" + formatNum(overview.input_tokens) + " Out:" + formatNum(overview.output_tokens)],
      ["Est. Spend (Reported)", overview.pricing_coverage === "complete" ? formatInrCoverage(overview.estimated_spend_inr, "complete") : (overview.pricing_coverage === "partial" ? "Partial" : "Unavailable"), formatCoverageSub(overview.pricing_coverage, overview.unpriced_reported_count)]
    ];
    for (const [label, value, sub] of items) {
      const card = el("div", "card");
      card.appendChild(el("div", "kpi-label", label));
      card.appendChild(el("div", "kpi-value", value));
      card.appendChild(el("div", "kpi-sub", sub));
      grid.appendChild(card);
    }
  }

  function createSvg(tag, attrs) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      node.setAttribute(k, String(v));
    }
    return node;
  }

  function renderTrafficChart(points) {
    const host = byId("trafficChart");
    clear(host);
    if (!points || points.length === 0) {
      host.appendChild(el("div", "kpi-sub", "No trace data in selected window."));
      return;
    }
    const w = 520, h = 160, pad = 24;
    const maxY = Math.max(1, ...points.map((p) => p.total_requests));
    const svg = createSvg("svg", { viewBox: "0 0 " + w + " " + h, class: "chart" });
    const step = points.length > 0 ? (w - pad * 2) / points.length : 1;
    points.forEach((p, idx) => {
      const barH = ((p.total_requests / maxY) * (h - pad * 2));
      const errH = ((p.failed_requests / maxY) * (h - pad * 2));
      const x = pad + idx * step + 1;
      const bw = Math.max(3, step - 3);
      svg.appendChild(createSvg("rect", {
        x, y: h - pad - barH, width: bw, height: barH, fill: "#3b82f6", rx: 2
      }));
      if (errH > 0) {
        svg.appendChild(createSvg("rect", {
          x, y: h - pad - errH, width: bw, height: errH, fill: "#ef4444", rx: 2
        }));
      }
    });
    const label = createSvg("text", { x: pad, y: 14, fill: "#98a2b3", "font-size": 10 });
    label.textContent = "Blue: total requests · Red: errors (max " + maxY + ")";
    svg.appendChild(label);
    host.appendChild(svg);
  }

  function renderLatencyChart(points) {
    const host = byId("latencyChart");
    clear(host);
    const valid = (points || []).filter((p) => p.p50_latency_ms !== null || p.p95_latency_ms !== null);
    if (valid.length === 0) {
      host.appendChild(el("div", "kpi-sub", "No latency data in selected window."));
      return;
    }
    const w = 520, h = 160, pad = 24;
    const maxY = Math.max(10, ...valid.map((p) => Math.max(p.p50_latency_ms || 0, p.p95_latency_ms || 0)));
    const svg = createSvg("svg", { viewBox: "0 0 " + w + " " + h, class: "chart" });
    const buildLine = (key, color) => {
      const coords = points
        .map((p, idx) => {
          const val = p[key];
          if (val === null || val === undefined) return null;
          const x = pad + (points.length === 1 ? (w - pad * 2) / 2 : (idx / (points.length - 1)) * (w - pad * 2));
          const y = h - pad - (val / maxY) * (h - pad * 2);
          return x.toFixed(1) + "," + y.toFixed(1);
        })
        .filter(Boolean);
      if (coords.length === 1) {
        const [cx, cy] = coords[0].split(",");
        svg.appendChild(createSvg("circle", { cx, cy, r: 4, fill: color }));
      } else if (coords.length > 1) {
        svg.appendChild(createSvg("polyline", {
          points: coords.join(" "), fill: "none", stroke: color, "stroke-width": 2
        }));
      }
    };
    buildLine("p50_latency_ms", "#22c55e");
    buildLine("p95_latency_ms", "#f59e0b");
    const label = createSvg("text", { x: pad, y: 14, fill: "#98a2b3", "font-size": 10 });
    label.textContent = "Green: P50 · Amber: P95 (max " + maxY.toFixed(0) + " ms)";
    svg.appendChild(label);
    host.appendChild(svg);
  }

  function renderTable(containerId, columns, rows, onRowClick) {
    const host = byId(containerId);
    clear(host);
    if (!rows || rows.length === 0) {
      host.appendChild(el("div", "kpi-sub", "No records found."));
      return;
    }
    const table = el("table");
    const thead = el("thead");
    const hr = el("tr");
    for (const col of columns) hr.appendChild(el("th", "", col.label));
    thead.appendChild(hr);
    table.appendChild(thead);
    const tbody = el("tbody");
    for (const row of rows) {
      const tr = el("tr", onRowClick ? "clickable" : "");
      if (onRowClick) tr.addEventListener("click", () => onRowClick(row));
      for (const col of columns) {
        const td = el("td");
        const val = col.render ? col.render(row) : row[col.key];
        if (val instanceof Node) td.appendChild(val);
        else td.textContent = val === null || val === undefined ? "—" : String(val);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    host.appendChild(table);
  }

  function renderBudget(b) {
    const section = byId("budgetSection");
    section.classList.remove("hidden");
    byId("budgetMeta").textContent =
      "UTC period " + b.period_start +
      " · Authoritative source: teams + team_usage_periods + usage_ledger · Cost values are estimates, never provider invoices.";
    const cards = byId("budgetCards");
    clear(cards);

    const makeBarCard = (title, pct, lines) => {
      const card = el("div", "card");
      card.appendChild(el("div", "kpi-label", title));
      const hasPct = pct !== null && pct !== undefined;
      card.appendChild(el("div", "kpi-value", hasPct ? pct.toFixed(1) + "%" : "Incomplete"));
      const track = el("div", "bar-track");
      if (hasPct) {
        const fill = el("div", "bar-fill" + (pct >= 90 ? " danger" : pct >= 70 ? " warn" : ""));
        fill.style.width = Math.min(100, Math.max(0, pct)).toFixed(1) + "%";
        track.appendChild(fill);
      }
      card.appendChild(track);
      for (const line of lines) card.appendChild(el("div", "kpi-sub", line));
      return card;
    };

    cards.appendChild(makeBarCard("Monthly Token Budget", b.token_utilization_pct, [
      "Budget: " + formatNum(b.token_budget) + " tokens",
      "Provider-reported: " + formatNum(b.tokens_used_provider_reported),
      "Reservation estimate (usage unavailable): " + formatNum(b.tokens_used_estimated),
      "Currently reserved: " + formatNum(b.tokens_reserved)
    ]));
    cards.appendChild(makeBarCard("Monthly INR Spend Budget (Estimates)", b.spend_utilization_pct, [
      "Budget: INR " + Number(b.budget_inr).toFixed(2),
      "Pricing coverage: " + b.pricing_coverage + " (" + b.priced_reported_count + " priced / " + b.unpriced_reported_count + " unpriced)",
      "Est. from reported usage: " + formatInrCoverage(b.spend_inr_estimated_from_reported, b.pricing_coverage, b.unpriced_reported_count),
      "Reservation estimate: INR " + Number(b.spend_inr_reservation_estimate).toFixed(4),
      "Currently reserved: INR " + Number(b.spend_inr_reserved).toFixed(4)
    ]));
  }

  function renderOutcomePill(outcome) {
    const cls = outcome === "success" ? "success" : (outcome === "rate_limited" || outcome === "budget_exceeded" || outcome === "blocked") ? "warn" : "error";
    return el("span", "pill " + cls, outcome);
  }

  async function showTraceDetail(trace) {
    const panel = byId("traceDetail");
    panel.classList.remove("hidden");
    clear(panel);
    panel.appendChild(el("div", "kpi-sub", "Trace " + trace.id + " · request_id=" + trace.request_id));
    if (activeMode !== "team") {
      panel.appendChild(el("div", "kpi-sub", "Admin view displays trace summary only. Switch to Team View with the team key to inspect chronological trace events."));
      return;
    }
    try {
      const data = await apiGet("/api/traces/" + encodeURIComponent(trace.id));
      const events = data.events || [];
      if (events.length === 0) {
        panel.appendChild(el("div", "kpi-sub", "No events recorded for this trace."));
        return;
      }
      const list = el("table");
      const tbody = el("tbody");
      for (const ev of events) {
        const tr = el("tr");
        tr.appendChild(el("td", "", "#" + ev.sequence));
        tr.appendChild(el("td", "", ev.event_type));
        tr.appendChild(el("td", "", ev.provider || "—"));
        tr.appendChild(el("td", "", ev.model || "—"));
        tr.appendChild(el("td", "", formatMs(ev.duration_ms)));
        tr.appendChild(el("td", "", JSON.stringify(ev.metadata || {})));
        tbody.appendChild(tr);
      }
      list.appendChild(tbody);
      panel.appendChild(list);
    } catch (err) {
      panel.appendChild(el("div", "kpi-sub", "Failed to load events: " + err.message));
    }
  }

  async function refresh() {
    if (!activeKey) return;
    const qs = buildQuery();
    byId("traceDetail").classList.add("hidden");
    try {
      setNotice("Loading observability data...", false);
      if (activeMode === "admin") {
        byId("budgetSection").classList.add("hidden");
        byId("adminTeamsSection").classList.remove("hidden");
        const [overview, teams, providers, models, traces] = await Promise.all([
          apiGet("/api/admin/observability/overview?" + qs),
          apiGet("/api/admin/observability/teams?" + qs),
          apiGet("/api/admin/observability/providers?" + qs),
          apiGet("/api/admin/observability/models?" + qs),
          apiGet("/api/admin/traces?" + qs)
        ]);
        renderKpis(overview);
        renderTrafficChart([]);
        renderLatencyChart([]);
        renderTable("adminTeamsTable", [
          { label: "Team", key: "team_name" },
          { label: "Requests", key: "total_requests", render: (r) => formatNum(r.total_requests) },
          { label: "Err %", key: "error_rate_pct", render: (r) => r.error_rate_pct.toFixed(1) + "%" },
          { label: "Tokens (Reported / Est)", key: "tokens_used_provider_reported", render: (r) => formatNum(r.tokens_used_provider_reported) + " / " + formatNum(r.tokens_used_estimated) },
          { label: "Est. Spend", key: "spend_inr_estimated_from_reported", render: (r) => formatInrCoverage(r.spend_inr_estimated_from_reported, r.pricing_coverage, r.unpriced_reported_count) },
          { label: "Coverage", key: "pricing_coverage" },
          { label: "Budget Util", key: "budget_utilization_pct", render: (r) => r.budget_utilization_pct === null || r.budget_utilization_pct === undefined ? "Incomplete" : (r.budget_utilization_pct.toFixed(1) + "%") },
          { label: "P50 / P95", key: "p50_latency_ms", render: (r) => formatMs(r.p50_latency_ms) + " / " + formatMs(r.p95_latency_ms) }
        ], teams.teams || []);
        renderProviderAndModelTables(providers.providers || [], models.models || []);
        renderTracesTable(traces.traces || []);
      } else {
        byId("adminTeamsSection").classList.add("hidden");
        const [overview, ts, providers, models, budget, traces] = await Promise.all([
          apiGet("/api/observability/overview?" + qs),
          apiGet("/api/observability/timeseries?" + qs),
          apiGet("/api/observability/providers?" + qs),
          apiGet("/api/observability/models?" + qs),
          apiGet("/api/observability/budget"),
          apiGet("/api/traces?" + qs)
        ]);
        renderKpis(overview);
        renderTrafficChart(ts.points || []);
        renderLatencyChart(ts.points || []);
        renderBudget(budget);
        renderProviderAndModelTables(providers.providers || [], models.models || []);
        renderTracesTable(traces.traces || []);
      }
      setNotice("Connected (" + activeMode + " mode). All traces exclude raw prompts, PII, and credentials.", false);
    } catch (err) {
      setNotice("Request failed: " + err.message, true);
    }
  }

  function renderProviderAndModelTables(providers, models) {
    renderTable("providerTable", [
      { label: "Provider", key: "provider" },
      { label: "Requests", key: "total_requests", render: (r) => formatNum(r.total_requests) },
      { label: "Err %", key: "error_rate_pct", render: (r) => r.error_rate_pct.toFixed(1) + "%" },
      { label: "Retries", key: "retry_count" },
      { label: "Fallbacks", key: "fallback_count" },
      { label: "P50 / P95", key: "p50_latency_ms", render: (r) => formatMs(r.p50_latency_ms) + " / " + formatMs(r.p95_latency_ms) },
      { label: "Tokens", key: "total_tokens", render: (r) => formatNum(r.total_tokens) },
      { label: "Est. Spend", key: "estimated_cost_inr", render: (r) => formatInrCoverage(r.estimated_cost_inr, r.pricing_coverage, r.unpriced_reported_count) },
      { label: "Coverage", key: "pricing_coverage" }
    ], providers);
    renderTable("modelTable", [
      { label: "Provider", key: "provider" },
      { label: "Model", key: "model" },
      { label: "Requests", key: "total_requests", render: (r) => formatNum(r.total_requests) },
      { label: "Err %", key: "error_rate_pct", render: (r) => r.error_rate_pct.toFixed(1) + "%" },
      { label: "P50 / P95", key: "p50_latency_ms", render: (r) => formatMs(r.p50_latency_ms) + " / " + formatMs(r.p95_latency_ms) },
      { label: "Tokens", key: "total_tokens", render: (r) => formatNum(r.total_tokens) },
      { label: "Est. Spend", key: "estimated_cost_inr", render: (r) => formatInrCoverage(r.estimated_cost_inr, r.pricing_coverage, r.unpriced_reported_count) },
      { label: "Coverage", key: "pricing_coverage" }
    ], models);
  }

  function renderTracesTable(traces) {
    renderTable("tracesTable", [
      { label: "Started", key: "started_at", render: (r) => new Date(r.started_at).toLocaleString() },
      { label: "Outcome", key: "outcome", render: (r) => renderOutcomePill(r.outcome) },
      { label: "HTTP", key: "status_code" },
      { label: "Provider", key: "provider" },
      { label: "Model", key: "resolved_model" },
      { label: "Cache", key: "cache_status" },
      { label: "Latency", key: "latency_ms", render: (r) => formatMs(r.latency_ms) },
      { label: "TTFD", key: "time_to_first_data_ms", render: (r) => formatMs(r.time_to_first_data_ms) },
      { label: "Tokens", key: "total_tokens", render: (r) => r.usage_available ? formatNum(r.total_tokens) : "n/a" },
      { label: "Prompt", key: "prompt_name", render: (r) => r.prompt_name ? (r.prompt_name + " v" + r.prompt_version) : "—" }
    ], traces, showTraceDetail);
  }

  byId("connectBtn").addEventListener("click", () => {
    const val = byId("apiKeyInput").value.trim();
    if (!val) {
      setNotice("Please enter an API key before connecting.", true);
      return;
    }
    activeKey = val;
    activeMode = byId("modeSelect").value;
    byId("apiKeyInput").value = "";
    byId("refreshBtn").disabled = false;
    refresh();
  });

  byId("clearBtn").addEventListener("click", () => {
    activeKey = "";
    byId("apiKeyInput").value = "";
    byId("refreshBtn").disabled = true;
    setNotice("API key cleared from memory.", false);
  });

  byId("refreshBtn").addEventListener("click", refresh);
})();
</script>
</body>
</html>`;
}
