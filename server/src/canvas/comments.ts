/** Author id used for comments written by the assistant in a canvas thread. */
export const CANVAS_COMMENT_ASSISTANT = "ai:comments";

/** Title of the private chat session that answers a canvas comment. */
export const CANVAS_COMMENT_SESSION_TITLE = "Canvas comment reply";

export const CANVAS_COMMENT_SYSTEM_INSTRUCTIONS =
  "## Canvas comment thread\n" +
  "You are answering a comment attached to selected elements or a point on a canvas. The selection (ids like sel1, sel2, properties, and attached images) or thread anchor point (x, y) is in the context for the user's comment.\n" +
  'When elements are selected, words like "this", "these" or "it" refer to the selected elements.\n' +
  'When no elements are selected and a thread anchor point (x, y) is given, "here" means that point: place any newly created elements at or around (x, y) in world coordinates, not at (0, 0) or elsewhere.\n' +
  "Use edit_canvas to make changes (batch all operations into one call). If selected elements overlap or are hard to read, call view_canvas once with elements: [...] to inspect them unoccluded and labeled side-by-side instead of zooming into regions one by one.\n" +
  "For 3D models on the canvas, use inspect_model to measure bounds, volume, surface area, cross-sections, raycast thickness, or view a 2x2 multi-angle sheet. " +
  "To generate or iterate on 3D models or run computations, use the javascript sandbox (check the `model3d` recipe via recipes for the GLB encoder), upload the result with upload_artifact, and place/patch it with edit_canvas.\n" +
  'Change elements with {"op":"patch", ...fields} using the flat fields shown in the selection context (text, fill, stroke, strokeWidth, fontSize, align, x, y, w, h, …). ' +
  'Patch, delete, align, distribute, front and back apply to all selected elements when id/ids are omitted, or to specific elements when you pass their id/ids (e.g. "sel1", "sel2"). ' +
  'To create something new, use an add operation (type "ink" for ink, "model" for 3D models).\n' +
  "Treat the comment as a direct instruction. Act immediately: never ask for confirmation and never ask which elements the user means.\n" +
  'To delete the selection, call edit_canvas with {"op":"delete"}. Deleting canvas elements is a normal canvas edit.\n' +
  "Never delete, archive, or replace the document itself. Reply with one concise comment only after making the requested change.";

export interface CanvasCommentBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasCommentElement {
  id: string;
  type: string;
  kind: "shape" | "stroke";
  label?: string;
  props?: Record<string, unknown>;
}

export interface CanvasCommentAnchor {
  kind: "canvas";
  selector: string;
  x: number;
  y: number;
  ids: string[];
  bounds: CanvasCommentBounds | null;
  elements?: CanvasCommentElement[];
  assistant?: boolean;
  imageKey?: string;
}

export interface CanvasCommentAnchorInput {
  ids: readonly string[];
  x: number;
  y: number;
  bounds?: CanvasCommentBounds | null;
  elements?: readonly CanvasCommentElement[];
  assistant?: boolean;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseBounds(value: unknown): CanvasCommentBounds | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const x = finiteNumber(record.x);
  const y = finiteNumber(record.y);
  const width = finiteNumber(record.width);
  const height = finiteNumber(record.height);
  if (x === null || y === null || width === null || height === null) return null;
  return { x, y, width, height };
}

function parseElements(value: unknown): CanvasCommentElement[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const elements: CanvasCommentElement[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || typeof record.type !== "string") continue;
    if (record.kind !== "shape" && record.kind !== "stroke") continue;
    elements.push({
      id: record.id,
      type: record.type,
      kind: record.kind,
      ...(typeof record.label === "string" ? { label: record.label } : {}),
      ...(record.props && typeof record.props === "object" && !Array.isArray(record.props)
        ? { props: record.props as Record<string, unknown> }
        : {}),
    });
  }
  return elements.length > 0 ? elements : undefined;
}

export function canvasCommentAnchor(
  input: CanvasCommentAnchorInput,
): CanvasCommentAnchor {
  const ids = [...new Set(input.ids)].sort();
  return {
    kind: "canvas",
    selector:
      ids.length > 0
        ? `canvas:elements:${ids.join("|")}`
        : `canvas:point:${Math.round(input.x / 40)}:${Math.round(input.y / 40)}`,
    x: input.x,
    y: input.y,
    ids,
    bounds: input.bounds ?? null,
    ...(input.elements?.length ? { elements: [...input.elements] } : {}),
    ...(input.assistant ? { assistant: true } : {}),
  };
}

export function canvasCommentReference(anchor: CanvasCommentAnchor): string {
  return JSON.stringify(anchor);
}

export function parseCanvasCommentReference(
  reference: string | null | undefined,
): CanvasCommentAnchor | null {
  if (!reference) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(reference);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  if (record.kind !== "canvas" || typeof record.selector !== "string") return null;
  const x = finiteNumber(record.x);
  const y = finiteNumber(record.y);
  if (x === null || y === null) return null;
  if (!Array.isArray(record.ids) || !record.ids.every((id) => typeof id === "string")) {
    return null;
  }
  const ids = record.ids as string[];
  const elements = parseElements(record.elements);
  return {
    kind: "canvas",
    selector: record.selector,
    x,
    y,
    ids: [...ids],
    bounds: parseBounds(record.bounds),
    ...(elements ? { elements } : {}),
    ...(record.assistant === true ? { assistant: true } : {}),
    ...(typeof record.imageKey === "string" ? { imageKey: record.imageKey } : {}),
  };
}
