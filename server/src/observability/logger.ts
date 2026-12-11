import { flushErrorReports, recordErrorReport } from "./errorReport.ts";
import { flushOtlpLogs, type LogLevel, recordOtlpLog, serializeError } from "./otlp.ts";

function serializeAttributeValue(value: unknown): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  if (value instanceof Error) {
    return serializeError(value);
  }

  return value;
}

function formatConsoleMessage(
  message: string,
  attributes?: Record<string, unknown>,
): string {
  if (!attributes || Object.keys(attributes).length === 0) {
    return message;
  }

  const parts: string[] = [];
  for (const [key, value] of Object.entries(attributes)) {
    const serializedValue = serializeAttributeValue(value);
    if (
      serializedValue === null ||
      serializedValue === undefined ||
      typeof serializedValue === "string" ||
      typeof serializedValue === "number" ||
      typeof serializedValue === "boolean"
    ) {
      parts.push(`${key}=${JSON.stringify(serializedValue)}`);
      continue;
    }

    try {
      parts.push(`${key}=${JSON.stringify(serializedValue)}`);
    } catch {
      parts.push(`${key}=${JSON.stringify(String(serializedValue))}`);
    }
  }

  return `${message} ${parts.join(" ")}`;
}

const FLUSH_INTERVAL_MS = 10;
const MAX_BUFFERED_LINES = 2000;
const LOG_SYNC = process.env.LOG_SYNC === "1";

const stdoutBuffer: string[] = [];
const stderrBuffer: string[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function writeBatch(stream: NodeJS.WriteStream, buffer: string[]): void {
  if (buffer.length === 0) return;
  const chunk = `${buffer.join("\n")}\n`;
  buffer.length = 0;
  try {
    stream.write(chunk);
  } catch {}
}

function flushLogs(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  writeBatch(process.stdout, stdoutBuffer);
  writeBatch(process.stderr, stderrBuffer);
}

function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(flushLogs, FLUSH_INTERVAL_MS);
  flushTimer.unref?.();
}

function enqueue(buffer: string[], line: string): void {
  if (LOG_SYNC) {
    buffer.push(line);
    flushLogs();
    return;
  }
  buffer.push(line);
  if (buffer.length >= MAX_BUFFERED_LINES) {
    flushLogs();
  } else {
    scheduleFlush();
  }
}

if (typeof process !== "undefined" && typeof process.on === "function") {
  process.on("beforeExit", () => {
    flushLogs();
    void flushOtlpLogs();
  });
  process.on("exit", flushLogs);
}

function log(
  level: LogLevel,
  buffer: string[],
  message: string,
  attributes?: Record<string, unknown>,
): void {
  enqueue(buffer, formatConsoleMessage(message, attributes));
  recordOtlpLog(level, message, attributes);
}

export const appLogger = {
  debug(message: string, attributes?: Record<string, unknown>) {
    log("debug", stdoutBuffer, message, attributes);
  },
  info(message: string, attributes?: Record<string, unknown>) {
    log("info", stdoutBuffer, message, attributes);
  },
  warn(message: string, attributes?: Record<string, unknown>) {
    log("warn", stderrBuffer, message, attributes);
  },
  error(message: string, attributes?: Record<string, unknown>) {
    log("error", stderrBuffer, message, attributes);
    recordErrorReport(message, attributes);
  },
  async flush(): Promise<void> {
    flushLogs();
    await Promise.all([flushOtlpLogs(), flushErrorReports()]);
  },
};
