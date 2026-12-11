import { appendFileSync, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { config } from "#config";
import pkg from "#package.json" with { type: "json" };

// Reports go to the same metrics endpoint as the VM UI's "Send Error" button:
// the query string lands in the stock nginx access log, where grep finds it
// across deployments. A copy also stays in <data dir>/errors.log.
const DEFAULT_ENDPOINT = "http://metrics.lkydy.dev/report";
const REPORT_TIMEOUT_MS = 10_000;
const DEDUPE_WINDOW_MS = 5 * 60_000;
const MAX_REMOTE_REPORTS_PER_MINUTE = 20;
// nginx caps a request line at 8 KB and percent-encoding can triple the text,
// so the remote copy is short; errors.log keeps the full error.
const MAX_REMOTE_ERROR_LENGTH = 2000;
const FAILURE_REPORT_INTERVAL_MS = 60_000;
const MAX_TRACKED_ERRORS = 5000;

type AppConfig = ReturnType<typeof config>;

interface TrackedError {
  lastReportAt: number;
  pending: number;
}

const tracked = new Map<string, TrackedError>();
const inFlight = new Set<Promise<void>>();
let reportingStarted = false;
let minuteStartedAt = 0;
let minuteReports = 0;
let lastFailureAt = 0;

function reportFailure(detail: string): void {
  const now = Date.now();
  if (now - lastFailureAt < FAILURE_REPORT_INTERVAL_MS) return;
  lastFailureAt = now;
  try {
    process.stderr.write(`Error report failed: ${detail}\n`);
  } catch {}
}

function errorDetail(error: Error, prefix = ""): string[] {
  const lines = [`${prefix}${error.name}: ${error.message}`];
  if (error.stack) lines.push(error.stack);
  if (error.cause instanceof Error) {
    lines.push(...errorDetail(error.cause, "Caused by: "));
  }
  return lines;
}

function attributeContext(
  attributes: Record<string, unknown> | undefined,
): string | undefined {
  if (!attributes) return undefined;

  const context: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value instanceof Error) continue;
    context[key] = value;
  }
  if (Object.keys(context).length === 0) return undefined;

  try {
    return JSON.stringify(context);
  } catch {
    return String(context);
  }
}

function errorText(
  message: string,
  attributes: Record<string, unknown> | undefined,
): string {
  const lines = [message];
  for (const value of Object.values(attributes ?? {})) {
    if (value instanceof Error) lines.push(...errorDetail(value));
  }
  const context = attributeContext(attributes);
  if (context) lines.push(`context: ${context}`);
  return lines.join("\n");
}

function signature(
  message: string,
  attributes: Record<string, unknown> | undefined,
  text: string,
): string {
  for (const value of Object.values(attributes ?? {})) {
    if (value instanceof Error) {
      const frame = value.stack
        ?.split("\n")
        .find((line) => line.trim().startsWith("at "));
      if (frame) {
        return `${message}\n${value.name}: ${value.message}\n${frame.trim()}`;
      }
    }
  }

  // Response logs carry a varying duration, so key them by what was served.
  const path = attributes?.path;
  const status = attributes?.statusCode;
  if (typeof path === "string") {
    return typeof status === "number"
      ? `${message}\n${status}\n${path}`
      : `${message}\n${path}`;
  }
  return text.slice(0, 500);
}

function machineName(env: AppConfig): string {
  return env.ERROR_REPORT_MACHINE?.trim() || hostname();
}

function reportsEnabled(env: AppConfig): boolean {
  if (env.NODE_ENV === "test") return false;
  const raw = env.ERROR_REPORTS?.trim();
  return raw !== "0" && raw !== "false";
}

function remoteText(text: string): string {
  if (text.length <= MAX_REMOTE_ERROR_LENGTH) return text;
  return `${text.slice(0, MAX_REMOTE_ERROR_LENGTH)}\n[truncated]`;
}

