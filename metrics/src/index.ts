// Live vektor metrics dashboard, fed by Prometheus via the Vite dev-server
// proxy configured in vite.config.ts (see PROXY_BASE below).

const PROXY_BASE = "/prom-api";
const JOB = "vektorapp";
const REFRESH_MS = 15_000;

const LOG_API_BASE = "/logs-api";
const LOG_HOST = "vektor.luckydye.de";
const LOG_TAIL_LINES = 500;
const LOG_REFRESH_MS = 8_000;

type Point = [number, number]; // [unix seconds, value]
type SeriesMap = Record<string, Point[]>;

const RANGES = [
  { label: "1h", seconds: 3600 },
  { label: "6h", seconds: 6 * 3600 },
  { label: "24h", seconds: 24 * 3600 },
  { label: "3d", seconds: 3 * 24 * 3600 },
] as const;

const RANGE_STORAGE_KEY = "vektor-dashboard-range-seconds";

function loadStoredRangeSeconds(): number {
  const stored = Number(localStorage.getItem(RANGE_STORAGE_KEY));
  return RANGES.some((r) => r.seconds === stored) ? stored : RANGES[1].seconds;
}

let rangeSeconds: number = loadStoredRangeSeconds();

interface PromRangeResult {
  metric: Record<string, string>;
  values: [number, string][];
}
interface PromVectorResult {
  metric: Record<string, string>;
  value: [number, string];
}

async function promQueryRange(query: string, start: number, end: number, step: number): Promise<PromRangeResult[]> {
  const url = `${PROXY_BASE}/api/v1/query_range?query=${encodeURIComponent(query)}&start=${start}&end=${end}&step=${step}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`query_range ${res.status}`);
  const json = await res.json();
  if (json.status !== "success") throw new Error(json.error || "query_range failed");
  return json.data.result as PromRangeResult[];
}

async function promQuery(query: string): Promise<PromVectorResult[]> {
  const url = `${PROXY_BASE}/api/v1/query?query=${encodeURIComponent(query)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`query ${res.status}`);
  const json = await res.json();
  if (json.status !== "success") throw new Error(json.error || "query failed");
  return json.data.result as PromVectorResult[];
}

function toSeriesMap(results: PromRangeResult[]): SeriesMap {
  const out: SeriesMap = {};
  for (const r of results) {
    const name = r.metric.__name__;
    if (!name || out[name]) continue;
    out[name] = r.values.map(([ts, v]) => [ts, parseFloat(v)] as Point);
  }
  return out;
}

