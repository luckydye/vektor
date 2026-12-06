import type { CanvasElementTransform } from "#canvas/runtime/extensionApi.ts";
import type { Rect } from "#canvas/runtime/geometry.ts";
import { unionBounds } from "#canvas/runtime/geometry.ts";

export type CanvasElementKind = "shape" | "stroke";

export interface CanvasElementHandle {
  id: string;
  kind: CanvasElementKind;
  type: string;
  locked: boolean;
  canMove: boolean;
  bounds: Rect | null;
  rotation: number;
  transform: CanvasElementTransform;
  handles: boolean;
}

export interface SelectionContext {
  selectedIds: ReadonlySet<string>;
  element: (id: string) => CanvasElementHandle | null;
}

export interface ScalableSelection {
  elements: CanvasElementHandle[];
  bounds: Rect;
}

export function selectedElements(context: SelectionContext): CanvasElementHandle[] {
  return [...context.selectedIds]
    .map(context.element)
    .filter((element): element is CanvasElementHandle => element != null);
}

export function selectedElement(context: SelectionContext): CanvasElementHandle | null {
  if (context.selectedIds.size !== 1) return null;
  const [id] = context.selectedIds;
  return context.element(id);
}

export function selectedTransformElement(
  context: SelectionContext,
): CanvasElementHandle | null {
  const element = selectedElement(context);
  if (!element?.canMove || !element.handles) return null;
  return element.transform.rotate ? element : null;
}

export function selectedResizeOnlyElement(
  context: SelectionContext,
): CanvasElementHandle | null {
  const element = selectedElement(context);
  if (!element?.canMove || !element.handles) return null;
  const { transform } = element;
  return transform.resize !== "none" && !transform.rotate ? element : null;
}

export function selectedGroupBounds(context: SelectionContext): Rect | null {
  const elements = selectedElements(context);
  if (elements.length < 2) return null;
  return unionBounds(
    elements.map((element) => element.bounds).filter((bounds) => bounds != null),
  );
}

export function selectedScalableSelection(
  context: SelectionContext,
): ScalableSelection | null {
  const bounds = selectedGroupBounds(context);
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null;
  const elements = selectedElements(context);
  const blocked = elements.some(
    (element) =>
      !element.canMove || !element.transform.move || element.transform.resize === "none",
  );
  return blocked ? null : { bounds, elements };
}
