import { config } from "#config";

const SEVERITY_NUMBERS = { debug: 5, info: 9, warn: 13, error: 17 } as const;

export type LogLevel = keyof typeof SEVERITY_NUMBERS;

const MAX_QUEUE_RECORDS = 2048;
const MAX_BATCH_RECORDS = 512;
const SCHEDULE_DELAY_MS = 1000;
const EXPORT_TIMEOUT_MS = 10_000;
const MAX_ATTRIBUTE_DEPTH = 5;

export function serializeError(error: Error): Record<string, unknown> {
  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
    ...(error.cause === undefined
      ? {}
      : {
          cause: error.cause instanceof Error ? serializeError(error.cause) : error.cause,
        }),
  };
}

type AnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number }
  | { arrayValue: { values: AnyValue[] } }
  | { kvlistValue: { values: KeyValue[] } };

interface KeyValue {
  key: string;
  value: AnyValue;
}

function toAnyValue(value: unknown, depth: number): AnyValue | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return { stringValue: String(value) };
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (value instanceof Error) return toAnyValue(serializeError(value), depth);
  if (value instanceof Date) return { stringValue: value.toISOString() };
  if (depth >= MAX_ATTRIBUTE_DEPTH) return { stringValue: String(value) };

  if (Array.isArray(value)) {
    const values: AnyValue[] = [];
    for (const entry of value) {
      const encoded = toAnyValue(entry, depth + 1);
      if (encoded) values.push(encoded);
    }
    return { arrayValue: { values } };
  }
  if (typeof value !== "object") return { stringValue: String(value) };

  return {
    kvlistValue: { values: toKeyValues(value as Record<string, unknown>, depth + 1) },
  };
}

function toKeyValues(source: Record<string, unknown>, depth = 0): KeyValue[] {
  const values: KeyValue[] = [];
  for (const [key, raw] of Object.entries(source)) {
    const value = toAnyValue(raw, depth);
    if (value) values.push({ key, value });
  }
  return values;
}

function encodeAttributes(attributes: Record<string, unknown> | undefined): KeyValue[] {
  if (!attributes) return [];

  const encoded = toKeyValues(attributes);
  const error = Object.values(attributes).find((value) => value instanceof Error);
  if (error instanceof Error) {
    encoded.push(
      { key: "exception.type", value: { stringValue: error.name } },
      { key: "exception.message", value: { stringValue: error.message } },
      { key: "exception.stacktrace", value: { stringValue: error.stack ?? "" } },
    );
  }
  return encoded;
}

interface OtlpConfig {
  endpoint: string;
  headers: Record<string, string>;
  resource: KeyValue[];
}

function parseHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const entry of raw?.split(",") ?? []) {
    const separator = entry.indexOf("=");
    const key = entry.slice(0, Math.max(separator, 0)).trim();
    if (separator <= 0 || !key) continue;
    const value = entry.slice(separator + 1).trim();
    try {
      headers[key] = decodeURIComponent(value);
    } catch {
      headers[key] = value;
    }
  }
  return headers;
}

let cachedConfig: OtlpConfig | null | undefined;

function getOtlpConfig(): OtlpConfig | null {
  if (cachedConfig !== undefined) return cachedConfig;

  const env = config();
  const baseEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!baseEndpoint) {
    cachedConfig = null;
    return cachedConfig;
  }

  cachedConfig = {
    endpoint: `${baseEndpoint.replace(/\/+$/, "")}/v1/logs`,
    headers: parseHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
    resource: toKeyValues({ "service.name": env.OTEL_SERVICE_NAME?.trim() || "vektor" }),
  };
  return cachedConfig;
}

interface OtlpLogRecord {
  timeUnixNano: string;
  severityNumber: number;
  severityText: string;
  body: { stringValue: string };
  attributes: KeyValue[];
}

const queue: OtlpLogRecord[] = [];
let exportTimer: ReturnType<typeof setTimeout> | null = null;
let inFlight: Promise<void> | null = null;

export function recordOtlpLog(
  level: LogLevel,
  message: string,
  attributes?: Record<string, unknown>,
): void {
  if (!getOtlpConfig()) return;

  if (queue.length >= MAX_QUEUE_RECORDS) {
    droppedRecords += 1;
    return;
  }

  queue.push({
    timeUnixNano: `${Date.now()}000000`,
    severityNumber: SEVERITY_NUMBERS[level],
    severityText: level.toUpperCase(),
    body: { stringValue: message },
    attributes: encodeAttributes(attributes),
  });

  if (queue.length >= MAX_BATCH_RECORDS) {
    void drainQueue();
  }
  scheduleExport();
}

function scheduleExport(): void {
  if (exportTimer) return;
  exportTimer = setTimeout(() => {
    exportTimer = null;
    void drainQueue();
  }, SCHEDULE_DELAY_MS);
  exportTimer.unref?.();
}

function drainQueue(): Promise<void> {
  if (inFlight) return inFlight;

  const otlpConfig = getOtlpConfig();
  if (!otlpConfig) return Promise.resolve();

  inFlight = (async () => {
    try {
      while (queue.length > 0) {
        await sendBatch(otlpConfig, queue.splice(0, MAX_BATCH_RECORDS));
      }
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

export async function flushOtlpLogs(): Promise<void> {
  if (!getOtlpConfig()) return;
  if (exportTimer) {
    clearTimeout(exportTimer);
    exportTimer = null;
  }
  await drainQueue();
}

async function sendBatch(
  otlpConfig: OtlpConfig,
  records: OtlpLogRecord[],
): Promise<void> {
  const payload = JSON.stringify({
    resourceLogs: [
      {
        resource: { attributes: otlpConfig.resource },
        scopeLogs: [{ scope: { name: "@vektorapp/server" }, logRecords: records }],
      },
    ],
  });

  try {
    const response = await fetch(otlpConfig.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...otlpConfig.headers },
      body: payload,
      signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
    });
    const detail = await response.text().catch(() => "");
    if (!response.ok) {
      reportExportFailure(
        `HTTP ${response.status} ${detail.slice(0, 200)}`,
        records.length,
      );
    }
  } catch (error) {
    reportExportFailure(String(error), records.length);
  }
}

const FAILURE_REPORT_INTERVAL_MS = 60_000;
let lastFailureReportMs = 0;
let droppedRecords = 0;

function reportExportFailure(reason: string, records: number): void {
  droppedRecords += records;

  const now = Date.now();
  if (now - lastFailureReportMs < FAILURE_REPORT_INTERVAL_MS) return;
  lastFailureReportMs = now;

  try {
    process.stderr.write(
      `OTLP log export failed: ${reason} droppedRecords=${droppedRecords}\n`,
    );
  } catch {}
}
