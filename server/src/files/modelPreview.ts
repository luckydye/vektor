import { type ModelFormat, renderModelPng } from "@vektorapp/canvas/server";
import { MODEL_EXTENSIONS } from "#files/fileTypes.ts";
import type { BlobStore } from "#files/storage.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { servedFileSecurityHeaders } from "#utils/csp.ts";

const MAX_MODEL_PREVIEW_BYTES = 10 * 1024 * 1024;
const inFlightModelPreviews = new Map<string, Promise<Uint8Array | null>>();

export function isModelPreviewRequest(
  searchParams: URLSearchParams,
  ext: string,
): boolean {
  return searchParams.get("preview") === "1" && MODEL_EXTENSIONS.includes(ext.toLowerCase());
}

export async function serveModelPreview(
  platform: Platform,
  spaceId: string,
  originalPath: string,
  ext: string,
  storage: BlobStore,
): Promise<Response> {
  const cache = platform.transformCache;
  const cacheKey = `${originalPath}_model_preview.png`;

  const headers = (contentLength: number): Record<string, string> => ({
    "Content-Type": "image/png",
    "Content-Length": String(contentLength),
    "Cache-Control": "private, max-age=3600",
    ...servedFileSecurityHeaders("png"),
  });

  const cached = await cache.read(spaceId, cacheKey);
  if (cached) {
    return new Response(new Uint8Array(cached), {
      status: 200,
      headers: headers(cached.byteLength),
    });
  }

  const info = await storage.stat(spaceId, originalPath);
  if (!info) {
    return new Response("File not found", { status: 404 });
  }
  if (info.size > MAX_MODEL_PREVIEW_BYTES) {
    return new Response("Model is too large to preview", { status: 422 });
  }

  const flightKey = `${spaceId}/${cacheKey}`;
  let pending = inFlightModelPreviews.get(flightKey);
  if (!pending) {
    pending = (async () => {
      const original = await storage.read(spaceId, originalPath);
      if (!original) return null;
      try {
        const png = await renderModelPng(new Uint8Array(original), {
          format: ext.toLowerCase() as ModelFormat,
          width: 320,
          height: 220,
        });
        try {
          await cache.put(spaceId, cacheKey, Buffer.from(png), "image/png");
        } catch (err) {
          appLogger.error("Failed to write model preview cache", {
            spaceId,
            cacheKey,
            error: err,
          });
        }
        return png;
      } catch (err) {
        appLogger.warn("failed to render 3D model preview", {
          spaceId,
          originalPath,
          error: err,
        });
        return null;
      }
    })().finally(() => {
      inFlightModelPreviews.delete(flightKey);
    });
    inFlightModelPreviews.set(flightKey, pending);
  }

  const png = await pending;
  if (!png) {
    return new Response("Model preview could not be rendered", { status: 422 });
  }

  return new Response(png as Uint8Array<ArrayBuffer>, {
    status: 200,
    headers: headers(png.byteLength),
  });
}
