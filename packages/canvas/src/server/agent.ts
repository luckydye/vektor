import {
  applyCanvasOperations as applyOpsSync,
  CanvasEditError,
  describeCanvas as describeSync,
} from "#canvas-lib/agent/format.ts";
import {
  type StoredSnapshot,
  sceneShapes,
  sceneStrokes,
} from "#canvas-lib/agent/model.ts";
import { CANVAS_OPERATION_SCHEMA } from "#canvas-lib/agent/schema.ts";
import { renderModelPng } from "#canvas-lib/model/render.ts";
import { decodePng, encodePng, type Raster } from "#canvas-lib/raster/rasterizer.ts";
import { renderScene, type SceneShape } from "#canvas-lib/raster/scene.ts";
import { serverFonts } from "#canvas-lib/raster/text.ts";
import { imageCrop } from "#canvas-lib/render/shapeGeometry.ts";
import type { CanvasSnapshot } from "./snapshot.ts";

export { CANVAS_OPERATION_SCHEMA, CanvasEditError };

export class CanvasRenderError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "CanvasRenderError";
    this.status = status;
  }
}

export interface CanvasRenderOptions {
  elementId?: string;
  elementIds?: string[];
  frameId?: string;
  region?: { x: number; y: number; width: number; height: number };
  scale?: number;
  maxSide?: number;
  ids?: boolean;
  idLabels?: ReadonlyMap<string, string>;
  loadImage?: (
    src: string,
    size: { width: number; height: number },
  ) => Promise<Uint8Array | null>;
  loadModel?: (src: string) => Promise<Uint8Array | null>;
}

export interface CanvasRenderResult {
  png: Uint8Array;
  scale: number;
  region: { x: number; y: number; width: number; height: number };
}

function asStored(snapshot: CanvasSnapshot): StoredSnapshot {
  return snapshot as unknown as StoredSnapshot;
}

export async function describeCanvas(snapshot: CanvasSnapshot) {
  return describeSync(asStored(snapshot), await serverFonts());
}

export async function applyCanvasOperations(
  snapshot: CanvasSnapshot,
  operations: Parameters<typeof applyOpsSync>[1],
) {
  const result = applyOpsSync(asStored(snapshot), operations, await serverFonts());
  return {
    ...result,
    snapshot: result.snapshot as unknown as CanvasSnapshot,
  };
}

export async function renderCanvasPng(
  snapshot: CanvasSnapshot,
  options: CanvasRenderOptions = {},
): Promise<CanvasRenderResult> {
  const stored = asStored(snapshot);
  const faces = await serverFonts();
  const shapes = sceneShapes(stored, faces);
  const maxSide = options.maxSide ?? 2000;

  let visibleShapes: SceneShape[] = shapes;
  let visibleStrokes = sceneStrokes(stored);
  let region: { x: number; y: number; width: number; height: number };

  if (options.elementIds && options.elementIds.length > 0) {
    const byId = new Map(shapes.map((shape) => [shape.id, shape]));
    const targets = options.elementIds
      .map((id) => byId.get(id))
      .filter((shape): shape is SceneShape => shape !== undefined);
    if (targets.length === 0) throw new CanvasRenderError("Elements not found", 404);
    const gap = 40;
    const cellW = Math.max(...targets.map((t) => Math.max(1, t.frame.width)));
    const cellH = Math.max(...targets.map((t) => Math.max(1, t.frame.height)));
    const cols = Math.max(
      1,
      Math.min(targets.length, Math.ceil(Math.sqrt((targets.length * cellH) / cellW))),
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
  } else if (options.elementId) {
    const target = shapes.find((shape) => shape.id === options.elementId);
    if (!target)
      throw new CanvasRenderError(`Element ${options.elementId} not found`, 404);
    visibleShapes = [target];
    visibleStrokes = [];
    region = {
      x: target.frame.x,
      y: target.frame.y,
      width: target.frame.width,
      height: target.frame.height,
    };
  } else if (options.frameId) {
    const frame = shapes.find((shape) => shape.id === options.frameId);
    if (!frame) throw new CanvasRenderError(`Element ${options.frameId} not found`, 404);
    region = {
      x: frame.frame.x,
      y: frame.frame.y,
      width: frame.frame.width,
      height: frame.frame.height,
    };
  } else if (options.region) {
    region = options.region;
  } else {
    const bounds = describeSync(stored, faces).bounds ?? {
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

  if (region.width <= 0 || region.height <= 0) {
    throw new CanvasRenderError("The region is empty", 400);
  }

  const maxScale = Math.min(maxSide / region.width, maxSide / region.height);
  const scale = Math.min(options.scale ?? Math.min(1, maxScale), maxScale);

  const images = new Map<string, Raster>();
  if (options.loadImage || options.loadModel) {
    const targets = new Map<
      string,
      {
        kind: "image" | "model";
        width: number;
        height: number;
        yaw?: number;
        pitch?: number;
      }
    >();
    for (const shape of visibleShapes) {
      if (shape.type !== "image" && shape.type !== "model") continue;
      if (shape.type === "image" && !options.loadImage) continue;
      if (shape.type === "model" && !options.loadModel) continue;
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
      const crop = imageCrop(shape.data);
      const width = Math.max(1, Math.ceil((frame.width / crop.width) * scale));
      const height = Math.max(1, Math.ceil((frame.height / crop.height) * scale));
      const existing = targets.get(src);
      const yaw = typeof shape.data.yaw === "number" ? shape.data.yaw : undefined;
      const pitch = typeof shape.data.pitch === "number" ? shape.data.pitch : undefined;
      if (!existing || width > existing.width || height > existing.height) {
        targets.set(src, {
          kind: shape.type,
          width: Math.max(width, existing?.width ?? 0),
          height: Math.max(height, existing?.height ?? 0),
          yaw,
          pitch,
        });
      }
    }
    const { loadImage, loadModel } = options;
    await Promise.all(
      [...targets.entries()].map(async ([src, target]) => {
        try {
          let pngBytes: Uint8Array | null = null;
          if (target.kind === "image" && loadImage) {
            pngBytes = await loadImage(src, target);
          } else if (target.kind === "model" && loadModel) {
            const modelBytes = await loadModel(src);
            if (modelBytes) {
              pngBytes = await renderModelPng(modelBytes, {
                view: "iso",
                yaw: target.yaw,
                pitch: target.pitch,
                width: Math.min(512, Math.max(120, target.width)),
                height: Math.min(512, Math.max(120, target.height)),
              });
            }
          }
          if (!pngBytes) return;
          const raster = decodePng(pngBytes);
          if (raster) images.set(src, raster);
        } catch {
          // Fall back to placeholder card when an image or model cannot be decoded.
        }
      }),
    );
  }

  const raster = await renderScene({
    shapes: visibleShapes,
    strokes: visibleStrokes,
    region,
    scale,
    ids: options.ids,
    idLabels: options.idLabels,
    images,
  });

  return {
    png: encodePng(raster),
    scale,
    region,
  };
}
