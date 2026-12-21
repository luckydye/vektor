import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pkg from "#package.json" with { type: "json" };
import { every } from "#utils/every.ts";
import { getOpStats } from "./trace.ts";

/** Route label of requests outside the API router: web pages and static assets. */
export const WEB_ROUTE = "web";
/** Route label of API paths no route matched. */
export const UNMATCHED_ROUTE = "unmatched";

const DURATION_BUCKETS_SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
];

interface Histogram {
  bucketCounts: number[];
  sum: number;
  count: number;
}

function createHistogram(): Histogram {
  return { bucketCounts: DURATION_BUCKETS_SECONDS.map(() => 0), sum: 0, count: 0 };
}

function observe(histogram: Histogram, seconds: number): void {
  for (const [index, bound] of DURATION_BUCKETS_SECONDS.entries()) {
    if (seconds <= bound) histogram.bucketCounts[index] += 1;
  }
  histogram.sum += seconds;
  histogram.count += 1;
}

export interface HttpRequestMetric {
  route: string;
  method: string;
  startedAt: number;
}

const httpRequestCounts = new Map<
  string,
  { labels: Record<string, string>; value: number }
>();
const httpRequestDurations = new Map<string, Histogram>();
const requestMetrics = new WeakMap<Request, HttpRequestMetric>();
let httpInFlightRequests = 0;
let httpAbortedRequestsTotal = 0;
let activeWebSocketConnections = 0;
let embeddingQueueDepth = 0;
const searchDurations = createHistogram();

export function startHttpRequest(method: string): HttpRequestMetric {
  httpInFlightRequests += 1;
  return { route: WEB_ROUTE, method, startedAt: performance.now() };
}

/** Lets the router label a request it handles with its templated route. */
export function bindHttpRequest(request: Request, metric: HttpRequestMetric): void {
  requestMetrics.set(request, metric);
}

export function setHttpRoute(request: Request, route: string): void {
  const metric = requestMetrics.get(request);
  if (metric) metric.route = route;
}

export function finishHttpRequest(metric: HttpRequestMetric, status: number): void {
  httpInFlightRequests -= 1;
  const labels = { route: metric.route, method: metric.method, status: String(status) };
  const key = `${labels.route} ${labels.method} ${labels.status}`;
  const counter = httpRequestCounts.get(key) ?? { labels, value: 0 };
  counter.value += 1;
  httpRequestCounts.set(key, counter);

  const histogram = httpRequestDurations.get(metric.route) ?? createHistogram();
  observe(histogram, (performance.now() - metric.startedAt) / 1000);
  httpRequestDurations.set(metric.route, histogram);
}

/** The client went away before the response was complete. */
export function abortHttpRequest(): void {
  httpInFlightRequests -= 1;
  httpAbortedRequestsTotal += 1;
}

export function incrementWebSocketConnections(): void {
  activeWebSocketConnections += 1;
}

export function decrementWebSocketConnections(): void {
  activeWebSocketConnections = Math.max(0, activeWebSocketConnections - 1);
}

/** Counts texts waiting for or inside the embedding model while `embed` runs. */
export async function trackEmbedding<T>(
  texts: number,
  embed: () => Promise<T>,
): Promise<T> {
  embeddingQueueDepth += texts;
  try {
    return await embed();
  } finally {
    embeddingQueueDepth -= texts;
  }
}

export function recordSearchDuration(seconds: number): void {
  observe(searchDurations, seconds);
}

const MONITOR_INTERVAL_MS = 500;
const MONITOR_WINDOW_SECONDS = 60;
const MONITOR_SAMPLES = Math.ceil((MONITOR_WINDOW_SECONDS * 1000) / MONITOR_INTERVAL_MS);

let eventLoopDelayLastMs = 0;
const eventLoopDelaysMs = new Array<number>(MONITOR_SAMPLES).fill(0);
let sampleIndex = 0;
let lastSampleWallMs = 0;

