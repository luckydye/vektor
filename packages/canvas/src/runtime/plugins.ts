import type {
  CanvasPointerGestureCancelReason,
  CanvasShape,
  CanvasShapeType,
} from "./extensionApi.ts";

export interface CanvasInspectorHandle {
  shape: () => CanvasShape;
  data: <T>() => T | undefined;
  update: (patch: Record<string, unknown>) => void;
  subscribe: (listener: () => void) => () => void;
  beginEdit: (mode: CanvasEditMode) => CanvasEditModeSession | null;
  setSize: (size: { width: number; height: number }) => void;
}

export type CanvasLocalPoint = { x: number; y: number };

export interface CanvasEditPointer {
  local: CanvasLocalPoint;
  samples: readonly (CanvasLocalPoint & { pressure: number })[];
  inside: boolean;
  event: PointerEvent;
}

export interface CanvasEditModeSession {
  shape: () => CanvasShape;
  scale: () => { x: number; y: number };
  setCursor: (cursor: string | null) => void;
  setOverlay: (items: readonly CanvasOverlayItem[]) => void;
  exit: () => void;
}

export interface CanvasEditMode {
  /** Runs alongside the element's properties: they open with the mode, and leaving one leaves both. */
  withProperties?: boolean;
  onPointerDown: (input: CanvasEditPointer, session: CanvasEditModeSession) => void;
  onPointerMove: (input: CanvasEditPointer, session: CanvasEditModeSession) => void;
  onPointerUp: (input: CanvasEditPointer, session: CanvasEditModeSession) => void;
  onCancel?: (
    reason: CanvasPointerGestureCancelReason,
    session: CanvasEditModeSession,
  ) => void;
  onHover?: (input: CanvasEditPointer | null, session: CanvasEditModeSession) => void;
  onKey?: (event: KeyboardEvent, session: CanvasEditModeSession) => boolean;
  onView?: (session: CanvasEditModeSession) => void;
  onExit?: () => void;
}

export type CanvasOverlayItem = { unit?: "local" | "screen" } & (
  | { kind: "path"; points: readonly CanvasLocalPoint[]; width: number; color: string }
  | {
      kind: "circle";
      center: CanvasLocalPoint;
      radius: number;
      fill?: string;
      stroke?: string;
      strokeWidth?: number;
    }
  | {
      kind: "rect";
      x: number;
      y: number;
      width: number;
      height: number;
      fill?: string;
      stroke?: string;
      strokeWidth?: number;
    }
);

export interface CanvasInspector {
  id: string;
  owner: string;
  types: readonly CanvasShapeType[];
  title: string;
  render: (container: HTMLElement, handle: CanvasInspectorHandle) => () => void;
}

interface CanvasImageProcessInput {
  shape: CanvasShape;
  params: unknown;
  source: ImageBitmap;
  sourceKey: string;
  signal: AbortSignal;
  progress: (image: TexImageSource) => void;
}

export interface CanvasImageProcessor {
  id: string;
  owner: string;
  types: readonly CanvasShapeType[];
  order?: number;
  process: (input: CanvasImageProcessInput) => Promise<TexImageSource>;
}

export function pluginDataKey(owner: string): string {
  return `extension:${owner}`;
}

export function slotDisabled(shape: CanvasShape, owner: string): boolean {
  const slot = shape.data[pluginDataKey(owner)];
  return (
    typeof slot === "object" &&
    slot !== null &&
    "disabled" in slot &&
    slot.disabled === true
  );
}

export function createCanvasPlugins() {
  const inspectors = new Map<string, CanvasInspector>();
  const processors = new Map<string, CanvasImageProcessor>();
  const listeners = new Set<() => void>();

  function changed() {
    for (const listener of [...listeners]) listener();
  }

  function add<T extends { id: string }>(map: Map<string, T>, item: T) {
    if (map.has(item.id))
      throw new Error(`Canvas plugin is already registered: ${item.id}`);
    map.set(item.id, item);
    changed();
  }

  function remove(map: Map<string, unknown>, id: string) {
    if (map.delete(id)) changed();
  }

  return {
    registerInspector: (inspector: CanvasInspector) => add(inspectors, inspector),
    unregisterInspector: (id: string) => remove(inspectors, id),
    registerProcessor: (processor: CanvasImageProcessor) => add(processors, processor),
    unregisterProcessor: (id: string) => remove(processors, id),

    inspectorsFor: (type: CanvasShapeType) =>
      [...inspectors.values()].filter((inspector) => inspector.types.includes(type)),

    processorsFor: (shape: CanvasShape): CanvasImageProcessor[] =>
      [...processors.values()]
        .filter(
          (processor) =>
            processor.types.includes(shape.type) &&
            shape.data[pluginDataKey(processor.owner)] !== undefined &&
            !slotDisabled(shape, processor.owner),
        )
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0)),

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type CanvasPlugins = ReturnType<typeof createCanvasPlugins>;

export function createInspectorHandle(options: {
  owner: string;
  shape: () => CanvasShape;
  write: (patch: Record<string, unknown>) => void;
  beginEdit: (mode: CanvasEditMode) => CanvasEditModeSession | null;
  setSize: (size: { width: number; height: number }) => void;
}): CanvasInspectorHandle & { notify: () => void } {
  const key = pluginDataKey(options.owner);
  const listeners = new Set<() => void>();
  const data = <T>() => options.shape().data[key] as T | undefined;

  return {
    shape: options.shape,
    data,
    beginEdit: options.beginEdit,
    setSize: options.setSize,
    update(patch) {
      options.write({ [key]: { ...data<Record<string, unknown>>(), ...patch } });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify() {
      for (const listener of [...listeners]) listener();
    },
  };
}
