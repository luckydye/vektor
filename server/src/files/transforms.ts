import { type ModelFormat, renderModelPng } from "@vektorapp/canvas/server";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { servedFileSecurityHeaders } from "#utils/csp.ts";
import { type BlobStore, containedKey, deletePrefix } from "./storage.ts";

export { withTransformParams } from "./transformUrl.ts";

import { TRANSFORMABLE_EXTENSIONS } from "./transformUrl.ts";

export { TRANSFORMABLE_EXTENSIONS };

interface TransformParams {
  w: number;
  h: number;
  format: "webp" | "jpeg" | "png" | null;
  quality: number;
}

const OUTPUT_FORMATS = new Set(["webp", "jpeg", "png"]);

const ALLOWED_DIMENSIONS = [160, 320, 640, 960, 1280, 1920];
const FIXED_QUALITY = 80;

const MAX_UNTRANSFORMED_FALLBACK = 2 * 1024 * 1024;

function snapToPreset(value: number, presets: number[]): number {
  if (value <= 0) return 0;
  return presets.reduce((best, preset) =>
    Math.abs(preset - value) < Math.abs(best - value) ? preset : best,
  );
}

const OUTPUT_MIME: Record<string, string> = {
  webp: "image/webp",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
};

export function parseTransformParams(
  searchParams: URLSearchParams,
  ext: string,
): TransformParams | null {
  if (!TRANSFORMABLE_EXTENSIONS.has(ext.toLowerCase())) return null;

  const wRaw = searchParams.get("w");
  const hRaw = searchParams.get("h");
  const formatRaw = searchParams.get("format");

  const w = wRaw
    ? snapToPreset(Math.max(0, Math.floor(Number(wRaw))), ALLOWED_DIMENSIONS)
    : 0;
  const h = hRaw
    ? snapToPreset(Math.max(0, Math.floor(Number(hRaw))), ALLOWED_DIMENSIONS)
    : 0;
  const format =
    formatRaw && OUTPUT_FORMATS.has(formatRaw)
      ? (formatRaw as TransformParams["format"])
      : null;
  const quality = FIXED_QUALITY;

  if (!w && !h && !format) return null;
  if ((wRaw && Number.isNaN(Number(wRaw))) || (hRaw && Number.isNaN(Number(hRaw))))
    return null;

  return { w, h, format, quality };
}

export function transformCacheKey(originalPath: string, params: TransformParams): string {
  const outputExt =
    params.format === "jpeg"
      ? "jpg"
      : params.format
        ? params.format
        : originalPath.split(".").pop()?.toLowerCase();

  const suffix = `_${params.w}x${params.h}_${params.format ?? "orig"}_q${params.quality}.${outputExt}`;
  return originalPath + suffix;
}

export async function applyTransform(
  platform: Platform,
  input: Buffer,
  params: TransformParams,
): Promise<Buffer | null> {
  try {
    return await platform.imageTransformer.transform(input, {
      w: params.w,
      h: params.h,
      format: params.format ?? "",
      quality: params.quality,
    });
  } catch (e) {
    appLogger.error("[transforms] native transform failed — serving original", {
      error: e,
    });
    return null;
  }
}

async function deleteTransformVariants(
  platform: Platform,
  spaceId: string,
  originalPath: string,
): Promise<void> {
  await deletePrefix(platform.transformCache, spaceId, originalPath);
}

const purging = new Set<string>();

export function queueTransformPurge(
  platform: Platform,
  spaceId: string,
  originalPath: string,
): void {
  const key = `${spaceId}/${originalPath}`;
  if (purging.has(key)) return;
  purging.add(key);

  const timer = setTimeout(() => {
    void deleteTransformVariants(platform, spaceId, originalPath)
      .catch((error) => {
        appLogger.warn("Failed to purge transform variants", {
          error,
          spaceId,
          path: originalPath,
        });
      })
      .finally(() => purging.delete(key));
  }, 0);
  timer.unref?.();
}

const MODEL_EXTENSIONS = new Set<string>(["obj", "gltf", "glb"]);
const MAX_MODEL_PREVIEW_BYTES = 10 * 1024 * 1024;
const inFlightModelPreviews = new Map<string, Promise<Uint8Array | null>>();

export function isModelPreviewRequest(
  searchParams: URLSearchParams,
  ext: string,
): boolean {
  return searchParams.get("preview") === "1" && MODEL_EXTENSIONS.has(ext.toLowerCase());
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

  if (containedKey(spaceId, cacheKey) === null) {
    return new Response("Invalid path", { status: 400 });
  }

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
        appLogger.warn("[transforms] failed to render 3D model preview", {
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

export async function serveTransformed(
  platform: Platform,
  spaceId: string,
  originalPath: string,
  params: TransformParams,
  storage: BlobStore,
): Promise<Response> {
  const cache = platform.transformCache;
  const cacheKey = transformCacheKey(originalPath, params);

  if (containedKey(spaceId, cacheKey) === null) {
    return new Response("Invalid path", { status: 400 });
  }

  const outputExt = cacheKey.split(".").pop()!;
  const mimeType = OUTPUT_MIME[outputExt] ?? "image/jpeg";

  const responseHeaders = (contentLength: number): Record<string, string> => ({
    "Content-Type": mimeType,
    "Content-Length": String(contentLength),
    "Cache-Control": "private, max-age=3600",
    ...servedFileSecurityHeaders(outputExt),
  });

  const cached = await cache.read(spaceId, cacheKey);
  if (cached) {
    return new Response(new Uint8Array(cached), {
      status: 200,
      headers: responseHeaders(cached.byteLength),
    });
  }

  const original = await storage.read(spaceId, originalPath);
  if (!original) {
    return new Response("File not found", { status: 404 });
  }

  const buffer = await applyTransform(platform, original, params);

  if (!buffer) {
    const origExt = originalPath.split(".").pop()?.toLowerCase() ?? "";

    if (original.byteLength > MAX_UNTRANSFORMED_FALLBACK) {
      appLogger.warn("[transforms] transform failed and the original is too large", {
        originalPath,
        bytes: original.byteLength,
      });
      return new Response("Image could not be transformed", { status: 502 });
    }

    return new Response(new Uint8Array(original), {
      status: 200,
      headers: {
        "Content-Type": OUTPUT_MIME[origExt] ?? "application/octet-stream",
        "Content-Length": String(original.byteLength),
        "Cache-Control": "private, no-store",
        ...servedFileSecurityHeaders(origExt),
      },
    });
  }

  try {
    await cache.put(spaceId, cacheKey, buffer, mimeType);
  } catch (err) {
    appLogger.error("Failed to write transform cache", { spaceId, cacheKey, error: err });
  }

  return new Response(new Uint8Array(buffer), {
    status: 200,
    headers: responseHeaders(buffer.byteLength),
  });
}