function sampleMonitor(): void {
  const nowWall = performance.now();
  const delay = Math.max(0, nowWall - lastSampleWallMs - MONITOR_INTERVAL_MS);
  lastSampleWallMs = nowWall;
  eventLoopDelayLastMs = delay;
  eventLoopDelaysMs[sampleIndex] = delay;
  sampleIndex = (sampleIndex + 1) % MONITOR_SAMPLES;
}

export function startMetricsMonitor(): () => void {
  lastSampleWallMs = performance.now();
  return every(MONITOR_INTERVAL_MS, sampleMonitor);
}

interface CgroupMemory {
  anonBytes: number;
  limitBytes: number | null;
}

/** Memory of the cgroup vektor runs in (its systemd unit or container), on cgroup v2 hosts. */
async function readCgroupMemory(): Promise<CgroupMemory | null> {
  if (process.platform !== "linux") return null;
  const membership = (await readFile("/proc/self/cgroup", "utf8"))
    .split("\n")
    .find((line) => line.startsWith("0::"));
  if (!membership) return null;

  const directory = join("/sys/fs/cgroup", membership.slice("0::".length));
  const [stat, max] = await Promise.all([
    readFile(join(directory, "memory.stat"), "utf8"),
    readFile(join(directory, "memory.max"), "utf8"),
  ]);
  const anon = /^anon (\d+)$/m.exec(stat)?.[1];
  if (anon === undefined) throw new Error(`No anon entry in ${directory}/memory.stat`);
  return {
    anonBytes: Number(anon),
    limitBytes: max.trim() === "max" ? null : Number(max.trim()),
  };
}

function buildInfoLabels(): Record<string, string> {
  if (import.meta.env.DEV) return { version: pkg.version, commit: "dev" };
  const commit = import.meta.env.VEKTOR_COMMIT;
  if (!commit) throw new Error("VEKTOR_COMMIT was not defined at build time");
  return { version: pkg.version, commit };
}

export interface MetricLine {
  name: string;
  /** The metric family a sample belongs to, when it differs from its name (histogram series). */
  family?: string;
  help: string;
  type: "counter" | "gauge" | "histogram";
  value: number;
  labels?: Record<string, string>;
}

function histogramLines(
  name: string,
  help: string,
  histogram: Histogram,
  labels: Record<string, string> = {},
): MetricLine[] {
  const line = (
    suffix: string,
    value: number,
    extra: Record<string, string> = {},
  ): MetricLine => ({
    name: `${name}${suffix}`,
    family: name,
    help,
    type: "histogram",
    value,
    labels: { ...labels, ...extra },
  });
  return [
    ...DURATION_BUCKETS_SECONDS.map((bound, index) =>
      line("_bucket", histogram.bucketCounts[index], { le: String(bound) }),
    ),
    line("_bucket", histogram.count, { le: "+Inf" }),
    line("_sum", histogram.sum),
    line("_count", histogram.count),
  ];
}

function opStatsMetrics(): MetricLine[] {
  const lines: MetricLine[] = [];
  for (const { label, count, totalMs } of getOpStats()) {
    lines.push(
      {
        name: "vektor_op_duration_seconds_sum",
        help: "Cumulative time spent in traced operations, in seconds.",
        type: "counter",
        value: totalMs / 1000,
        labels: { op: label },
      },
      {
        name: "vektor_op_duration_seconds_count",
        help: "Number of times a traced operation has run.",
        type: "counter",
        value: count,
        labels: { op: label },
      },
    );
  }
  return lines;
}

