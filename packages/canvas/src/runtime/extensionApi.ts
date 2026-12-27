import type { LayoutContent } from "#canvas-lib/layout/element.ts";
import type { CanvasCollaborationFactory } from "#canvas-lib/document/collaboration.ts";
import type { TranslationKey } from "#canvas-lib/lang.ts";
import type {
  FreehandPoint,
  FreehandStroke,
  FreehandStrokeStyle,
} from "#canvas-lib/render/freehand.ts";
import type {
  CanvasTile,
  CanvasTileClip,
  CanvasTileView,
} from "#canvas-lib/render/tiles.ts";
import type { LiveText } from "#canvas-lib/render/richText.ts";
import type { CanvasGpu } from "#canvas-lib/render/webgl.ts";
import type { CanvasEditMode, CanvasEditModeSession } from "./plugins.ts";

export type CanvasToolId = string;
export type CanvasShapeType = string;

export type CanvasShape = {
  id: string;
  type: CanvasShapeType;
  frame: CanvasFrame;
  style: CanvasBaseStyle;
  data: Record<string, unknown>;
  authorId?: string;
  locked?: boolean;
  updatedAt: number;
  z?: number;
  derived?: Record<string, unknown>;
};

export type CanvasFrame = {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
};

type CanvasBaseStyle = {
  color: string;
};

export type CanvasSerializedShape =
  | CanvasShape
  | (Omit<CanvasShape, "frame"> & {
      frame: Omit<CanvasFrame, "height" | "width"> & {
        height?: number;
        width?: number;
      };
    });

export type CanvasSnapshot = {
  version: 1;
  shapes: CanvasSerializedShape[];
  strokes?: CanvasStrokeSnapshot[];
};

export type CanvasStrokeSnapshot = {
  id: string;
  points: FreehandPoint[];
  style: FreehandStrokeStyle;
  kind?: "shape";
  rotation?: number;
  authorId?: string;
  locked?: boolean;
  updatedAt: number;
};

export type CanvasStroke = FreehandStroke & {
  id: string;
  kind?: "shape";
  rotation?: number;
  authorId?: string;
  locked?: boolean;
  updatedAt: number;
};

export type CanvasSize = {
  width: number;
  height: number;
};

export type CanvasPoint = { x: number; y: number };
export type CanvasRect = CanvasPoint & CanvasSize;

export type CanvasElementTransform = {
  move: boolean;
  resize: "box" | "font" | "none";
  rotate: boolean;
  aspectLocked?: boolean;
  handles?: "corners" | "none";
};

type CanvasEditOnCreate = "element" | "chrome";

export type CanvasElementTool = {
  id: CanvasToolId;
  label: TranslationKey;
  shortcut: string;
  icon: string;
};

export type CanvasPointerGestureSample = {
  event: PointerEvent;
  screen: CanvasPoint;
  world: CanvasPoint;
};

export type CanvasPointerGestureEvent = CanvasPointerGestureSample & {
  samples: readonly CanvasPointerGestureSample[];
};

export type CanvasPointerGestureCancelReason =
  | "cancelled"
  | "escape"
  | "pointercancel"
  | "superseded"
  | "touch-gesture"
  | "unmount";

export interface CanvasPointerGestureHandlers {
  onMove?: (input: CanvasPointerGestureEvent, ctx: CanvasToolContext) => void;
  onEnd?: (input: CanvasPointerGestureEvent, ctx: CanvasToolContext) => void;
  onCancel?: (reason: CanvasPointerGestureCancelReason, ctx: CanvasToolContext) => void;
}

interface CanvasPointerGestureController {
  readonly pointerId: number;
  cancel: () => void;
}

export interface CanvasToolContext {
  penColor: () => string;
  viewportScale: () => number;
  beginPointerGesture: (
    event: PointerEvent,
    handlers: CanvasPointerGestureHandlers,
  ) => CanvasPointerGestureController;
  clearSelection: () => void;
  setActiveStroke: (stroke: FreehandStroke | null) => void;
  insertStroke: (stroke: CanvasStrokeSnapshot) => void;
  selectStroke: (id: string) => void;
  createElement: (type: CanvasShapeType, at: CanvasPoint, size?: CanvasSize) => void;
  insertShape: (shape: CanvasShape) => void;
  host: CanvasExtensionHost;
  setDraftRect: (rect: CanvasRect | null) => void;
  setActiveTool: (tool: CanvasToolId) => void;
  property: <T extends CanvasToolPropertyValue>(id: string) => T;
}

