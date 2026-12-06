import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Attribution } from "#acl/apps.ts";
import { config, getLocalOrigin } from "#config";
import { isSerializedDocumentType } from "#documents/types.ts";
import { applyTransform } from "#files/transforms.ts";
import { createJobToken } from "#jobs/jobToken.ts";
import { enqueueJobNotificationEmail } from "#notifications/enqueue.ts";
import type { Platform } from "#platform/platform.ts";
import {
  isLoopbackIp,
  isPrivateOrBlockedIp,
  type UrlValidator,
  urlHostname,
} from "#utils/ssrf.ts";
import { agentPrompt } from "./agentCapability.ts";
import { JobCache } from "./jobCache.ts";
import {
  asBuffer,
  asRecord,
  asText,
  checkPayloadSize,
  createPortableCapabilities,
  describeResponse,
  isBytesEnvelope,
  toBytes,
} from "./portable.ts";
import type { CapabilityTable } from "./types.ts";

const IMAGE_OUTPUT_FORMATS = new Set(["webp", "jpeg", "png"]);

export interface CapabilityContext {
  spaceId: string;
  jobId: string;
  initiatedByUserId: string | null;
  attribution: Attribution;
  onLog: (message: string) => void;
  signal?: AbortSignal;
  onRunner?: boolean;
  extra?: CapabilityTable;
}

export const assertEgressAllowed: UrlValidator = async (rawUrl) => {
  const url = new URL(rawUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`fetch: unsupported protocol "${url.protocol}"`);
  }
  if (config().JOB_FETCH_ALLOW_PRIVATE === "1") return { url, addresses: [] };

  const allowLoopback = config().JOB_FETCH_ALLOW_LOOPBACK === "1";
  const hostname = urlHostname(url);
  if (!allowLoopback && (hostname === "localhost" || hostname.endsWith(".localhost"))) {
    throw new Error(`fetch: ${url.hostname} is not reachable from a job`);
  }

  const addresses = isIP(hostname)
    ? [hostname]
    : (
        await lookup(hostname, { all: true }).catch(() => {
          throw new Error(`fetch: could not resolve ${url.hostname}`);
        })
      ).map((record) => record.address);

  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  for (const address of addresses) {
    if (allowLoopback && isLoopbackIp(address)) {
      if (port === new URL(getLocalOrigin()).port) {
        throw new Error(`fetch: ${url.host} is this instance, use apiFetch instead`);
      }
      continue;
    }
    if (isPrivateOrBlockedIp(address)) {
      throw new Error(
        `fetch: ${url.hostname} resolves to the private address ${address}, which jobs cannot reach`,
      );
    }
  }

  return { url, addresses: isIP(hostname) ? [] : addresses };
};

export interface Capabilities {
  table: CapabilityTable;
  dispose(): Promise<void>;
}

