import { badRequestResponse, requireUser, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { appLogger } from "#observability/logger.ts";
import { SsrfError } from "#utils/ssrf.ts";

const ALLOWED_CONTENT_TYPE_PREFIXES = ["video/", "audio/"];
const ALLOWED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/svg+xml",
]);

const HEADERS_TO_FORWARD = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
];

const REJECTED_MESSAGE = "URL cannot be proxied as media";
const MAX_PROXY_BYTES = 50 * 1024 * 1024;
const HEADER_TIMEOUT_MS = 15_000;
const TRANSFER_TIMEOUT_MS = 60_000;

function redactForLog(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "<unparseable>";
  }
}

function rejectMedia(url: string, reason: string): Response {
  appLogger.warn("proxy-media refused a URL", { url: redactForLog(url), reason });
  return badRequestResponse(REJECTED_MESSAGE);
}

function cappedMediaStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  onDone: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let received = 0;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    onDone();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
          return;
        }
        received += value.byteLength;
        if (received > maxBytes) {
          await reader.cancel().catch(() => {});
          finish();
          controller.error(new Error("Proxied media exceeded size limit"));
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason).catch(() => {});
    },
  });
}

/**
 * Proxy a remote media file
 *
 * Fetches an external raster image, video or audio file on the server's behalf so a document can embed it without leaking the reader's address. Requires a session.
 *
 * @tag Media
 * @query url! Absolute media URL.
 * @media any
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    requireUser(context);

    const url = new URL(context.req.url).searchParams.get("url");
    if (!url) throw badRequestResponse("url parameter is required");

    try {
      new URL(url);
    } catch {
      throw badRequestResponse("Invalid URL");
    }

    const upstreamHeaders: Record<string, string> = {
      "User-Agent": "Mozilla/5.0 (compatible; VektorBot/1.0)",
    };
    const range = context.req.raw.headers.get("range");
    if (range) upstreamHeaders.Range = range;

    const controller = new AbortController();
    const headerTimeout = setTimeout(() => controller.abort(), HEADER_TIMEOUT_MS);
    const signal = AbortSignal.any([controller.signal, context.req.raw.signal]);

    let upstream: Response;
    try {
      upstream = await context.var.services.fetch(url, {
        method: "GET",
        signal,
        headers: upstreamHeaders,
      });
    } catch (error) {
      if (error instanceof SsrfError) throw rejectMedia(url, error.message);
      throw error;
    } finally {
      clearTimeout(headerTimeout);
    }

    const contentType = upstream.headers.get("content-type") ?? "";
    const mediaType = contentType.split(";")[0].trim().toLowerCase();
    if (
      !ALLOWED_IMAGE_TYPES.has(mediaType) &&
      !ALLOWED_CONTENT_TYPE_PREFIXES.some((p) => mediaType.startsWith(p))
    ) {
      await upstream.body?.cancel().catch(() => {});
      throw rejectMedia(url, `content-type "${contentType}" is not media`);
    }

    const declaredLength = Number(upstream.headers.get("content-length") ?? "");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_PROXY_BYTES) {
      await upstream.body?.cancel().catch(() => {});
      throw rejectMedia(url, `content-length ${declaredLength} exceeds limit`);
    }

    const out = new Headers();
    for (const header of HEADERS_TO_FORWARD) {
      const value = upstream.headers.get(header);
      if (value) out.set(header, value);
    }
    out.set("cache-control", "public, max-age=3600, immutable");
    out.set("x-content-type-options", "nosniff");
    out.set("content-security-policy", "sandbox; default-src 'none'");
    out.set("access-control-allow-origin", "*");

    if (!upstream.body) {
      return new Response(null, { status: upstream.status, headers: out });
    }
    const transferTimeout = setTimeout(() => controller.abort(), TRANSFER_TIMEOUT_MS);
    const body = cappedMediaStream(upstream.body, MAX_PROXY_BYTES, () => {
      clearTimeout(transferTimeout);
    });
    return new Response(body, { status: upstream.status, headers: out });
  });