export type CanvasToolPropertyValue = string | number;

export interface CanvasCreationContext {
  color?: string;
  property: <T extends CanvasToolPropertyValue>(id: string) => T;
}

export type CanvasToolProperty =
  | {
      kind: "swatches";
      id: string;
      label: TranslationKey;
      options: readonly string[];
      default: string;
    }
  | {
      kind: "choice";
      id: string;
      label: TranslationKey;
      options: readonly { id: string; label: TranslationKey; icon: string }[];
      default: string;
    }
  | {
      kind: "size";
      id: string;
      label: TranslationKey;
      options: readonly number[];
      default: number;
    };

export type CanvasElementProperty = (
  | { kind: "toggle"; id: string; label: TranslationKey; default: boolean }
  | {
      kind: "swatches";
      id: string;
      label: TranslationKey;
      options: readonly string[];
      default: string;
      /** Draws the colour as a ring, to tell an outline from a fill. */
      ring?: boolean;
    }
  | {
      kind: "select";
      id: string;
      label: TranslationKey;
      options: readonly {
        value: string | number;
        label: TranslationKey;
        icon?: string;
      }[];
      default: string | number;
      /** Shows the label beside the icon, for icons that are ambiguous on their own. */
      showLabel?: boolean;
      /** Shows the value beside the icon, for icons that do not identify it on their own. */
      showValue?: boolean;
      /** Stands in for the value when the options have no icons of their own. */
      icon?: string;
    }
  | {
      kind: "number";
      id: string;
      label: TranslationKey;
      icon: string;
      min: number;
      max: number;
      unit: string;
      default: number;
    }
  | { kind: "shadow"; id: string; label: TranslationKey; icon: string }
) & {
  when?: (shape: CanvasShape) => boolean;
  /** Leaves it out of the tools below the element, for what can be changed another way there. */
  panelOnly?: boolean;
  /** Shares a row of the design card, of this name, with others that have the same. */
  row?: TranslationKey;
};

export interface CanvasToolExtension {
  id: CanvasToolId;
  onPointerDown: (at: CanvasPoint, event: PointerEvent, ctx: CanvasToolContext) => void;
  toolbar?: {
    label: TranslationKey;
    icon: string;
  };
  shortcut?: string;
  properties?: readonly CanvasToolProperty[];
}

export interface CanvasMenuEntry {
  id: string;
  label: string;
  checked?: boolean;
  run: () => void;
}

export interface CanvasTextEdit {
  shapeId: string;
  field: string;
  label: TranslationKey;
  value: string;
  commit: (value: string) => void;
}

/**
 * A directly manipulable value handle shown on the element while it is in edit
 * mode. Handles are positioned in the element's own coordinate space, so they
 * follow its rotation and zoom.
 */
export interface CanvasEditHandle {
  id: string;
  label: TranslationKey;
  /** Anchor in normalised element-local coordinates (0..1, may exceed). */
  at: (shape: CanvasShape) => CanvasPoint;
  /** Screen-pixel offset from the anchor, in the element's rotated frame. */
  offset?: CanvasPoint;
  cursor?: string;
  show?: (shape: CanvasShape) => boolean;
  /** Hidden while the shorter side of the element is displayed smaller, in screen pixels. */
  minDisplaySize?: number;
  value: (shape: CanvasShape) => number;
  min?: number;
  max?: number | ((shape: CanvasShape) => number);
  step?: number;
  precision?: number;
  unit?: string;
  /** Screen axis the pointer drag maps to. Defaults to horizontal. */
  axis?: "x" | "y";
  /**
   * Local direction the pointer drag maps to, as the handle displacement per
   * unit of value. Overrides `axis` so the handle follows the pointer along
   * that direction.
   */
  drag?: (shape: CanvasShape) => CanvasPoint;
  apply: (shape: CanvasShape, value: number, host: CanvasExtensionHost) => void;
}

