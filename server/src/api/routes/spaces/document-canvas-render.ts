import { CanvasRenderError, renderCanvasPng } from "@vektorapp/canvas/server";
import { Permission } from "#acl/permissions.ts";
import { badRequestResponse, notFoundResponse, withApiErrorHandling } from "#api/http.ts";
import { canvasRequest } from "#api/routes/spaces/document-canvas.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { uploadKeyFromUrl } from "#core/native/addon.ts";
import { blobs } from "#files/blobs.ts";
import type { SafeFetch } from "#utils/ssrf.ts";

const MAX_FETCHED_IMAGE_BYTES = 20 * 1024 * 1024;

async function loadImageBytes(
  safeFetch: SafeFetch,
  spaceId: string,
  src: string,
): Promise<Buffer | null> {
  const key = uploadKeyFromUrl(spaceId, src);
  if (key) {
    const bytes = await blobs.read(spaceId, key);
    if (bytes) return bytes;
  }
  if (!/^https?:\/\//i.test(src)) return null;
  try {
    const response = await safeFetch(src, {
      method: "GET",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_FETCHED_IMAGE_BYTES) return null;
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Render a canvas region as PNG
 *
 * Draws a frame (`frame=<id>`), a world region (`x, y, w, h`), or everything,
 * at `scale` (fitted to 1600×1200 when omitted). `ids=true` tags each element
 * with its id.
 *
 * @tag Documents
 * @jobToken
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const req = await canvasRequest(context, Permission.VIEWER);
    const snapshot = await req.snapshot();
    const query = new URL(context.req.url).searchParams;
    const number = (key: string) => {
      const value = query.get(key);
      if (value === null) return undefined;
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) throw badRequestResponse(`${key} must be a number`);
      return parsed;
    };

    const elementsParam = query.get("elements");
    const elementIds = elementsParam
      ? elementsParam
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean)
      : undefined;

    let idLabels: Map<string, string> | undefined;
    const rawAliases = query.get("aliases");
    if (rawAliases) {
      try {
        const parsed = JSON.parse(rawAliases) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          idLabels = new Map();
          for (const [alias, realId] of Object.entries(parsed)) {
            if (typeof realId === "string" && alias) idLabels.set(realId, alias);
          }
        }
      } catch {
        // Ignore malformed aliases param.
      }
    }

    const w = number("w");
    try {
      const { png, scale, region } = await renderCanvasPng(snapshot, {
        elementId: query.get("element") ?? undefined,
        elementIds,
        frameId: query.get("frame") ?? undefined,
        region:
          w !== undefined
            ? {
                x: number("x") ?? 0,
                y: number("y") ?? 0,
                width: w,
                height: number("h") ?? 0,
              }
            : undefined,
        scale: number("scale"),
        ids: query.get("ids") === "true",
        idLabels,
        loadImage: async (src, size) => {
          const bytes = await loadImageBytes(
            context.var.services.fetch,
            req.spaceId,
            src,
          );
          if (!bytes) return null;
          try {
            return await context.var.services.imageTransformer.transform(bytes, {
              w: size.width,
              h: size.height,
              format: "png",
              quality: 90,
            });
          } catch {
            return bytes;
          }
        },
        loadModel: async (src) => {
          const bytes = await loadImageBytes(
            context.var.services.fetch,
            req.spaceId,
            src,
          );
          return bytes ? new Uint8Array(bytes) : null;
        },
      });
      return new Response(png as Uint8Array<ArrayBuffer>, {
        headers: {
          "Content-Type": "image/png",
          "Content-Length": String(png.byteLength),
          "Access-Control-Allow-Origin": "*",
          "X-Canvas-Scale": String(Math.round(scale * 1000) / 1000),
          "X-Canvas-Region": `${Math.round(region.x)},${Math.round(region.y)},${Math.round(region.width)},${Math.round(region.height)}`,
        },
      });
    } catch (error) {
      if (error instanceof CanvasRenderError) {
        if (error.status === 404) throw notFoundResponse(error.message);
        throw badRequestResponse(error.message);
      }
      throw error;
    }
  }, "Failed to render canvas");
