import { drawImage, rectQuad } from "#canvas/render/primitives.ts";
import { type CanvasGpu, releaseTexture, withScissor } from "#canvas/render/webgl.ts";
import type { CanvasPoint, Rect } from "#canvas/runtime/geometry.ts";

export interface CanvasTile {
  image: ImageData;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasTileView {
  scale: number;
  dpr: number;
  visibleWorld: Rect;
}

export interface CanvasTileClip {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
}

export function releaseTileSurface(image: ImageData | null) {
  if (image) releaseTexture(image);
}

function rotateAbout(point: CanvasPoint, center: CanvasPoint, cos: number, sin: number) {
  const x = point.x - center.x;
  const y = point.y - center.y;
  return { x: center.x + x * cos - y * sin, y: center.y + x * sin + y * cos };
}

export function compositeTiles(
  gpu: CanvasGpu,
  origin: CanvasPoint,
  tiles: readonly (CanvasTile | null)[],
  clip: CanvasTileClip | null,
): void {
  const { transform: t } = gpu.view;
  const draw = (center: CanvasPoint | null) => {
    const cos = Math.cos(-(clip?.rotation ?? 0));
    const sin = Math.sin(-(clip?.rotation ?? 0));
    for (const tile of tiles) {
      if (!tile) continue;
      const quad = rectQuad(
        (origin.x + tile.x) * t.scale + t.dx,
        (origin.y + tile.y) * t.scale + t.dy,
        tile.width * t.scale,
        tile.height * t.scale,
      );
      if (quad.axisX.x <= 0 || quad.axisY.y <= 0) continue;
      drawImage(
        gpu,
        tile.image,
        center
          ? {
              origin: rotateAbout(quad.origin, center, cos, sin),
              axisX: rotateAbout(quad.axisX, { x: 0, y: 0 }, cos, sin),
              axisY: rotateAbout(quad.axisY, { x: 0, y: 0 }, cos, sin),
            }
          : quad,
      );
    }
  };
  if (!clip) {
    draw(null);
    return;
  }
  const rect = {
    x: (origin.x + clip.x) * t.scale + t.dx,
    y: (origin.y + clip.y) * t.scale + t.dy,
    width: clip.width * t.scale,
    height: clip.height * t.scale,
  };
  const center =
    clip.rotation !== 0
      ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
      : null;
  withScissor(gpu, rect, () => draw(center));
}