interface CanvasTextEditState {
  field: string;
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

export interface CanvasExportOptions {
  region: CanvasRect;
  scale: number;
  format: "png" | "jpg";
  name: string;
  exclude?: string;
}

interface CanvasContextMenuEntry {
  id: string;
  label: TranslationKey;
  icon: string;
  danger?: boolean;
  /** Also offered beside the element's properties while it is edited. */
  inEditor?: boolean;
  run: () => void;
}

export type CanvasInputKind = "paste" | "drop";

export interface CanvasInputHandlerContext {
  data: DataTransfer | null;
  at: () => CanvasPoint;
  phase: "preview" | "commit";
  command: (name: string, payload?: unknown) => unknown;
}

export interface CanvasInputHandler {
  priority: number;
  handle: (
    event: ClipboardEvent | DragEvent,
    context: CanvasInputHandlerContext,
  ) => boolean;
}

export type CanvasClientPoint = { clientX: number; clientY: number };

export type CanvasEditSession = {
  shapeId: string;
  tag: string;
  className?: string;
  props: Record<string, unknown>;
  finish?: (element: HTMLElement | null) => void;
};

export interface CanvasExtensionHost {
  spaceId: string;
  canEdit: () => boolean;
  insertShape: (shape: CanvasShape) => void;
  reportError: (error: unknown) => void;
  wasDragged: () => boolean;
  createCollaboration?: CanvasCollaborationFactory;
  beginEdit: (session: CanvasEditSession) => void;
  openUrl: (url: string) => void;
  service: <T>(key: symbol) => T;
  openMenu: (at: CanvasClientPoint, entries: readonly CanvasMenuEntry[]) => void;
  exportRegion: (options: CanvasExportOptions) => void;
  editText: (edit: CanvasTextEdit) => void;
  resizeShape: (id: string, size: CanvasSize) => void;
  shapeAt: (point: CanvasPoint, except: string) => CanvasShape | null;
  shape: (id: string) => CanvasShape | undefined;
  setTargetHighlight: (id: string | null) => void;
  beginEditMode: (shapeId: string, mode: CanvasEditMode) => CanvasEditModeSession | null;
  updateData: (id: string, patch: Record<string, unknown>) => void;
  updateShape: (
    id: string,
    patch: { frame?: Partial<CanvasFrame>; data?: Record<string, unknown> },
  ) => void;
  processedImage: (
    shape: CanvasShape,
    sourceUrl: string,
    invalidate: () => void,
  ) => TexImageSource | null;
}

export interface CanvasPaintHelpers {
  host: CanvasExtensionHost;
  scale: number;
  dx: number;
  dy: number;
  dpr: number;
  invalidate: () => void;
  requestFrame: () => void;
  color: (property: string) => string;
  reportSize: (shapeId: string, size: Partial<CanvasSize>) => void;
  t: (key: TranslationKey) => string;
  chromeTextColor: string;
  textEdit: (shapeId: string) => CanvasTextEditState | null;
  hoveredRegion: (shapeId: string) => string | null;
  selected: (shapeId: string) => boolean;
  chromePosition: (shape: CanvasShape) => CanvasPoint;
  chromeSize: (shape: CanvasShape) => CanvasSize;
  /** Whether an editor of its own shows the element's text. */
  editing: (shapeId: string) => boolean;
  /** The text while it is edited, to paint in place of the stored one. */
  editedText: (shapeId: string) => LiveText | null;
}

type CanvasHitRegion = string;

export interface CanvasHitTestHelpers {
  selected: (shapeId: string) => boolean;
  worldToScreen: (point: CanvasPoint) => CanvasPoint;
  t: (key: TranslationKey) => string;
  chromePosition: (shape: CanvasShape) => CanvasPoint;
  chromeSize: (shape: CanvasShape) => CanvasSize;
}

export interface CanvasElementExtension {
  type: CanvasShapeType;
  defaults: {
    size: CanvasSize;
    minSize: CanvasSize;
    style: CanvasBaseStyle;
    data: Record<string, unknown>;
  };
  isValid?: (shape: CanvasShape) => boolean;
  creation?: {
    create: (at: CanvasPoint, ctx: CanvasCreationContext) => CanvasShape;
    tool?: CanvasElementTool;
    /** Settings of the creation tool, read back through the creation context. */
    properties?: readonly CanvasToolProperty[];
    editOnCreate?: CanvasEditOnCreate;
    doubleClick?: boolean;
    dragToSize?: boolean;
    palette?: readonly string[];
    /** Whether the fill can turn into a second colour. */
    gradient?: boolean;
  };
  render: {
    dom?: (shape: CanvasShape) => boolean;
    tag?: string;
    editor?: (shape: CanvasShape, at: CanvasClientPoint | null) => CanvasEditSession;
    editorOverlay?: boolean;
    handles?: (shape: CanvasShape) => readonly CanvasPoint[];
    cursor?: (shape: CanvasShape, region: CanvasHitRegion) => string | null;
    paint?: (gpu: CanvasGpu, shape: CanvasShape, helpers: CanvasPaintHelpers) => void;
    /** World units `paint` can reach past the frame, 0 by default. */
    overflow?: (shape: CanvasShape) => number;
    tiles?: {
      tiles: (
        shape: CanvasShape,
        view: CanvasTileView,
      ) => readonly (CanvasTile | null)[] | null;
      refresh?: (
        shape: CanvasShape,
        view: CanvasTileView,
        invalidate: () => void,
      ) => void;
      clip?: (shape: CanvasShape) => CanvasTileClip | null;
    };
    hitTest?: (
      shape: CanvasShape,
      point: CanvasPoint,
      helpers: CanvasHitTestHelpers,
    ) => CanvasHitRegion | null;
    article?: {
      background?: boolean;
      style?: (shape: CanvasShape) => Record<string, string>;
    };
    chrome?: {
      paint: (gpu: CanvasGpu, shape: CanvasShape, helpers: CanvasPaintHelpers) => void;
      hitTest?: (
        shape: CanvasShape,
        point: CanvasPoint,
        helpers: CanvasHitTestHelpers,
      ) => CanvasHitRegion | null;
      position: (
        shape: CanvasShape,
        helpers: { scale: number; worldToScreen: (point: CanvasPoint) => CanvasPoint },
      ) => CanvasPoint;
      size: (
        shape: CanvasShape,
        helpers: { scale: number; t: (key: TranslationKey) => string },
      ) => CanvasSize;
    };
  };
  behavior: {
    transform: CanvasElementTransform;
    zOrder?: number;
    press?: (
      shape: CanvasShape,
      region: CanvasHitRegion,
      event?: PointerEvent,
    ) => "drag" | "edit" | "grab";
    measurement?: {
      measure?: (shape: CanvasShape) => CanvasSize | null;
      fallback?: (shape: CanvasShape) => CanvasSize;
      fit?: (shape: CanvasShape) => CanvasSize | null;
      normalize?: (
        shape: CanvasShape,
        size: Partial<CanvasSize>,
      ) => Partial<CanvasSize> | null;
    };
    resolve?: (
      shape: CanvasShape,
      lookup: (id: string) => CanvasShape | undefined,
    ) => CanvasShape;
    reshape?: (
      shape: CanvasShape,
      map: (point: CanvasPoint) => CanvasPoint,
    ) => Record<string, unknown>;
    rebind?: (
      shape: CanvasShape,
      copies: ReadonlyMap<string, string>,
    ) => Record<string, unknown>;
    /** What decides the size of an element that fits its content, null until it is known. */
    content?: (shape: CanvasShape) => LayoutContent | null;
    container?: {
      containsBounds: (container: CanvasShape, bounds: CanvasRect) => boolean;
      containsPoint: (container: CanvasShape, point: CanvasPoint) => boolean;
      clips?: (container: CanvasShape) => boolean;
    };
  };
  storage?: {
    parseData?: (
      data: Record<string, unknown>,
      context: { currentOrigin: string; defaultSpaceId: string },
    ) => Record<string, unknown>;
    serializeData?: (data: Record<string, unknown>) => Record<string, unknown>;
  };
  events?: {
    data?: (shape: CanvasShape, host: CanvasExtensionHost) => unknown;
    click?: (
      shape: CanvasShape,
      host: CanvasExtensionHost,
      hit: { region: CanvasHitRegion; local: CanvasPoint; event: PointerEvent },
    ) => void;
    doubleClick?: (
      shape: CanvasShape,
      host: CanvasExtensionHost,
      /** The mounted element, for shapes that render in the DOM. */
      article: HTMLElement | null,
    ) => void;
    grab?: (
      shape: CanvasShape,
      host: CanvasExtensionHost,
      region: CanvasHitRegion,
      point?: CanvasPoint,
      event?: PointerEvent,
    ) => CanvasPointerGestureHandlers;
    wheel?: (shape: CanvasShape, host: CanvasExtensionHost, event: WheelEvent) => boolean;
    editChrome?: (shape: CanvasShape, host: CanvasExtensionHost) => void;
    prepare?: {
      key: (shape: CanvasShape, host: CanvasExtensionHost) => string | null;
      run: (shape: CanvasShape, host: CanvasExtensionHost) => void;
    };
  };
  input?: Partial<
    Record<CanvasInputKind, CanvasInputHandler | readonly CanvasInputHandler[]>
  >;
  properties?: readonly CanvasElementProperty[];
  editing?: {
    handles?: (shape: CanvasShape) => readonly CanvasEditHandle[];
  };
  contextMenu?: (
    shape: CanvasShape,
    host: CanvasExtensionHost,
  ) => readonly CanvasContextMenuEntry[];
}

interface ExtensionThis<TOptions, TStorage> {
  readonly name: string;
  readonly options: TOptions;
  readonly storage: TStorage;
}

type Method<TOptions, TStorage, TReturn> = (
  this: ExtensionThis<TOptions, TStorage>,
) => TReturn;

type Element = CanvasElementExtension;

interface CanvasElementConfig<TOptions, TStorage> {
  name: string;

