import { createHash, createHmac } from "node:crypto";
import { readXlsxRows } from "#utils/xlsx.ts";
import { createZipBuffer, unzipSync } from "#utils/zip.ts";
import type { CapabilityTable } from "./types.ts";

const BYTES_KEY = "__bytes";

export const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
const MAX_SLEEP_MS = 5 * 60 * 1000;

export function isBytesEnvelope(value: unknown): value is Record<string, string> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>)[BYTES_KEY] === "string"
  );
}

export function toBytes(data: Buffer | Uint8Array): Record<string, string> {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return { [BYTES_KEY]: buffer.toString("base64") };
}

export function asBuffer(value: unknown): Buffer<ArrayBuffer> {
  if (value === undefined || value === null) return Buffer.alloc(0);
  if (isBytesEnvelope(value)) return Buffer.from(value[BYTES_KEY], "base64");
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (Array.isArray(value)) return Buffer.from(value as number[]);
  return Buffer.from(String(value), "utf8");
}

export function asText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (isBytesEnvelope(value)) return asBuffer(value).toString("utf8");
  if (typeof value === "string") return value;
  return String(value);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function checkPayloadSize(bytes: number, what: string): void {
  if (bytes > MAX_PAYLOAD_BYTES) {
    throw new Error(
      `${what} is ${bytes} bytes, over the ${MAX_PAYLOAD_BYTES} byte limit`,
    );
  }
}

export async function describeResponse(
  response: Response,
  requestedUrl: string,
): Promise<Record<string, unknown>> {
  const bytes = Buffer.from(await response.arrayBuffer());
  checkPayloadSize(bytes.byteLength, `response from ${requestedUrl}`);

  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() !== "set-cookie") headers[key] = value;
  });

  return {
    status: response.status,
    statusText: response.statusText,
    url: response.url || requestedUrl,
    redirected: response.redirected,
    headers,
    setCookies: response.headers.getSetCookie?.() ?? [],
    body: toBytes(bytes),
  };
}

export function createPortableCapabilities(
  request: (url: string, init: RequestInit & { method: string }) => Promise<Response>,
  signal?: AbortSignal,
): CapabilityTable {
  return {
    sleep: ((ms: unknown) =>
      new Promise<null>((resolve, reject) => {
        const delay = Math.min(Math.max(0, Number(ms) || 0), MAX_SLEEP_MS);
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve(null);
        }, delay);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error("cancelled"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      })) as never,

    fetch: (async (rawUrl: unknown, rawInit: unknown) => {
      const url = new URL(String(rawUrl));

      const init = asRecord(rawInit);
      const method = String(init.method ?? "GET").toUpperCase();
      const body =
        init.body === null || init.body === undefined
          ? undefined
          : isBytesEnvelope(init.body)
            ? asBuffer(init.body)
            : String(init.body);

      const response = await request(url.href, {
        method,
        headers: Object.fromEntries(
          Object.entries(asRecord(init.headers)).map(([k, v]) => [k, String(v)]),
        ),
        body,
        ...(init.redirect === "manual" ? { redirect: "manual" as const } : {}),
        signal,
      });

      return await describeResponse(response, url.href);
    }) as never,

    hash: ((algorithm: unknown, data: unknown) =>
      createHash(String(algorithm ?? "sha256"))
        .update(asBuffer(data))
        .digest("hex")) as never,

    hmac: ((algorithm: unknown, key: unknown, data: unknown, encoding: unknown) => {
      const digest = createHmac(String(algorithm ?? "sha256"), asBuffer(key))
        .update(asBuffer(data))
        .digest();
      return String(encoding ?? "bytes") === "hex"
        ? digest.toString("hex")
        : toBytes(digest);
    }) as never,

    zipRead: ((bytes: unknown) => {
      const archive = unzipSync(new Uint8Array(asBuffer(bytes)));
      return {
        entries: Object.entries(archive).map(([name, data]) => ({
          name,
          data: toBytes(data),
        })),
      };
    }) as never,

    zipWrite: ((rawEntries: unknown) => {
      const entries = Array.isArray(rawEntries) ? rawEntries : [];
      return toBytes(
        createZipBuffer(
          entries.map((entry) => {
            const { name, data } = asRecord(entry);
            return { name: String(name), data: asBuffer(data) };
          }),
        ),
      );
    }) as never,

    spreadsheetToRows: ((bytes: unknown, rawOptions: unknown) => {
      const options = asRecord(rawOptions);
      return readXlsxRows(new Uint8Array(asBuffer(bytes)), {
        cellDates: options.cellDates === true,
        raw: options.raw === true,
        blankRows: options.blankRows === true,
        sheet:
          typeof options.sheet === "string" || typeof options.sheet === "number"
            ? options.sheet
            : undefined,
      });
    }) as never,
  };
}
