/** Author id used for comments written by the assistant in a canvas thread. */
export const CANVAS_COMMENT_ASSISTANT = "ai:comments";

/** Title of the private chat session that answers a canvas comment. */
export const CANVAS_COMMENT_SESSION_TITLE = "Canvas comment reply";

/** Tools available while answering a canvas comment. */
export const CANVAS_COMMENT_TOOLS = [
  "get_current_document",
  "read_document",
  "search_documents",
  "read_canvas",
  "edit_canvas",
  "view_canvas",
] as const;

export interface CanvasCommentBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasCommentAnchor {
  kind: "canvas";
  selector: string;
  x: number;
  y: number;
  ids: string[];
  bounds: CanvasCommentBounds | null;
  assistant?: boolean;
  imageKey?: string;
}

export interface CanvasCommentAnchorInput {
  ids: readonly string[];
  x: number;
  y: number;
  bounds?: CanvasCommentBounds | null;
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

export function canvasCommentAnchor(input: CanvasCommentAnchorInput): CanvasCommentAnchor {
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
  return {
    kind: "canvas",
    selector: record.selector,
    x,
    y,
    ids: [...ids],
    bounds: parseBounds(record.bounds),
    ...(record.assistant === true ? { assistant: true } : {}),
    ...(typeof record.imageKey === "string" ? { imageKey: record.imageKey } : {}),
  };
}