  addOptions?: (this: { name: string }) => TOptions;

  addStorage?: (this: { name: string; options: TOptions }) => TStorage;

  addDefaults: Method<TOptions, TStorage, Element["defaults"]>;
  addRender: Method<TOptions, TStorage, Element["render"]>;
  addBehavior: Method<TOptions, TStorage, Element["behavior"]>;
  addCreation?: Method<TOptions, TStorage, NonNullable<Element["creation"]>>;
  addEvents?: Method<TOptions, TStorage, NonNullable<Element["events"]>>;
  addInput?: Method<TOptions, TStorage, NonNullable<Element["input"]>>;
  addProperties?: Method<TOptions, TStorage, readonly CanvasElementProperty[]>;
  addEditing?: Method<TOptions, TStorage, NonNullable<Element["editing"]>>;

  isValid?: (this: ExtensionThis<TOptions, TStorage>, shape: CanvasShape) => boolean;
  contextMenu?: (
    this: ExtensionThis<TOptions, TStorage>,
    shape: CanvasShape,
    host: CanvasExtensionHost,
  ) => readonly CanvasContextMenuEntry[];
  parseData?: (
    this: ExtensionThis<TOptions, TStorage>,
    data: Record<string, unknown>,
    context: { currentOrigin: string; defaultSpaceId: string },
  ) => Record<string, unknown>;
  serializeData?: (
    this: ExtensionThis<TOptions, TStorage>,
    data: Record<string, unknown>,
  ) => Record<string, unknown>;
}

type DefinedCanvasElement<TOptions, TStorage> = CanvasElementExtension & {
  readonly name: string;
  readonly options: TOptions;
  readonly storage: TStorage;
  configure: (options?: Partial<TOptions>) => DefinedCanvasElement<TOptions, TStorage>;
  extend: <TNextOptions = TOptions, TNextStorage = TStorage>(
    config: Partial<CanvasElementConfig<TNextOptions, TNextStorage>>,
  ) => DefinedCanvasElement<TNextOptions, TNextStorage>;
};

function buildElement<TOptions, TStorage>(
  config: CanvasElementConfig<TOptions, TStorage>,
  overrides: Partial<TOptions>,
): DefinedCanvasElement<TOptions, TStorage> {
  const name = config.name;
  const base = (config.addOptions?.call({ name }) ?? {}) as TOptions;
  const options = { ...base, ...overrides } as TOptions;
  const storage = (config.addStorage?.call({ name, options }) ?? {}) as TStorage;
  const self: ExtensionThis<TOptions, TStorage> = { name, options, storage };

  const element = {
    type: name,
    defaults: config.addDefaults.call(self),
    render: config.addRender.call(self),
    behavior: config.addBehavior.call(self),
    creation: config.addCreation?.call(self),
    events: config.addEvents?.call(self),
    input: config.addInput?.call(self),
    properties: config.addProperties?.call(self),
    editing: config.addEditing?.call(self),
    isValid:
      config.isValid && ((shape: CanvasShape) => config.isValid?.call(self, shape)),
    contextMenu:
      config.contextMenu &&
      ((shape: CanvasShape, host: CanvasExtensionHost) =>
        config.contextMenu?.call(self, shape, host) ?? []),
    storage:
      config.parseData || config.serializeData
        ? {
            parseData:
              config.parseData &&
              ((
                data: Record<string, unknown>,
                ctx: {
                  currentOrigin: string;
                  defaultSpaceId: string;
                },
              ) => config.parseData?.call(self, data, ctx) ?? data),
            serializeData:
              config.serializeData &&
              ((data: Record<string, unknown>) =>
                config.serializeData?.call(self, data) ?? data),
          }
        : undefined,
  } as CanvasElementExtension;

  return Object.assign(element, {
    name,
    options,
    storage,
    configure: (next: Partial<TOptions> = {}) =>
      buildElement(config, { ...overrides, ...next }),
    extend: <TNextOptions = TOptions, TNextStorage = TStorage>(
      patch: Partial<CanvasElementConfig<TNextOptions, TNextStorage>>,
    ) =>
      buildElement(
        { ...config, ...patch } as unknown as CanvasElementConfig<
          TNextOptions,
          TNextStorage
        >,
        overrides as unknown as Partial<TNextOptions>,
      ),
  }) as DefinedCanvasElement<TOptions, TStorage>;
}

export const CanvasElement = {
  create<TOptions = Record<string, never>, TStorage = Record<string, never>>(
    config: CanvasElementConfig<TOptions, TStorage>,
  ): DefinedCanvasElement<TOptions, TStorage> {
    return buildElement(config, {});
  },
};

interface CanvasToolConfig<TOptions, TStorage> {
  name: string;
  addOptions?: (this: { name: string }) => TOptions;
  addStorage?: (this: { name: string; options: TOptions }) => TStorage;
  toolbar?: CanvasToolExtension["toolbar"];
  shortcut?: string;
  addProperties?: Method<TOptions, TStorage, readonly CanvasToolProperty[]>;
  onPointerDown: (
    this: ExtensionThis<TOptions, TStorage>,
    at: CanvasPoint,
    event: PointerEvent,
    ctx: CanvasToolContext,
  ) => void;
}

type DefinedCanvasTool<TOptions, TStorage> = CanvasToolExtension & {
  readonly name: string;
  readonly options: TOptions;
  readonly storage: TStorage;
  configure: (options?: Partial<TOptions>) => DefinedCanvasTool<TOptions, TStorage>;
};

function buildTool<TOptions, TStorage>(
  config: CanvasToolConfig<TOptions, TStorage>,
  overrides: Partial<TOptions>,
): DefinedCanvasTool<TOptions, TStorage> {
  const name = config.name;
  const base = (config.addOptions?.call({ name }) ?? {}) as TOptions;
  const options = { ...base, ...overrides } as TOptions;
  const storage = (config.addStorage?.call({ name, options }) ?? {}) as TStorage;
  const self: ExtensionThis<TOptions, TStorage> = { name, options, storage };

  const tool: CanvasToolExtension = {
    id: name,
    toolbar: config.toolbar,
    shortcut: config.shortcut,
    properties: config.addProperties?.call(self),
    onPointerDown: (at, event, ctx) => config.onPointerDown.call(self, at, event, ctx),
  };

  return Object.assign(tool, {
    name,
    options,
    storage,
    configure: (next: Partial<TOptions> = {}) =>
      buildTool(config, { ...overrides, ...next }),
  }) as DefinedCanvasTool<TOptions, TStorage>;
}

export const CanvasTool = {
  create<TOptions = Record<string, never>, TStorage = Record<string, never>>(
    config: CanvasToolConfig<TOptions, TStorage>,
  ): DefinedCanvasTool<TOptions, TStorage> {
    return buildTool(config, {});
  },
};
