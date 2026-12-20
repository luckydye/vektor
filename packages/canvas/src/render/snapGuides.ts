import type { SnapGuide } from "#canvas-lib/runtime/geometry.ts";
import { drawLine } from "./primitives.ts";
import { type CanvasGpu, parseColor } from "./webgl.ts";

export function drawSnapGuides(
  gpu: CanvasGpu,
  guides: readonly SnapGuide[],
  color: string,
) {
  const { transform, screen } = gpu.view;
  const rgba = parseColor(color);
  for (const guide of guides) {
    if (guide.axis === "x") {
      const x = guide.value * transform.scale + transform.dx;
      drawLine(gpu, { x, y: 0 }, { x, y: screen.height }, { color: rgba, dash: 4 });
    } else {
      const y = guide.value * transform.scale + transform.dy;
      drawLine(gpu, { x: 0, y }, { x: screen.width, y }, { color: rgba, dash: 4 });
    }
  }
}