function memoryMetrics(memory: CgroupMemory | null): MetricLine[] {
  if (!memory) return [];
  const lines: MetricLine[] = [
    {
      name: "vektor_memory_anon_bytes",
      help: "Anonymous (non-reclaimable) memory of vektor's cgroup: the memory the OOM killer counts.",
      type: "gauge",
      value: memory.anonBytes,
    },
  ];
  if (memory.limitBytes === null) return lines;
  return [
    ...lines,
    {
      name: "vektor_memory_limit_bytes",
      help: "Memory limit (memory.max) of vektor's cgroup.",
      type: "gauge",
      value: memory.limitBytes,
    },
    {
      name: "vektor_memory_headroom_bytes",
      help: "Memory limit minus anonymous memory: how much more vektor can allocate before the OOM killer.",
      type: "gauge",
      value: memory.limitBytes - memory.anonBytes,
    },
  ];
}

/** What this module recorded, plus the process and its cgroup. */
export async function collectProcessMetrics(): Promise<MetricLine[]> {
  const memory = await readCgroupMemory();

  return [
    {
      name: "vektor_build_info",
      help: "Always 1; labels carry the running version and commit.",
      type: "gauge",
      value: 1,
      labels: buildInfoLabels(),
    },
    {
      name: "vektor_process_uptime_seconds",
      help: "Process uptime in seconds.",
      type: "gauge",
      value: process.uptime(),
    },
    ...memoryMetrics(memory),
    ...[...httpRequestCounts.values()].map(
      ({ labels, value }): MetricLine => ({
        name: "vektor_http_requests_total",
        help: "HTTP requests answered, by templated route, method and status.",
        type: "counter",
        value,
        labels,
      }),
    ),
    ...[...httpRequestDurations].flatMap(([route, histogram]) =>
      histogramLines(
        "vektor_http_request_duration_seconds",
        "Time to answer an HTTP request, by templated route.",
        histogram,
        { route },
      ),
    ),
    {
      name: "vektor_http_in_flight_requests",
      help: "HTTP requests currently being answered.",
      type: "gauge",
      value: httpInFlightRequests,
    },
    {
      name: "vektor_http_aborted_requests_total",
      help: "HTTP requests whose client disconnected before the response completed. Spikes mean reload storms.",
      type: "counter",
      value: httpAbortedRequestsTotal,
    },
    {
      name: "vektor_websocket_active_connections",
      help: "Currently open realtime WebSocket connections.",
      type: "gauge",
      value: activeWebSocketConnections,
    },
    ...histogramLines(
      "vektor_search_duration_seconds",
      "Time to answer a document search in one space.",
      searchDurations,
    ),
    {
      name: "vektor_embedding_queue_depth",
      help: "Texts waiting for or being embedded by the embedding model.",
      type: "gauge",
      value: embeddingQueueDepth,
    },
    {
      name: "vektor_event_loop_delay_seconds",
      help: "Most recent event loop delay sample, in seconds (time a scheduled timer fired late).",
      type: "gauge",
      value: eventLoopDelayLastMs / 1000,
    },
    {
      name: "vektor_event_loop_delay_max_seconds",
      help: `Peak event loop delay over the last ${MONITOR_WINDOW_SECONDS}s, in seconds. Sustained multi-second values mean the single-threaded loop was blocked, stalling all clients.`,
      type: "gauge",
      value: Math.max(...eventLoopDelaysMs) / 1000,
    },
    ...opStatsMetrics(),
  ];
}

function formatLabels(labels: Record<string, string>): string {
  const pairs = Object.entries(labels).map(
    ([key, value]) => `${key}="${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`,
  );
  return pairs.length > 0 ? `{${pairs.join(",")}}` : "";
}

export const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

export function formatPrometheusMetrics(metrics: MetricLine[]): string {
  const lines: string[] = [];
  const seenFamilies = new Set<string>();
  for (const metric of metrics) {
    const family = metric.family ?? metric.name;
    if (!seenFamilies.has(family)) {
      seenFamilies.add(family);
      lines.push(`# HELP ${family} ${metric.help}`);
      lines.push(`# TYPE ${family} ${metric.type}`);
    }
    lines.push(`${metric.name}${formatLabels(metric.labels ?? {})} ${metric.value}`);
  }
  return `${lines.join("\n")}\n`;
}