// ---------- DOM scaffold ----------
const root = document.getElementById("root")!;
root.innerHTML = `
  <div class="wrap">
    <div class="header">
      <div>
        <h1 class="title">vektor — metrics dashboard</h1>
        <p class="subtitle" id="subtitle"></p>
      </div>
      <div class="controls">
        <div class="live-pill"><span class="live-dot" id="liveDot"></span><span id="liveLabel">live</span></div>
        <div class="range-group" id="rangeGroup"></div>
      </div>
    </div>

    <div class="banner" id="statusBanner"></div>
    <div class="tiles" id="tiles"></div>

    <div class="card" style="margin-bottom:14px;">
      <h3>Target availability</h3>
      <p class="note">up=1 / down=0 · Prometheus job "${JOB}"</p>
      <div id="chart-availability"></div>
    </div>

    <div class="grid2">
      <div class="card"><h3>HTTP requests / sec</h3><p class="note">req/s, instantaneous rate</p><div id="chart-rps"></div></div>
      <div class="card"><h3>CPU utilization</h3><p class="note">process CPU, % of one core</p><div id="chart-cpu"></div></div>
    </div>
    <div class="grid2">
      <div class="card"><h3>Heap &amp; external memory</h3><p class="note">MB, Node.js process</p><div id="chart-heap"></div></div>
      <div class="card"><h3>Resident set size</h3><p class="note">GB, total process memory</p><div id="chart-rss"></div></div>
    </div>
    <div class="grid2">
      <div class="card"><h3>Event loop delay</h3><p class="note">ms, mean vs. max per interval</p><div id="chart-eld"></div></div>
      <div class="card"><h3>WebSocket connections</h3><p class="note">active connections</p><div id="chart-ws"></div></div>
    </div>
    <div class="grid2">
      <div class="card"><h3>Job queue</h3><p class="note">active vs. waiting jobs</p><div id="chart-jobqueue"></div></div>
      <div class="card"><h3>Jobs processed</h3><p class="note">cumulative counters</p><div id="chart-jobs"></div></div>
    </div>
    <div class="grid2">
      <div class="card"><h3>Users &amp; spaces</h3><p class="note">total counts over time</p><div id="chart-entities"></div></div>
      <div class="card"><h3>Process uptime</h3><p class="note">seconds since last start · drops mark restarts</p><div id="chart-uptime"></div></div>
    </div>

    <div class="card" style="margin-bottom:14px;">
      <h3>Application logs</h3>
      <p class="note">tail of vektor.log on ${LOG_HOST}, via SSH</p>
      <div class="log-toolbar">
        <input class="log-filter" id="logFilter" type="text" placeholder="Filter lines…" />
        <span class="log-meta" id="logMeta"></span>
      </div>
      <div class="log-box" id="logBox"></div>
    </div>

    <footer>Source: Prometheus at debian.luckydye.de:9090 (job "${JOB}") via Vite dev proxy · refreshes every ${REFRESH_MS / 1000}s</footer>
  </div>
  <div class="tooltip" id="tooltip"></div>
`;

const rangeGroup = document.getElementById("rangeGroup")!;
RANGES.forEach((r) => {
  const btn = document.createElement("button");
  btn.className = "range-btn" + (r.seconds === rangeSeconds ? " active" : "");
  btn.textContent = r.label;
  btn.addEventListener("click", () => {
    rangeSeconds = r.seconds;
    localStorage.setItem(RANGE_STORAGE_KEY, String(rangeSeconds));
    [...rangeGroup.children].forEach((c) => c.classList.remove("active"));
    btn.classList.add("active");
    fetchAndRender();
  });
  rangeGroup.appendChild(btn);
});

