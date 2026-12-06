import { eq, sql } from "drizzle-orm";
import { corePlatform } from "#core/client.ts";
import { getAuthDb } from "#db/client/connection.ts";
import { one } from "#db/client/query.ts";
import { spaceIndex, user } from "#db/schema/auth.ts";
import { activeRuns } from "#jobs/runStore.ts";
import { getJobQueueStats } from "#jobs/scheduler.ts";
import type { Platform } from "#platform/platform.ts";
import { every } from "#utils/every.ts";
import { getOpStats } from "./trace.ts";

const REQUEST_RATE_WINDOW_SECONDS = 60;

let httpRequestsTotal = 0;

const requestBuckets = new Array<number>(REQUEST_RATE_WINDOW_SECONDS).fill(0);
const requestBucketSeconds = new Array<number>(REQUEST_RATE_WINDOW_SECONDS).fill(-1);

let activeWebSocketConnections = 0;

function currentSecond(): number {
  return Math.floor(Date.now() / 1000);
}

export function recordHttpRequest(): void {
  httpRequestsTotal += 1;

  const second = currentSecond();
  const index = second % REQUEST_RATE_WINDOW_SECONDS;
  if (requestBucketSeconds[index] !== second) {
    requestBucketSeconds[index] = second;
    requestBuckets[index] = 0;
  }
  requestBuckets[index] += 1;
}

function httpRequestsPerSecond(): number {
  const now = currentSecond();
  let sum = 0;
  for (let i = 0; i < REQUEST_RATE_WINDOW_SECONDS; i += 1) {
    const second = requestBucketSeconds[i];
    if (second >= 0 && now - second < REQUEST_RATE_WINDOW_SECONDS) {
      sum += requestBuckets[i];
    }
  }
  return sum / REQUEST_RATE_WINDOW_SECONDS;
}

export function incrementWebSocketConnections(): void {
  activeWebSocketConnections += 1;
}

export function decrementWebSocketConnections(): void {
  activeWebSocketConnections = Math.max(0, activeWebSocketConnections - 1);
}

const MONITOR_INTERVAL_MS = 500;
const MONITOR_WINDOW_SECONDS = 60;
const MONITOR_SAMPLES = Math.ceil((MONITOR_WINDOW_SECONDS * 1000) / MONITOR_INTERVAL_MS);

let eventLoopDelayLastMs = 0;

const cpuMicrosDeltas = new Array<number>(MONITOR_SAMPLES).fill(0);
const wallMsDeltas = new Array<number>(MONITOR_SAMPLES).fill(0);
const eventLoopDelaysMs = new Array<number>(MONITOR_SAMPLES).fill(0);
let sampleIndex = 0;
let samplesFilled = 0;

let lastSampleWallMs = 0;
let lastCpu: NodeJS.CpuUsage = { user: 0, system: 0 };

function sampleMonitor(): void {
  const nowWall = performance.now();
  const wallDelta = nowWall - lastSampleWallMs;
  lastSampleWallMs = nowWall;

  const delay = Math.max(0, wallDelta - MONITOR_INTERVAL_MS);
  eventLoopDelayLastMs = delay;

  const cpu = process.cpuUsage();
  const cpuDelta = cpu.user + cpu.system - (lastCpu.user + lastCpu.system);
  lastCpu = cpu;

  cpuMicrosDeltas[sampleIndex] = cpuDelta;
  wallMsDeltas[sampleIndex] = wallDelta;
  eventLoopDelaysMs[sampleIndex] = delay;
  sampleIndex = (sampleIndex + 1) % MONITOR_SAMPLES;
  samplesFilled = Math.min(samplesFilled + 1, MONITOR_SAMPLES);
}

export function startMetricsMonitor(): () => void {
  lastSampleWallMs = performance.now();
  lastCpu = process.cpuUsage();
  return every(MONITOR_INTERVAL_MS, sampleMonitor);
}

function rollingEventLoopDelayMaxSeconds(): number {
  let maxMs = 0;
  for (let i = 0; i < samplesFilled; i += 1) {
    if (eventLoopDelaysMs[i] > maxMs) maxMs = eventLoopDelaysMs[i];
  }
  return maxMs / 1000;
}

function rollingCpuUtilizationRatio(): number {
  let cpuMicros = 0;
  let wallMs = 0;
  for (let i = 0; i < samplesFilled; i += 1) {
    cpuMicros += cpuMicrosDeltas[i];
    wallMs += wallMsDeltas[i];
  }
  if (wallMs <= 0) return 0;
  return cpuMicros / 1000 / wallMs;
}

async function activeSpaceCount(platform: Platform): Promise<number> {
  const row = await one(
    getAuthDb(platform)
      .select({ total: sql<number>`count(*)` })
      .from(spaceIndex)
      .where(eq(spaceIndex.status, "active")),
  );
  return row?.total ?? 0;
}

async function userCount(platform: Platform): Promise<number> {
  const row = await one(
    getAuthDb(platform).select({ total: sql<number>`count(*)` }).from(user),
  );
  return row?.total ?? 0;
}

interface MetricLine {
  name: string;
  help: string;
  type: "counter" | "gauge";
  value: number;
  labels?: Record<string, string>;
}

