import { type CanvasPoint, pointOnRotatedShape } from "#canvas-lib/geometry.ts";
import { type ImageCrop, imageCrop } from "#canvas-lib/render/shapeGeometry.ts";
import type {
  CanvasExtensionHost,
  CanvasShape,
} from "#canvas-lib/runtime/extensionApi.ts";
import type {
  CanvasEditMode,
  CanvasEditModeSession,
  CanvasOverlayItem,
} from "#canvas-lib/runtime/plugins.ts";

const GRAB = 10;
const MIN_SIZE = 16;
const ACCENT = "#2563eb";

/** Which edges a drag moves: -1 for left or top, 1 for right or bottom; none pans the picture. */
type Grip = { x: -1 | 0 | 1; y: -1 | 0 | 1 };

const HANDLES: readonly CanvasPoint[] = [
  { x: 0, y: 0 },
  { x: 0.5, y: 0 },
  { x: 1, y: 0 },
  { x: 1, y: 0.5 },
  { x: 1, y: 1 },
  { x: 0.5, y: 1 },
  { x: 0, y: 1 },
  { x: 0, y: 0.5 },
];

const cropping = new WeakMap<CanvasExtensionHost, string>();

export function isCropping(shape: CanvasShape, host: CanvasExtensionHost): boolean {
  return cropping.get(host) === shape.id;
}

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

function gripAt(session: CanvasEditModeSession, at: CanvasPoint): Grip | null {
  const scale = session.scale();
  const side = (position: number, size: number) => {
    if (position < -GRAB || position > size + GRAB) return null;
    if (position <= GRAB) return -1;
    return position >= size - GRAB ? 1 : 0;
  };
  const x = side(at.x * scale.x, scale.x);
  const y = side(at.y * scale.y, scale.y);
  return x === null || y === null ? null : { x, y };
}

function gripCursor(grip: Grip | null, crop: ImageCrop): string {
  if (!grip) return "default";
  if (grip.x === 0 && grip.y === 0)
    return crop.width < 1 || crop.height < 1 ? "move" : "default";
  if (grip.x === 0) return "ns-resize";
  if (grip.y === 0) return "ew-resize";
  return grip.x === grip.y ? "nwse-resize" : "nesw-resize";
}

/** Moves one side of a span within 0 to 1, keeping the other where it is. */
function dragSpan(
  start: number,
  size: number,
  side: -1 | 0 | 1,
  delta: number,
  min: number,
): [start: number, size: number] {
  const end = start + size;
  if (side < 0) {
    const next = clamp(start + delta, 0, end - min);
    return [next, end - next];
  }
  if (side > 0) return [start, clamp(end + delta, start + min, 1) - start];
  return [start, size];
}

/** Crops the image where it stands: the picture stays put and the frame shrinks or grows to the crop. */
export function cropImage(shape: CanvasShape, crop: ImageCrop, host: CanvasExtensionHost) {
  const { frame } = shape;
  const current = imageCrop(shape.data);
  const picture = {
    width: frame.width / current.width,
    height: frame.height / current.height,
  };
  const width = crop.width * picture.width;
  const height = crop.height * picture.height;
  const center = pointOnRotatedShape(frame, {
    x: (crop.x - current.x) * picture.width + width / 2,
    y: (crop.y - current.y) * picture.height + height / 2,
  });
  host.updateShape(shape.id, {
    frame: { x: center.x - width / 2, y: center.y - height / 2, width, height },
    data: { crop },
  });
}

export function beginCrop(shape: CanvasShape, host: CanvasExtensionHost) {
  let drag: { grip: Grip; crop: ImageCrop; at: CanvasPoint } | null = null;

  const overlay = (session: CanvasEditModeSession) => {
    const crop = imageCrop(session.shape().data);
    const items: CanvasOverlayItem[] = [
      {
        kind: "rect",
        x: -crop.x / crop.width,
        y: -crop.y / crop.height,
        width: 1 / crop.width,
        height: 1 / crop.height,
        stroke: "rgba(37, 99, 235, 0.45)",
      },
      ...HANDLES.map(
        (center): CanvasOverlayItem => ({
          kind: "circle",
          unit: "screen",
          center,
          radius: 4.5,
          fill: "#ffffff",
          stroke: ACCENT,
          strokeWidth: 1.5,
        }),
      ),
    ];
    session.setOverlay(items);
  };

  const mode: CanvasEditMode = {
    withProperties: true,
    onPointerDown(input, session) {
      const grip = gripAt(session, input.local);
      if (!grip) {
        session.exit();
        return;
      }
      drag = { grip, crop: imageCrop(session.shape().data), at: input.local };
    },
    onPointerMove({ local }, session) {
      if (!drag) return;
      const { grip, crop, at } = drag;
      const current = session.shape();
      if (grip.x === 0 && grip.y === 0) {
        const x = crop.x - (local.x - at.x) * crop.width;
        const y = crop.y - (local.y - at.y) * crop.height;
        host.updateData(current.id, {
          crop: {
            ...crop,
            x: clamp(x, 0, 1 - crop.width),
            y: clamp(y, 0, 1 - crop.height),
          },
        });
      } else {
        // The frame moves with the crop, so the drag is measured on the picture, which does not.
        const now = imageCrop(current.data);
        const dx = now.x + local.x * now.width - (crop.x + at.x * crop.width);
        const dy = now.y + local.y * now.height - (crop.y + at.y * crop.height);
        const minX = Math.min(crop.width, (MIN_SIZE * now.width) / current.frame.width);
        const minY = Math.min(crop.height, (MIN_SIZE * now.height) / current.frame.height);
        const [x, width] = dragSpan(crop.x, crop.width, grip.x, dx, minX);
        const [y, height] = dragSpan(crop.y, crop.height, grip.y, dy, minY);
        cropImage(current, { x, y, width, height }, host);
      }
      overlay(session);
    },
    onPointerUp() {
      drag = null;
    },
    onCancel(_reason, session) {
      drag = null;
      if (host.shape(shape.id)) overlay(session);
    },
    onHover(input, session) {
      const crop = imageCrop(session.shape().data);
      session.setCursor(input && gripCursor(gripAt(session, input.local), crop));
    },
    onKey(event, session) {
      const onButton = event.composedPath()[0] instanceof HTMLButtonElement;
      if (event.key !== "Enter" || onButton) return false;
      session.exit();
      return true;
    },
    onView: overlay,
    onExit() {
      cropping.delete(host);
    },
  };
  const session = host.beginEditMode(shape.id, mode);
  if (!session) return;
  cropping.set(host, shape.id);
  overlay(session);
}
