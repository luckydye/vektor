/** 0 runs from left to right, 1 from top to bottom. */
export type Axis = 0 | 1;
export const AXES = [0, 1] as const;

export interface LayoutMaterial {
  /** Resistance to leaving the authored position. Infinite means pinned, 0 means loose. */
  stiffness: number;
  /** How readily the element shrinks below its preferred size. 0 is rigid. */
  compliance: number;
  /** How readily the element grows beyond its preferred size. 0 is rigid. */
  expansion: number;
  /** Velocity lost per second while animating. */
  damping: number;
  /** Inertia while animating. */
  mass: number;
}

export const RIGID: LayoutMaterial = {
  stiffness: 1,
  compliance: 0,
  expansion: 0,
  damping: 18,
  mass: 0.002,
};

export interface LayoutExtent {
  /**
   * Pixels, `hug` for as small as the content allows, or `content` for the same unless the
   * container can stretch it. `any` leaves the size to constraints.
   */
  preferred: number | "content" | "hug" | "any";
  min: number;
  max: number;
}

export function extent(
  preferred: LayoutExtent["preferred"],
  min = 0,
  max = Number.POSITIVE_INFINITY,
): LayoutExtent {
  return { preferred, min, max };
}

/** Pixels, the size of the content, or a fraction of the space the other tracks leave. */
export type LayoutTrack = number | "content" | { fr: number };

/** `free` children sit at their position, or where they `hold` on to the container. */
export type LayoutMode =
  | { kind: "free" }
  | {
      kind: "row" | "column";
      gap: number;
      justify: "start" | "center" | "end" | "space-between";
      align: "start" | "center" | "end";
    }
  | { kind: "wrap"; gap: number }
  | {
      kind: "grid";
      columns: readonly LayoutTrack[];
      rows: readonly LayoutTrack[];
      gap: number;
    };

/**
 * What a child of a free container keeps its distance to on one axis. Distances start at the
 * padding of the container and count inwards.
 */
export type LayoutHold =
  | { to: "position" }
  | { to: "start" | "center" | "end"; distance: number }
  | { to: "stretch"; start: number; end: number };

/** Something without children that fills its element, such as text. */
export interface LayoutContent {
  /** The width without any wrapping. */
  width: number;
  /** The width below which it no longer wraps cleanly, such as that of the longest word. */
  minWidth: number;
  heightAt: (width: number) => number;
}

/** Treated as immutable: an edit replaces the element and everything around it. */
export interface LayoutElement {
  id: string;
  children: readonly LayoutElement[];
  /** Relative to the parent. Only used by roots and children of free containers. */
  position: readonly [number, number];
  /** Only used by children of free containers. */
  hold: readonly [LayoutHold, LayoutHold];
  size: readonly [LayoutExtent, LayoutExtent];
  /** Left, top, right and bottom. */
  padding: readonly [number, number, number, number];
  material: LayoutMaterial;
  layout: LayoutMode;
  content: LayoutContent | null;
}

export function layoutElement(
  id: string,
  properties: Partial<Omit<LayoutElement, "id">> = {},
): LayoutElement {
  return {
    id,
    children: [],
    position: [0, 0],
    hold: [{ to: "position" }, { to: "position" }],
    size: [extent("content"), extent("content")],
    padding: [0, 0, 0, 0],
    material: RIGID,
    layout: { kind: "free" },
    content: null,
    ...properties,
  };
}