export function createCapabilities(
  platform: Platform,
  context: CapabilityContext,
): Capabilities {
  const { spaceId, jobId, initiatedByUserId, attribution, onLog, signal } = context;
  const host = context.onRunner ? null : platform.jobVm.hostCapabilities(signal);
  const cache = new JobCache(platform.jobCache, { kind: "job", spaceId, jobId });

  const origin = getLocalOrigin();
  const token = createJobToken(spaceId, initiatedByUserId ?? null, attribution);
  const spaceUrl = (path: string) => `${origin}/api/v1/spaces/${spaceId}${path}`;

  async function api(
    path: string,
    init: RequestInit & { headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const response = await fetch(spaceUrl(path), {
      ...init,
      headers: { ...(init.headers ?? {}), "X-Job-Token": token },
      signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => String(response.status));
      throw new Error(`${path} failed (${response.status}): ${detail}`);
    }
    return response;
  }

  const { fetch: guestFetch, ...portable } = createPortableCapabilities(
    (url, init) => platform.fetch(url, init, assertEgressAllowed),
    signal,
  );

  const table: CapabilityTable = {
    ...portable,
    ...(host && { fetch: guestFetch, ...host.table }),

    apiFetch: (async (rawPath: unknown, rawInit: unknown) => {
      const path = String(rawPath ?? "");
      if (!path.startsWith("/")) {
        throw new Error(`apiFetch: path must start with "/" (got "${path}")`);
      }

      const init = asRecord(rawInit);
      const method = String(init.method ?? "GET").toUpperCase();

      const response = await fetch(`${origin}${path}`, {
        method,
        headers: {
          ...Object.fromEntries(
            Object.entries(asRecord(init.headers))
              .filter(([k]) => k.toLowerCase() !== "x-forwarded-for")
              .map(([k, v]) => [k, String(v)]),
          ),
          "X-Job-Token": token,
          "X-Space-Id": spaceId,
        },
        body:
          init.body === null || init.body === undefined
            ? undefined
            : isBytesEnvelope(init.body)
              ? asBuffer(init.body)
              : String(init.body),
        signal,
      });

      return await describeResponse(response, `${origin}${path}`);
    }) as never,

    agentPrompt: ((text: unknown, options: unknown) => {
      const sessionId = (options as { sessionId?: unknown } | undefined)?.sessionId;
      if (sessionId !== undefined && typeof sessionId !== "string") {
        throw new Error("agentPrompt: options.sessionId must be a string");
      }
      return agentPrompt(String(text ?? ""), {
        origin,
        spaceId,
        token,
        sessionId,
        onLog,
        signal,
      });
    }) as never,

    imageMetadata: (async (bytes: unknown) =>
      platform.imageTransformer.metadata(asBuffer(bytes))) as never,

    imageTransform: (async (bytes: unknown, rawOptions: unknown) => {
      const options = asRecord(rawOptions);
      const input = asBuffer(bytes);
      checkPayloadSize(input.byteLength, "image input");
      const format = options.format ? String(options.format) : null;
      if (format !== null && !IMAGE_OUTPUT_FORMATS.has(format)) {
        throw new Error(`image.transform: "${format}" is not an output format`);
      }
      const quality = Math.min(100, Math.max(1, Number(options.quality) || 80));
      const out = await applyTransform(platform, input, {
        w: Math.max(0, Math.floor(Number(options.width) || 0)),
        h: Math.max(0, Math.floor(Number(options.height) || 0)),
        format: format as "webp" | "jpeg" | "png" | null,
        quality,
      });
      if (!out) throw new Error("image.transform: the input could not be transformed");
      return toBytes(out);
    }) as never,

    cacheGet: ((key: unknown) => cache.get(String(key))) as never,
    cacheSet: ((key: unknown, value: unknown, rawOptions: unknown) => {
      const { ttlMs } = asRecord(rawOptions);
      return cache.set(String(key), value, Number(ttlMs) || undefined).then(() => null);
    }) as never,
    cacheDelete: ((key: unknown) => cache.delete(String(key)).then(() => null)) as never,

    uploadArtifact: (async (filename: unknown, content: unknown, mimeType: unknown) => {
      const data = asBuffer(content);
      checkPayloadSize(data.byteLength, `artifact ${String(filename)}`);
      const query = new URLSearchParams({ filename: String(filename) });
      onLog(`upload ${String(filename)} (${data.byteLength} bytes)`);
      const response = await api(`/uploads?${query}`, {
        method: "POST",
        body: data,
        headers: {
          Origin: origin,
          "Content-Type": mimeType ? String(mimeType) : "application/octet-stream",
        },
      });
      return ((await response.json()) as { url: string }).url;
    }) as never,

    readDocument: (async (documentId: unknown) => {
      const response = await api(`/documents/${encodeURIComponent(String(documentId))}`);
      const body = (await response.json()) as { document: { content: string } };
      return body.document.content;
    }) as never,

    writeDocument: (async (documentId: unknown, content: unknown, type: unknown) => {
      const text = asText(content);
      const serialized = isSerializedDocumentType(type);
      await api(`/documents/${encodeURIComponent(String(documentId))}`, {
        method: "PUT",
        headers: {
          "Content-Type": serialized
            ? "application/json"
            : "text/markdown; charset=utf-8",
        },
        body: serialized ? JSON.stringify({ content: text }) : text,
      });
      return null;
    }) as never,

    createDocument: (async (content: unknown, rawOptions: unknown) => {
      const options =
        typeof rawOptions === "string" ? { title: rawOptions } : asRecord(rawOptions);
      const text = asText(content);
      const serialized = isSerializedDocumentType(options.type);
      const headers: Record<string, string> = serialized
        ? { "Content-Type": "application/json" }
        : { "Content-Type": "text/markdown; charset=utf-8" };
      if (!serialized && options.title) {
        headers["X-Document-Title"] = String(options.title);
      }
      if (!serialized && typeof options.type === "string") {
        headers["X-Document-Type"] = options.type;
      }
      const response = await api("/documents", {
        method: "POST",
        headers,
        body: serialized
          ? JSON.stringify({
              content: text,
              type: options.type,
              ...(options.title ? { properties: { title: String(options.title) } } : {}),
            })
          : text,
      });
      return ((await response.json()) as { document: unknown }).document;
    }) as never,

    searchDocuments: (async (query: unknown, limit: unknown) => {
      const params = new URLSearchParams({ q: String(query) });
      if (limit !== undefined && limit !== null) params.set("limit", String(limit));
      const response = await api(`/search?${params.toString()}`);
      return ((await response.json()) as { results: unknown }).results;
    }) as never,

    notifyInitiator: (async (documentId: unknown) => {
      if (!initiatedByUserId) {
        throw new Error(
          "notifyInitiator is unavailable for a job without an initiating user",
        );
      }
      const queued = await enqueueJobNotificationEmail(platform, {
        spaceId,
        documentId: String(documentId),
        actorId: initiatedByUserId,
      });
      onLog(`queued ${queued} job notification email(s)`);
      return queued;
    }) as never,

    getSecret: (async (name: unknown) => {
      const response = await api(`/secrets/${encodeURIComponent(String(name))}`);
      return ((await response.json()) as { value: unknown }).value;
    }) as never,

    ...context.extra,
  };

  return {
    table,
    dispose: async () => host?.dispose(),
  };
}
