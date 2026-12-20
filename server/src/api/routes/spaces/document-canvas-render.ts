import { describeCanvas } from "@vektorapp/canvas/agent/format.ts";
import { sceneShapes, sceneStrokes } from "@vektorapp/canvas/agent/model.ts";
import { decodePng, encodePng, type Raster } from "@vektorapp/canvas/raster/rasterizer.ts";
import { renderScene, type SceneShape } from "@vektorapp/canvas/raster/scene.ts";
import { serverFonts } from "@vektorapp/canvas/raster/text.ts";
import { Permission } from "#acl/permissions.ts";
import { badRequestResponse, notFoundResponse, withApiErrorHandling } from "#api/http.ts";
import { canvasRequest } from "#api/routes/spaces/document-canvas.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { uploadKeyFromUrl } from "#files/uploads.ts";
import type { Platform } from "#platform/platform.ts";

const MAX_SIDE = 2000;
const MAX_FETCHED_IMAGE_BYTES = 20 * 1024 * 1024;

async function loadImageBytes(
  platform: Platform,
  spaceId: string,
  src: string,
): Promise<Buffer | null> {
  const key = uploadKeyFromUrl(spaceId, src);
  if (key) {
    const bytes = await platform.blobStore.read(spaceId, key);
    if (bytes) return bytes;
  }
  if (!/^https?:\/\//i.test(src)) return null;
  try {
    const response = await fetch(src, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_FETCHED_IMAGE_BYTES) return null;
    return bytes;
  } catch {
    return null;
  }
}

async function loadSceneImages(
  platform: Platform,
  spaceId: string,
  shapes: readonly SceneShape[],
  region: { x: number; y: number; width: number; height: number },
  scale: number,
): Promise<Map<string, Raster>> {
  const targets = new Map<string, { w: number; h: number }>();
  for (const shape of shapes) {
    if (shape.type !== "image") continue;
    const src = typeof shape.data.src === "string" ? shape.data.src : "";
    if (!src) continue;
    const { frame } = shape;
    if (
      frame.x + frame.width < region.x ||
      frame.x > region.x + region.width ||
      frame.y + frame.height < region.y ||
      frame.y > region.y + region.height
    ) {
      continue;
    }
    const w = Math.max(1, Math.ceil(frame.width * scale));
    const h = Math.max(1, Math.ceil(frame.height * scale));
    const existing = targets.get(src);
    if (!existing || w > existing.w || h > existing.h) {
      targets.set(src, {
        w: Math.max(w, existing?.w ?? 0),
        h: Math.max(h, existing?.h ?? 0),
      });
    }
  }
  const images = new Map<string, Raster>();
  if (targets.size === 0) return images;

  await Promise.all(
    [...targets.entries()].map(async ([src, size]) => {
      const bytes = await loadImageBytes(platform, spaceId, src);
      if (!bytes) return;
      let pngBytes: Uint8Array = bytes;
      try {
        pngBytes = await platform.imageTransformer.transform(bytes, {
          w: size.w,
          h: size.h,
          format: "png",
          quality: 90,
        });
      } catch {
        // Fall back to direct PNG decoding if native transform is unavailable.
      }
      const raster = decodePng(pngBytes);
      if (raster) images.set(src, raster);
    }),
  );
  return images;
}

export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const req = await canvasRequest(context, Permission.VIEWER);
    const snapshot = await req.snapshot();
    const query = new URL(context.req.url).searchParams;
    const faces = await serverFonts();
    const shapes = sceneShapes(snapshot, faces);
    const number = (key: string) => {
      const value = query.get(key);
      if (value === null) return undefined;
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) throw badRequestResponse(`${key} must be a number`);
      return parsed;
    };
    let region: { x: number; y: number; width: number; height: number };
    const elementId = query.get("element");
    const elementsParam = query.get("elements");
    const frameId = query.get("frame");
    let visibleShapes = shapes;
    let visibleStrokes = sceneStrokes(snapshot);
    if (elementsParam) {
      const requested = elementsParam
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      const byId = new Map(shapes.map((shape) => [shape.id, shape]));
      const targets = requested
        .map((id) => byId.get(id))
        .filter((shape): shape is SceneShape => shape !== undefined);
      if (targets.length === 0) throw notFoundResponse("Elements");
      const gap = 40;
      const cellW = Math.max(...targets.map((t) => Math.max(1, t.frame.width)));
      const cellH = Math.max(...targets.map((t) => Math.max(1, t.frame.height)));
      const cols = Math.max(
        1,
        Math.min(
          targets.length,
          Math.ceil(Math.sqrt((targets.length * cellH) / cellW)),
        ),
      );
      const rows = Math.ceil(targets.length / cols);
      visibleShapes = targets.map((target, index) => {
        const col = index % cols;
        const row = Math.floor(index / cols);
        return {
          ...target,
          frame: {
            ...target.frame,
            x: gap + col * (cellW + gap),
            y: gap + row * (cellH + gap),
            rotation: 0,
          },
        };
      });
      visibleStrokes = [];
      region = {
        x: 0,
        y: 0,
        width: gap + cols * (cellW + gap),
        height: gap + rows * (cellH + gap),
      };
    } else if (elementId) {
      const target = shapes.find((shape) => shape.id === elementId);
      if (!target) throw notFoundResponse(`Element ${elementId}`);
      visibleShapes = [target];
      visibleStrokes = [];
      region = {
        x: target.frame.x,
        y: target.frame.y,
        width: target.frame.width,
        height: target.frame.height,
      };
    } else if (frameId) {
      const frame = shapes.find((shape) => shape.id === frameId);
      if (!frame) throw notFoundResponse(`Element ${frameId}`);
      region = {
        x: frame.frame.x,
        y: frame.frame.y,
        width: frame.frame.width,
        height: frame.frame.height,
      };
    } else if (number("w") !== undefined) {
      region = {
        x: number("x") ?? 0,
        y: number("y") ?? 0,
        width: number("w") ?? 0,
        height: number("h") ?? 0,
      };
    } else {
      const bounds = describeCanvas(snapshot, faces).bounds ?? {
        x: 0,
        y: 0,
        w: 800,
        h: 600,
      };
      region = {
        x: bounds.x - 40,
        y: bounds.y - 60,
        width: bounds.w + 80,
        height: bounds.h + 100,
      };
    }
    if (region.width <= 0 || region.height <= 0)
      throw badRequestResponse("The region is empty");
    const maxScale = Math.min(MAX_SIDE / region.width, MAX_SIDE / region.height);
    const scale = Math.min(number("scale") ?? Math.min(1, maxScale), maxScale);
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
    const images = await loadSceneImages(
      req.store.platform,
      req.spaceId,
      visibleShapes,
      region,
      scale,
    );
    const raster = await renderScene({
      shapes: visibleShapes,
      strokes: visibleStrokes,
      region,
      scale,
      ids: query.get("ids") === "true",
      idLabels,
      images,
    });
    const png = encodePng(raster);
    return new Response(png as Uint8Array<ArrayBuffer>, {
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(png.byteLength),
        "Access-Control-Allow-Origin": "*",
        "X-Canvas-Scale": String(Math.round(scale * 1000) / 1000),
        "X-Canvas-Region": `${Math.round(region.x)},${Math.round(region.y)},${Math.round(region.width)},${Math.round(region.height)}`,
      },
    });
  }, "Failed to render canvas");
