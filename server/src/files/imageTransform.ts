import { blobs, transformCache } from "#files/blobs.ts";
import { mimeTypeForExtension } from "#files/fileTypes.ts";
import { TRANSFORMABLE_EXTENSIONS } from "#files/transformUrl.ts";
import { appLogger } from "#observability/logger.ts";
import type { ImageTransformer } from "#services/services.ts";
import { servedFileSecurityHeaders } from "#utils/csp.ts";

const ALLOWED_DIMENSIONS = [160, 320, 640, 960, 1280, 1920];
const OUTPUT_FORMATS = ["webp", "jpeg", "png"];
const QUALITY = 80;
const MAX_UNTRANSFORMED_BYTES = 2 * 1024 * 1024;

interface TransformParams {
  w: number;
  h: number;
  format: string;
}

function snapToPreset(value: number): number {
  if (value < 1) return 0;
  return ALLOWED_DIMENSIONS.reduce((best, preset) =>
    Math.abs(preset - value) < Math.abs(best - value) ? preset : best,
  );
}

/** Reads the requested transform; `null` when the query asks for none. */
function parseTransformParams(
  searchParams: URLSearchParams,
  extension: string,
): TransformParams | null {
  if (!TRANSFORMABLE_EXTENSIONS.has(extension)) return null;

  const width = Number(searchParams.get("w") ?? 0);
  const height = Number(searchParams.get("h") ?? 0);
  if (Number.isNaN(width) || Number.isNaN(height)) return null;

  const w = snapToPreset(width);
  const h = snapToPreset(height);
  const requested = searchParams.get("format") ?? "";
  const format = OUTPUT_FORMATS.includes(requested) ? requested : "";
  return w || h || format ? { w, h, format } : null;
}

function imageResponse(
  image: Buffer,
  extension: string,
  cacheControl = "private, max-age=3600",
): Response {
  return new Response(new Uint8Array(image), {
    status: 200,
    headers: {
      "Content-Type": mimeTypeForExtension(extension),
      "Content-Length": String(image.byteLength),
      "Cache-Control": cacheControl,
      ...servedFileSecurityHeaders(extension),
    },
  });
}

/** Serves a resized or converted upload; `null` when the query asks for no transform. */
export async function serveTransformed(
  imageTransformer: ImageTransformer,
  spaceId: string,
  path: string,
  extension: string,
  searchParams: URLSearchParams,
): Promise<Response | null> {
  const params = parseTransformParams(searchParams, extension);
  if (!params) return null;

  const { w, h, format } = params;
  const outputExtension = format === "jpeg" ? "jpg" : format || extension;
  const cacheKey = `${path}_${w}x${h}_${format || "orig"}_q${QUALITY}.${outputExtension}`;

  // The cache is purged after a delete, so only the original says whether the file still exists.
  const stat = await blobs.stat(spaceId, path);
  if (!stat) {
    return new Response("File not found", { status: 404 });
  }
  const MAX_TRANSFORM_INPUT_BYTES = 50 * 1024 * 1024;
  if (stat.size > MAX_TRANSFORM_INPUT_BYTES) {
    return new Response("Image too large to transform", { status: 413 });
  }

  const cached = await transformCache.read(spaceId, cacheKey);
  if (cached) return imageResponse(cached, outputExtension);

  const original = await blobs.read(spaceId, path);
  if (!original) return new Response("File not found", { status: 404 });

  const transformed = await imageTransformer
    .transform(original, { w, h, format, quality: QUALITY })
    .catch((error: unknown) => {
      appLogger.warn("Image transform failed", { spaceId, path, error });
      return null;
    });
  if (!transformed) {
    return original.byteLength > MAX_UNTRANSFORMED_BYTES
      ? new Response("Image could not be transformed", { status: 502 })
      : imageResponse(original, extension, "private, no-store");
  }

  await transformCache.put(spaceId, cacheKey, transformed).catch((error: unknown) => {
    appLogger.error("Failed to cache an image transform", { spaceId, cacheKey, error });
  });
  return imageResponse(transformed, outputExtension);
}

/** Removes everything derived from an upload, including its 3D model preview. */
export async function deleteCachedTransforms(
  spaceId: string,
  path: string,
): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await transformCache.list(spaceId, { prefix: path, cursor });
    for (const file of page.files) await transformCache.delete(spaceId, file.key);
    cursor = page.cursor;
  } while (cursor);
}