// ---------- helpers ----------
const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function fmtTime(ts: number): string {
  return new Date(ts * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
function fmtShort(ts: number): string {
  return new Date(ts * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
function compact(n: number | null | undefined, digits?: number): string {
  if (n === null || n === undefined || isNaN(n)) return "—";
  if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(1) + "B";
  if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return n.toFixed(digits !== undefined ? digits : 0);
}

interface SeriesSpec {
  name: string;
  color: string;
  data: Point[];
  area?: boolean;
}
interface LineChartOpts {
  height?: number;
  padL?: number;
  yMin?: number;
  yMax?: number;
  legend?: boolean;
  yFmt?: (v: number) => string;
  tipFmt?: (v: number) => string;
}

function drawLineChart(containerId: string, seriesList: SeriesSpec[], opts: LineChartOpts = {}) {
  const container = document.getElementById(containerId)!;
  const width = 520,
    height = opts.height ?? 200;
  const padL = opts.padL ?? 40,
    padR = 12,
    padT = 10,
    padB = 24;
  const innerW = width - padL - padR,
    innerH = height - padT - padB;

  const allPoints = seriesList.flatMap((s) => s.data);
  if (allPoints.length === 0) {
    container.innerHTML = '<p class="note">no data</p>';
    return;
  }

  const xs = allPoints.map((p) => p[0]);
  const ys = allPoints.map((p) => p[1]);
  const xMin = Math.min(...xs),
    xMax = Math.max(...xs);
  let yMin = opts.yMin ?? Math.min(0, Math.min(...ys));
  let yMax = opts.yMax ?? Math.max(...ys);
  if (yMax === yMin) yMax = yMin + 1;
  const yPad = (yMax - yMin) * 0.08;
  yMax += yPad;
  if (opts.yMin === undefined) yMin -= yMin < 0 ? yPad : 0;

  const xScale = (x: number) => padL + ((x - xMin) / (xMax - xMin || 1)) * innerW;
  const yScale = (y: number) => padT + innerH - ((y - yMin) / (yMax - yMin || 1)) * innerH;

  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.classList.add("chart-svg");
  svg.style.maxHeight = height + "px";

  const gridSteps = 4;
  for (let i = 0; i <= gridSteps; i++) {
    const gy = padT + (innerH / gridSteps) * i;
    const line = document.createElementNS(ns, "line");
    line.setAttribute("x1", String(padL));
    line.setAttribute("x2", String(width - padR));
    line.setAttribute("y1", String(gy));
    line.setAttribute("y2", String(gy));
    line.setAttribute("class", i === gridSteps ? "baseline-line" : "grid-line");
    svg.appendChild(line);
    const val = yMax - (i / gridSteps) * (yMax - yMin);
    const label = document.createElementNS(ns, "text");
    label.setAttribute("x", String(padL - 6));
    label.setAttribute("y", String(gy + 3));
    label.setAttribute("text-anchor", "end");
    label.setAttribute("class", "axis-label");
    label.textContent = opts.yFmt ? opts.yFmt(val) : compact(val);
    svg.appendChild(label);
  }

  [xMin, xMin + (xMax - xMin) / 2, xMax].forEach((tx, idx) => {
    const label = document.createElementNS(ns, "text");
    label.setAttribute("x", String(xScale(tx)));
    label.setAttribute("y", String(height - 6));
    label.setAttribute("text-anchor", idx === 0 ? "start" : idx === 2 ? "end" : "middle");
    label.setAttribute("class", "axis-label");
    label.textContent = fmtShort(tx);
    svg.appendChild(label);
  });

  seriesList.forEach((s) => {
    if (s.data.length === 0) return;
    if (s.area) {
      let d = `M ${xScale(s.data[0]![0])} ${yScale(yMin)}`;
      s.data.forEach((p) => (d += ` L ${xScale(p[0])} ${yScale(p[1])}`));
      d += ` L ${xScale(s.data[s.data.length - 1]![0])} ${yScale(yMin)} Z`;
      const areaPath = document.createElementNS(ns, "path");
      areaPath.setAttribute("d", d);
      areaPath.setAttribute("fill", s.color);
      areaPath.setAttribute("opacity", "0.10");
      svg.appendChild(areaPath);
    }
    let d = "";
    s.data.forEach((p, i) => {
      d += (i === 0 ? "M" : "L") + ` ${xScale(p[0])} ${yScale(p[1])}`;
    });
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", s.color);
    path.setAttribute("stroke-width", "2");
    path.setAttribute("stroke-linejoin", "round");
    path.setAttribute("stroke-linecap", "round");
    svg.appendChild(path);

    const lastPt = s.data[s.data.length - 1]!;
    const dot = document.createElementNS(ns, "circle");
    dot.setAttribute("cx", String(xScale(lastPt[0])));
    dot.setAttribute("cy", String(yScale(lastPt[1])));
    dot.setAttribute("r", "4");
    dot.setAttribute("fill", s.color);
    dot.setAttribute("stroke", cssVar("--surface-1"));
    dot.setAttribute("stroke-width", "2");
    svg.appendChild(dot);
  });

  const crosshair = document.createElementNS(ns, "line");
  crosshair.setAttribute("y1", String(padT));
  crosshair.setAttribute("y2", String(padT + innerH));
  crosshair.setAttribute("class", "crosshair");
  crosshair.style.opacity = "0";
  svg.appendChild(crosshair);

  const hitRect = document.createElementNS(ns, "rect");
  hitRect.setAttribute("x", String(padL));
  hitRect.setAttribute("y", String(padT));
  hitRect.setAttribute("width", String(innerW));
  hitRect.setAttribute("height", String(innerH));
  hitRect.setAttribute("fill", "transparent");
  svg.appendChild(hitRect);

  container.innerHTML = "";
  container.appendChild(svg);

  const tooltip = document.getElementById("tooltip")!;
  const wrapEl = document.querySelector(".wrap") as HTMLElement;

  hitRect.addEventListener("mousemove", (e) => {
    const rect = svg.getBoundingClientRect();
    const scaleX = width / rect.width;
    const mouseX = (e.clientX - rect.left) * scaleX;
    const targetX = xMin + ((mouseX - padL) / innerW) * (xMax - xMin);

    let nearestIdx = 0,
      nearestDist = Infinity;
    const refData = seriesList[0]!.data;
    refData.forEach((p, i) => {
      const dist = Math.abs(p[0] - targetX);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearestIdx = i;
      }
    });
    const nearestX = refData[nearestIdx]![0];
    crosshair.setAttribute("x1", String(xScale(nearestX)));
    crosshair.setAttribute("x2", String(xScale(nearestX)));
    crosshair.style.opacity = "1";

    let html = `<div class="t-time">${fmtTime(nearestX)}</div>`;
    seriesList.forEach((s) => {
      const pt = s.data.find((p) => p[0] === nearestX) ?? s.data[Math.min(nearestIdx, s.data.length - 1)];
      const val = pt ? pt[1] : null;
      html += `<div class="t-row"><span class="t-sw" style="background:${s.color}"></span>${s.name}<span class="t-val">${
        opts.tipFmt ? opts.tipFmt(val ?? NaN) : compact(val, 2)
      }</span></div>`;
    });
    tooltip.innerHTML = html;
    tooltip.style.opacity = "1";

    const wrapRect = wrapEl.getBoundingClientRect();
    tooltip.style.left = e.clientX - wrapRect.left + 14 + "px";
    tooltip.style.top = e.clientY - wrapRect.top + 14 + "px";
  });
  hitRect.addEventListener("mouseleave", () => {
    tooltip.style.opacity = "0";
    crosshair.style.opacity = "0";
  });

  container.parentElement!.querySelectorAll(":scope > .legend").forEach((el) => el.remove());
  if (opts.legend !== false && seriesList.length > 1) {
    const legend = document.createElement("div");
    legend.className = "legend";
    seriesList.forEach((s) => {
      const item = document.createElement("div");
      item.className = "item";
      item.innerHTML = `<span class="sw" style="background:${s.color}"></span>${s.name}`;
      legend.appendChild(item);
    });
    container.parentElement!.insertBefore(legend, container);
  }
}

function drawStatusStrip(containerId: string, data: Point[]) {
  const container = document.getElementById(containerId)!;
  const width = 1120,
    height = 60,
    padL = 40,
    padR = 12,
    padT = 6,
    padB = 20;
  const innerW = width - padL - padR,
    innerH = height - padT - padB;
  if (data.length === 0) {
    container.innerHTML = '<p class="note">no data</p>';
    return;
  }
  const xs = data.map((p) => p[0]);
  const xMin = Math.min(...xs),
    xMax = Math.max(...xs);
  const xScale = (x: number) => padL + ((x - xMin) / (xMax - xMin || 1)) * innerW;

  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.classList.add("chart-svg");
  svg.style.maxHeight = height + "px";

  const good = cssVar("--good"),
    critical = cssVar("--critical");

  for (let i = 0; i < data.length; i++) {
    const [ts, val] = data[i]!;
    const prevTs = data[i - 1]?.[0] ?? ts;
    const nextTs = i < data.length - 1 ? data[i + 1]![0] : ts + (ts - prevTs);
    const x1 = xScale(ts),
      x2 = xScale(nextTs);
    const rect = document.createElementNS(ns, "rect");
    rect.setAttribute("x", String(x1));
    rect.setAttribute("y", String(padT));
    rect.setAttribute("width", String(Math.max(x2 - x1, 1)));
    rect.setAttribute("height", String(innerH));
    rect.setAttribute("fill", val === 1 ? good : critical);
    rect.setAttribute("opacity", val === 1 ? "0.55" : "0.9");
    svg.appendChild(rect);
  }

  [xMin, xMin + (xMax - xMin) / 2, xMax].forEach((tx, idx) => {
    const label = document.createElementNS(ns, "text");
    label.setAttribute("x", String(xScale(tx)));
    label.setAttribute("y", String(height - 4));
    label.setAttribute("text-anchor", idx === 0 ? "start" : idx === 2 ? "end" : "middle");
    label.setAttribute("class", "axis-label");
    label.textContent = fmtTime(tx);
    svg.appendChild(label);
  });

  container.innerHTML = "";
  container.appendChild(svg);

  container.parentElement!.querySelectorAll(":scope > .legend").forEach((el) => el.remove());
  const legend = document.createElement("div");
  legend.className = "legend";
  legend.innerHTML = `<div class="item"><span class="sw" style="background:${good};opacity:.55"></span>up</div>
                       <div class="item"><span class="sw" style="background:${critical}"></span>down</div>`;
  container.parentElement!.insertBefore(legend, container);
}

// ---------- fetch + render ----------
async function fetchAndRender() {
  const liveDot = document.getElementById("liveDot")!;
  const liveLabel = document.getElementById("liveLabel")!;
  liveLabel.textContent = "refreshing…";

  const end = Math.floor(Date.now() / 1000);
  const start = end - rangeSeconds;
  const step = Math.max(15, Math.round(rangeSeconds / 300));

  try {
    const [vektorResults, upResults, upNow] = await Promise.all([
      promQueryRange('{__name__=~"vektor_.*", job="' + JOB + '"}', start, end, step),
      promQueryRange(`up{job="${JOB}"}`, start, end, step),
      promQuery(`up{job="${JOB}"}`),
    ]);

    const series = toSeriesMap(vektorResults);
    const upSeries: Point[] = (upResults[0]?.values ?? []).map(([ts, v]) => [ts, parseFloat(v)]);
    const isUp = upNow[0]?.value?.[1] === "1";
    const lastScrapeTs = upNow[0]?.value?.[0] ?? end;

    liveDot.style.background = "var(--good)";
    liveLabel.textContent = "live";

    renderDashboard(series, upSeries, isUp, lastScrapeTs, start, end);
  } catch (err) {
    liveDot.style.background = "var(--critical)";
    liveLabel.textContent = "connection lost";
    const banner = document.getElementById("statusBanner")!;
    banner.classList.add("error");
    banner.innerHTML = `<span class="dot" style="background:var(--critical)"></span>
      <span><strong>Can't reach Prometheus</strong> through the dev proxy — ${(err as Error).message}. Retrying every ${REFRESH_MS / 1000}s…</span>`;
    console.error(err);
  }
}

function last(points: Point[]): Point | undefined {
  return points.length ? points[points.length - 1] : undefined;
}

function renderDashboard(series: SeriesMap, upSeries: Point[], isUp: boolean, lastScrapeTs: number, start: number, end: number) {
  const s1 = cssVar("--series-1"),
    s2 = cssVar("--series-2"),
    s3 = cssVar("--series-3"),
    s4 = cssVar("--series-4"),
    s5 = cssVar("--series-5"),
    critical = cssVar("--critical");

  document.getElementById("subtitle")!.textContent = `Prometheus @ debian.luckydye.de:9090 · job "${JOB}" · ${fmtShort(start)} – ${fmtShort(end)}`;

  const upCount = upSeries.filter((p) => p[1] === 1).length;
  const pct = upSeries.length ? ((100 * upCount) / upSeries.length).toFixed(1) : "—";

  const banner = document.getElementById("statusBanner")!;
  banner.classList.remove("error");
  const color = isUp ? "var(--good)" : "var(--critical)";
  banner.innerHTML = `<span class="dot" style="background:${color}"></span>
    <span><strong>${isUp ? "Target up" : "Target down"}</strong> as of last scrape (${fmtTime(lastScrapeTs)}) &middot;
    <strong>${pct}%</strong> availability over the selected range</span>`;

  const uptimeLast = last(series["vektor_process_uptime_seconds"] ?? []);
  const usersLast = last(series["vektor_users_total"] ?? []);
  const spacesLast = last(series["vektor_spaces_total"] ?? []);
  const wsLast = last(series["vektor_websocket_active_connections"] ?? []);
  const cpuLast = last(series["vektor_process_cpu_utilization_ratio"] ?? []);
  const rssLast = last(series["vektor_memory_rss_bytes"] ?? []);

  const tiles = [
    { label: "Process uptime", value: uptimeLast ? (uptimeLast[1] / 3600).toFixed(1) : "—", unit: "h" },
    { label: "Active users", value: usersLast ? String(usersLast[1]) : "—", unit: "" },
    { label: "Spaces", value: spacesLast ? String(spacesLast[1]) : "—", unit: "" },
    { label: "WebSocket conns", value: wsLast ? String(wsLast[1]) : "—", unit: "" },
    { label: "CPU utilization", value: cpuLast ? (cpuLast[1] * 100).toFixed(1) : "—", unit: "%" },
    { label: "RSS memory", value: rssLast ? (rssLast[1] / 1073741824).toFixed(2) : "—", unit: "GB" },
  ];
  document.getElementById("tiles")!.innerHTML = tiles
    .map((t) => `<div class="tile"><div class="label">${t.label}</div><div class="value">${t.value}<span class="unit">${t.unit}</span></div></div>`)
    .join("");

  drawStatusStrip("chart-availability", upSeries);

  drawLineChart("chart-rps", [{ name: "req/s", color: s1, data: series["vektor_http_requests_per_second"] ?? [], area: true }], {
    legend: false,
    yFmt: (v) => v.toFixed(2),
    tipFmt: (v) => v.toFixed(3) + " req/s",
  });

  drawLineChart(
    "chart-cpu",
    [{ name: "CPU %", color: s2, data: (series["vektor_process_cpu_utilization_ratio"] ?? []).map(([t, v]) => [t, v * 100] as Point), area: true }],
    { legend: false, yMin: 0, yFmt: (v) => v.toFixed(0) + "%", tipFmt: (v) => v.toFixed(2) + "%" },
  );

  const mb = (pts: Point[]) => pts.map(([t, v]) => [t, v / 1048576] as Point);
  drawLineChart(
    "chart-heap",
    [
      { name: "Heap used", color: s1, data: mb(series["vektor_memory_heap_used_bytes"] ?? []) },
      { name: "Heap total", color: s2, data: mb(series["vektor_memory_heap_total_bytes"] ?? []) },
      { name: "External", color: s3, data: mb(series["vektor_memory_external_bytes"] ?? []) },
      { name: "Array buffers", color: s4, data: mb(series["vektor_memory_array_buffers_bytes"] ?? []) },
    ],
    { yMin: 0, yFmt: (v) => v.toFixed(0) + " MB", tipFmt: (v) => v.toFixed(1) + " MB" },
  );

  drawLineChart(
    "chart-rss",
    [{ name: "RSS", color: s5, data: (series["vektor_memory_rss_bytes"] ?? []).map(([t, v]) => [t, v / 1073741824] as Point), area: true }],
    { legend: false, yFmt: (v) => v.toFixed(2) + " GB", tipFmt: (v) => v.toFixed(3) + " GB" },
  );

  const ms = (pts: Point[]) => pts.map(([t, v]) => [t, v * 1000] as Point);
  drawLineChart(
    "chart-eld",
    [
      { name: "Mean delay", color: s1, data: ms(series["vektor_event_loop_delay_seconds"] ?? []) },
      { name: "Max delay", color: s2, data: ms(series["vektor_event_loop_delay_max_seconds"] ?? []) },
    ],
    { yMin: 0, yFmt: (v) => v.toFixed(0) + " ms", tipFmt: (v) => v.toFixed(2) + " ms" },
  );

  drawLineChart(
    "chart-ws",
    [{ name: "connections", color: s3, data: series["vektor_websocket_active_connections"] ?? [], area: true }],
    { legend: false, yMin: 0, tipFmt: (v) => Math.round(v) + " conns" },
  );

  drawLineChart(
    "chart-jobqueue",
    [
      { name: "Active", color: s1, data: series["vektor_job_queue_active"] ?? [] },
      { name: "Waiting", color: s4, data: series["vektor_job_queue_waiting"] ?? [] },
    ],
    { yMin: 0, tipFmt: (v) => Math.round(v) + " jobs" },
  );

  drawLineChart(
    "chart-jobs",
    [
      { name: "Succeeded", color: s3, data: series["vektor_jobs_succeeded_total"] ?? [] },
      { name: "Failed", color: critical, data: series["vektor_jobs_failed_total"] ?? [] },
      { name: "Queued (total)", color: s4, data: series["vektor_jobs_queued_total"] ?? [] },
    ],
    { yMin: 0, tipFmt: (v) => String(Math.round(v)) },
  );

  drawLineChart(
    "chart-entities",
    [
      { name: "Users", color: s1, data: series["vektor_users_total"] ?? [] },
      { name: "Spaces", color: s3, data: series["vektor_spaces_total"] ?? [] },
    ],
    { yMin: 0, tipFmt: (v) => String(Math.round(v)) },
  );

  drawLineChart(
    "chart-uptime",
    [{ name: "Uptime", color: s2, data: series["vektor_process_uptime_seconds"] ?? [], area: true }],
    { legend: false, yFmt: (v) => (v / 3600).toFixed(1) + "h", tipFmt: (v) => (v / 3600).toFixed(2) + " h" },
  );
}

// ---------- logs ----------
let latestLogLines: string[] = [];
let logFilterText = "";

function classifyLogLine(line: string): string {
  if (/\berror\b/i.test(line) || /statusCode=5\d\d/.test(line)) return "err";
  if (/\bwarn(ing)?\b/i.test(line) || /statusCode=4\d\d/.test(line)) return "warn";
  return "";
}

function renderLogLines() {
  const logBox = document.getElementById("logBox")!;
  const filtered = logFilterText
    ? latestLogLines.filter((l) => l.toLowerCase().includes(logFilterText.toLowerCase()))
    : latestLogLines;

  if (filtered.length === 0) {
    logBox.innerHTML = '<div class="log-empty">no matching log lines</div>';
    return;
  }

  const nearBottom = logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight < 40;
  logBox.innerHTML = filtered
    .map((line) => `<div class="log-line ${classifyLogLine(line)}">${escapeHtml(line)}</div>`)
    .join("");
  if (nearBottom) logBox.scrollTop = logBox.scrollHeight;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

async function fetchLogs() {
  const logMeta = document.getElementById("logMeta")!;
  try {
    const res = await fetch(`${LOG_API_BASE}/tail?n=${LOG_TAIL_LINES}`);
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || `logs ${res.status}`);
    latestLogLines = json.lines as string[];
    logMeta.textContent = `${latestLogLines.length} lines · updated ${new Date(json.fetchedAt).toLocaleTimeString()}`;
    renderLogLines();
  } catch (err) {
    logMeta.textContent = `unavailable — ${(err as Error).message}`;
  }
}

document.getElementById("logFilter")!.addEventListener("input", (e) => {
  logFilterText = (e.target as HTMLInputElement).value;
  renderLogLines();
});

// ---------- boot ----------
fetchAndRender();
setInterval(fetchAndRender, REFRESH_MS);
fetchLogs();
setInterval(fetchLogs, LOG_REFRESH_MS);