function takeRemoteSlot(now: number): boolean {
  if (now - minuteStartedAt >= 60_000) {
    minuteStartedAt = now;
    minuteReports = 0;
  }
  if (minuteReports >= MAX_REMOTE_REPORTS_PER_MINUTE) return false;
  minuteReports += 1;
  return true;
}

function pruneTracked(now: number): void {
  if (tracked.size <= MAX_TRACKED_ERRORS) return;
  for (const [key, entry] of tracked) {
    if (now - entry.lastReportAt >= DEDUPE_WINDOW_MS && entry.pending === 0) {
      tracked.delete(key);
    }
  }
}

function writeLocal(line: string, env: AppConfig): void {
  const directory = resolve(env.DATA_DIR?.trim() || "data");
  const path = join(directory, "errors.log");
  try {
    mkdirSync(directory, { recursive: true });
    appendFileSync(path, `${line}\n`, "utf8");
  } catch (error) {
    reportFailure(
      `failed to write ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function localLine(text: string, occurrences: number, env: AppConfig): string {
  const site = env.SITE_URL?.trim();
  const line = {
    error: text,
    machine: machineName(env),
    site,
    version: pkg.version,
    os: process.platform,
    arch: process.arch,
    reported_at: Date.now() / 1000,
    occurrences,
  };
  return JSON.stringify(line);
}

function sendRemote(
  text: string,
  occurrences: number,
  env: AppConfig,
  reportedAt: number,
): void {
  const endpoint =
    env.ERROR_REPORT_URL === undefined
      ? DEFAULT_ENDPOINT
      : env.ERROR_REPORT_URL.trim();
  if (!endpoint) return;

  const url = new URL(endpoint);
  const site = env.SITE_URL?.trim();
  url.searchParams.set("error", remoteText(text));
  url.searchParams.set("machine", machineName(env));
  url.searchParams.set("version", pkg.version);
  url.searchParams.set("os", process.platform);
  url.searchParams.set("arch", process.arch);
  url.searchParams.set("reported_at", reportedAt.toFixed(3));
  url.searchParams.set("occurrences", String(occurrences));
  if (site) url.searchParams.set("site", site);

  const token = env.ERROR_REPORT_TOKEN?.trim();
  const request = fetch(url, {
    method: "POST",
    headers: token ? { authorization: `Bearer ${token}` } : undefined,
    signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
  }).then(
    (response) => {
      if (!response.ok) reportFailure(`HTTP ${response.status} from ${endpoint}`);
    },
    (error) => {
      reportFailure(error instanceof Error ? error.message : String(error));
    },
  );
  inFlight.add(request);
  void request.finally(() => inFlight.delete(request));
}

/** Waits for reports in flight, so shutdown does not drop the last one. */
export async function flushErrorReports(): Promise<void> {
  await Promise.allSettled([...inFlight]);
}

/** Turns on reporting for this process. The CLI imports the logger too. */
export function startErrorReporting(): void {
  reportingStarted = true;
}

/**
 * Reports an error logged at error level: appends it to `errors.log` in the data
 * directory and posts it to the central report endpoint, so deployments share
 * one searchable place for server failures. Repeats of the same error are
 * counted, not sent again within the dedupe window.
 */
export function recordErrorReport(
  message: string,
  attributes?: Record<string, unknown>,
): void {
  if (!reportingStarted) return;

  try {
    const now = Date.now();
    const text = errorText(message, attributes);
    const key = signature(message, attributes, text);

    const entry = tracked.get(key) ?? { lastReportAt: 0, pending: 0 };
    entry.pending += 1;
    tracked.set(key, entry);

    if (now - entry.lastReportAt < DEDUPE_WINDOW_MS) return;
    entry.lastReportAt = now;
    const occurrences = entry.pending;
    entry.pending = 0;
    pruneTracked(now);

    const env = config();
    writeLocal(localLine(text, occurrences, env), env);

    if (!reportsEnabled(env)) return;
    if (!takeRemoteSlot(now)) return;
    sendRemote(text, occurrences, env, now / 1000);
  } catch (error) {
    reportFailure(error instanceof Error ? error.message : String(error));
  }
}