function formatLabels(labels: Record<string, string>): string {
  const pairs = Object.entries(labels).map(
    ([key, value]) => `${key}="${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`,
  );
  return `{${pairs.join(",")}}`;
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

async function collectMetrics(platform: Platform): Promise<MetricLine[]> {
  const memory = process.memoryUsage();
  const cpu = process.cpuUsage();
  const [spaces, users] = await Promise.all([
    activeSpaceCount(platform),
    userCount(platform),
  ]);
  const jobQueue = getJobQueueStats();

  return [
    {
      name: "vektor_process_uptime_seconds",
      help: "Process uptime in seconds.",
      type: "gauge",
      value: process.uptime(),
    },
    {
      name: "vektor_http_requests_total",
      help: "Total number of HTTP requests handled since start.",
      type: "counter",
      value: httpRequestsTotal,
    },
    {
      name: "vektor_http_requests_per_second",
      help: `Average HTTP requests per second over the last ${REQUEST_RATE_WINDOW_SECONDS}s.`,
      type: "gauge",
      value: httpRequestsPerSecond(),
    },
    {
      name: "vektor_websocket_active_connections",
      help: "Currently open realtime WebSocket connections.",
      type: "gauge",
      value: activeWebSocketConnections,
    },
    {
      name: "vektor_spaces_total",
      help: "Number of active spaces.",
      type: "gauge",
      value: spaces,
    },
    {
      name: "vektor_users_total",
      help: "Number of registered users.",
      type: "gauge",
      value: users,
    },
    {
      name: "vektor_process_cpu_user_seconds_total",
      help: "Total user CPU time consumed by the process, in seconds.",
      type: "counter",
      value: cpu.user / 1e6,
    },
    {
      name: "vektor_process_cpu_system_seconds_total",
      help: "Total system CPU time consumed by the process, in seconds.",
      type: "counter",
      value: cpu.system / 1e6,
    },
    {
      name: "vektor_process_cpu_seconds_total",
      help: "Total CPU time (user + system) consumed by the process, in seconds.",
      type: "counter",
      value: (cpu.user + cpu.system) / 1e6,
    },
    {
      name: "vektor_process_cpu_utilization_ratio",
      help: `Rolling ${MONITOR_WINDOW_SECONDS}s CPU usage as a fraction of one core (1.0 = one core fully busy).`,
      type: "gauge",
      value: rollingCpuUtilizationRatio(),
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
      value: rollingEventLoopDelayMaxSeconds(),
    },
    {
      name: "vektor_memory_rss_bytes",
      help: "Resident set size (total memory allocated for the process).",
      type: "gauge",
      value: memory.rss,
    },
    {
      name: "vektor_memory_heap_total_bytes",
      help: "Total size of the V8 heap.",
      type: "gauge",
      value: memory.heapTotal,
    },
    {
      name: "vektor_memory_heap_used_bytes",
      help: "Used size of the V8 heap.",
      type: "gauge",
      value: memory.heapUsed,
    },
    {
      name: "vektor_memory_external_bytes",
      help: "Memory used by C++ objects bound to JavaScript objects.",
      type: "gauge",
      value: memory.external,
    },
    {
      name: "vektor_memory_array_buffers_bytes",
      help: "Memory allocated for ArrayBuffers and SharedArrayBuffers.",
      type: "gauge",
      value: memory.arrayBuffers,
    },
    {
      name: "vektor_space_databases_open",
      help: "Space database connections held open. Each local one owns worker threads.",
      type: "gauge",
      value: (await corePlatform()).openSpaceCount(),
    },
    {
      name: "vektor_job_queue_active",
      help: "Job executions currently holding a worker slot.",
      type: "gauge",
      value: jobQueue.active,
    },
    {
      name: "vektor_job_queue_waiting",
      help: "Job executions waiting for a free worker slot.",
      type: "gauge",
      value: jobQueue.waiting,
    },
    {
      name: "vektor_jobs_queued_total",
      help: "Total number of job executions queued since start.",
      type: "counter",
      value: jobQueue.queuedTotal,
    },
    {
      name: "vektor_jobs_succeeded_total",
      help: "Total number of job executions that completed successfully since start.",
      type: "counter",
      value: jobQueue.succeededTotal,
    },
    {
      name: "vektor_jobs_failed_total",
      help: "Total number of job executions that failed, were cancelled, or timed out since start.",
      type: "counter",
      value: jobQueue.failedTotal,
    },
    {
      name: "vektor_workflow_runs_active",
      help: "Workflow runs currently executing in-process.",
      type: "gauge",
      value: activeRuns.size,
    },
    ...opStatsMetrics(),
  ];
}

export const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

export async function renderPrometheusMetrics(platform: Platform): Promise<string> {
  const lines: string[] = [];
  const seenNames = new Set<string>();
  for (const metric of await collectMetrics(platform)) {
    if (!seenNames.has(metric.name)) {
      seenNames.add(metric.name);
      lines.push(`# HELP ${metric.name} ${metric.help}`);
      lines.push(`# TYPE ${metric.name} ${metric.type}`);
    }
    const labels = metric.labels ? formatLabels(metric.labels) : "";
    lines.push(`${metric.name}${labels} ${metric.value}`);
  }
  return `${lines.join("\n")}\n`;
}
