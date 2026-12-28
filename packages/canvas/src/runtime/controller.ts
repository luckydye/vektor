import type * as Y from "yjs";
import type { CanvasTransport } from "#canvas-lib/document/canvasSync.ts";
import type { CanvasCollaborationFactory } from "#canvas-lib/document/collaboration.ts";
import { dataRefs } from "#canvas-lib/document/format/object.ts";
import type { BBox } from "#canvas-lib/document/format/records.ts";
import { shapeFromSource } from "#canvas-lib/document/serialization.ts";
import {
  layoutParentOf,
  paddingOf,
  rebindLayout,
  stackShapes,
  type ShapeSizing,
  sizingOf,
} from "#canvas-lib/document/shapeLayout.ts";
import {
  cloneFreehandPoint,
  hitTestCanvasStroke,
  toCanvasStroke,
} from "#canvas-lib/document/strokes.ts";
import type { DocumentPreviewSource } from "#canvas-lib/extensions/documentLink.ts";
import { PEN_COLORS } from "#canvas-lib/extensions/drawTool.ts";
import { type CanvasUploader, paintedImageUrl } from "#canvas-lib/extensions/media.ts";
import { iconMarkup } from "#canvas-lib/icons.ts";
import type { TranslationKey } from "#canvas-lib/lang.ts";
import { AXES, type Axis } from "#canvas-lib/layout/element.ts";
import {
  type CanvasClipboardPayload as CanvasClipboard,
  type CanvasCommentAnchor,
  type CanvasPresenceState,
  type CanvasPresenceProfile as CollaborationPresenceProfile,
  canvasPlatform,
} from "#canvas-lib/platform.ts";
import { makeCanvasCursor } from "#canvas-lib/render/cursor.ts";
import type { FreehandPoint, FreehandStroke } from "#canvas-lib/render/freehand.ts";
import {
  FREEHAND_STYLE,
  maxStrokeWidth,
  strokePointBounds,
} from "#canvas-lib/render/freehand.ts";
import { loadedFontCount } from "#canvas-lib/render/fonts.ts";
import {
  DEFAULT_GRADIENT,
  fillOpacity,
  type ShapeGradient,
  shapeFill,
  shapeGradient,
} from "#canvas-lib/render/gradient.ts";
import { drawWorldDots, drawWorldGrid } from "#canvas-lib/render/grid.ts";
import { pendingImageLoads } from "#canvas-lib/render/images.ts";
import { drawActiveStroke, drawStrokes, type InkOffset } from "#canvas-lib/render/ink.ts";
import {
  drawDashedRect,
  drawLine,
  drawRoundedRect,
  rectQuad,
} from "#canvas-lib/render/primitives.ts";
import { drawCanvasSelections } from "#canvas-lib/render/selectionLayer.ts";
import {
  DEFAULT_SHADOW,
  geoStyle,
  imageCrop,
  type ShapeShadow,
  shapeShadow,
} from "#canvas-lib/render/shapeGeometry.ts";
import { drawSnapGuides } from "#canvas-lib/render/snapGuides.ts";
import { drawTextLayout, lineLayout, middlePlacement } from "#canvas-lib/render/text.ts";
import {
  readCanvasTheme,
  isDarkMode as resolveDarkMode,
} from "#canvas-lib/render/theme.ts";
import { type CanvasTileView, compositeTiles } from "#canvas-lib/render/tiles.ts";
import {
  backingSize,
  beginPass,
  type CanvasGpu,
  createCanvasGpu,
  destroyCanvasGpu,
  parseColor,
  presentPass,
  resolvePass,
  withScissor,
} from "#canvas-lib/render/webgl.ts";
import {
  buildAccessibilityTree,
  type CanvasAccessibleElement,
  type CanvasAccessibleNode,
  flattenAccessibilityTree,
  navigateAccessibilityTree,
} from "./accessibility.ts";
import { createAutoLayout, type Landing, type SpacingZone } from "./autoLayout.ts";
import { createCanvasDocument } from "./canvasDocument.ts";
import {
  editHandleDragValue,
  editHandleDragVector,
  editHandleLimits,
  formatEditHandleValue,
  normalizeEditValue,
} from "./editHandles.ts";
import type { CanvasActiveEditor, CanvasElementContext } from "./elementBase.ts";
import type {
  CanvasClientPoint,
  CanvasEditHandle,
  CanvasEditSession,
  CanvasElementExtension,
  CanvasExportOptions,
  CanvasExtensionHost,
  CanvasFrame,
  CanvasHitTestHelpers,
  CanvasInputKind,
  CanvasMenuEntry,
  CanvasPaintHelpers,
  CanvasPointerGestureCancelReason,
  CanvasPointerGestureEvent,
  CanvasPointerGestureHandlers,
  CanvasSerializedShape,
  CanvasShape,
  CanvasShapeType,
  CanvasSize,
  CanvasSnapshot,
  CanvasStroke,
  CanvasStrokeSnapshot,
  CanvasTextEdit,
  CanvasToolContext,
  CanvasToolExtension,
  CanvasToolId,
  CanvasToolPropertyValue,
} from "./extensionApi.ts";
import {
  strokeBounds as boundsOfPoints,
  buildTransform,
  type CanvasPoint,
  type CanvasRect,
  CORNER_HANDLES,
  clampFontScale,
  type FitReference,
  isPointInRect,
  localPointInShape,
  MIN_FONT_SCALE,
  normalizeRotation,
  pointInRotatedShape,
  pointOnRotatedShape,
  type Rect,
  type ResizeHandle,
  rectContains,
  rectIntersection,
  rectsIntersect,
  resizeRotatedShape,
  rotatedShapeBounds,
  rotateVector,
  rotationFromPointer,
  type ScreenSize,
  type SnapGuide,
  type SnapTarget,
  snapDragOffset as snapDrag,
  snapResizePointer,
  snapRotation,
  tidyLayout,
  unionBounds,
  type ViewportCamera,
  screenToWorld as viewportScreenToWorld,
  worldToScreen as viewportWorldToScreen,
  type WorldRect,
  worldViewportBounds,
} from "#canvas-lib/geometry.ts";
import { createImageProcessing } from "./imageProcessing.ts";
import {
  type CanvasLayoutPanel,
  createLayoutPanel,
  hasFixedRatio,
} from "./layoutPanel.ts";
import { imagesToPdf, type PdfPage } from "./pdf.ts";
import {
  createViewportControls,
  panCameraByScreenDelta,
  pointerGesture,
  releasePointerCapture,
  screenPoint as screenPointIn,
  type ViewportControls,
} from "./input.ts";
import type {
  CanvasEditMode,
  CanvasEditModeSession,
  CanvasEditPointer,
  CanvasLocalPoint,
  CanvasOverlayItem,
  CanvasPlugins,
} from "./plugins.ts";
import { type CanvasExtensionManager, createCanvasExtensionManager } from "./registry.ts";
import type {
  CanvasElementHandle,
  ScalableSelection,
  SelectionContext,
} from "./selection.ts";
import * as selection from "./selection.ts";
import {
  createWatchers,
  indexById,
  memo,
  registerCanvas,
  sameItems,
} from "./state.ts";

interface CanvasToolDef {
  id: CanvasToolId;
  label: TranslationKey;
  shortcut: string;
  icon: string;
}

export interface CanvasDomRefs {
  viewport: HTMLElement | null;
  scene: HTMLCanvasElement | null;
  overlay: HTMLCanvasElement | null;
  canvasToolbar:
    | (HTMLElement & { editor: unknown; dismiss: () => void; reposition: () => void })
    | null;
  activeEditorElement: CanvasActiveEditor | null;
}

export interface CanvasEditHandleView {
  id: string;
  label: string;
  cursor: string;
  x: number;
  y: number;
  value: number;
  text: string;
}

export interface CanvasEditChipView {
  id: string;
  kind:
    | "palette"
    | "select"
    | "number"
    | "shadow"
    | "toggle"
    | "inspector"
    | "action";
  label: string;
  color?: string;
  value?: string;
  current?: string | number | boolean;
  checked?: boolean;
  palette?: readonly string[];
  icon?: string;
  options?: readonly { value: string | number; label: string; icon?: string }[];
  min?: number;
  max?: number;
  unit?: string;
  /** The second colour of the fill, null while it is plain; left out where it cannot have one. */
  gradient?: ShapeGradient | null;
  /** The element's shadow, or null while it casts none. */
  shadow?: ShapeShadow | null;
  inspectorId?: string;
  showLabel?: boolean;
  showValue?: boolean;
  ring?: boolean;
  /** Only shown in the design card, since the element has another way to change it. */
  panelOnly?: boolean;
  /** The row of the design card it shares with others. */
  row?: string;
  run?: () => void;
}

/** A row of the layer panel: an element, or all drawings at once, which always lie on top. */
export interface CanvasLayer {
  id: string;
  /** The section it lies in. Layers can only be moved among those of the same one. */
  sectionId: string;
  /** How many sections it lies in within the one the panel is for. */
  depth: number;
  /** Whether its contents are listed below it, or null if it has none. */
  isOpen: boolean | null;
  ids: readonly string[];
  name: string;
  icon: string;
  locked: boolean;
  /** Whether it can be renamed, locked and moved among the other layers. */
  editable: boolean;
}

export interface CanvasLayerPanel {
  sectionId: string;
  /** Topmost first, each followed by its contents while it is open. */
  layers: readonly CanvasLayer[];
}

export type CanvasEditMenuView = { chipId: string; x: number } | null;

export interface CanvasEditInputView {
  handleId: string;
  value: string;
}

export interface CanvasEditFrameView {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
}

export interface CanvasEditAnchorView {
  x: number;
  y: number;
  width: number;
  height: number;
}

function shapeArticleStyle(
  shape: CanvasShape,
  extensions: CanvasExtensionManager,
): Record<string, string> {
  const extension = extensions.get(shape.type);
  const frame = shape.frame;
  const style: Record<string, string> = {
    left: `${frame.x}px`,
    top: `${frame.y}px`,
    transform: `rotate(${frame.rotation}deg)`,
  };
  if (extension.behavior.transform.resize !== "font") {
    style.width = `${frame.width}px`;
    style.height = `${frame.height}px`;
  }
  if (extension.render.article?.background !== false) {
    style.background = shape.style.color;
  }
  return { ...style, ...extension.render.article?.style?.(shape) };
}

function shapeIsContainer(
  shape: CanvasShape | undefined,
  extensions: CanvasExtensionManager,
): boolean {
  return Boolean(shape && extensions.get(shape.type).behavior.container);
}

export interface CanvasCommentDraft {
  anchor: CanvasCommentAnchor;
  image?: Blob;
}

interface CanvasHost {
  readonly spaceId: string;
  readonly documentId: string | undefined;
  readonly transport: CanvasTransport;
  readonly presenceProfiles: CollaborationPresenceProfile[];
  readonly extensions: readonly CanvasElementExtension[] | undefined;
  readonly tools: readonly CanvasToolExtension[] | undefined;
  readonly plugins: CanvasPlugins;

  readonly currentUserId: string | undefined;
  readonly cursorColor: string;
  readonly canEdit: boolean;
  readonly canComment: boolean;
  readonly cursorCompanion: string | null;
  readonly gridType: string | undefined;
  readonly documents: DocumentPreviewSource[];
  readonly spaces: ReadonlyArray<{ id: string; slug?: string | null }> | undefined;
  readonly uploadFile: CanvasUploader | undefined;
  readonly createCollaboration: CanvasCollaborationFactory | undefined;
  /** Element wrapping the canvas plus its floating UI, if mounted. */
  readonly canvasRoot: HTMLElement | null;

  save(snapshot: unknown): Promise<unknown>;
  error(message: string): void;
  presenceChanged(states: CanvasPresenceState[]): void;
  collaborationChanged(ydoc: Y.Doc | null): void;
  comment(draft: CanvasCommentDraft): void;
  requestRender(): void;
}

export type CanvasController = ReturnType<typeof createCanvasController>;
export type CanvasView = CanvasController["view"];

export function createCanvasController(
  host: CanvasHost,
  dom: CanvasDomRefs,
  _lang: string,
) {
  const platform = canvasPlatform();
  const t = (key: string) => platform.translate(key);
  const actionsApi = platform.actions;
  const clipboardApi = platform.clipboard;
  const commentsApi = platform.comments;
  const CANVAS_CLIPBOARD_MIME = "application/x-vektor-canvas";
  type DragState =
    | {
        type: "shape";
        pointerId: number;
        startPointer: { x: number; y: number };
        shapes: { id: string; x: number; y: number; original: CanvasShape }[];
        strokes: { id: string; points: FreehandPoint[] }[];
        /** Those that stand for all others, which lie inside them. */
        outer: readonly string[];
        /** What aligns with others: containers stand for what is in them. */
        bounds: Rect | null;
        /** Those in a container, with their content. They only move on the screen until let go. */
        lifted: ReadonlySet<string>;
      }
    | {
        type: "resize";
        pointerId: number;
        elementId: string;
        handle: ResizeHandle;
        minSize: { width: number; height: number };
        aspect?: number;
        initial: CanvasFrame;
        target: ResizeTarget;
        snapTargets: SnapTarget[];
        /** How the element was sized before. */
        sizing: readonly ShapeSizing[];
        /** Sizes at which the element fits its content or fills its container. */
        sizeSnaps: { axis: Axis; size: number; sizing: ShapeSizing }[];
      }
    | {
        type: "selection-scale";
        pointerId: number;
        handle: ResizeHandle;
        anchor: { x: number; y: number };
        startBounds: Rect;
        minimumScale: number;
        snapTargets: SnapTarget[];
        shapes: Array<{
          id: string;
          frame: CanvasFrame;
          resizeMode: "box" | "font";
          fontScale: number;
          original: CanvasShape;
        }>;
        strokes: Array<{ id: string; points: FreehandPoint[] }>;
      }
    | {
        type: "rotate";
        pointerId: number;
        elementId: string;
        center: { x: number; y: number };
        initial: CanvasFrame;
        target: RotateTarget;
      }
    | {
        type: "pan";
        pointerId: number;
        startPointer: { x: number; y: number };
        startCamera: ViewportCamera;
      }
    | {
        type: "marquee";
        pointerId: number;
        additive: boolean;
        startScreen: { x: number; y: number };
        baseIds: Set<string>;
      };

  type ResizeTarget =
    | { store: "shape"; mode: "box" | "font"; initialScale: number }
    | { store: "stroke"; initialPoints: FreehandPoint[] };

  type RotateTarget =
    | { store: "shape"; startRotation: number }
    | {
        store: "stroke";
        startRotation: number;
        initialRotation: number;
        initialPoints: FreehandPoint[];
      };

  const FIT_REFERENCE: FitReference = { x: -1200, y: -900, width: 2400, height: 1800 };
  type ToolDef = CanvasToolDef & {
    id: CanvasToolId;
    label: TranslationKey;
    shortcut: string;
    icon: string;
  };

  const extensionManager = createCanvasExtensionManager({
    elements: host.extensions,
    tools: host.tools,
  });

  const CANVAS_TOOLS: ToolDef[] = [
    { id: "select", label: "Select", shortcut: "Q", icon: iconMarkup("select-tool") },
    ...extensionManager.toolbarTools(),
  ];

  let activeSnapGuides: SnapGuide[] = [];

  const colorPalettes = extensionManager.colorPalettes();

  const state = {
    shapes: [] as CanvasShape[],
    strokes: [] as CanvasStroke[],
    selectedIds: new Set<string>(),
    hoveredLockedElement: null as string | null,
    hoverCursor: null as string | null,
    hoverRegion: null as { shapeId: string; region: string } | null,
    draftRect: null as Rect | null,
    targetHighlight: null as string | null,
    /** Where the dragged elements will go. */
    landing: null as Landing | null,
    /** Which of the {@link spacingZones} is under the pointer. */
    spacingZone: null as number | null,
    /** The section whose layers are listed. */
    layerSection: null as string | null,
    /** The sections in it whose contents are listed too. */
    openLayers: new Set<string>() as ReadonlySet<string>,
    presenting: null as { index: number } | null,
    editMode: null as {
      shapeId: string;
      mode: CanvasEditMode;
      session: CanvasEditModeSession;
      cursor: string | null;
      overlay: readonly CanvasOverlayItem[];
    } | null,
    textEdit: null as
      | (CanvasTextEdit & { selectionStart: number; selectionEnd: number })
      | null,
    propertyEdit: null as
      | { kind: "shape"; shapeId: string }
      | { kind: "stroke"; strokeId: string }
      | null,
    editMenu: null as CanvasEditMenuView,
    editInput: null as CanvasEditInputView | null,
    marqueeRect: null as Rect | null,
    isPanning: false,
    activeTool: "select" as CanvasToolId,
    activeColors: Object.fromEntries(
      colorPalettes.map((entry) => [entry.type, entry.palette[0]]),
    ) as Record<string, string>,
    penColor: PEN_COLORS[0] as string,
    toolProperties: extensionManager.toolPropertyDefaults(),
    gridType: "dots" as GridType,
    saveState: "idle" as "idle" | "saving" | "saved",
    isDarkMode: false,
    localPointerScreen: null as { x: number; y: number } | null,
    camera: { centerX: 0, centerY: 0, zoom: 1 } as ViewportCamera,
    screen: { width: 1, height: 1 } as ScreenSize,
    activeEditSession: null as CanvasEditSession | null,
    contextMenuPos: null as { x: number; y: number } | null,
    menu: null as {
      pos: { x: number; y: number };
      entries: readonly CanvasMenuEntry[];
    } | null,
    intrinsicShapeSizes: new Map<string, { width: number; height: number }>(),
    isCameraMoving: false,
    exportingPdf: false,
    canUndo: false,
    canRedo: false,
    accessibleFocusId: null as string | null,
  };

  let sceneDirty = true;

  /** Renders the chrome again; the scene repaints only when something it shows changed. */
  const refresh = () => host.requestRender();

  const invalidate = () => {
    sceneDirty = true;
    refresh();
  };
  const watch = createWatchers();
  const watchPost = createWatchers();

  type GridType = "grid" | "clean" | "dots";

  let localPointer: { x: number; y: number } | null = null;

  const currentOrigin =
    typeof window === "undefined" ? "http://localhost" : window.location.origin;

  let documentBounds: BBox | null = null;

  const doc = createCanvasDocument({
    transport: host.transport,
    extensions: extensionManager,
    bounds: summaryBounds,
    pinned: () =>
      new Set([
        ...selectionWithContents(),
        ...(state.activeEditSession ? [state.activeEditSession.shapeId] : []),
      ]),
    onBounds: (bounds) => {
      documentBounds = bounds;
      fitInitialViewIfNeeded(true);
    },
    onReload: () => {
      clearSelection();
      stopActiveEdit();
      host.collaborationChanged(doc.extensionState());
    },
    onError: (error) => host.error(error.message),
  });

  function insertNewShape(shape: CanvasShape) {
    doc.putShape(shape);
    selectOnly(shape.id);
    state.activeTool = "select";
    saveImmediately();
  }

  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let saveStateTimer: ReturnType<typeof setTimeout> | null = null;
  let dragState: DragState | null = null;
  let dragMoved = false;
  type ActiveToolPointerGesture = {
    pointerId: number;
    captureTarget: HTMLElement | null;
    handlers: CanvasPointerGestureHandlers;
  };
  let activeToolPointerGesture: ActiveToolPointerGesture | null = null;
  let activeFreehandStroke: FreehandStroke | null = null;
  const contextMenuInsertWorld: { current: { x: number; y: number } | null } = {
    current: null,
  };
  let isReady = false;
  let viewportControls: ViewportControls | null = null;
  let unsubscribeStore: (() => void) | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let unsubscribePlugins: (() => void) | null = null;
  let themeObserver: MutationObserver | null = null;
  let colorSchemeMedia: MediaQueryList | null = null;
  let dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;

  let strokePreview: {
    strokes: CanvasStroke[];
    dx: number;
    dy: number;
    changed: boolean;
  } | null = null;

  const imageProcessing = createImageProcessing({
    plugins: host.plugins,
    reportError: (error) =>
      host.error(error instanceof Error ? error.message : String(error)),
  });

  const extensionRuntime = extensionManager.createRuntime({
    spaceId: host.spaceId,
    documentId: host.documentId,
    currentOrigin,
    documents: () => host.documents,
    spaces: () => host.spaces,
    uploadFile: (file, uploadOptions) =>
      host.uploadFile
        ? host.uploadFile(file, uploadOptions)
        : Promise.resolve({ url: URL.createObjectURL(file) }),
    createCollaboration: (collaborationOptions) => {
      if (!host.createCollaboration) {
        throw new Error("No collaboration factory configured for this canvas");
      }
      return host.createCollaboration(collaborationOptions);
    },
    persistShape: (shape) => doc.putShape(shape),
    insertNewShape,
    selectShape: selectOnly,
    selectShapes: (ids) => setSelection(new Set(ids)),
    setActiveTool: (tool) => {
      state.activeTool = tool;
    },
    setBusy: (busy) => {
      state.saveState = busy ? "saving" : "idle";
      dispatchSaveStatus();
    },
    commitInsertion: saveImmediately,
    canEdit: () => host.canEdit,
    wasDragged: () => dragMoved,
    beginEdit,
    reportError: (error) =>
      host.error(error instanceof Error ? error.message : String(error)),
    processedImage: imageProcessing.processed,
    openMenu,
    exportRegion: (options) => {
      exportRegion(options).catch((error) =>
        host.error(error instanceof Error ? error.message : String(error)),
      );
    },
    updateData: (id, patch) => doc.transact(() => hostContext.updateData(id, patch)),
    editText: (edit) => {
      if (shapesById().get(edit.shapeId)?.locked) return;
      selectOnly(edit.shapeId);
      state.textEdit = { ...edit, selectionStart: 0, selectionEnd: edit.value.length };
      requestSceneFrame();
    },
    resizeShape: (id, size) => resizeShape(id, size),
    updateShape: (id, patch) =>
      doc.transact(() => {
        const shape = shapesById().get(id);
        if (!shape || !canMoveShape(shape)) return;
        if (patch.frame) updateShapeFrame(id, patch.frame);
        if (patch.data) updateShapeData(id, patch.data);
      }),
    shapeAt: (point, except) => {
      for (let i = state.shapes.length - 1; i >= 0; i--) {
        const shape = state.shapes[i];
        const behavior = extensionManager.get(shape.type).behavior;
        if (shape.id === except || behavior.reshape || behavior.container) continue;
        if (pointInRotatedShape(point, shapeBounds(shape))) return shape;
      }
      return null;
    },
    shape: (id) => shapesById().get(id),
    setTargetHighlight: (id) => {
      if (state.targetHighlight === id) return;
      state.targetHighlight = id;
      scheduleInkRender();
    },
    beginEditMode: (shapeId, mode) => beginEditMode(shapeId, mode),
  });

  function resizeShape(id: string, size: CanvasSize) {
    const shape = shapesById().get(id);
    if (!shape) return;
    const { minSize } = extensionManager.get(shape.type).defaults;
    doc.transact(() =>
      updateShapeFrame(id, {
        width: Math.round(Math.max(minSize.width, size.width)),
        height: Math.round(Math.max(minSize.height, size.height)),
      }),
    );
  }
  const uploadPlaceholders = extensionRuntime.uploadPlaceholders;

  const remoteCanvasPresences = () => host.presenceProfiles ?? [];

  const remoteCanvasPointerPresences = () =>
    remoteCanvasPresences().filter((presence) => presence.state?.pointer);

  const remoteCanvasSelections = () =>
    remoteCanvasPresences().flatMap((presence) => {
      const state = presence.state;
      if (!state?.selectionIds.length) return [];

      return state.selectionIds.flatMap((itemId) => {
        const shape = shapesById().get(itemId);
        if (!shape) return [];
        return [
          {
            clientId: presence.clientId,
            user: presence.user,
            cursorColor:
              state.cursorColor ||
              presence.user.color ||
              platform.avatarColor(presence.user.id),
            itemId,
            bounds: shapeBounds(shape),
          },
        ];
      });
    });

  const remoteCanvasStrokeSelections = () =>
    remoteCanvasPresences().map((presence) => ({
      ids: new Set(
        presence.state?.selectionIds.filter((id) => strokesById().has(id)) ?? [],
      ),
      color:
        presence.state?.cursorColor ||
        presence.user.color ||
        platform.avatarColor(presence.user.id),
    }));

  let cameraMoveTimer: ReturnType<typeof setTimeout> | null = null;

  function elementHandle(id: string): CanvasElementHandle | null {
    const shape = shapesById().get(id);
    if (shape) {
      return {
        id,
        kind: "shape",
        type: shape.type,
        locked: shape.locked === true,
        canMove: canMoveShape(shape),
        bounds: shapeAabb(shape),
        rotation: shape.frame.rotation,
        transform: extensionManager.get(shape.type).behavior.transform,
        handles: extensionManager.get(shape.type).behavior.transform.handles !== "none",
      };
    }
    const stored = strokesById().get(id);
    if (!stored) return null;
    const preview = strokePreview;
    const previewed = preview && previewIndex(preview.strokes).get(id);
    const stroke = previewed ?? stored;
    const bounds = strokeBounds(stroke);
    return {
      id,
      kind: "stroke",
      type: stroke.kind === "shape" ? "shape" : "ink",
      locked: stroke.locked === true,
      canMove: canMoveStroke(stroke),
      bounds:
        bounds && preview && previewed
          ? { ...bounds, x: bounds.x + preview.dx, y: bounds.y + preview.dy }
          : bounds,
      rotation: stroke.rotation ?? 0,
      transform: { move: true, resize: "box", rotate: stroke.kind === "shape" },
      handles: stroke.kind === "shape",
    };
  }

  const selectionModel: SelectionContext = {
    get selectedIds() {
      return state.selectedIds;
    },
    element: elementHandle,
  };

  const selectedElement = () => selection.selectedElement(selectionModel);
  const selectedTransformElement = () =>
    selection.selectedTransformElement(selectionModel);
  const selectedResizeOnlyElement = () =>
    selection.selectedResizeOnlyElement(selectionModel);
  const contentKey = () => [
    state.shapes,
    state.strokes,
    state.intrinsicShapeSizes,
    loadedFontCount(),
  ];
  const selectionKey = () => [
    ...contentKey(),
    state.selectedIds,
    strokePreview,
    host.currentUserId,
  ];
  const selectedGroupBounds = memo(selectionKey, () =>
    selection.selectedGroupBounds(selectionModel),
  );
  const selectedScalableSelection = memo(selectionKey, (): ScalableSelection | null => {
    const outer = selection.selectedScalableSelection(selectionModel);
    if (!outer) return null;
    const whole = selection.selectedScalableSelection({
      selectedIds: selectionWithContents(false),
      element: elementHandle,
    });
    return whole && { elements: whole.elements, bounds: outer.bounds };
  });

  const selectedShape = () => {
    const element = selectedElement();
    return element?.kind === "shape" ? (shapesById().get(element.id) ?? null) : null;
  };

  const editingShape = () => {
    const editing = state.propertyEdit;
    return editing?.kind === "shape" ? (shapesById().get(editing.shapeId) ?? null) : null;
  };

  const editingStroke = () => {
    const editing = state.propertyEdit;
    return editing?.kind === "stroke"
      ? (strokesById().get(editing.strokeId) ?? null)
      : null;
  };

  function editingElementId(): string | null {
    const editing = state.propertyEdit;
    if (!editing) return null;
    return editing.kind === "shape" ? editing.shapeId : editing.strokeId;
  }

  function enterElementEdit(shape: CanvasShape): boolean {
    if (shape.locked || !host.canEdit) return false;
    if (editingElementId() !== shape.id) {
      stopActiveEdit();
      selectOnly(shape.id);
      state.propertyEdit = { kind: "shape", shapeId: shape.id };
      state.editMenu = null;
      state.editInput = null;
    }
    invalidate();
    return true;
  }

  function enterStrokeEdit(stroke: CanvasStroke): boolean {
    if (stroke.locked || !host.canEdit) return false;
    if (editingElementId() !== stroke.id) {
      stopActiveEdit();
      selectOnly(stroke.id);
      state.propertyEdit = { kind: "stroke", strokeId: stroke.id };
      state.editMenu = null;
      state.editInput = null;
    }
    invalidate();
    return true;
  }

  function exitElementEdit() {
    if (!state.propertyEdit) return;
    // A number being typed commits on blur, which has to come before its element is let go.
    const focused = document.activeElement;
    if (focused instanceof HTMLInputElement && focused.closest(".canvas-edit-chips"))
      focused.blur();
    state.propertyEdit = null;
    if (state.editMode?.mode.withProperties) exitEditMode();
    state.editMenu = null;
    state.editInput = null;
    stopActiveEdit();
    invalidate();
  }

  function elementEditHandles(): CanvasEditHandleView[] {
    const shape = editingShape();
    if (!shape) return [];
    const bounds = shapeBounds(shape);
    const handles = extensionManager.get(shape.type).editing?.handles?.(shape) ?? [];
    const result: CanvasEditHandleView[] = [];
    const displaySize = Math.min(bounds.width, bounds.height) * transform().scale;
    for (const handle of handles) {
      if (handle.show && !handle.show(shape)) continue;
      if (handle.minDisplaySize && displaySize < handle.minDisplaySize) continue;
      const local = handle.at(shape);
      const at = worldToScreen(
        pointOnRotatedShape(bounds, {
          x: local.x * bounds.width,
          y: local.y * bounds.height,
        }),
      );
      const offset = handle.offset
        ? rotateVector(handle.offset, shape.frame.rotation)
        : { x: 0, y: 0 };
      const limits = editHandleLimits(handle, shape);
      const value = handle.value(shape);
      result.push({
        id: handle.id,
        label: t(handle.label),
        cursor: handle.cursor ?? "ew-resize",
        x: at.x + offset.x,
        y: at.y + offset.y,
        value,
        text: formatEditHandleValue(value, limits.precision, handle.unit),
      });
    }
    return result;
  }

  function editHandleFor(shape: CanvasShape, handleId: string): CanvasEditHandle | null {
    const handles = extensionManager.get(shape.type).editing?.handles?.(shape) ?? [];
    return handles.find((handle) => handle.id === handleId) ?? null;
  }

  function editingBounds(): CanvasRect | null {
    const shape = editingShape();
    if (shape) return shapeBounds(shape);
    const stroke = editingStroke();
    if (!stroke) return null;
    const bounds = strokeBounds(stroke);
    return bounds ? { ...bounds, rotation: stroke.rotation ?? 0 } : null;
  }

  function elementEditFrame(): CanvasEditFrameView | null {
    const bounds = editingBounds();
    if (!bounds) return null;
    const at = worldToScreen({ x: bounds.x, y: bounds.y });
    const scale = transform().scale;
    return {
      x: at.x,
      y: at.y,
      width: bounds.width * scale,
      height: bounds.height * scale,
      rotation: bounds.rotation ?? 0,
    };
  }

  function elementEditAnchor(): CanvasEditAnchorView | null {
    const bounds = editingBounds();
    if (!bounds) return null;
    const aabb = rotatedShapeBounds(bounds);
    const topLeft = worldToScreen({ x: aabb.x, y: aabb.y });
    const bottomRight = worldToScreen({
      x: aabb.x + aabb.width,
      y: aabb.y + aabb.height,
    });
    return {
      x: topLeft.x,
      y: topLeft.y,
      width: bottomRight.x - topLeft.x,
      height: bottomRight.y - topLeft.y,
    };
  }

  function elementEditChips(): CanvasEditChipView[] {
    const shape = editingShape();
    const stroke = editingStroke();
    if (!shape && !stroke) return [];
    if (stroke) {
      return [
        {
          id: "strokeColor",
          kind: "palette",
          label: t("Color"),
          color: stroke.style.color,
          palette: PEN_COLORS,
        },
      ];
    }
    return shape ? chipsOf(shape).filter((chip) => !chip.panelOnly) : [];
  }

  /** The element that is being edited, or else the one that is selected. */
  const styledShape = () => editingShape() ?? selectedShape();

  /** What the design card offers to change about the look of the selected element. */
  function styleChips(): CanvasEditChipView[] {
    const shape = styledShape();
    if (!shape) return [];
    return chipsOf(shape).filter(
      ({ id, kind }) => kind !== "action" && kind !== "inspector" && id !== "property:clip",
    );
  }

  function setStyle(chipId: string, value: unknown) {
    const chip = styleChips().find((entry) => entry.id === chipId);
    if (!chip) throw new Error(`No style to change: ${chipId}`);
    applyEditChipValue(chip, value);
  }

  function chipsOf(shape: CanvasShape): CanvasEditChipView[] {
    const extension = extensionManager.get(shape.type);
    const chips: CanvasEditChipView[] = [];
    const palette = extension.creation?.palette;
    if (palette && palette.length > 0) {
      chips.push({
        id: "fill",
        kind: "palette",
        label: t("Color"),
        color: shape.style.color,
        palette,
        gradient: extension.creation?.gradient ? shapeGradient(shape.data) : undefined,
      });
    }
    for (const property of extension.properties ?? []) {
      if (property.when && !property.when(shape)) continue;
      const row = property.row && t(property.row);
      if (property.kind === "shadow") {
        chips.push({
          id: `property:${property.id}`,
          kind: "shadow",
          label: t(property.label),
          row,
          icon: property.icon,
          shadow: shapeShadow(shape.data),
        });
        continue;
      }
      const value = shape.data[property.id] ?? property.default;
      if (property.kind === "swatches") {
        chips.push({
          id: `property:${property.id}`,
          kind: "palette",
          label: t(property.label),
          row,
          color: typeof value === "string" ? value : property.default,
          palette: property.options,
          ring: property.ring,
        });
      } else if (property.kind === "select") {
        const selected = property.options.find((option) => option.value === value);
        chips.push({
          id: `property:${property.id}`,
          kind: "select",
          label: t(property.label),
          row,
          value: selected ? t(selected.label) : String(value),
          icon: property.icon ?? selected?.icon,
          showLabel: property.showLabel,
          showValue: property.showValue,
          panelOnly: property.panelOnly,
          current:
            typeof value === "string" || typeof value === "number"
              ? value
              : String(value),
          options: property.options.map((option) => ({
            value: option.value,
            label: t(option.label),
            icon: option.icon,
          })),
        });
      } else if (property.kind === "number") {
        chips.push({
          id: `property:${property.id}`,
          kind: "number",
          label: t(property.label),
          row,
          icon: property.icon,
          current: typeof value === "number" ? value : property.default,
          min: property.min,
          max: property.max,
          unit: property.unit,
          panelOnly: property.panelOnly,
        });
      } else {
        chips.push({
          id: `property:${property.id}`,
          kind: "toggle",
          label: t(property.label),
          row,
          checked: value === true,
        });
      }
    }
    for (const entry of extension.contextMenu?.(shape, extHost) ?? []) {
      if (!entry.inEditor) continue;
      chips.push({
        id: `action:${entry.id}`,
        kind: "action",
        label: t(entry.label),
        icon: entry.icon,
        run: entry.run,
      });
    }
    for (const inspector of selectedInspectors()) {
      chips.push({
        id: `inspector:${inspector.id}`,
        kind: "inspector",
        label: inspector.title,
        inspectorId: inspector.id,
      });
    }
    return chips;
  }

  function hasElementEditing(shape: CanvasShape): boolean {
    const extension = extensionManager.get(shape.type);
    if (extension.render.editor) return true;
    if ((extension.creation?.palette?.length ?? 0) > 0) return true;
    if (extension.properties?.some((property) => property.when?.(shape) ?? true)) {
      return true;
    }
    if (
      extension.editing?.handles?.(shape).some((handle) => handle.show?.(shape) ?? true)
    ) {
      return true;
    }
    return host.plugins.inspectorsFor(shape.type).length > 0;
  }

  function beginEditHandleDrag(handleId: string, event: PointerEvent) {
    const shape = editingShape();
    if (!shape || shape.locked || !host.canEdit) return;
    const handle = editHandleFor(shape, handleId);
    if (!handle) return;
    stopActiveEdit();
    const limits = editHandleLimits(handle, shape);
    const startValue = handle.value(shape);
    const scale = transform().scale;
    let moved = false;
    state.editMenu = null;
    state.editInput = null;
    beginPointerGesture(event, {
      onMove: (input) => {
        const delta = {
          x: input.event.clientX - event.clientX,
          y: input.event.clientY - event.clientY,
        };
        if (!moved && Math.hypot(delta.x, delta.y) < 3) return;
        if (!moved) {
          moved = true;
          doc.store.beginGesture();
        }
        const next = normalizeEditValue(
          handle.drag
            ? editHandleDragVector(
                startValue,
                delta,
                scale,
                rotateVector(handle.drag(shape), shape.frame.rotation),
              )
            : editHandleDragValue(startValue, delta, scale, handle.axis ?? "x"),
          limits,
        );
        handle.apply(shape, next, extHost);
        invalidate();
      },
      onEnd: () => {
        if (moved) {
          doc.store.endGesture(true);
          invalidate();
        } else {
          openEditInput(handleId);
        }
      },
      onCancel: () => {
        if (!moved) return;
        doc.store.endGesture(false);
        invalidate();
      },
    });
  }

  function openEditInput(handleId: string) {
    const shape = editingShape();
    if (!shape) return;
    const handle = editHandleFor(shape, handleId);
    if (!handle) return;
    const limits = editHandleLimits(handle, shape);
    const value = normalizeEditValue(handle.value(shape), limits);
    state.editMenu = null;
    state.editInput = {
      handleId,
      value: limits.precision > 0 ? value.toFixed(limits.precision) : String(value),
    };
    invalidate();
  }

  function setEditInputValue(value: string) {
    if (!state.editInput) return;
    state.editInput = { ...state.editInput, value };
    invalidate();
  }

  function commitEditInput() {
    const input = state.editInput;
    if (!input) return;
    state.editInput = null;
    const shape = editingShape();
    const handle = shape ? editHandleFor(shape, input.handleId) : null;
    const parsed = Number.parseFloat(input.value.replace(",", "."));
    if (shape && handle && Number.isFinite(parsed)) {
      const limits = editHandleLimits(handle, shape);
      handle.apply(shape, normalizeEditValue(parsed, limits), extHost);
    }
    invalidate();
  }

  function cancelEditInput() {
    if (!state.editInput) return;
    state.editInput = null;
    invalidate();
  }

  function applyEditChipValue(chip: CanvasEditChipView, value: unknown) {
    const stroke = editingStroke();
    if (stroke) {
      if (chip.id === "strokeColor") {
        doc.setStrokeStyle(stroke.id, { color: String(value) });
      }
      invalidate();
      return;
    }
    const shape = styledShape();
    if (!shape) return;
    if (chip.id === "fill") {
      updateShapeStyle(shape.id, { color: String(value) });
    } else if (chip.id.startsWith("property:")) {
      updateShapeData(shape.id, { [chip.id.slice("property:".length)]: value });
    }
    invalidate();
  }

  function openEditChip(chipId: string, x = 0) {
    const chip = elementEditChips().find((entry) => entry.id === chipId);
    if (!chip) return;
    const wasOpen = state.editMenu?.chipId === chipId;
    stopActiveEdit();
    state.editInput = null;
    state.editMenu = null;
    if (chip.run) {
      chip.run();
      return;
    }
    if (chip.kind === "toggle") {
      applyEditChipValue(chip, !chip.checked);
      return;
    }
    state.editMenu = wasOpen ? null : { chipId, x };
    invalidate();
  }

  /** Applies a value from the open menu and leaves the menu open for further changes. */
  function applyEditOption(value: unknown) {
    const menu = state.editMenu;
    if (!menu) return;
    const chip = elementEditChips().find((entry) => entry.id === menu.chipId);
    if (chip) applyEditChipValue(chip, value);
  }

  /** Applies a number within its limits and returns the value now in effect, unchanged when `value` is not a number. */
  function setEditChipNumber(chipId: string, value: number): number {
    const chip = styleChips().find((entry) => entry.id === chipId);
    if (chip?.kind !== "number") throw new Error(`No number to edit: ${chipId}`);
    const { current, min, max } = chip as { current: number; min: number; max: number };
    const next = Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : current;
    if (next !== current) applyEditChipValue(chip, next);
    return next;
  }

  /** Changes parts of the edited element's gradient, adding one if needed; null removes it. Returns the gradient now in effect. */
  function setEditGradient(change: Partial<ShapeGradient> | null): ShapeGradient | null {
    const shape = styledShape();
    if (!shape || !extensionManager.get(shape.type).creation?.gradient)
      throw new Error("The edited element cannot have a gradient");
    const current = shapeGradient(shape.data) ?? DEFAULT_GRADIENT;
    const next = change && { ...current, ...change };
    if (next)
      next.angle = Number.isFinite(next.angle)
        ? ((next.angle % 360) + 360) % 360
        : current.angle;
    updateShapeData(shape.id, { gradient: next });
    invalidate();
    return next;
  }

  /** Changes parts of the edited element's shadow, adding one if needed; null removes it. Returns the shadow now in effect. */
  function setEditShadow(change: Partial<ShapeShadow> | null): ShapeShadow | null {
    const chip = styleChips().find((entry) => entry.kind === "shadow");
    if (!chip) throw new Error("The edited element has no shadow property");
    if (!change) {
      applyEditChipValue(chip, null);
      return null;
    }
    const current = chip.shadow ?? DEFAULT_SHADOW;
    const number = (key: "x" | "y" | "blur", min: number) => {
      const value = change[key] ?? current[key];
      return Number.isFinite(value) ? Math.min(500, Math.max(min, value)) : current[key];
    };
    const next = {
      x: number("x", -500),
      y: number("y", -500),
      blur: number("blur", 0),
      color: change.color ?? current.color,
    };
    applyEditChipValue(chip, next);
    return next;
  }

  function chooseEditOption(value: unknown) {
    applyEditOption(value);
    closeEditMenu();
  }

  function closeEditMenu() {
    if (!state.editMenu) return;
    state.editMenu = null;
    invalidate();
  }

  function cornerHandlesFor(bounds: Rect, rotation: number) {
    const frame = { ...bounds, rotation };
    return CORNER_HANDLES.map((handle) => ({
      handle,
      at: worldToScreen(
        pointOnRotatedShape(frame, {
          x: ((handle.x + 1) / 2) * bounds.width,
          y: ((handle.y + 1) / 2) * bounds.height,
        }),
      ),
    }));
  }

  function boxHandlePositions(element: CanvasElementHandle) {
    if (element.kind === "stroke") {
      if (!element.handles || !element.bounds) return [];
      return cornerHandlesFor(element.bounds, 0);
    }
    const shape = shapesById().get(element.id);
    if (!shape) return [];
    if (extensionManager.get(shape.type).behavior.transform.handles === "none") {
      return [];
    }
    return cornerHandlesFor(shapeBounds(shape), shape.frame.rotation);
  }

  function selectionHandlePositions(bounds: Rect) {
    return cornerHandlesFor(bounds, 0);
  }

  function elementTagForShape(shape: CanvasShape): string | null {
    const tag = extensionManager.get(shape.type).render.tag;
    if (!tag || typeof customElements === "undefined" || !customElements.get(tag)) {
      return null;
    }
    if (state.activeEditSession?.shapeId === shape.id) {
      return null;
    }
    return tag;
  }

  function elementData(shape: CanvasShape): unknown {
    return extensionManager.get(shape.type).events?.data?.(shape, extHost) ?? null;
  }

  function articleStyle(shape: CanvasShape): Record<string, string> {
    const style = shapeArticleStyle(shape, extensionManager);
    const bounds = shapeBounds(shape);
    style["transform-origin"] = `${bounds.width / 2}px ${bounds.height / 2}px`;
    return style;
  }

  function beginEdit(session: CanvasEditSession) {
    if (state.activeEditSession?.shapeId === session.shapeId) return;
    stopActiveEdit();
    selectOnly(session.shapeId);
    state.activeEditSession = session;
  }

  const extHost = extensionRuntime.host;

  const hostContext: CanvasElementContext = {
    t,
    spaceId: host.spaceId,
    wasDragged: () => dragMoved,
    updateData: (id, patch) => {
      const shape = shapesById().get(id);
      if (!shape || shape.locked) return;
      const { text, ...properties } = patch;
      if (typeof text === "string" && !doc.store.editingBodies().has(id)) {
        doc.setText(id, text);
      }
      if (Object.keys(properties).length > 0) updateShapeData(id, properties);
      const fitted = extensionManager
        .get(shape.type)
        .behavior.measurement?.fit?.({ ...shape, data: { ...shape.data, ...patch } });
      if (
        fitted &&
        (fitted.width !== shape.frame.width || fitted.height !== shape.frame.height)
      )
        updateShapeFrame(id, fitted);
    },
    removeShape: (id) => {
      if (shapesById().get(id)?.locked) return;
      doc.remove(id);
      deselect(id);
    },
    body: (id) => doc.store.editText(id),
    undo,
    redo,
    invalidate,
    localPoint: (id, event) => {
      const shape = shapesById().get(id);
      if (!shape) throw new Error(`No element ${id}`);
      refreshViewportRect();
      return localPointInShape(shapeBounds(shape), screenToWorld(screenPoint(event)));
    },
    selectShape: (id) => selectOnly(id),
    setFormattingEditor: (editor) => {
      const toolbar = dom.canvasToolbar;
      if (toolbar) toolbar.editor = editor;
    },
    reportSize: (id, size) => {
      const shape = shapesById().get(id);
      if (!shape || !doc.has(id)) return;
      const extension = extensionManager.get(shape.type);
      const minimum = extension.defaults.minSize;
      if (extension.behavior.transform.resize === "font") {
        if (size.width === undefined || size.height === undefined) return;
        const measured = {
          width: Math.max(minimum.width, size.width),
          height: Math.max(minimum.height, size.height),
        };
        const current = state.intrinsicShapeSizes.get(id);
        if (current?.width === measured.width && current?.height === measured.height)
          return;
        const next = new Map(state.intrinsicShapeSizes);
        next.set(id, measured);
        state.intrinsicShapeSizes = next;
        invalidate();
        if (host.canEdit) {
          const bounds = summaryBounds(id);
          if (bounds) doc.sync.checkExtent(id, bounds);
        }
        return;
      }
      if (!host.canEdit || draggingElementId() === id || !canMoveShape(shape)) {
        return;
      }
      const normalized = extension.behavior.measurement?.normalize
        ? extension.behavior.measurement.normalize(shape, size)
        : size;
      if (!normalized) return;
      const patch: Partial<Pick<CanvasFrame, "width" | "height">> = {};
      if (normalized.width !== undefined) {
        patch.width = Math.max(minimum.width, normalized.width);
      }
      if (normalized.height !== undefined) {
        patch.height = Math.max(minimum.height, normalized.height);
      }
      if (patch.width !== undefined || patch.height !== undefined)
        updateShapeFrame(id, patch);
    },
  };

  const isEditing = (shape: CanvasShape) => state.activeEditSession?.shapeId === shape.id;

  const domShapes = () =>
    state.shapes.filter(
      (shape) => extensionManager.rendersInDom(shape) || isEditing(shape),
    );

  const canvasShapes = memo(
    () => [state.shapes, state.activeEditSession],
    () =>
      state.shapes.filter(
        (shape) =>
          !extensionManager.rendersInDom(shape) &&
          (!isEditing(shape) || extensionManager.get(shape.type).render.editorOverlay),
      ),
  );

  function elementChromePosition(shape: CanvasShape) {
    return (
      extensionManager.get(shape.type).render.chrome?.position(shape, {
        scale: transform().scale,
        worldToScreen,
      }) ?? worldToScreen({ x: shape.frame.x, y: shape.frame.y })
    );
  }

  function elementChromeSize(shape: CanvasShape) {
    return (
      extensionManager.get(shape.type).render.chrome?.size(shape, {
        scale: transform().scale,
        t,
      }) ?? { width: 1, height: 1 }
    );
  }

  const shapeIndex = indexById<CanvasShape>();
  const strokeIndex = indexById<CanvasStroke>();
  const previewIndex = indexById<CanvasStroke>();
  const shapesById = () => shapeIndex(state.shapes);
  const strokesById = () => strokeIndex(state.strokes);
  const hasLockedStrokes = () => state.strokes.some((stroke) => stroke.locked);

  function canMoveUserScopedElement(authorId: string | undefined): boolean {
    return host.canEdit && (!authorId || authorId === host.currentUserId);
  }

  function canMoveShape(shape: CanvasShape): boolean {
    return !shape.locked && canMoveUserScopedElement(shape.authorId);
  }

  function canMoveStroke(stroke: CanvasStroke): boolean {
    return !stroke.locked && canMoveUserScopedElement(stroke.authorId);
  }

  const hoveredLockedElementPosition = () => {
    const id = state.hoveredLockedElement;
    const element = id ? elementHandle(id) : null;
    if (!element?.locked || !element.bounds) return null;

    const shape = element.kind === "shape" ? shapesById().get(element.id) : null;
    if (shape) {
      const bounds = shapeBounds(shape);
      return worldToScreen(pointOnRotatedShape(bounds, { x: bounds.width, y: 0 }));
    }
    return worldToScreen({
      x: element.bounds.x + element.bounds.width,
      y: element.bounds.y,
    });
  };

  function isElementLocked(id: string): boolean {
    return elementHandle(id)?.locked === true;
  }

  function selectOnly(id: string) {
    if (isElementLocked(id)) return;
    setSelection(new Set([id]));
  }

  function toggleSelection(id: string) {
    if (isElementLocked(id)) return;
    const next = new Set(state.selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelection(next);
  }

  function clearSelection() {
    if (state.selectedIds.size > 0) setSelection(new Set());
  }

  function setSelection(ids: Set<string>) {
    const current = state.selectedIds;
    if (ids.size !== current.size || [...ids].some((id) => !current.has(id))) {
      state.selectedIds = ids;
    }
    refresh();
  }

  function deselect(id: string) {
    if (!state.selectedIds.has(id)) return;
    const next = new Set(state.selectedIds);
    next.delete(id);
    setSelection(next);
  }

  function pruneSelection() {
    const next = new Set<string>();
    for (const id of state.selectedIds) {
      const element = elementHandle(id);
      if (element && !element.locked) next.add(id);
    }
    if (next.size !== state.selectedIds.size) setSelection(next);
  }

  function intrinsicShapeSize(shape: CanvasShape) {
    const measurement = extensionManager.get(shape.type).behavior.measurement;
    const reported = state.intrinsicShapeSizes.get(shape.id);
    if (reported && state.activeEditSession?.shapeId === shape.id) return reported;
    return (
      measurement?.measure?.(shape) ??
      reported ??
      measurement?.fallback?.(shape) ??
      extensionManager.get(shape.type).defaults.size
    );
  }

  function shapeBounds(shape: CanvasShape) {
    const frame =
      extensionManager.get(shape.type).behavior.transform.resize === "font"
        ? { ...shape.frame, ...intrinsicShapeSize(shape) }
        : shape.frame;
    return { ...frame, id: shape.id, type: shape.type };
  }

  function isContainerShape(shape: CanvasShape | undefined): boolean {
    return shapeIsContainer(shape, extensionManager);
  }

  function shapeAabb(shape: CanvasShape): Rect {
    return rotatedShapeBounds(shapeBounds(shape));
  }

  function strokeBounds(stroke: Pick<CanvasStroke, "points">): Rect | null {
    const bounds = strokePointBounds(stroke);
    return (
      bounds && {
        x: bounds.minX,
        y: bounds.minY,
        width: bounds.maxX - bounds.minX,
        height: bounds.maxY - bounds.minY,
      }
    );
  }

  function summaryBounds(id: string): BBox | null {
    const shape = shapesById().get(id);
    if (shape) {
      const boxes = [shapeAabb(shape)];
      for (const ref of Object.values(
        dataRefs(shape.type, shape.data as Record<string, unknown>),
      )) {
        const endpoint = ref ? shapesById().get(ref) : undefined;
        if (endpoint) boxes.push(shapeAabb(endpoint));
      }
      const box = unionBounds(boxes) as Rect;
      return [box.x, box.y, box.x + box.width, box.y + box.height];
    }
    const stroke = strokesById().get(id);
    const points = stroke && strokeBounds(stroke);
    if (!stroke || !points) return null;
    const reach = maxStrokeWidth(stroke.style) / 2;
    return [
      points.x - reach,
      points.y - reach,
      points.x + points.width + reach,
      points.y + points.height + reach,
    ];
  }

  function toShape(
    id: string,
    source: CanvasSerializedShape | Record<string, unknown>,
  ): CanvasShape | null {
    return shapeFromSource(id, source, {
      extensions: extensionManager,
      currentOrigin,
      defaultSpaceId: host.spaceId,
    });
  }

  function toStroke(
    id: string,
    source: CanvasStrokeSnapshot | Record<string, unknown>,
  ): CanvasStroke {
    return toCanvasStroke(id, source);
  }

  const storedShapes = new Map<string, CanvasShape>();

  /** In the order they are painted in. */
  let stackedShapes: CanvasShape[] = [];

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  const autoLayout = createAutoLayout({
    extension: (shape) => extensionManager.get(shape.type),
    bounds: shapeBounds,
    isPartial: (id) => doc.sync.isPartial(id),
  });

  /** Changes that are `settled` need no others, `derived` ones are arranged by whoever writes them. */
  function syncShapesFromStore(
    changed: ReadonlySet<string>,
    origin: "edit" | "derived" | "settled",
  ) {
    const created: CanvasShape[] = [];
    for (const id of changed) {
      const item = doc.shapeItem(id);
      const shape = item && toShape(id, item);
      if (shape && extensionManager.isValid(shape)) {
        if (!storedShapes.has(id)) created.push(shape);
        storedShapes.set(id, shape);
      } else storedShapes.delete(id);
    }
    if (origin === "edit" && host.canEdit) followEdit(changed, created);
    else if (origin !== "derived") {
      arrangeShapes(new Set());
      autoLayout.engine.takeArranged();
      const { landing } = state;
      const isGone = (id: string | null) => id !== null && !storedShapes.has(id);
      if (landing && (isGone(landing.parent) || isGone(landing.before))) state.landing = null;
    }
    // Following an edit can put shapes into other containers.
    stackedShapes = stackShapes(storedShapes.values(), (type) =>
      extensionManager.zOrder(type),
    );
    showShapes();

    pruneSelection();

    if (state.intrinsicShapeSizes.size > 0) {
      const live = new Set(state.shapes.map((shape) => shape.id));
      let changed = false;
      const next = new Map(state.intrinsicShapeSizes);
      for (const id of next.keys()) {
        if (!live.has(id)) {
          next.delete(id);
          changed = true;
        }
      }
      if (changed) state.intrinsicShapeSizes = next;
    }
  }

  /** Offset on the screen of elements that are being dragged out of their place. */
  let lift: { ids: ReadonlySet<string>; dx: number; dy: number } | null = null;

  /** The section whose spacing is being dragged. */
  let spacedSection: string | null = null;

  /** Elements that follow the pointer without delay. */
  function heldIds(): ReadonlySet<string> {
    if (spacedSection !== null) {
      return new Set([spacedSection, ...autoLayout.descendants(spacedSection)]);
    }
    if (!dragState) return new Set();
    if (dragState.type === "shape" || dragState.type === "selection-scale")
      return new Set(dragState.shapes.map((shape) => shape.id));
    return new Set("elementId" in dragState ? [dragState.elementId] : []);
  }

  function arrangeShapes(leaders: ReadonlySet<string>) {
    autoLayout.update({
      shapes: storedShapes,
      leaders,
      isWarm: doc.store.isGesturing(),
      shown: (id) => {
        const shape = shapesById().get(id) ?? storedShapes.get(id);
        if (!shape) throw new Error(`Cannot arrange unknown canvas element ${id}`);
        return shapeBounds(shape);
      },
    });
    if (reducedMotion.matches) autoLayout.engine.arrive();
    else autoLayout.engine.advance(0, heldIds());
    animateLayout();
  }

  /** Arranges what a change of the user has an influence on, and writes what follows from it. */
  function followEdit(changed: ReadonlySet<string>, created: readonly CanvasShape[]) {
    adoptShapes(created);
    const leaders = new Set(
      [...changed].filter((id) => {
        const shape = storedShapes.get(id);
        if (!shape || !autoLayout.has(id)) return false;
        // What moves along with its container has nothing to decide.
        const parent = autoLayout.parentOf(id);
        if (parent !== null && changed.has(parent)) return false;
        return autoLayout.hasStrayed(shape);
      }),
    );
    const holds = [...leaders].flatMap((id) => {
      const hold = autoLayout.movedHold(storedShapes.get(id) as CanvasShape);
      return hold ? [{ id, hold }] : [];
    });
    if (holds.length > 0) {
      doc.derive(() => {
        for (const { id, hold } of holds) doc.patchShape(id, "data", { layoutHold: hold });
      });
    }
    arrangeShapes(leaders);
    const corrections = autoLayout.takeCorrections();
    if (corrections.length === 0) return;
    const riders = ridersOf(corrections);
    doc.derive(() => {
      for (const { shape, frame } of corrections) doc.patchShape(shape.id, "frame", frame);
      for (const { element, dx, dy } of riders) {
        if ("points" in element) translateStroke(element.id, element.points, dx, dy);
        else translateShape(element, dx, dy);
      }
    });
  }

  /** What lies in a section that the layout moves, without being arranged itself. */
  function ridersOf(corrections: ReturnType<typeof autoLayout.takeCorrections>) {
    const moves = corrections.flatMap(({ shape, frame }) => {
      const dx = (frame.x ?? shape.frame.x) - shape.frame.x;
      const dy = (frame.y ?? shape.frame.y) - shape.frame.y;
      const container = extensionManager.get(shape.type).behavior.container;
      return container && (dx !== 0 || dy !== 0) ? [{ shape, container, dx, dy }] : [];
    });
    if (moves.length === 0) return [];
    // The innermost section counts, since those inside of others move with them.
    moves.sort(
      (a, b) =>
        a.shape.frame.width * a.shape.frame.height -
        b.shape.frame.width * b.shape.frame.height,
    );
    const loose = [
      ...state.strokes,
      ...[...storedShapes.values()].filter((shape) => !autoLayout.has(shape.id)),
    ];
    return loose.flatMap((element) => {
      const bounds = "points" in element ? strokeBounds(element) : shapeAabb(element);
      const move =
        bounds &&
        moves.find(({ shape, container }) => container.containsBounds(shape, bounds));
      return move ? [{ element, dx: move.dx, dy: move.dy }] : [];
    });
  }

  /** Puts new elements into the container they were created in. */
  function adoptShapes(created: readonly CanvasShape[]) {
    const loose = created.filter(
      (shape) =>
        layoutParentOf(shape.data) === null &&
        autoLayout.isArrangeable(shape) &&
        !created.some(
          (other) =>
            other !== shape &&
            extensionManager
              .get(other.type)
              .behavior.container?.containsBounds(other, shapeAabb(shape)),
        ),
    );
    const ids = new Set(created.map((shape) => shape.id));
    const placed = loose.flatMap((shape) => {
      const bounds = shapeAabb(shape);
      const center = {
        x: bounds.x + bounds.width / 2,
        y: bounds.y + bounds.height / 2,
      };
      const { parent, before } = autoLayout.landing(ids, shape, center, false);
      return parent === null ? [] : [{ id: shape.id, parent, before }];
    });
    if (placed.length === 0) return;
    doc.derive(() => {
      for (const parent of new Set(placed.map((shape) => shape.parent))) {
        const together = placed.filter((shape) => shape.parent === parent);
        putInto(
          parent,
          together[0].before,
          together.map(({ id }) => id),
        );
      }
    });
  }

  /** Makes elements children of a container, in front of `before` or at the end. */
  function putInto(parent: string, before: string | null, ids: readonly string[]) {
    for (const [id, layoutOrder] of autoLayout.orders(parent, before, ids)) {
      doc.patchShape(id, "data", {
        layoutOrder,
        ...(ids.includes(id) && { layoutParent: parent }),
      });
    }
  }

  let layoutRafId: number | null = null;
  let layoutTime: number | null = null;

  function animateLayout() {
    if (layoutRafId !== null || !autoLayout.engine.isMoving()) return;
    layoutRafId = requestAnimationFrame((time) => {
      layoutRafId = null;
      const elapsed = layoutTime === null ? 1 / 60 : (time - layoutTime) / 1000;
      layoutTime = time;
      // Two callbacks of one frame are no time apart, and a hidden tab resumes where it was.
      const dt = Math.min(Math.max(elapsed, 1 / 1000), 1 / 30);
      if (!autoLayout.engine.advance(dt, heldIds())) layoutTime = null;
      showShapes();
      refresh();
      animateLayout();
    });
  }

  const shownShapes = new WeakMap<CanvasShape, CanvasShape>();

  /** The shape where it is on the screen, on its way to where the layout has put it. */
  function shownShape(shape: CanvasShape): CanvasShape {
    const isLifted = lift?.ids.has(shape.id) === true;
    if (!isLifted && !autoLayout.has(shape.id)) return shape;
    const frame = { ...shape.frame };
    if (autoLayout.has(shape.id)) {
      const { x, y, width, height } = autoLayout.shownFrame(shape.id);
      const { resize } = extensionManager.get(shape.type).behavior.transform;
      Object.assign(frame, resize === "box" ? { x, y, width, height } : { x, y });
    }
    if (lift && isLifted) {
      frame.x += lift.dx;
      frame.y += lift.dy;
    }
    const isAt = ({ frame: other }: CanvasShape) =>
      Math.abs(other.x - frame.x) < 0.01 &&
      Math.abs(other.y - frame.y) < 0.01 &&
      Math.abs(other.width - frame.width) < 0.01 &&
      Math.abs(other.height - frame.height) < 0.01;
    if (isAt(shape)) return shape;
    const known = shownShapes.get(shape);
    if (known && isAt(known)) return known;
    const shown = { ...shape, frame };
    shownShapes.set(shape, shown);
    return shown;
  }

  function showShapes() {
    const shapes = resolveShapes(stackedShapes.map(shownShape));
    if (!sameItems(shapes, state.shapes)) state.shapes = shapes;
  }

  const resolvedShapes = new WeakMap<
    CanvasShape,
    {
      shape: CanvasShape;
      sizes: typeof state.intrinsicShapeSizes;
      fonts: number;
      links: ReadonlyMap<string, CanvasShape | undefined>;
    }
  >();

  function resolveShapes(shapes: CanvasShape[]): CanvasShape[] {
    const byId = new Map(shapes.map((shape) => [shape.id, shape]));
    const sizes = state.intrinsicShapeSizes;
    const fonts = loadedFontCount();
    return shapes.map((shape) => {
      const resolve = extensionManager.get(shape.type).behavior.resolve;
      if (!resolve) return shape;
      const known = resolvedShapes.get(shape);
      if (
        known?.sizes === sizes &&
        known.fonts === fonts &&
        [...known.links].every(([id, linked]) => byId.get(id) === linked)
      ) {
        return known.shape;
      }
      const links = new Map<string, CanvasShape | undefined>();
      const resolved = resolve(shape, (id) => {
        const linked = byId.get(id);
        links.set(id, linked);
        return linked && { ...linked, frame: shapeBounds(linked) };
      });
      resolvedShapes.set(shape, { shape: resolved, sizes, fonts, links });
      return resolved;
    });
  }

  const strokeSources = new WeakMap<
    CanvasStroke,
    { points: unknown; updatedAt: unknown }
  >();

  function syncStrokesFromStore() {
    const previous = new Map(state.strokes.map((stroke) => [stroke.id, stroke]));
    const next = doc
      .strokeEntries()
      .map((entry) => {
        const existing = previous.get(entry.id);
        const source = existing && strokeSources.get(existing);
        if (
          source &&
          source.points === entry.points &&
          source.updatedAt === entry.updatedAt
        ) {
          return existing;
        }
        const stroke = toStroke(entry.id, entry.item());
        strokeSources.set(stroke, { points: entry.points, updatedAt: entry.updatedAt });
        return stroke;
      })
      .sort((a, b) => a.updatedAt - b.updatedAt || a.id.localeCompare(b.id));

    if (!sameItems(next, state.strokes)) state.strokes = next;
    pruneSelection();
    scheduleInkRender();
  }

  function serializeSnapshot(): string {
    const snapshot: CanvasSnapshot = {
      version: 1,
      shapes: state.shapes.map((shape) => extensionManager.serialize(shape)),
      strokes: state.strokes.map((stroke) => ({
        id: stroke.id,
        points: stroke.points.map(cloneFreehandPoint),
        style: { ...stroke.style },
        kind: stroke.kind,
        rotation: stroke.rotation,
        authorId: stroke.authorId,
        locked: stroke.locked,
        updatedAt: stroke.updatedAt,
      })),
    };
    return JSON.stringify(snapshot);
  }

  function dispatchSaveStatus() {
    window.dispatchEvent(
      new CustomEvent("save-status-changed", {
        detail: { status: state.saveState },
      }),
    );
  }

  function markSaved() {
    state.saveState = "saved";
    dispatchSaveStatus();
    if (saveStateTimer) clearTimeout(saveStateTimer);
    saveStateTimer = setTimeout(() => {
      if (state.saveState === "saved") {
        state.saveState = "idle";
        dispatchSaveStatus();
        invalidate();
      }
    }, 1600);
  }

  /** Autosave. Document canvases persist every edit through their room already. */
  async function manualSave() {
    if (!isReady || host.documentId) return;

    state.saveState = "saving";
    dispatchSaveStatus();
    try {
      await host.save(serializeSnapshot());
      markSaved();
    } catch (err) {
      state.saveState = "idle";
      host.error(err instanceof Error ? err.message : String(err));
      dispatchSaveStatus();
    }
  }

  function scheduleSave() {
    if (!isReady) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      void manualSave();
    }, 1200);
  }

  function saveImmediately() {
    if (!isReady) return;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    void manualSave();
  }

  let cachedViewportRect: DOMRect | null = null;

  function screenPoint(event: CanvasClientPoint) {
    return screenPointIn(event, cachedViewportRect);
  }

  function refreshViewportRect() {
    const rect = dom.viewport?.getBoundingClientRect();
    if (rect) cachedViewportRect = rect;
  }

  const transform = () => buildTransform(state.camera, state.screen, FIT_REFERENCE);

  let hasFitInitialView = false;

  function reservedSidebarWidth(): number {
    if (typeof window === "undefined") return 0;
    if (!window.matchMedia("(min-width: 768px)").matches) return 0;
    const rect = document.querySelector(".sidebar")?.getBoundingClientRect();
    return Math.max(0, rect?.right ?? 0);
  }

  function moveToBounds(bounds: Rect) {
    const inset = reservedSidebarWidth();
    const scale = transform().scale;
    state.camera = {
      ...state.camera,
      centerX: bounds.x + bounds.width / 2 - inset / (2 * scale),
      centerY: bounds.y + bounds.height / 2,
    };
    invalidate();
  }

  function slides(): CanvasShape[] {
    const frames = state.shapes.filter(isContainerShape);
    return frames.sort((a, b) => {
      const sameRow =
        Math.abs(a.frame.y - b.frame.y) < Math.min(a.frame.height, b.frame.height) / 2;
      return sameRow ? a.frame.x - b.frame.x : a.frame.y - b.frame.y;
    });
  }

  function showSlide(index: number) {
    const frames = slides();
    const frame = frames[Math.max(0, Math.min(frames.length - 1, index))];
    if (!frame) return stopPresenting();
    state.presenting = { index: frames.indexOf(frame) };
    const baseScale = Math.min(
      state.screen.width / FIT_REFERENCE.width,
      state.screen.height / FIT_REFERENCE.height,
    );
    const scale = Math.min(
      state.screen.width / frame.frame.width,
      state.screen.height / frame.frame.height,
    );
    state.camera = {
      centerX: frame.frame.x + frame.frame.width / 2,
      centerY: frame.frame.y + frame.frame.height / 2,
      zoom: scale / baseScale,
    };
    invalidate();
  }

  function startPresenting() {
    if (slides().length === 0) {
      host.error(t("Add a frame or slide to present"));
      return;
    }
    stopActiveEdit();
    exitEditMode();
    clearSelection();
    const pointer = localPointer;
    const selected = pointer
      ? slides().findIndex((frame) => pointInRotatedShape(pointer, frame.frame))
      : -1;
    void dom.viewport?.requestFullscreen().then(() => showSlide(Math.max(0, selected)));
  }

  function stopPresenting() {
    if (!state.presenting) return;
    state.presenting = null;
    if (document.fullscreenElement) void document.exitFullscreen();
    fitView();
  }

  function handlePresentingKey(event: KeyboardEvent) {
    const presenting = state.presenting;
    if (!presenting) return false;
    if (["ArrowRight", "ArrowDown", "PageDown", " ", "Enter"].includes(event.key)) {
      showSlide(presenting.index + 1);
    } else if (["ArrowLeft", "ArrowUp", "PageUp", "Backspace"].includes(event.key)) {
      showSlide(presenting.index - 1);
    } else if (event.key === "Home" || event.key === "End") {
      showSlide(event.key === "Home" ? 0 : slides().length - 1);
    } else if (event.key === "Escape") {
      stopPresenting();
    } else {
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  function documentContentBounds(): BBox | null {
    const bounds = documentBounds;
    return bounds && (bounds[2] > bounds[0] || bounds[3] > bounds[1]) ? bounds : null;
  }

  function loadViewport() {
    const rect = worldViewportBounds(state.camera, state.screen, FIT_REFERENCE);
    doc.sync.setViewport([rect.x, rect.y, rect.x + rect.width, rect.y + rect.height]);
  }

  function selectionContentBounds(): BBox | null {
    let box: BBox | null = null;
    for (const id of state.selectedIds) {
      const bounds = summaryBounds(id);
      if (!bounds) continue;
      box = box
        ? [
            Math.min(box[0], bounds[0]),
            Math.min(box[1], bounds[1]),
            Math.max(box[2], bounds[2]),
            Math.max(box[3], bounds[3]),
          ]
        : bounds;
    }
    return box;
  }

  function fitView(maxZoom = 5) {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let hasContent = false;

    const selected = selectionContentBounds();
    if (selected) {
      [minX, minY, maxX, maxY] = selected;
      hasContent = true;
    } else {
      const known = documentContentBounds();
      if (known) {
        [minX, minY, maxX, maxY] = known;
        hasContent = true;
      }

      for (const shape of state.shapes) {
        const bounds = shapeAabb(shape);
        if (bounds.x < minX) minX = bounds.x;
        if (bounds.y < minY) minY = bounds.y;
        if (bounds.x + bounds.width > maxX) maxX = bounds.x + bounds.width;
        if (bounds.y + bounds.height > maxY) maxY = bounds.y + bounds.height;
        hasContent = true;
      }
      for (const stroke of state.strokes) {
        for (const point of stroke.points) {
          if (point.x < minX) minX = point.x;
          if (point.y < minY) minY = point.y;
          if (point.x > maxX) maxX = point.x;
          if (point.y > maxY) maxY = point.y;
          hasContent = true;
        }
      }
    }

    const inset = reservedSidebarWidth();
    const baseScale = Math.min(
      state.screen.width / FIT_REFERENCE.width,
      state.screen.height / FIT_REFERENCE.height,
    );

    if (!hasContent) {
      state.camera = { centerX: -inset / (2 * baseScale), centerY: 0, zoom: 1 };
      invalidate();
      return;
    }

    const width = Math.max(1, maxX - minX + 160);
    const height = Math.max(1, maxY - minY + 160);
    const availableWidth = Math.max(1, state.screen.width - inset);
    const fitScale = Math.min(availableWidth / width, state.screen.height / height);
    const zoom = Math.max(0.25, Math.min(maxZoom, fitScale / baseScale));
    const appliedScale = baseScale * zoom;

    state.camera = {
      centerX: (minX + maxX) / 2 - inset / (2 * appliedScale),
      centerY: (minY + maxY) / 2,
      zoom,
    };
    invalidate();
  }

  function fitInitialView(isInitialContent: boolean) {
    if (hasFitInitialView || !isReady) return;
    if (
      !documentContentBounds() &&
      state.shapes.length === 0 &&
      state.strokes.length === 0
    ) {
      return;
    }
    hasFitInitialView = true;
    if (isInitialContent) fitView(1);
  }

  let foundShape: { id: string; at: number } | null = null;
  const FOUND_FADE_MS = 1500;

  function drawFoundShape(target: CanvasGpu) {
    const found = foundShape;
    const shape = found && shapesById().get(found.id);
    if (!found || !shape) return;
    const fade = 1 - (performance.now() - found.at) / FOUND_FADE_MS;
    if (fade <= 0) {
      foundShape = null;
      return;
    }
    const { scale, dx, dy } = transform();
    const bounds = shapeBounds(shape);
    const pad = 6;
    drawRoundedRect(
      target,
      rectQuad(
        bounds.x * scale + dx - pad,
        bounds.y * scale + dy - pad,
        bounds.width * scale + pad * 2,
        bounds.height * scale + pad * 2,
        (bounds.rotation * Math.PI) / 180,
      ),
      {
        radius: 10,
        fill: [0.96, 0.62, 0.04, 0.12],
        stroke: [0.96, 0.62, 0.04, 1],
        strokeWidth: 3,
        alpha: fade,
      },
    );
    scheduleInkRender();
  }

  function handleBrowserFindMatch(event: Event) {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;

    const article = target.closest<HTMLElement>("[data-find-shape-id]");
    const shapeId = article?.dataset.findShapeId;
    const shape = shapeId ? shapesById().get(shapeId) : null;
    if (!article || !shape) return;

    moveToBounds(shapeAabb(shape));
    foundShape = { id: shape.id, at: performance.now() };
    scheduleInkRender();

    requestAnimationFrame(() => {
      if (article.isConnected) article.setAttribute("hidden", "until-found");
      dom.viewport?.scrollTo(0, 0);
    });
  }

  const fitInitialViewIfNeeded = fitInitialView;

  async function pasteFromContextMenu() {
    const insertAt = contextMenuInsertWorld.current ?? insertionPointFromEvent();
    state.contextMenuPos = null;
    contextMenuInsertWorld.current = null;
    const clipboard = await clipboardApi.readSystemClipboard();
    const data = {
      getData: (type: string) =>
        type === CANVAS_CLIPBOARD_MIME
          ? clipboard.canvasJson
          : type === "text/html"
            ? clipboard.html
            : type === "text/plain"
              ? clipboard.text
              : "",
      files: [] as unknown as FileList,
      items: [] as unknown as DataTransferItemList,
      types: [CANVAS_CLIPBOARD_MIME, "text/html", "text/plain"],
    } as unknown as DataTransfer;
    routeExtensionInput(
      "paste",
      { preventDefault: () => {} } as ClipboardEvent,
      data,
      insertAt,
    );
  }

  function collectSelection(): {
    shapes: CanvasSerializedShape[];
    strokes: CanvasStrokeSnapshot[];
  } {
    const ids = selectionWithContents();
    const selShapes = state.shapes
      .filter((shape) => ids.has(shape.id) && !shape.locked)
      .map((shape) => extensionManager.serialize(shape));
    const selStrokes = state.strokes
      .filter((stroke) => ids.has(stroke.id) && !stroke.locked)
      .map((stroke) => ({
        id: stroke.id,
        points: stroke.points.map(cloneFreehandPoint),
        style: { ...stroke.style },
        kind: stroke.kind,
        rotation: stroke.rotation,
        authorId: stroke.authorId,
        locked: stroke.locked,
        updatedAt: stroke.updatedAt,
      }));
    return { shapes: selShapes, strokes: selStrokes };
  }

  function selectedCanvasClipboard(): CanvasClipboard | null {
    const selection = collectSelection();
    const imageSrc: Record<string, string> = {};
    for (const shape of selection.shapes) {
      if (shape.type !== "image") continue;
      const src = shape.data.src;
      if (typeof src !== "string" || !src) continue;
      const rendered = paintedImageUrl(
        src,
        (shape.frame.width ?? 0) / imageCrop(shape.data).width,
        transform().scale,
        dpr,
      );
      if (rendered !== src) imageSrc[shape.id] = rendered;
    }
    return clipboardApi.createCanvasClipboard(selection, imageSrc);
  }

  function handleCopy(event: ClipboardEvent) {
    if (clipboardApi.hasActiveTextSelection(event)) return;
    const payload = selectedCanvasClipboard();
    if (!payload) return;
    const json = clipboardApi.serializeCanvasClipboard(payload);
    event.preventDefault();
    event.clipboardData?.setData(CANVAS_CLIPBOARD_MIME, json);
    event.clipboardData?.setData(
      "text/html",
      clipboardApi.canvasClipboardToDocumentHtml(payload, { includeMetadata: true }),
    );
    event.clipboardData?.setData(
      "text/plain",
      clipboardApi.canvasClipboardToPlainText(payload),
    );
  }

  function handleCut(event: ClipboardEvent) {
    if (clipboardApi.hasActiveTextSelection(event)) return;
    const payload = selectedCanvasClipboard();
    if (!payload) return;
    const json = clipboardApi.serializeCanvasClipboard(payload);
    event.preventDefault();
    event.clipboardData?.setData(CANVAS_CLIPBOARD_MIME, json);
    event.clipboardData?.setData(
      "text/html",
      clipboardApi.canvasClipboardToDocumentHtml(payload, { includeMetadata: true }),
    );
    event.clipboardData?.setData(
      "text/plain",
      clipboardApi.canvasClipboardToPlainText(payload),
    );
    deleteSelection();
  }

  function copySelectionToClipboard() {
    const payload = selectedCanvasClipboard();
    if (!payload) return;
    const html = clipboardApi.canvasClipboardToDocumentHtml(payload, {
      includeMetadata: true,
    });
    const text = clipboardApi.canvasClipboardToPlainText(payload);
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      navigator.clipboard
        .write([
          new ClipboardItem({
            "text/html": new Blob([html], { type: "text/html" }),
            "text/plain": new Blob([text], { type: "text/plain" }),
          }),
        ])
        .catch(() => navigator.clipboard?.writeText(text).catch(() => {}));
      return;
    }
    navigator.clipboard?.writeText(text).catch(() => {});
  }

  function cutSelectionToClipboard() {
    const payload = selectedCanvasClipboard();
    if (!payload) return;
    const html = clipboardApi.canvasClipboardToDocumentHtml(payload, {
      includeMetadata: true,
    });
    const text = clipboardApi.canvasClipboardToPlainText(payload);
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      navigator.clipboard
        .write([
          new ClipboardItem({
            "text/html": new Blob([html], { type: "text/html" }),
            "text/plain": new Blob([text], { type: "text/plain" }),
          }),
        ])
        .catch(() => navigator.clipboard?.writeText(text).catch(() => {}));
    } else {
      navigator.clipboard?.writeText(text).catch(() => {});
    }
    deleteSelection();
  }

  function pasteCanvasClipboard(
    payload: CanvasClipboard,
    at: { x: number; y: number },
  ): void {
    const xs = [
      ...payload.shapes.map((shape) => shape.frame.x),
      ...payload.strokes.flatMap((stroke) => stroke.points.map((point) => point.x)),
    ];
    const ys = [
      ...payload.shapes.map((shape) => shape.frame.y),
      ...payload.strokes.flatMap((stroke) => stroke.points.map((point) => point.y)),
    ];
    if (xs.length === 0 || ys.length === 0) return;
    const dx = at.x - Math.min(...xs);
    const dy = at.y - Math.min(...ys);
    const now = Date.now();
    const pastedShapeIds = new Set<string>();
    const pastedStrokeIds = new Set<string>();
    const copies = new Map(
      payload.shapes.map((shape) => [shape.id, `shape-${crypto.randomUUID()}`]),
    );

    doc.transact(() => {
      payload.shapes.forEach((shape, index) => {
        const id = copies.get(shape.id) as string;
        pastedShapeIds.add(id);
        const behavior = extensionManager.get(shape.type).behavior;
        const rebound = {
          ...shape,
          data: {
            ...shape.data,
            ...rebindLayout(shape.data, copies),
            ...behavior.rebind?.(shape as CanvasShape, copies),
          },
        } as CanvasShape;
        const moved = behavior.reshape?.(rebound, (point) => ({
          x: point.x + dx,
          y: point.y + dy,
        }));
        doc.putShape({
          ...rebound,
          id,
          frame: {
            ...shape.frame,
            x: Math.round(shape.frame.x + dx),
            y: Math.round(shape.frame.y + dy),
          },
          data: { ...rebound.data, ...moved },
          authorId: shape.authorId ? host.currentUserId : undefined,
          updatedAt: now,
          z: now + index,
        });
      });
      for (const stroke of payload.strokes) {
        const id = `stroke-${crypto.randomUUID()}`;
        pastedStrokeIds.add(id);
        doc.putStroke({
          id,
          points: stroke.points.map((point) => ({
            ...point,
            x: point.x + dx,
            y: point.y + dy,
          })),
          style: { ...stroke.style },
          kind: stroke.kind,
          rotation: stroke.rotation,
          authorId: stroke.authorId ? host.currentUserId : undefined,
          updatedAt: now,
        });
      }
    });

    setSelection(withoutContainedIds(new Set([...pastedShapeIds, ...pastedStrokeIds])));
    state.activeTool = "select";
  }

  function insertConvertedShapes(nextShapes: CanvasShape[]): boolean {
    if (nextShapes.length === 0) return false;
    const pastedShapeIds = new Set<string>();

    doc.transact(() => {
      for (const shape of nextShapes) {
        pastedShapeIds.add(shape.id);
        doc.putShape({ ...shape, updatedAt: Date.now() });
      }
    });

    setSelection(pastedShapeIds);
    state.activeTool = "select";
    return true;
  }

  function routeExtensionInput(
    kind: CanvasInputKind,
    event: ClipboardEvent | DragEvent,
    data: DataTransfer | null,
    at: { x: number; y: number },
    phase: "preview" | "commit" = "commit",
  ) {
    if (!host.canEdit) return false;
    return extensionManager.handleInput(kind, event, {
      data,
      at: () => at,
      phase,
      command: (name, payload) => {
        const value = payload as Record<string, unknown> | undefined;
        if (name === "paste-canvas") {
          pasteCanvasClipboard(
            value?.payload as CanvasClipboard,
            value?.at as CanvasPoint,
          );
          return true;
        }
        if (name === "paste-rich") {
          const html = String(value?.html ?? "");
          const text = String(value?.text ?? "");
          return insertConvertedShapes(
            clipboardApi.documentClipboardToCanvasShapes(
              html.trim()
                ? { html, text, at: value?.at as CanvasPoint }
                : { text, at: value?.at as CanvasPoint },
            ),
          );
        }
        return extensionRuntime.command(name, payload);
      },
    });
  }

  function handlePaste(event: ClipboardEvent) {
    if (clipboardApi.isTextEditingEvent(event)) return;
    routeExtensionInput("paste", event, event.clipboardData, insertionPointFromEvent());
  }

  const viewportCursor = () => {
    if (state.isPanning) return "grabbing";
    if (state.editMode) return state.editMode.cursor ?? "crosshair";
    return state.hoverCursor ?? makeCanvasCursor(host.cursorColor);
  };

  function screenToWorld(point: { x: number; y: number }) {
    return viewportScreenToWorld(point.x, point.y, transform());
  }

  function worldToScreen(point: { x: number; y: number }) {
    return viewportWorldToScreen(point.x, point.y, transform());
  }

  let cssGridMajor = "rgba(15, 23, 42, 0.13)";
  let cssGridMinor = "rgba(15, 23, 42, 0.07)";
  let cssInkColor = FREEHAND_STYLE.color;
  let cssChromeText = "#1e3a8a";

  function refreshCssVars() {
    themeColors.clear();
    const theme = readCanvasTheme(dom.viewport, { ink: FREEHAND_STYLE.color });
    cssGridMajor = theme.gridMajor;
    cssGridMinor = theme.gridMinor;
    cssInkColor = theme.ink;
    cssChromeText = theme.chromeText;
  }

  function updateThemeMode() {
    state.isDarkMode = resolveDarkMode();
    invalidate();
    queueMicrotask(renderThemeChanged);
  }

  function renderThemeChanged() {
    refreshCssVars();
    invalidate();
  }

  function applyGridType(value: unknown) {
    const next: GridType =
      value === "clean" || value === "dots" || value === "grid" ? value : "dots";
    if (next === state.gridType) return;
    state.gridType = next;
  }

  function defaultInkColor() {
    return cssInkColor;
  }

  function renderedInk(): { strokes: CanvasStroke[]; moved: InkOffset | null } {
    const preview = strokePreview;
    if (!preview) return { strokes: state.strokes, moved: null };
    const replacements = new Map(preview.strokes.map((stroke) => [stroke.id, stroke]));
    return {
      strokes: state.strokes.map((stroke) => replacements.get(stroke.id) ?? stroke),
      moved:
        preview.dx !== 0 || preview.dy !== 0
          ? { strokes: new Set(preview.strokes), dx: preview.dx, dy: preview.dy }
          : null,
    };
  }

  const renderedIndex = indexById<CanvasStroke>();

  const selectionSnapshot = () => {
    const ink = renderedInk();
    return {
      strokes: renderedIndex(ink.strokes),
      moved: ink.moved,
      selectedIds: state.selectedIds,
      remoteSelectedStrokeIds: remoteCanvasStrokeSelections(),
      selectionBounds: selectedGroupBounds() ?? undefined,
      selectedShapeBounds: [...state.selectedIds]
        .map((id) => shapesById().get(id))
        .filter(
          (shape): shape is CanvasShape =>
            shape != null &&
            extensionManager.get(shape.type).behavior.transform.handles !== "none",
        )
        .map(shapeBounds),
      remoteSelectedShapeBounds: remoteCanvasSelections().map((selection) => ({
        x: selection.bounds.x,
        y: selection.bounds.y,
        width: selection.bounds.width,
        height: selection.bounds.height,
        rotation: selection.bounds.rotation,
        color: selection.cursorColor,
      })),
    };
  };

  let gpu: CanvasGpu | null = null;
  function gpuView() {
    gpu ??= createCanvasGpu(invalidate, true);
    return gpu.lost ? null : gpu;
  }

  /** All state the scene is painted from; anything else has to call {@link invalidate}. */
  const sceneInputs = () => [
    state.shapes,
    state.strokes,
    strokePreview,
    state.camera,
    state.screen,
    dpr,
    state.gridType,
    state.isDarkMode,
    state.hoverRegion,
    state.selectedIds,
    state.textEdit,
    state.activeEditSession,
    state.presenting,
    state.intrinsicShapeSizes,
  ];
  let paintedScene: readonly unknown[] = [];

  function renderScene() {
    const canvas = dom.scene;
    const target = canvas ? gpuView() : null;
    if (!canvas || !target) return;
    sceneDirty = false;
    paintedScene = sceneInputs();

    const view = { transform: transform(), screen: state.screen, dpr };
    beginPass(target, view);
    renderGrid(target);
    const helpers = paintHelpers(view, {
      invalidate,
      host: extHost,
      chrome: true,
    });
    const visible = worldViewportBounds(state.camera, state.screen, FIT_REFERENCE, 64);
    renderContent(target, helpers, visible, requestSceneFrame);
    for (const shape of state.presenting ? [] : canvasShapes()) {
      const chrome = extensionManager.get(shape.type).render.chrome;
      if (chrome && rectsIntersect(visible, shapeAabb(shape)))
        chrome.paint(target, shape, helpers);
    }
    imageProcessing.retain((id) => shapesById().has(id));
    presentPass(target, canvas);
  }

  function renderContent(
    target: CanvasGpu,
    helpers: CanvasPaintHelpers,
    visible: Rect,
    refreshTiles: () => void,
    exclude?: string,
  ) {
    renderShapes(target, helpers, visible, exclude);
    renderTileShapes(target, visible, refreshTiles);
    const ink = renderedInk();
    drawStrokes(target, ink.strokes, defaultInkColor(), ink.moved);
  }

  async function captureRegion(options: {
    region: Rect;
    scale: number;
    format: "png" | "jpg";
    exclude?: string;
    background?: boolean;
  }): Promise<Blob> {
    const { region, scale } = options;
    const width = Math.round(region.width * scale);
    const height = Math.round(region.height * scale);
    if (width < 1 || height < 1) throw new Error("Nothing to export");
    let dirty = true;
    let failure: unknown = null;
    let wake: (() => void) | null = null;
    const invalidateExport = () => {
      dirty = true;
      wake?.();
    };
    const target = createCanvasGpu(invalidateExport);
    const limit = Math.min(8192, target.gl.getParameter(target.gl.MAX_RENDERBUFFER_SIZE));
    const processing = createImageProcessing({
      plugins: host.plugins,
      reportError: (error) => {
        failure = error;
        wake?.();
      },
    });
    try {
      if (width > limit || height > limit) {
        throw new Error(`An export of ${width}×${height} exceeds ${limit}px`);
      }
      const view = {
        transform: { scale, dx: -region.x * scale, dy: -region.y * scale },
        screen: { width: width, height: height },
        dpr: 1,
      };
      const helpers = paintHelpers(view, {
        invalidate: invalidateExport,
        host: { ...extHost, processedImage: processing.processed },
        chrome: false,
      });
      const deadline = Date.now() + 30_000;
      for (;;) {
        dirty = false;
        beginPass(target, view);
        if (options.format === "jpg" || options.background) {
          drawRoundedRect(target, rectQuad(0, 0, width, height), {
            fill: parseColor(themeColor("--canvas-bg")),
          });
        }
        renderContent(target, helpers, region, invalidateExport, options.exclude);
        if (failure) throw failure;
        if (!dirty && pendingImageLoads() === 0 && processing.pending() === 0) break;
        if (Date.now() > deadline) throw new Error("The export timed out loading images");
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, 250);
        });
        wake = null;
      }
      resolvePass(target);
      const type = options.format === "png" ? "image/png" : "image/jpeg";
      return await target.canvas.convertToBlob({ type, quality: 0.92 });
    } finally {
      processing.clear();
      destroyCanvasGpu(target);
    }
  }

  async function exportRegion(options: CanvasExportOptions) {
    const blob = await captureRegion(options);
    await platform.downloadBlob(blob, `${options.name}.${options.format}`);
  }

  const selectedSections = () =>
    slides().filter((section) => state.selectedIds.has(section.id));

  async function sectionsPdf(sections: readonly CanvasShape[]): Promise<Blob> {
    await doc.sync.loadAll();
    const elements = [...state.shapes, ...state.strokes].map((element) => element.id);
    await doc.sync.complete(elements.filter((id) => doc.sync.isPartial(id)));
    const pages: PdfPage[] = [];
    for (const { frame } of sections) {
      const scale = Math.min(2, 8192 / Math.max(frame.width, frame.height));
      pages.push({
        image: await captureRegion({ region: frame, scale, format: "jpg" }),
        pixelWidth: Math.round(frame.width * scale),
        pixelHeight: Math.round(frame.height * scale),
        width: frame.width * 0.75,
        height: frame.height * 0.75,
      });
    }
    return imagesToPdf(pages);
  }

  /** Downloads the selected sections as one PDF, a page each, in presentation order. */
  function exportSelectedSections() {
    const sections = selectedSections();
    if (sections.length === 0 || state.exportingPdf) return;
    const title = sections.length === 1 ? sections[0].data.text : null;
    const name = typeof title === "string" && title ? title : t("Sections");
    state.exportingPdf = true;
    invalidate();
    sectionsPdf(sections)
      .then((pdf) => platform.downloadBlob(pdf, `${name}.pdf`))
      .catch((error: unknown) =>
        host.error(error instanceof Error ? error.message : String(error)),
      )
      .finally(() => {
        state.exportingPdf = false;
        invalidate();
      });
  }

  let commentRequestToken = 0;

  function elementsBounds(ids: readonly string[]) {
    if (ids.length === 0) return null;
    const boxes = ids.flatMap((id) => {
      const bounds = elementHandle(id)?.bounds;
      return bounds ? [bounds] : [];
    });
    return unionBounds(boxes);
  }

  function selectionCommentAnchor(): CanvasCommentAnchor | null {
    const selected = selection.selectedElements(selectionModel);
    const bounds = unionBounds(
      selected.flatMap((element) => (element.bounds ? [element.bounds] : [])),
    );
    if (!bounds) return null;
    const elements = selected.map((element) => {
      const shape = element.kind === "shape" ? shapesById().get(element.id) : undefined;
      const text = shape?.data.text ?? shape?.data.title;
      const label = typeof text === "string" ? text.trim().slice(0, 80) : undefined;
      return {
        id: element.id,
        type: element.type,
        kind: element.kind,
        ...(label ? { label } : {}),
      };
    });
    return commentsApi.createAnchor({
      ids: [...state.selectedIds],
      x: bounds.x + bounds.width,
      y: bounds.y + 16,
      bounds,
      elements,
      assistant: true,
    });
  }

  function requestSelectionComment() {
    const token = ++commentRequestToken;
    state.contextMenuPos = null;
    contextMenuInsertWorld.current = null;
    const anchor = selectionCommentAnchor();
    if (!anchor) return;
    if (!host.canEdit) {
      host.comment({ anchor });
      return;
    }
    saveImmediately();
    const padding = 24;
    const bounds = anchor.bounds;
    if (!bounds) return;
    const region = {
      x: bounds.x - padding,
      y: bounds.y - padding,
      width: bounds.width + padding * 2,
      height: bounds.height + padding * 2,
    };
    // The selection image is only a reference for the model; a smaller render
    // cuts vision tokens and time-to-first-token without losing the layout.
    const scale = Math.min(2, 1024 / Math.max(region.width, region.height, 1));
    void captureRegion({ region, scale, format: "png", background: true })
      .then((image) => {
        if (token === commentRequestToken) host.comment({ anchor, image });
      })
      .catch((error) =>
        host.error(error instanceof Error ? error.message : String(error)),
      );
  }

  function requestCommentAtContextMenu() {
    if (state.selectedIds.size > 0) {
      requestSelectionComment();
      return;
    }
    const point = contextMenuInsertWorld.current;
    if (!point) return;
    commentRequestToken += 1;
    state.contextMenuPos = null;
    contextMenuInsertWorld.current = null;
    host.comment({
      anchor: commentsApi.createAnchor({
        ids: [],
        x: point.x,
        y: point.y,
        assistant: true,
      }),
    });
  }

  let overlayPainted = false;
  function renderOverlay() {
    const canvas = dom.overlay;
    const target = canvas ? gpuView() : null;
    if (!canvas || !target) return;
    overlayDirty = false;

    const selection = selectionSnapshot();
    const empty =
      !activeFreehandStroke &&
      activeSnapGuides.length === 0 &&
      selection.selectedIds.size === 0 &&
      selection.remoteSelectedStrokeIds.every((remote) => remote.ids.size === 0) &&
      selection.remoteSelectedShapeBounds.length === 0 &&
      !foundShape &&
      !state.draftRect &&
      !state.marqueeRect &&
      !state.targetHighlight &&
      !state.editMode?.overlay.length;
    if (empty) {
      if (overlayPainted)
        canvas.getContext("bitmaprenderer")?.transferFromImageBitmap(null);
      overlayPainted = false;
      return;
    }
    overlayPainted = true;

    beginPass(target, { transform: transform(), screen: state.screen, dpr });
    if (activeFreehandStroke) {
      drawActiveStroke(target, activeFreehandStroke, defaultInkColor());
    }
    drawSnapGuides(target, activeSnapGuides, "#2563eb");
    drawCanvasSelections(target, selection);
    drawFoundShape(target);
    drawLayoutMarks(target);
    drawPointHandles(target);
    if (state.editMode) drawEditOverlay(target, state.editMode);
    if (state.draftRect) drawDraft(target, state.draftRect);
    const marquee = state.marqueeRect;
    if (marquee) {
      drawRoundedRect(
        target,
        rectQuad(marquee.x, marquee.y, marquee.width, marquee.height),
        {
          radius: 2,
          fill: [0.145, 0.388, 0.922, 0.1],
          stroke: parseColor("#2563eb"),
          strokeWidth: 1,
        },
      );
    }
    presentPass(target, canvas);
  }

  function drawLayoutMarks(target: CanvasGpu) {
    const accent = parseColor("#2563eb");
    if (state.landing?.line) {
      const [from, to] = state.landing.line.map(worldToScreen);
      drawLine(target, from, to, { color: accent, width: 3 });
      return;
    }
    const shape = selectedShape();
    if (!shape || state.editMode) return;
    for (const line of autoLayout.holdLines(shape.id)) {
      const [from, to] = line.map(worldToScreen);
      drawLine(target, from, to, { color: accent, dash: 4 });
    }
    for (const [index, zone] of spacingZones().entries()) {
      const isActive = state.spacingZone === index;
      const { center, area } = spacingMark(zone);
      if (isActive) {
        drawRoundedRect(target, rectQuad(area.x, area.y, area.width, area.height), {
          fill: [accent[0], accent[1], accent[2], 0.14],
        });
      }
      const [width, height] = zone.axis === 0 ? [3, 16] : [16, 3];
      drawRoundedRect(
        target,
        rectQuad(center.x - width / 2, center.y - height / 2, width, height),
        { radius: 1.5, fill: [accent[0], accent[1], accent[2], isActive ? 1 : 0.55] },
      );
      if (isActive) {
        drawPill(target, String(spacingValue(zone)), {
          x: center.x + (zone.axis === 0 ? 10 : 14),
          y: center.y - 9,
        });
      }
    }
  }

  const spacingZones = memo(
    () => [...selectionKey(), state.activeTool, state.presenting, state.propertyEdit],
    (): SpacingZone[] => {
      const shape = selectedShape();
      if (!host.canEdit || !shape || !canMoveShape(shape)) return [];
      if (state.activeTool !== "select" || state.presenting || state.propertyEdit) return [];
      return autoLayout.spacingZones(shape.id);
    },
  );

  function spacingValue({ id, kind }: SpacingZone): number {
    const shape = shapesById().get(id);
    const layout = autoLayout.kindOf(id);
    if (!shape || !layout) throw new Error(`Section ${id} has no spacing`);
    return kind === "gap" ? layout.gap : paddingOf(shape.data)[kind];
  }

  /** Where the space is on the screen, and the middle of what can be grabbed to change it. */
  function spacingMark({ rect, kind, axis, sign }: SpacingZone) {
    const { scale } = transform();
    const at = worldToScreen(rect);
    const area = { ...at, width: rect.width * scale, height: rect.height * scale };
    const center = { x: at.x + area.width / 2, y: at.y + area.height / 2 };
    if (kind !== "gap") {
      // Clear of the outline, which has handles of its own.
      const [start, length] =
        axis === 0 ? ([at.x, area.width] as const) : ([at.y, area.height] as const);
      const edge = sign === 1 ? start : start + length;
      center[axis === 0 ? "x" : "y"] = edge + sign * Math.max(16, length);
    }
    return { center, area };
  }

  function spacingZoneAt(point: CanvasPoint): number | null {
    const shape = selectedShape();
    const { scale } = transform();
    if (!shape || Math.min(shape.frame.width, shape.frame.height) * scale < 96) return null;
    const screen = worldToScreen(point);
    const index = spacingZones().findIndex((zone) => {
      const { center } = spacingMark(zone);
      const [along, across] =
        zone.axis === 0
          ? [screen.x - center.x, screen.y - center.y]
          : [screen.y - center.y, screen.x - center.x];
      return Math.abs(along) <= 5 && Math.abs(across) <= 10;
    });
    return index === -1 ? null : index;
  }

  /** Alt changes the opposite side of the padding too, and shift all sides. */
  function startSpacingDrag(zone: SpacingZone, event: PointerEvent) {
    const { id, kind, axis, sign } = zone;
    const shape = shapesById().get(id);
    if (!shape) throw new Error(`Cannot change the spacing of unknown section ${id}`);
    const start = screenToWorld(screenPoint(event));
    const before = spacingValue(zone);
    const padding = paddingOf(shape.data);
    spacedSection = id;
    doc.store.beginGesture();
    const end = (isDone: boolean) => {
      doc.store.endGesture(isDone);
      spacedSection = null;
      showShapes();
    };
    beginPointerGesture(event, {
      onMove: (move) => {
        const moved = move.world[axis === 0 ? "x" : "y"] - start[axis === 0 ? "x" : "y"];
        const value = Math.max(0, Math.round(before + sign * moved));
        const { altKey, shiftKey } = move.event;
        const isIncluded = (side: number) =>
          side === kind || shiftKey || (altKey && side % 2 === axis);
        doc.patchShape(
          id,
          "data",
          kind === "gap"
            ? { layout: { ...autoLayout.kindOf(id), gap: value } }
            : {
                layoutPadding: padding.map((own, side) => (isIncluded(side) ? value : own)),
              },
        );
      },
      onEnd: () => end(true),
      onCancel: () => end(false),
    });
  }

  function drawPointHandles(target: CanvasGpu) {
    const accent = parseColor("#2563eb");
    const highlighted = state.targetHighlight && shapesById().get(state.targetHighlight);
    if (highlighted) {
      const bounds = shapeBounds(highlighted);
      const { scale } = transform();
      const center = worldToScreen({
        x: bounds.x + bounds.width / 2,
        y: bounds.y + bounds.height / 2,
      });
      const width = bounds.width * scale + 8;
      const height = bounds.height * scale + 8;
      drawRoundedRect(
        target,
        rectQuad(
          center.x - width / 2,
          center.y - height / 2,
          width,
          height,
          (bounds.rotation * Math.PI) / 180,
        ),
        { radius: 6, stroke: accent, strokeWidth: 2 },
      );
    }
    const shape = selectedShape();
    if (state.editMode || !shape || shape.locked) return;
    for (const point of extensionManager.get(shape.type).render.handles?.(shape) ?? []) {
      const at = worldToScreen(point);
      drawRoundedRect(target, rectQuad(at.x - 5, at.y - 5, 10, 10), {
        radius: 5,
        fill: [1, 1, 1, 1],
        stroke: accent,
        strokeWidth: 1.5,
      });
    }
  }

  function drawDraft(target: CanvasGpu, rect: Rect) {
    const { scale, dx, dy } = transform();
    const screen = {
      x: rect.x * scale + dx,
      y: rect.y * scale + dy,
      width: rect.width * scale,
      height: rect.height * scale,
    };
    drawDashedRect(target, screen, parseColor("#2563eb"));
    const text = `${Math.round(rect.width)}×${Math.round(rect.height)}`;
    drawPill(target, text, { x: screen.x + screen.width, y: screen.y - 26 }, "end");
  }

  function drawPill(
    target: CanvasGpu,
    text: string,
    at: CanvasPoint,
    align: "start" | "end" = "start",
  ) {
    const label = lineLayout(
      text,
      { face: "regular", size: 11, color: themeColor("--canvas-muted") },
      renderOverlay,
    );
    if (!label) return;
    const width = Math.ceil(label.width) + 14;
    const pill = { x: align === "start" ? at.x : at.x - width, y: at.y, height: 18 };
    drawRoundedRect(target, rectQuad(pill.x, pill.y, width, pill.height), {
      radius: pill.height / 2,
      fill: parseColor(themeColor("--canvas-toolbar-bg")),
      stroke: parseColor(themeColor("--canvas-toolbar-border")),
      strokeWidth: 1,
    });
    drawTextLayout(
      target,
      label,
      middlePlacement(label, { x: pill.x + 7, y: pill.y + pill.height / 2 }, 1),
    );
  }

  function renderTileShapes(target: CanvasGpu, visible: Rect, refresh: () => void) {
    const view: CanvasTileView = {
      scale: target.view.transform.scale,
      dpr: target.view.dpr,
      visibleWorld: visible,
    };
    for (const shape of state.shapes) {
      const source = extensionManager.get(shape.type).render.tiles;
      if (!source) continue;
      if (!rectsIntersect(visible, shapeAabb(shape))) continue;
      source.refresh?.(shape, view, refresh);
      const tiles = source.tiles(shape, view);
      if (!tiles?.length) continue;
      clipped(target, shape, () =>
        compositeTiles(target, shape.frame, tiles, source.clip?.(shape) ?? null),
      );
    }
  }

  function renderGrid(target: CanvasGpu) {
    if (state.gridType === "clean" || state.presenting) return;

    if (state.gridType === "dots") {
      drawWorldDots(target, {
        size: 40,
        color: cssGridMajor,
        radius: 1.2,
        minScreenSpacing: 8,
      });
      return;
    }

    drawWorldGrid(target, [
      { size: 40, color: cssGridMinor, lineWidth: 1, minScreenSpacing: 8 },
      { size: 200, color: cssGridMajor, lineWidth: 1, minScreenSpacing: 24 },
    ]);
  }

  const themeColors = new Map<string, string>();
  function themeColor(property: string): string {
    let color = themeColors.get(property);
    if (color === undefined) {
      if (!dom.viewport) throw new Error("Theme colours need the mounted viewport");
      color = getComputedStyle(dom.viewport).getPropertyValue(property).trim();
      if (!color) throw new Error(`Canvas theme colour ${property} is not defined`);
      themeColors.set(property, color);
    }
    return color;
  }

  function requestSceneFrame() {
    sceneDirty = true;
    schedulePaint();
  }

  function paintHelpers(
    view: { transform: { scale: number; dx: number; dy: number }; dpr: number },
    options: { invalidate: () => void; host: CanvasExtensionHost; chrome: boolean },
  ): CanvasPaintHelpers {
    const { scale, dx, dy } = view.transform;
    return {
      host: options.host,
      scale,
      dx,
      dy,
      dpr: view.dpr,
      invalidate: options.invalidate,
      requestFrame: requestSceneFrame,
      color: themeColor,
      reportSize: (id, size) => queueMicrotask(() => hostContext.reportSize(id, size)),
      t,
      chromeTextColor: cssChromeText,
      textEdit: (id) =>
        options.chrome && state.textEdit?.shapeId === id ? state.textEdit : null,
      hoveredRegion: (id) =>
        options.chrome && state.hoverRegion?.shapeId === id
          ? state.hoverRegion.region
          : null,
      selected: (id) => options.chrome && state.selectedIds.has(id),
      chromePosition: elementChromePosition,
      chromeSize: elementChromeSize,
      editing: (id) =>
        state.activeEditSession?.shapeId === id &&
        dom.activeEditorElement?.showsText === true,
      editedText: (id) =>
        (state.activeEditSession?.shapeId === id && dom.activeEditorElement?.liveText) ||
        null,
    };
  }

  function renderShapes(
    target: CanvasGpu,
    helpers: CanvasPaintHelpers,
    visible: Rect,
    exclude?: string,
  ) {
    for (const shape of canvasShapes()) {
      if (shape.id === exclude) continue;
      const { paint, overflow } = extensionManager.get(shape.type).render;
      const reach = overflow?.(shape) ?? 0;
      const bounds = shapeAabb(shape);
      const painted = {
        x: bounds.x - reach,
        y: bounds.y - reach,
        width: bounds.width + reach * 2,
        height: bounds.height + reach * 2,
      };
      if (!rectsIntersect(visible, painted)) continue;
      if (paint) clipped(target, shape, () => paint(target, shape, helpers));
    }
  }

  function clipped(target: CanvasGpu, shape: CanvasShape, paint: () => void) {
    const clip = clipRectFor(shape);
    if (!clip) {
      paint();
      return;
    }
    const { scale, dx, dy } = target.view.transform;
    withScissor(
      target,
      {
        x: clip.x * scale + dx,
        y: clip.y * scale + dy,
        width: clip.width * scale,
        height: clip.height * scale,
      },
      paint,
    );
  }

  let paintRafId: number | null = null;
  let overlayDirty = false;

  function schedulePaint() {
    if (paintRafId !== null) return;
    paintRafId = requestAnimationFrame(() => {
      paintRafId = null;
      paint();
    });
  }

  function scheduleInkRender() {
    overlayDirty = true;
    schedulePaint();
  }

  function paint() {
    if (sceneDirty || !sameItems(paintedScene, sceneInputs())) renderScene();
    if (overlayDirty) renderOverlay();
  }

  let presenceRafId: number | null = null;
  function schedulePresenceUpdate() {
    if (presenceRafId !== null) return;
    presenceRafId = requestAnimationFrame(() => {
      presenceRafId = null;
      updatePresence();
    });
  }

  function resize() {
    const rect = dom.viewport?.getBoundingClientRect() ?? null;
    cachedViewportRect = rect;
    state.screen = {
      width: Math.max(1, Math.round(rect?.width ?? 1)),
      height: Math.max(1, Math.round(rect?.height ?? 1)),
    };
    dpr = window.devicePixelRatio || 1;
    const backing = backingSize(state.screen, dpr);
    for (const canvas of [dom.scene, dom.overlay]) {
      if (
        !canvas ||
        (canvas.width === backing.width && canvas.height === backing.height)
      ) {
        continue;
      }
      canvas.width = backing.width;
      canvas.height = backing.height;
      canvas.style.width = `${backing.width / dpr}px`;
      canvas.style.height = `${backing.height / dpr}px`;
    }
    sceneDirty = true;
    overlayDirty = true;
    paint();
  }

  function presenceState(): CanvasPresenceState {
    const cam = state.camera;
    const selectionIds = [...state.selectedIds];
    return {
      kind: "canvas",
      pointer: localPointer,
      cursorColor: host.cursorColor,
      view: { x: cam.centerX, y: cam.centerY, scale: cam.zoom },
      selectionIds,
      focusedNodeId: selectedShape()?.id ?? null,
      activeTool: state.activeTool,
    };
  }

  function updatePresence() {
    host.presenceChanged([presenceState()]);
  }

  function insertionPointFromEvent(event?: DragEvent | PointerEvent) {
    if (event) return screenToWorld(screenPoint(event));
    if (localPointer) return localPointer;
    return screenToWorld({
      x: state.screen.width / 2,
      y: state.screen.height / 2,
    });
  }

  function setActiveEditorRef(instance: unknown) {
    dom.activeEditorElement = (instance as CanvasActiveEditor | null) ?? null;
  }

  function stopActiveEdit() {
    const session = state.activeEditSession;
    if (!session) return;
    session.finish?.(dom.activeEditorElement);
    state.activeEditSession = null;
    dom.activeEditorElement = null;
    returnAccessibleFocus(session.shapeId);
  }

  const canvasToolContext: CanvasToolContext = {
    penColor: () => state.penColor,
    property: <T extends CanvasToolPropertyValue>(id: string) =>
      toolPropertyValue(state.activeTool, id) as T,
    viewportScale: () => transform().scale,
    beginPointerGesture,
    clearSelection,
    setActiveStroke: (stroke) => {
      activeFreehandStroke = stroke;
      scheduleInkRender();
    },
    insertStroke: insertCanvasStroke,
    selectStroke: selectOnly,
    createElement: (type, at, size) => addShape(type, at, size),
    insertShape: (shape) => {
      doc.putShape(shape);
      selectOnly(shape.id);
    },
    host: extHost,
    setDraftRect: (rect) => {
      state.draftRect = rect;
      scheduleInkRender();
    },
    setActiveTool: (tool) => {
      state.activeTool = tool;
    },
  };

  function insertCanvasStroke(stroke: CanvasStrokeSnapshot) {
    doc.putStroke(stroke);
  }

  function pointerGestureEvent(event: PointerEvent): CanvasPointerGestureEvent {
    return pointerGesture(event, cachedViewportRect, screenToWorld);
  }

  function releaseGesturePointer(gesture: ActiveToolPointerGesture) {
    releasePointerCapture(gesture.captureTarget, gesture.pointerId);
  }

  function cancelToolPointerGesture(reason: CanvasPointerGestureCancelReason) {
    const gesture = activeToolPointerGesture;
    if (!gesture) return false;
    activeToolPointerGesture = null;
    releaseGesturePointer(gesture);
    gesture.handlers.onCancel?.(reason, canvasToolContext);
    return true;
  }

  function beginPointerGesture(
    event: PointerEvent,
    handlers: CanvasPointerGestureHandlers,
  ) {
    cancelToolPointerGesture("superseded");
    const captureTarget =
      event.currentTarget instanceof HTMLElement ? event.currentTarget : dom.viewport;
    const gesture: ActiveToolPointerGesture = {
      pointerId: event.pointerId,
      captureTarget,
      handlers,
    };
    activeToolPointerGesture = gesture;
    state.hoveredLockedElement = null;
    captureTarget?.setPointerCapture(event.pointerId);
    return {
      pointerId: event.pointerId,
      cancel: () => {
        if (activeToolPointerGesture === gesture) {
          cancelToolPointerGesture("cancelled");
        }
      },
    };
  }

  function moveToolPointerGesture(event: PointerEvent) {
    const gesture = activeToolPointerGesture;
    if (!gesture || gesture.pointerId !== event.pointerId) return false;
    gesture.handlers.onMove?.(pointerGestureEvent(event), canvasToolContext);
    return true;
  }

  function endToolPointerGesture(event: PointerEvent) {
    const gesture = activeToolPointerGesture;
    if (!gesture || gesture.pointerId !== event.pointerId) return false;
    activeToolPointerGesture = null;
    releaseGesturePointer(gesture);
    gesture.handlers.onEnd?.(pointerGestureEvent(event), canvasToolContext);
    return true;
  }

  function addShape(type: CanvasShapeType, at: CanvasPoint, size?: CanvasSize) {
    if (!host.canEdit) return;
    const extension = extensionManager.get(type);
    const created = extension.creation?.create(at, {
      color: state.activeColors[type],
      property: <T extends CanvasToolPropertyValue>(id: string) => {
        const tool = extension.creation?.tool;
        if (!tool) throw new Error(`${type} has no tool to read "${id}" from`);
        return toolPropertyValue(tool.id, id) as T;
      },
    });
    if (!created) return;
    const { minSize } = extension.defaults;
    const shape = size
      ? {
          ...created,
          frame: {
            ...created.frame,
            x: Math.round(at.x),
            y: Math.round(at.y),
            width: Math.round(Math.max(minSize.width, size.width)),
            height: Math.round(Math.max(minSize.height, size.height)),
          },
        }
      : created;
    doc.putShape(shape);
    selectOnly(shape.id);
    state.activeTool = "select";

    if (extension.creation?.editOnCreate === "chrome") {
      extension.events?.editChrome?.(shape, extHost);
    } else if (extension.creation?.editOnCreate === "element") {
      const session = extension.render.editor?.(shape, null);
      if (!session) throw new Error(`${shape.type} edits on create but has no editor`);
      beginEdit(session);
    }
  }

  const clippingContainers = memo(
    () => [state.shapes],
    () =>
      state.shapes.filter((shape) =>
        extensionManager.get(shape.type).behavior.container?.clips?.(shape),
      ),
  );
  const clipRects = memo(contentKey, () => new Map<string, Rect | null>());

  function clipRectFor(shape: CanvasShape): Rect | null {
    const known = clipRects().get(shape.id);
    if (known !== undefined) return known;
    let clip: Rect | null = null;
    const root = shapesById().get(autoLayout.rootOf(shape.id)) ?? shape;
    const bounds = shapeAabb(root);
    for (const container of clippingContainers()) {
      if (container.id === shape.id || lift?.ids.has(shape.id)) continue;
      const behavior = extensionManager.get(container.type).behavior.container;
      const isInside =
        autoLayout.rootOf(container.id) === root.id
          ? autoLayout.isInside(shape.id, container.id)
          : behavior?.containsBounds(container, bounds);
      if (!isInside) continue;
      const frame = shapeAabb(container);
      clip = clip
        ? (rectIntersection(clip, frame) ?? {
            x: frame.x,
            y: frame.y,
            width: 0,
            height: 0,
          })
        : frame;
    }
    clipRects().set(shape.id, clip);
    return clip;
  }

  /** Null when the shape is clipped away entirely. */
  function visibleBounds(shape: CanvasShape): Rect | null {
    const clip = clipRectFor(shape);
    return clip ? rectIntersection(shapeAabb(shape), clip) : shapeAabb(shape);
  }

  const containedElements = memo(
    contentKey,
    () => new Map<string, { shapes: CanvasShape[]; strokes: CanvasStroke[] }>(),
  );

  /** The shapes that no layout holds, which lie in whatever is around them. */
  const looseShapes = memo(contentKey, () =>
    state.shapes.filter((shape) => autoLayout.parentOf(shape.id) === null),
  );

  function elementsInside(container: CanvasShape) {
    const known = containedElements().get(container.id);
    if (known) return known;
    const behavior = extensionManager.get(container.type).behavior.container;
    // Children of a layout belong to their container wherever they are.
    const inside = new Set(autoLayout.descendants(container.id));
    for (const shape of looseShapes()) {
      if (shape.id === container.id) continue;
      if (!behavior?.containsBounds(container, shapeAabb(shape))) continue;
      inside.add(shape.id);
      for (const id of autoLayout.descendants(shape.id)) inside.add(id);
    }
    const elements = {
      shapes: state.shapes.filter((shape) => inside.has(shape.id)),
      strokes: state.strokes.filter(
        (stroke) =>
          stroke.points.length > 0 &&
          stroke.points.every((point) => behavior?.containsPoint(container, point)),
      ),
    };
    containedElements().set(container.id, elements);
    return elements;
  }

  function getContainerContents(container: CanvasShape, includeImmovable = false) {
    const inside = elementsInside(container);
    return {
      shapes: inside.shapes
        .filter((shape) => includeImmovable || canMoveShape(shape))
        .map((shape) => ({
          id: shape.id,
          x: shape.frame.x,
          y: shape.frame.y,
          original: shape,
        })),
      strokes: inside.strokes
        .filter((stroke) => includeImmovable || canMoveStroke(stroke))
        .map((stroke) => ({
          id: stroke.id,
          points: stroke.points.map(cloneFreehandPoint),
        })),
    };
  }

  /** Drops ids that lie inside a container of the same set, since the container stands for them. */
  function withoutContainedIds(ids: ReadonlySet<string>): Set<string> {
    const outer = new Set(ids);
    for (const id of ids) {
      const container = shapesById().get(id);
      if (!outer.has(id) || !container || !isContainerShape(container)) continue;
      const { shapes, strokes } = elementsInside(container);
      for (const item of shapes) outer.delete(item.id);
      for (const item of strokes) outer.delete(item.id);
    }
    return outer;
  }

  /** The selected ids plus everything inside the selected containers that are not locked. */
  function selectionWithContents(includeImmovable = true): Set<string> {
    const ids = new Set(state.selectedIds);
    for (const id of state.selectedIds) {
      const container = shapesById().get(id);
      if (!container || container.locked || !isContainerShape(container)) continue;
      const { shapes, strokes } = elementsInside(container);
      for (const shape of shapes)
        if (includeImmovable || canMoveShape(shape)) ids.add(shape.id);
      for (const stroke of strokes)
        if (includeImmovable || canMoveStroke(stroke)) ids.add(stroke.id);
    }
    return ids;
  }

  function translateStroke(id: string, points: FreehandPoint[], dx: number, dy: number) {
    updateStrokePoints(
      id,
      points.map((point) => ({ ...point, x: point.x + dx, y: point.y + dy })),
    );
  }

  function strokeFromTransformedPoints(
    stroke: CanvasStroke,
    points: FreehandPoint[],
    rotation = stroke.rotation,
  ) {
    return toCanvasStroke(stroke.id, {
      id: stroke.id,
      points,
      style: { ...stroke.style },
      kind: stroke.kind,
      rotation,
      authorId: stroke.authorId,
      locked: stroke.locked,
      updatedAt: stroke.updatedAt,
    });
  }

  function updateStrokePoints(id: string, points: FreehandPoint[], rotation?: number) {
    const currentStroke = strokesById().get(id);
    if (!currentStroke || !canMoveStroke(currentStroke)) return;
    doc.setStrokePoints(id, points, rotation);
  }

  function setActiveElementColor(type: CanvasShapeType, color: string) {
    state.activeColors = { ...state.activeColors, [type]: color };
  }

  function draggingElementId(): string | undefined {
    return dragState && "elementId" in dragState ? dragState.elementId : undefined;
  }

  function toolPropertyValue(tool: CanvasToolId, id: string): CanvasToolPropertyValue {
    const current = state.toolProperties[tool]?.[id];
    if (current !== undefined) return current;
    const declared = extensionManager.toolProperties(tool).find((p) => p.id === id);
    return declared?.default ?? "";
  }

  const activeToolProperties = () => extensionManager.toolProperties(state.activeTool);

  function setToolProperty(id: string, value: CanvasToolPropertyValue) {
    const tool = state.activeTool;
    state.toolProperties = {
      ...state.toolProperties,
      [tool]: { ...state.toolProperties[tool], [id]: value },
    };
  }

  const activeToolColorPalettes = () =>
    colorPalettes.filter((entry) => state.activeTool === entry.type);

  const selectedInspectors = () => {
    const shape = selectedShape();
    return shape ? host.plugins.inspectorsFor(shape.type) : [];
  };

  const hasToolProperties = () =>
    activeToolProperties().length > 0 || activeToolColorPalettes().length > 0;

  function setActivePenColor(color: string) {
    state.penColor = color;
  }

  function updateShapeFrame(id: string, patch: Partial<CanvasFrame>) {
    const currentShape = shapesById().get(id);
    if (!currentShape || !canMoveShape(currentShape)) return;
    const persistsSize = extensionManager.persistsSize(currentShape.type);
    const sizing = sizingOf(currentShape.data);
    const next = AXES.map((axis) => {
      const size = axis === 0 ? patch.width : patch.height;
      const shown = axis === 0 ? currentShape.frame.width : currentShape.frame.height;
      return size === undefined || Math.abs(size - shown) < 0.5 ? sizing[axis] : "fixed";
    });
    doc.transact(() => {
      if (!sameItems(next, sizing)) doc.patchShape(id, "data", { layoutSize: next });
      doc.patchShape(
        id,
        "frame",
        Object.fromEntries(
          Object.entries(patch).filter(
            ([key]) => persistsSize || (key !== "width" && key !== "height"),
          ),
        ),
      );
    });
  }

  function updateShapeStyle(id: string, patch: Partial<CanvasShape["style"]>) {
    if (!shapesById().has(id)) return;
    doc.patchShape(id, "style", patch);
  }

  function updateShapeData(
    id: string,
    patch: Record<string, unknown>,
    options: { transform?: boolean } = {},
  ) {
    const currentShape = shapesById().get(id);
    if (!currentShape) return;
    if (options.transform && !canMoveShape(currentShape)) return;
    doc.patchShape(id, "data", patch);
  }

  function setElementLocked(id: string, locked: boolean) {
    if (!host.canEdit || !doc.has(id)) return;
    doc.setLocked(id, locked);
  }

  /** Gives the moved shapes a `z` that puts them where `order`, bottom to top, has them. */
  function restack(order: readonly CanvasShape[], moved: ReadonlySet<string>) {
    let below: { id: string; z: number } | null = null;
    for (let i = 0; i < order.length; i++) {
      const { id, z = 0 } = order[i];
      let next = z;
      if (moved.has(id)) {
        let end = i;
        while (end < order.length && moved.has(order[end].id)) end++;
        const above = order[end]?.z;
        if (above === undefined) next = below ? below.z + 1 : z;
        else if (below) next = below.z + (above - below.z) / (end - i + 1);
        else next = above - (end - i);
      }
      // Without room between two neighbours, everything above makes way.
      const misplaced =
        below &&
        (next < below.z || (next === below.z && id.localeCompare(below.id) < 0));
      if (below && misplaced) next = below.z + 1;
      if (next !== z) doc.setZ(id, next);
      below = { id, z: next };
    }
  }

  /** Moves each shape past the next one it overlaps, so that every step shows. */
  function raised(stack: readonly CanvasShape[], moved: ReadonlySet<string>) {
    const order = [...stack];
    let limit = order.length;
    for (let i = order.length - 1; i >= 0; i--) {
      const shape = order[i];
      if (!moved.has(shape.id)) continue;
      const bounds = shapeAabb(shape);
      const passed = order.findIndex(
        (other, at) =>
          at > i &&
          at < limit &&
          !moved.has(other.id) &&
          rectsIntersect(bounds, shapeAabb(other)),
      );
      limit = passed === -1 ? i : passed;
      if (passed === -1) continue;
      order.splice(i, 1);
      order.splice(passed, 0, shape);
    }
    return order;
  }

  /** Children of a layout stack among each other. Of the rest, sections lie at the bottom. */
  const stackKey = ({ id, type }: CanvasShape) =>
    autoLayout.parentOf(id) ?? extensionManager.zOrder(type);

  /** The shapes that stack with one, bottom to top. */
  function stackAround(shape: CanvasShape) {
    const key = stackKey(shape);
    return state.shapes.filter((other) => stackKey(other) === key);
  }

  function reorderSelection(to: "front" | "back" | "forward" | "backward") {
    if (!host.canEdit) return;
    const shapes = state.shapes.filter(
      (shape) => state.selectedIds.has(shape.id) && canMoveShape(shape),
    );
    const moved = new Set(shapes.map((shape) => shape.id));
    const stacks = new Map(
      shapes.map((shape) => [stackKey(shape), stackAround(shape)]),
    );
    doc.transact(() => {
      for (const stack of stacks.values()) {
        const rest = stack.filter((shape) => !moved.has(shape.id));
        const own = stack.filter((shape) => moved.has(shape.id));
        const order = {
          front: () => [...rest, ...own],
          back: () => [...own, ...rest],
          forward: () => raised(stack, moved),
          backward: () => raised([...stack].reverse(), moved).reverse(),
        }[to]();
        if (!sameItems(order, stack)) restack(order, moved);
      }
    });
  }

  /** What was listed last. Rows that stay the same stay the same object, so they are not redrawn. */
  let shownLayers: {
    panel: CanvasLayerPanel | null;
    byId: ReadonlyMap<string, CanvasLayer>;
  } = { panel: null, byId: new Map() };

  const layerPanel = memo(
    () => [...contentKey(), state.layerSection, state.openLayers, state.presenting],
    (): CanvasLayerPanel | null => {
      const section = state.layerSection && shapesById().get(state.layerSection);
      if (!section || state.presenting) return null;
      const before = shownLayers;
      const layers = layersIn(section, []).map((layer) => {
        const old = before.byId.get(layer.id);
        return old && isSameLayer(old, layer) ? old : layer;
      });
      const isSame =
        before.panel?.sectionId === section.id && sameItems(before.panel.layers, layers);
      if (!before.panel || !isSame) {
        shownLayers = {
          panel: { sectionId: section.id, layers },
          byId: new Map(layers.map((layer) => [layer.id, layer])),
        };
      }
      return shownLayers.panel;
    },
  );

  function isSameLayer(a: CanvasLayer, b: CanvasLayer): boolean {
    return (Object.keys(b) as (keyof CanvasLayer)[]).every((key) =>
      key === "ids" ? sameItems(a.ids, b.ids) : a[key] === b[key],
    );
  }

  /** `above` holds the sections around it, which can lie in it as well if they are as large. */
  function layersIn(section: CanvasShape, above: readonly string[]): CanvasLayer[] {
    const path = [...above, section.id];
    const inside = elementsInside(section);
    const ids = [...inside.shapes, ...inside.strokes].map((element) => element.id);
    const outer = withoutContainedIds(new Set(ids.filter((id) => !path.includes(id))));
    const stacked = inside.shapes.filter((shape) => outer.has(shape.id)).reverse();
    // Where a layout gives them places, those say more than what covers what.
    const placed = autoLayout
      .childrenOf(section.id)
      .flatMap((id) => (autoLayout.isPlaced(id) ? (shapesById().get(id) ?? []) : []));
    const place = { sectionId: section.id, depth: above.length };
    const layers = [
      ...placed,
      ...stacked.filter((shape) => !placed.includes(shape)),
    ].flatMap((shape): CanvasLayer[] => {
      const contents = isContainerShape(shape) ? elementsInside(shape) : null;
      const isEmpty =
        !contents ||
        (contents.strokes.length === 0 &&
          contents.shapes.every((other) => path.includes(other.id)));
      const isOpen = isEmpty ? null : state.openLayers.has(shape.id);
      return [
        { ...shapeLayer(shape), ...place, isOpen },
        ...(isOpen ? layersIn(shape, path) : []),
      ];
    });
    const strokes = inside.strokes.filter((stroke) => outer.has(stroke.id));
    if (strokes.length > 0) {
      layers.unshift({
        ...place,
        id: `drawings:${section.id}`,
        ids: strokes.map((stroke) => stroke.id),
        name: `${t("Drawings")} (${strokes.length})`,
        icon: iconMarkup("pen-tool"),
        isOpen: null,
        locked: false,
        editable: false,
      });
    }
    return layers;
  }

  function setLayerOpen(id: string, isOpen: boolean) {
    const open = new Set(state.openLayers);
    if (isOpen) open.add(id);
    else open.delete(id);
    state.openLayers = open;
  }

  function shapeLayer(
    shape: CanvasShape,
  ): Omit<CanvasLayer, "sectionId" | "depth" | "isOpen"> {
    const { data } = shape;
    const { creation, properties } = extensionManager.get(shape.type);
    const kind = properties
      ?.filter((property) => property.kind === "select")
      .find((property) => property.id === "kind")
      ?.options.find((option) => option.value === (data.kind ?? "rect"));
    const named = [
      data.layerName,
      data.title,
      data.text,
      data.alt,
      data.filename,
      data.name,
    ]
      .map((value) =>
        typeof value === "string"
          ? value.replace(/\\(.)|[*_`#[\]\u200b]/g, "$1").trim().split("\n")[0].slice(0, 80)
          : "",
      )
      .find((value) => value !== "");
    const isGeo = shape.type === "geo";
    const isTextBox =
      isGeo &&
      fillOpacity(shapeFill(shape)).max === 0 &&
      geoStyle(data).strokeWidth === 0;
    const type = t(shape.type[0].toUpperCase() + shape.type.slice(1));
    return {
      id: shape.id,
      ids: [shape.id],
      name: named ?? (isTextBox ? t("Text") : isGeo && kind ? t(kind.label) : type),
      icon: isTextBox
        ? iconMarkup("text-tool")
        : shape.type === "line"
          ? iconMarkup("arrow-tool")
          : shape.type === "image"
            ? iconMarkup("image")
            : (kind?.icon ?? creation?.tool?.icon ?? iconMarkup("file")),
      locked: shape.locked === true,
      editable: canMoveUserScopedElement(shape.authorId),
    };
  }

  /** The sections around an element, the largest first. */
  function sectionsAround(id: string): CanvasShape[] {
    const area = ({ frame }: CanvasShape) => frame.width * frame.height;
    return state.shapes
      .filter((shape) => {
        if (!isContainerShape(shape) || shape.id === id) return false;
        const { shapes, strokes } = elementsInside(shape);
        return [...shapes, ...strokes].some((element) => element.id === id);
      })
      .sort((a, b) => area(b) - area(a));
  }

  /** Lists the outermost section around everything selected, down to what is selected. */
  function showLayersOf(ids: ReadonlySet<string>) {
    const paths = [...ids].map((id) => {
      const shape = shapesById().get(id);
      const around = sectionsAround(id).map((section) => section.id);
      return { around, path: shape && isContainerShape(shape) ? [...around, id] : around };
    });
    const [first, ...others] = paths;
    state.layerSection =
      first?.path.find((id) => others.every(({ path }) => path.includes(id))) ?? null;
    const around = paths.flatMap((path) => path.around);
    if (around.some((id) => !state.openLayers.has(id))) {
      state.openLayers = new Set([...state.openLayers, ...around]);
    }
  }

  function selectLayer(ids: readonly string[], additive: boolean) {
    const free = ids.filter((id) => !isElementLocked(id));
    if (free.length === 0) return;
    if (!additive) {
      setSelection(new Set(free));
      return;
    }
    const next = new Set(state.selectedIds);
    // What is selected already includes the contents of selected sections.
    for (const id of free) for (const section of sectionsAround(id)) next.delete(section.id);
    const selected = free.every((id) => next.has(id));
    for (const id of free) {
      if (selected) next.delete(id);
      else next.add(id);
    }
    if (next.size === 0 && state.layerSection) next.add(state.layerSection);
    setSelection(next);
  }

  /** Moves a layer directly above or below another one. */
  function moveLayer(id: string, targetId: string, side: "above" | "below") {
    const shape = shapesById().get(id);
    const target = shapesById().get(targetId);
    if (!host.canEdit || !shape || !target || id === targetId) return;
    if (!canMoveShape(shape)) return;
    const parent = autoLayout.parentOf(id);
    if (parent !== null && autoLayout.isPlaced(id)) {
      const siblings = autoLayout.childrenOf(parent).filter((other) => other !== id);
      const at = siblings.indexOf(targetId);
      if (at === -1) return;
      const before = siblings[side === "above" ? at : at + 1] ?? null;
      doc.transact(() => putInto(parent, before, [id]));
      return;
    }
    const stack = stackAround(shape);
    if (!stack.includes(target)) return;
    const order = stack.filter((other) => other !== shape);
    order.splice(order.indexOf(target) + (side === "above" ? 1 : 0), 0, shape);
    if (sameItems(order, stack)) return;
    doc.transact(() => restack(order, new Set([id])));
  }

  /** An empty name brings back the one taken from the content. */
  function renameLayer(id: string, name: string) {
    const shape = shapesById().get(id);
    if (!host.canEdit || !shape) return;
    const field = isContainerShape(shape) ? "text" : "layerName";
    doc.transact(() =>
      hostContext.updateData(id, {
        [field]: name.trim() || (field === "text" ? "" : null),
      }),
    );
  }

  function setLayerLocked(id: string, locked: boolean) {
    if (!host.canEdit) return;
    // A locked element cannot stay selected, and the panel closes without a selection.
    if (locked && state.selectedIds.has(id) && state.layerSection) {
      const rest = [...state.selectedIds].filter((other) => other !== id);
      setSelection(new Set(rest.length > 0 ? rest : [state.layerSection]));
    }
    setElementLocked(id, locked);
  }

  function lockSelectedElements() {
    if (state.selectedIds.size === 0) return;
    const ids = selectionWithContents();
    doc.transact(() => {
      for (const id of ids) setElementLocked(id, true);
    });
    clearSelection();
  }

  function unlockHoveredElement() {
    const id = state.hoveredLockedElement;
    if (!id) return;
    setElementLocked(id, false);
    state.hoveredLockedElement = null;
  }

  function selectAll() {
    void doc.sync
      .loadAll()
      .then(selectAllHeld)
      .catch((error: unknown) =>
        host.error(error instanceof Error ? error.message : String(error)),
      );
  }

  function selectAllHeld() {
    const selectable = new Set(
      [...state.shapes, ...state.strokes]
        .filter((element) => !element.locked)
        .map((element) => element.id),
    );
    const pointer = localPointer;
    const area = (shape: CanvasShape) => shape.frame.width * shape.frame.height;
    const section = pointer
      ? state.shapes
          .filter((shape) =>
            extensionManager
              .get(shape.type)
              .behavior.container?.containsPoint(shape, pointer),
          )
          .sort((a, b) => area(a) - area(b))[0]
      : undefined;
    const contents = section && getContainerContents(section, true);
    const scoped = withoutContainedIds(
      new Set(
        contents
          ? [...contents.shapes, ...contents.strokes]
              .map((element) => element.id)
              .filter((id) => selectable.has(id))
          : [],
      ),
    );
    const alreadySelected =
      scoped.size === state.selectedIds.size &&
      [...scoped].every((id) => state.selectedIds.has(id));
    setSelection(
      scoped.size > 0 && !alreadySelected ? scoped : withoutContainedIds(selectable),
    );
  }

  function deleteSelection() {
    if (!host.canEdit || state.selectedIds.size === 0) return;
    const ids = selectionWithContents();
    doc.transact(() => {
      for (const id of ids) {
        if (isElementLocked(id)) continue;
        doc.remove(id);
      }
    });
    clearSelection();
  }

  function tidyItems() {
    if (state.selectedIds.size < 2) return null;
    const riders = new Set<string>();
    for (const id of state.selectedIds) {
      const shape = shapesById().get(id);
      if (!shape || !isContainerShape(shape) || !canMoveShape(shape)) continue;
      const contents = getContainerContents(shape);
      for (const item of [...contents.shapes, ...contents.strokes]) riders.add(item.id);
    }
    const items = [...state.selectedIds].flatMap((id) => {
      const element = riders.has(id) ? null : elementHandle(id);
      return element?.canMove && element.bounds ? [{ id, bounds: element.bounds }] : [];
    });
    return items.length < 2 ? null : items;
  }

  function moveElement(id: string, dx: number, dy: number) {
    const shape = shapesById().get(id);
    if (shape) {
      if (isContainerShape(shape)) {
        const contents = getContainerContents(shape);
        for (const item of contents.shapes) translateShape(item.original, dx, dy);
        for (const item of contents.strokes)
          translateStroke(item.id, item.points, dx, dy);
      }
      translateShape(shape, dx, dy);
      return;
    }
    const stroke = strokesById().get(id);
    if (!stroke) throw new Error(`Cannot move unknown canvas element ${id}`);
    translateStroke(id, stroke.points, dx, dy);
  }

  function translateShape(original: CanvasShape, dx: number, dy: number) {
    const reshape = extensionManager.get(original.type).behavior.reshape;
    if (!reshape) {
      updateShapeFrame(original.id, {
        x: Math.round(original.frame.x + dx),
        y: Math.round(original.frame.y + dy),
      });
      return;
    }
    if (!canMoveShape(original)) return;
    updateShapeData(
      original.id,
      reshape(original, (point) => ({ x: point.x + dx, y: point.y + dy })),
    );
  }

  function tidySelection() {
    const items = tidyItems();
    if (!items) return;
    const positions = tidyLayout(
      items.map((item) => item.bounds),
      32,
    );
    doc.transact(() => {
      items.forEach((item, index) => {
        const target = positions[index];
        moveElement(item.id, target.x - item.bounds.x, target.y - item.bounds.y);
      });
    });
  }

  const layoutPanel = createLayoutPanel({
    autoLayout,
    selected: () => {
      const shapes = [...state.selectedIds].map((id) => shapesById().get(id));
      return shapes.every((shape) => shape !== undefined) ? shapes : [];
    },
    shape: (id) => {
      const shape = shapesById().get(id);
      if (!shape) throw new Error(`Canvas element ${id} does not exist`);
      return shape;
    },
    bounds: shapeBounds,
    isContainer: isContainerShape,
    hasOwnRatio: ({ type }) => {
      const { aspectLocked, resize } = extensionManager.get(type).behavior.transform;
      return aspectLocked === true || resize !== "box";
    },
    nameOf: (shape) => shapeLayer(shape).name,
    contents: (section) => {
      const { shapes } = elementsInside(section);
      const outer = withoutContainedIds(new Set(shapes.map((shape) => shape.id)));
      return shapes.filter((shape) => outer.has(shape.id));
    },
    createContainer: (frame, data) => {
      const created = extensionManager.get("section").creation?.create(frame, {
        color: "transparent",
        property: (id) => {
          throw new Error(`Sections have no property ${id}`);
        },
      });
      if (!created) throw new Error("Sections cannot be created");
      doc.putShape({
        ...created,
        frame: { ...created.frame, ...frame },
        data: { ...created.data, ...data },
      });
      return created.id;
    },
    select: selectOnly,
    patch: (id, data) => doc.patchShape(id, "data", data),
    setFrame: updateShapeFrame,
    transact: doc.transact,
  });

  function layoutPanelView(): CanvasLayoutPanel | null {
    const isBusy =
      !host.canEdit ||
      state.activeTool !== "select" ||
      state.presenting ||
      state.propertyEdit ||
      state.editMode ||
      state.textEdit ||
      state.activeEditSession ||
      (dragState?.type === "shape" && dragMoved) ||
      dragState?.type === "rotate" ||
      dragState?.type === "marquee" ||
      dragState?.type === "selection-scale";
    if (isBusy || [...state.selectedIds].some((id) => !elementHandle(id)?.canMove)) return null;
    return layoutPanel.describe();
  }

  /** The selection on the screen. */
  function layoutPanelAnchor() {
    const bounds = elementsBounds([...state.selectedIds]);
    if (!bounds) return null;
    const { scale } = transform();
    return {
      ...worldToScreen(bounds),
      width: bounds.width * scale,
      height: bounds.height * scale,
    };
  }

  function selectionToolbarPosition() {
    const bounds = selectedGroupBounds();
    if (!bounds) return null;
    return worldToScreen({ x: bounds.x + bounds.width / 2, y: bounds.y });
  }

  function buildElementDragState(
    event: PointerEvent,
  ): Extract<DragState, { type: "shape" }> {
    const moveShapes = new Map<
      string,
      { id: string; x: number; y: number; original: CanvasShape }
    >();
    const moveStrokes = new Map<string, { id: string; points: FreehandPoint[] }>();

    for (const id of state.selectedIds) {
      const shape = shapesById().get(id);
      if (!shape || !canMoveShape(shape)) continue;
      moveShapes.set(shape.id, {
        id: shape.id,
        x: shape.frame.x,
        y: shape.frame.y,
        original: shape,
      });
      if (isContainerShape(shape)) {
        const contents = getContainerContents(shape);
        for (const s of contents.shapes)
          if (!moveShapes.has(s.id)) moveShapes.set(s.id, s);
        for (const s of contents.strokes)
          if (!moveStrokes.has(s.id)) moveStrokes.set(s.id, s);
      }
    }
    for (const id of state.selectedIds) {
      if (moveStrokes.has(id)) continue;
      const stroke = strokesById().get(id);
      if (stroke && canMoveStroke(stroke)) {
        moveStrokes.set(id, { id, points: stroke.points.map(cloneFreehandPoint) });
      }
    }

    const taken = [...withoutContainedIds(state.selectedIds)];
    const outer = taken.filter((id) => {
      const moved = moveShapes.get(id);
      return moved && autoLayout.isArrangeable(moved.original);
    });
    const lifted = new Set(
      outer.flatMap((id) => {
        const shape = shapesById().get(id);
        if (!shape || autoLayout.parentOf(id) === null) return [];
        const inside = isContainerShape(shape) ? elementsInside(shape).shapes : [];
        return [id, ...inside.map((other) => other.id)];
      }),
    );
    return {
      type: "shape",
      pointerId: event.pointerId,
      startPointer: screenToWorld(screenPoint(event)),
      shapes: [...moveShapes.values()],
      strokes: [...moveStrokes.values()],
      outer,
      bounds: elementsBounds(
        taken.filter((id) => moveShapes.has(id) || moveStrokes.has(id)),
      ),
      lifted,
    };
  }

  function startStrokeTransformInteraction(strokesToMove: CanvasStroke[]) {
    if (strokesToMove.length === 0) return;
    strokePreview = { strokes: strokesToMove, dx: 0, dy: 0, changed: false };
    scheduleInkRender();
  }

  function updateStrokeTransformInteraction(transformedStrokes: CanvasStroke[]) {
    if (!strokePreview) return;
    strokePreview = { strokes: transformedStrokes, dx: 0, dy: 0, changed: true };
    refresh();
  }

  function offsetStrokeTransformInteraction(dx: number, dy: number) {
    if (!strokePreview) return;
    strokePreview = { ...strokePreview, dx, dy, changed: true };
    refresh();
  }

  function cancelStrokeTransformInteraction() {
    if (!strokePreview) return;
    strokePreview = null;
    scheduleInkRender();
  }

  function beginDragStrokeTransform(drag: Extract<DragState, { type: "shape" }>) {
    startStrokeTransformInteraction(
      drag.strokes.flatMap((item) => {
        const stroke = strokesById().get(item.id);
        return stroke ? [stroke] : [];
      }),
    );
  }

  function startElementDrag(shape: CanvasShape, event: PointerEvent) {
    refreshViewportRect();
    if (event.button !== 0) return;
    if (shape.locked) {
      event.preventDefault();
      return;
    }

    event.preventDefault();
    if (event.shiftKey) {
      toggleSelection(shape.id);
      return;
    }

    if (!state.selectedIds.has(shape.id)) {
      selectOnly(shape.id);
    }

    if (!canMoveShape(shape)) return;

    dragMoved = false;
    dragState = buildElementDragState(event);
    beginDragStrokeTransform(dragState);
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  function startShapeResize(
    shape: CanvasShape,
    event: PointerEvent,
    handle: ResizeHandle,
  ) {
    if (event.button !== 0 || !canMoveShape(shape)) return;
    selectOnly(shape.id);
    const bounds = shapeBounds(shape);
    const transform = extensionManager.get(shape.type).behavior.transform;
    const usesIntrinsicScale = transform?.resize === "font";
    const keepAspect =
      Boolean(transform?.aspectLocked) || usesIntrinsicScale || hasFixedRatio(shape);
    dragState = {
      type: "resize",
      pointerId: event.pointerId,
      elementId: shape.id,
      handle,
      minSize: extensionManager.get(shape.type).defaults.minSize,
      aspect: keepAspect && bounds.height > 0 ? bounds.width / bounds.height : undefined,
      initial: {
        x: shape.frame.x,
        y: shape.frame.y,
        width: bounds.width,
        height: bounds.height,
        rotation: shape.frame.rotation,
      },
      target: {
        store: "shape",
        mode: usesIntrinsicScale ? "font" : "box",
        initialScale: Number(shape.data.fontScale) || 1,
      },
      snapTargets: snapTargetsExcept(new Set([shape.id])),
      sizing: sizingOf(shape.data),
      sizeSnaps:
        autoLayout.has(shape.id) && !usesIntrinsicScale && !keepAspect
          ? autoLayout.snaps(shape.id)
          : [],
    };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function startSelectionScale(
    selection: ScalableSelection,
    event: PointerEvent,
    handle: ResizeHandle = { x: 1, y: 1 },
  ) {
    refreshViewportRect();
    if (event.button !== 0) return;
    const { bounds } = selection;
    const shapes = selection.elements.flatMap((element) => {
      const shape = element.kind === "shape" ? shapesById().get(element.id) : undefined;
      return shape ? [shape] : [];
    });
    const strokes = selection.elements.flatMap((element) => {
      const stroke =
        element.kind === "stroke" ? strokesById().get(element.id) : undefined;
      return stroke ? [stroke] : [];
    });

    let minimumScale = 0.05;
    for (const shape of shapes) {
      const behavior = extensionManager.get(shape.type).behavior;
      const transform = behavior.transform;
      if (behavior.reshape) continue;
      if (transform.resize === "font") {
        minimumScale = Math.max(
          minimumScale,
          MIN_FONT_SCALE / (Number(shape.data.fontScale) || 1),
        );
        continue;
      }
      const minSize = extensionManager.get(shape.type).defaults.minSize;
      minimumScale = Math.max(
        minimumScale,
        minSize.width / Math.max(1, shape.frame.width),
        minSize.height / Math.max(1, shape.frame.height),
      );
    }
    dragState = {
      type: "selection-scale",
      pointerId: event.pointerId,
      handle,
      anchor: {
        x:
          handle.x === 1
            ? bounds.x
            : handle.x === -1
              ? bounds.x + bounds.width
              : bounds.x + bounds.width / 2,
        y:
          handle.y === 1
            ? bounds.y
            : handle.y === -1
              ? bounds.y + bounds.height
              : bounds.y + bounds.height / 2,
      },
      startBounds: { ...bounds },
      minimumScale,
      snapTargets: snapTargetsExcept(new Set(shapes.map((shape) => shape.id))),
      shapes: shapes.map((shape) => ({
        id: shape.id,
        frame: { ...shape.frame },
        resizeMode: extensionManager.get(shape.type).behavior.transform.resize as
          | "box"
          | "font",
        fontScale: Number(shape.data.fontScale) || 1,
        original: shape,
      })),
      strokes: strokes.map((stroke) => ({
        id: stroke.id,
        points: stroke.points.map(cloneFreehandPoint),
      })),
    };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function startRotation(element: CanvasElementHandle, event: PointerEvent) {
    refreshViewportRect();
    const stroke = strokesById().get(element.id);
    if (stroke) return startStrokeRotation(stroke, event);
    const shape = shapesById().get(element.id);
    if (shape) startShapeRotation(shape, event);
  }

  function startResize(
    element: CanvasElementHandle,
    event: PointerEvent,
    handle: ResizeHandle = { x: 1, y: 1 },
  ) {
    refreshViewportRect();
    const stroke = strokesById().get(element.id);
    if (stroke) return startStrokeResize(stroke, event, handle);
    const shape = shapesById().get(element.id);
    if (shape) startShapeResize(shape, event, handle);
  }

  function startShapeRotation(shape: CanvasShape, event: PointerEvent) {
    const canRotate = extensionManager.get(shape.type).behavior.transform.rotate;
    if (event.button !== 0 || !canRotate || !canMoveShape(shape)) return;
    selectOnly(shape.id);
    const bounds = shapeBounds(shape);
    const center = {
      x: shape.frame.x + bounds.width / 2,
      y: shape.frame.y + bounds.height / 2,
    };
    dragState = {
      type: "rotate",
      pointerId: event.pointerId,
      elementId: shape.id,
      center,
      initial: {
        x: shape.frame.x,
        y: shape.frame.y,
        width: bounds.width,
        height: bounds.height,
        rotation: shape.frame.rotation,
      },
      target: {
        store: "shape",
        startRotation: rotationFromPointer(center, screenToWorld(screenPoint(event))),
      },
    };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function startStrokeResize(
    stroke: CanvasStroke,
    event: PointerEvent,
    handle: ResizeHandle = { x: 1, y: 1 },
  ) {
    if (event.button !== 0 || !canMoveStroke(stroke)) return;
    const bounds = strokeBounds(stroke);
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;
    dragState = {
      type: "resize",
      pointerId: event.pointerId,
      elementId: stroke.id,
      handle,
      minSize: { width: 32, height: 32 },
      initial: { ...bounds, rotation: 0 },
      target: { store: "stroke", initialPoints: stroke.points.map(cloneFreehandPoint) },
      snapTargets: snapTargetsExcept(new Set([stroke.id])),
      sizing: [],
      sizeSnaps: [],
    };
    startStrokeTransformInteraction([stroke]);
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function startStrokeRotation(stroke: CanvasStroke, event: PointerEvent) {
    if (event.button !== 0 || !canMoveStroke(stroke)) return;
    const bounds = strokeBounds(stroke);
    if (!bounds) return;
    const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    dragState = {
      type: "rotate",
      pointerId: event.pointerId,
      elementId: stroke.id,
      center,
      initial: { ...bounds, rotation: stroke.rotation ?? 0 },
      target: {
        store: "stroke",
        startRotation: rotationFromPointer(center, screenToWorld(screenPoint(event))),
        initialRotation: stroke.rotation ?? 0,
        initialPoints: stroke.points.map(cloneFreehandPoint),
      },
    };
    startStrokeTransformInteraction([stroke]);
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function startPan(event: PointerEvent) {
    dragState = {
      type: "pan",
      pointerId: event.pointerId,
      startPointer: { x: event.clientX, y: event.clientY },
      startCamera: state.camera,
    };
    state.isPanning = true;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  function startMarquee(event: PointerEvent, additive: boolean) {
    if (!additive) clearSelection();
    const start = screenPoint(event);
    dragState = {
      type: "marquee",
      pointerId: event.pointerId,
      additive,
      startScreen: start,
      baseIds: new Set(state.selectedIds),
    };
    state.marqueeRect = { x: start.x, y: start.y, width: 0, height: 0 };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  function applyMarqueeSelection(
    drag: Extract<DragState, { type: "marquee" }>,
    rect: Rect,
  ) {
    const topLeft = screenToWorld({ x: rect.x, y: rect.y });
    const bottomRight = screenToWorld({
      x: rect.x + rect.width,
      y: rect.y + rect.height,
    });
    const worldRect: Rect = {
      x: Math.min(topLeft.x, bottomRight.x),
      y: Math.min(topLeft.y, bottomRight.y),
      width: Math.abs(bottomRight.x - topLeft.x),
      height: Math.abs(bottomRight.y - topLeft.y),
    };

    const ids = new Set(drag.additive ? drag.baseIds : []);
    for (const shape of state.shapes) {
      if (shape.locked) continue;
      const bounds = visibleBounds(shape);
      if (!bounds) continue;
      const hit = isContainerShape(shape)
        ? rectContains(worldRect, bounds)
        : rectsIntersect(worldRect, bounds);
      if (hit) ids.add(shape.id);
    }
    for (const stroke of state.strokes) {
      if (stroke.locked) continue;
      const bounds = strokeBounds(stroke);
      if (!bounds || !rectsIntersect(worldRect, bounds)) continue;
      if (stroke.points.some((point) => isPointInRect(point, worldRect))) {
        ids.add(stroke.id);
      }
    }

    setSelection(withoutContainedIds(ids));
  }

  const hitTestHelpers: CanvasHitTestHelpers = {
    selected: (id) => state.selectedIds.has(id),
    worldToScreen: (point) => worldToScreen(point),
    t,
    chromePosition: elementChromePosition,
    chromeSize: elementChromeSize,
  };

  function hitTestShape(
    worldPoint: CanvasPoint,
  ): { shape: CanvasShape; region: string } | null {
    const shapes = canvasShapes();
    for (let i = shapes.length - 1; i >= 0; i--) {
      const shape = shapes[i];
      const region = extensionManager
        .get(shape.type)
        .render.chrome?.hitTest?.(shape, worldPoint, hitTestHelpers);
      if (region) return { shape, region };
    }
    for (let i = shapes.length - 1; i >= 0; i--) {
      const shape = shapes[i];
      const clip = clipRectFor(shape);
      if (clip && !isPointInRect(worldPoint, clip)) continue;
      const hitTest = extensionManager.get(shape.type).render.hitTest;
      const region = hitTest
        ? hitTest(shape, worldPoint, hitTestHelpers)
        : pointInRotatedShape(worldPoint, shapeBounds(shape))
          ? "body"
          : null;
      if (region) return { shape, region };
    }
    return null;
  }

  /** Elements rendered in the DOM sit above everything {@link hitTestShape} covers. */
  function hitTestDomShape(
    event: MouseEvent,
  ): { shape: CanvasShape; region: string; article: HTMLElement } | null {
    const root = dom.viewport?.getRootNode();
    if (!(root instanceof Document || root instanceof ShadowRoot)) {
      throw new Error("Hit testing needs the mounted viewport");
    }
    const article = root
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>(".canvas-shape[data-shape-id]");
    const shape = article && shapesById().get(article.dataset.shapeId ?? "");
    if (!shape || !extensionManager.rendersInDom(shape)) return null;
    return { shape, region: "body", article };
  }

  let pendingClick: { shape: CanvasShape; region: string; local: CanvasPoint } | null =
    null;

  function pressShape(hit: { shape: CanvasShape; region: string }, event: PointerEvent) {
    const { shape, region } = hit;
    const extension = extensionManager.get(shape.type);
    const press = extension.behavior.press?.(shape, region, event) ?? "drag";
    if (press === "edit" && !shape.locked && host.canEdit && !event.shiftKey) {
      const session = extension.render.editor?.(shape, event);
      if (!session) throw new Error(`${shape.type} edits on press but has no editor`);
      event.preventDefault();
      beginEdit(session);
      return;
    }
    const grab = extension.events?.grab;
    if (press === "grab" && grab && !shape.locked) {
      event.preventDefault();
      if (!state.selectedIds.has(shape.id)) selectOnly(shape.id);
      const handlers = grab(
        shape,
        extHost,
        region,
        screenToWorld(screenPoint(event)),
        event,
      );
      beginPointerGesture(event, {
        ...handlers,
        onMove: (input, ctx) => {
          handlers.onMove?.(input, ctx);
          requestSceneFrame();
        },
      });
      return;
    }
    startElementDrag(shape, event);
    if (!event.shiftKey && !shape.locked) {
      const world = screenToWorld(screenPoint(event));
      pendingClick = {
        shape,
        region,
        local: localPointInShape(shapeBounds(shape), world),
      };
    }
  }

  function releasePress(event: PointerEvent) {
    const press = pendingClick;
    pendingClick = null;
    if (!press || dragMoved || event.button !== 0) return;
    const click = extensionManager.get(press.shape.type).events?.click;
    if (!click) return;
    click(press.shape, extHost, { region: press.region, local: press.local, event });
    requestSceneFrame();
  }

  function hoverAt(
    worldPoint: CanvasPoint,
    hit: { shape: CanvasShape; region: string } | null,
  ): {
    cursor: string | null;
    region: { shapeId: string; region: string } | null;
  } {
    if (state.activeTool !== "select" || dragState) return { cursor: null, region: null };
    if (hitTestCanvasStroke(state.strokes, worldPoint, transform().scale)) {
      return { cursor: "move", region: null };
    }
    if (!hit) return { cursor: null, region: null };
    const cursor = extensionManager.get(hit.shape.type).render.cursor;
    return {
      cursor: cursor ? cursor(hit.shape, hit.region) : "move",
      region: { shapeId: hit.shape.id, region: hit.region },
    };
  }

  function setHoverRegion(region: { shapeId: string; region: string } | null) {
    const current = state.hoverRegion;
    if (current?.shapeId === region?.shapeId && current?.region === region?.region)
      return;
    state.hoverRegion = region;
    refresh();
  }

  function findableShapes() {
    return canvasShapes().map((shape) => {
      const data = shape.data;
      const text = [data.text, data.alt, data.src]
        .filter((value): value is string => typeof value === "string" && value !== "")
        .join(" ");
      const bounds = shapeBounds(shape);
      const style = {
        left: `${bounds.x}px`,
        top: `${bounds.y}px`,
        width: `${bounds.width}px`,
        height: `${bounds.height}px`,
        transform: `rotate(${bounds.rotation}deg)`,
      };
      return { id: shape.id, text, style };
    });
  }

  const accessibilityTree = memo(contentKey, (): CanvasAccessibleNode[] => {
    const shapes = state.shapes.map((shape): CanvasAccessibleElement => {
      const data = shape.data;
      const text = [data.title, data.text, data.alt, data.src]
        .filter((value): value is string => typeof value === "string" && value !== "")
        .join(" ");
      const name = t(shape.type[0].toUpperCase() + shape.type.slice(1));
      const container = extensionManager.get(shape.type).behavior.container;
      return {
        id: shape.id,
        label: text ? `${name}: ${text}` : name,
        locked: shape.locked === true,
        bounds: shapeAabb(shape),
        contains: container ? (bounds) => container.containsBounds(shape, bounds) : null,
      };
    });
    const strokes = state.strokes.flatMap((stroke): CanvasAccessibleElement[] => {
      const bounds = strokeBounds(stroke);
      if (!bounds) return [];
      const label = t(stroke.kind === "shape" ? "Shape" : "Drawing");
      return [
        { id: stroke.id, label, locked: stroke.locked === true, bounds, contains: null },
      ];
    });
    return buildAccessibilityTree([...shapes, ...strokes]);
  });

  let mirrored: readonly unknown[] = [];

  /** What the hidden DOM mirrors of the elements depend on, held still during a drag. */
  function mirroredContent(): readonly unknown[] {
    if (!dragState) mirrored = [state.shapes, state.strokes, state.selectedIds];
    return mirrored;
  }

  const accessibleIds = () =>
    flattenAccessibilityTree(accessibilityTree()).map((node) => node.id);

  function accessibleTabStop(): string | null {
    const ids = accessibleIds();
    const focused = state.accessibleFocusId;
    if (focused && ids.includes(focused)) return focused;
    return ids.find((id) => state.selectedIds.has(id)) ?? ids[0] ?? null;
  }

  let pullAccessibleFocus = false;

  function focusAccessibleElement(id: string, extendSelection: boolean) {
    state.accessibleFocusId = id;
    pullAccessibleFocus = true;
    if (!isElementLocked(id)) {
      setSelection(new Set(extendSelection ? [...state.selectedIds, id] : [id]));
    } else if (!extendSelection) {
      clearSelection();
    }
    const bounds = elementHandle(id)?.bounds;
    if (!bounds) throw new Error(`Canvas element ${id} has no bounds`);
    const visible = worldViewportBounds(state.camera, state.screen, FIT_REFERENCE);
    if (!rectContains(visible, bounds)) moveToBounds(bounds);
  }

  function returnAccessibleFocus(id: string) {
    if (state.accessibleFocusId === id) pullAccessibleFocus = true;
  }

  function focusPulledAccessibleElement() {
    const id = state.accessibleFocusId;
    if (!pullAccessibleFocus || !id) return;
    pullAccessibleFocus = false;
    const active = document.activeElement;
    if (active !== document.body && !dom.viewport?.contains(active)) return;
    const item = dom.scene?.querySelector<HTMLElement>(
      `[data-element-id="${CSS.escape(id)}"]`,
    );
    if (!item) throw new Error(`Canvas element ${id} has no tree item`);
    item.focus({ preventScroll: true });
  }

  function editElement(id: string) {
    const shape = shapesById().get(id);
    if (!shape || shape.locked || !host.canEdit) return;
    const extension = extensionManager.get(shape.type);
    const session = extension.render.editor?.(shape, null);
    if (session) beginEdit(session);
    else extension.events?.editChrome?.(shape, extHost);
  }

  function handleAccessibilityFocus(event: FocusEvent) {
    const id = (event.target as HTMLElement).closest<HTMLElement>("[data-element-id]")
      ?.dataset.elementId;
    if (id) state.accessibleFocusId = id;
  }

  function handleViewportKey(event: KeyboardEvent) {
    if (event.target !== dom.viewport || !event.key.startsWith("Arrow")) return;
    const id = accessibleTabStop();
    if (!id) return;
    event.preventDefault();
    focusAccessibleElement(id, false);
  }

  function handleAccessibilityKey(event: KeyboardEvent) {
    const id = (event.target as HTMLElement).closest<HTMLElement>("[data-element-id]")
      ?.dataset.elementId;
    if (!id || event.metaKey || event.ctrlKey || event.altKey) return;

    if (event.key === "Enter") {
      editElement(id);
    } else if (event.key === " ") {
      toggleSelection(id);
    } else if (event.key === "Delete" || event.key === "Backspace") {
      const index = accessibleIds().indexOf(id);
      deleteSelection();
      const remaining = accessibleIds();
      const next = remaining[Math.min(index, remaining.length - 1)];
      state.accessibleFocusId = next ?? null;
      pullAccessibleFocus = next !== undefined;
    } else {
      const next = navigateAccessibilityTree(accessibilityTree(), id, event.key);
      if (!next) return;
      focusAccessibleElement(next, event.shiftKey);
    }
    event.preventDefault();
  }

  function beginEditMode(shapeId: string, mode: CanvasEditMode) {
    if (shapesById().get(shapeId)?.locked) return null;
    leaveEditMode();
    const shape = () => {
      const found = shapesById().get(shapeId);
      if (!found) throw new Error(`Edited shape ${shapeId} is gone`);
      return found;
    };
    if (mode.withProperties && !enterElementEdit(shape())) return null;
    const current = () => (state.editMode?.session === session ? state.editMode : null);
    const session: CanvasEditModeSession = {
      shape,
      scale: () => {
        const bounds = shapeBounds(shape());
        const { scale } = transform();
        return { x: bounds.width * scale, y: bounds.height * scale };
      },
      setCursor: (cursor) => {
        const active = current();
        if (!active) return;
        state.editMode = { ...active, cursor };
        invalidate();
      },
      setOverlay: (overlay) => {
        const active = current();
        if (!active) return;
        state.editMode = { ...active, overlay };
        scheduleInkRender();
      },
      exit: () => {
        if (current()) exitEditMode();
      },
    };
    state.editMode = { shapeId, mode, session, cursor: null, overlay: [] };
    invalidate();
    return session;
  }

  function exitEditMode() {
    const active = state.editMode;
    leaveEditMode();
    if (active?.mode.withProperties) exitElementEdit();
  }

  /** Ends the mode but keeps the element's properties open, for another mode to take over. */
  function leaveEditMode() {
    const active = state.editMode;
    if (!active) return;
    state.editMode = null;
    if (activeToolPointerGesture) cancelToolPointerGesture("cancelled");
    active.mode.onExit?.();
    invalidate();
  }

  function editPointer(
    shape: CanvasShape,
    world: CanvasPoint,
    samples: readonly { world: CanvasPoint; event: PointerEvent }[],
    event: PointerEvent,
  ): CanvasEditPointer {
    const bounds = shapeBounds(shape);
    const toLocal = (point: CanvasPoint) => {
      const local = localPointInShape(bounds, point);
      return { x: local.x / bounds.width, y: local.y / bounds.height };
    };
    const local = toLocal(world);
    return {
      local,
      samples: samples.map((sample) => ({
        ...toLocal(sample.world),
        pressure: sample.event.pressure,
      })),
      inside: local.x >= 0 && local.x <= 1 && local.y >= 0 && local.y <= 1,
      event,
    };
  }

  function startEditGesture(event: PointerEvent) {
    const active = state.editMode;
    if (!active) return;
    const { mode, session } = active;
    const input = (gesture: CanvasPointerGestureEvent) =>
      editPointer(session.shape(), gesture.world, gesture.samples, gesture.event);
    beginPointerGesture(event, {
      onMove: (gesture) => {
        doc.store.beginGesture();
        mode.onPointerMove(input(gesture), session);
      },
      onEnd: (gesture) => {
        mode.onPointerUp(input(gesture), session);
        doc.store.endGesture(true);
      },
      onCancel: (reason) => {
        doc.store.endGesture(false);
        mode.onCancel?.(reason, session);
      },
    });
    mode.onPointerDown(input(pointerGestureEvent(event)), session);
    event.preventDefault();
  }

  function drawEditOverlay(
    target: CanvasGpu,
    active: NonNullable<typeof state.editMode>,
  ) {
    const shape = shapesById().get(active.shapeId);
    if (!shape) return;
    const bounds = shapeBounds(shape);
    const { scale } = transform();
    const world = (point: CanvasLocalPoint) =>
      pointOnRotatedShape(bounds, {
        x: point.x * bounds.width,
        y: point.y * bounds.height,
      });
    const screen = (point: CanvasLocalPoint) => worldToScreen(world(point));
    const pixels = (value: number, unit: "local" | "screen" = "local") =>
      unit === "screen" ? value : value * bounds.width * scale;
    const paint = (item: { fill?: string; stroke?: string; strokeWidth?: number }) => ({
      fill: item.fill ? parseColor(item.fill) : undefined,
      stroke: item.stroke ? parseColor(item.stroke) : undefined,
      strokeWidth: item.strokeWidth ?? 1,
    });
    for (const item of active.overlay) {
      if (item.kind === "path") {
        const width = pixels(item.width, item.unit) / scale;
        const stroke = {
          points: item.points.map((point) => ({ ...world(point), width })),
          style: { ...FREEHAND_STYLE, width, color: item.color },
        };
        drawActiveStroke(target, stroke, item.color);
      } else if (item.kind === "circle") {
        const center = screen(item.center);
        const radius = pixels(item.radius, item.unit);
        drawRoundedRect(
          target,
          rectQuad(center.x - radius, center.y - radius, radius * 2, radius * 2),
          { radius, ...paint(item) },
        );
      } else {
        const center = screen({
          x: item.x + item.width / 2,
          y: item.y + item.height / 2,
        });
        const width = item.width * bounds.width * scale;
        const height = item.height * bounds.height * scale;
        drawRoundedRect(
          target,
          rectQuad(
            center.x - width / 2,
            center.y - height / 2,
            width,
            height,
            (bounds.rotation * Math.PI) / 180,
          ),
          paint(item),
        );
      }
    }
  }

  function finishTextEdit(commit: boolean) {
    const edit = state.textEdit;
    if (!edit) return;
    state.textEdit = null;
    if (commit) edit.commit(edit.value);
    returnAccessibleFocus(edit.shapeId);
    requestSceneFrame();
  }

  function handleViewportPointerDown(event: PointerEvent) {
    refreshViewportRect();
    if (event.pointerType === "touch" && !event.isPrimary) return;
    if (state.presenting) {
      if (event.button === 0) showSlide(state.presenting.index + 1);
      event.preventDefault();
      return;
    }

    state.menu = null;
    if (state.contextMenuPos) {
      state.contextMenuPos = null;
      contextMenuInsertWorld.current = null;
      return;
    }

    dom.viewport?.focus({ preventScroll: true });

    const point = screenPoint(event);
    localPointer = screenToWorld(point);
    state.localPointerScreen = point;

    if (event.button === 0 && state.propertyEdit && !state.editMode) {
      const editing = state.propertyEdit;
      const hit = hitTestShape(localPointer);
      const keep =
        editing.kind === "shape"
          ? hit?.shape.id === editing.shapeId
          : hitTestCanvasStroke(state.strokes, localPointer, transform().scale) ===
            editing.strokeId;
      if (!keep) {
        exitElementEdit();
      } else if (state.editMenu) {
        state.editMenu = null;
        invalidate();
      }
    }

    if (event.button === 1 || event.button === 2) {
      startPan(event);
      event.preventDefault();
      return;
    }

    if (state.editMode) {
      const { withProperties } = state.editMode.mode;
      if (withProperties) state.editMenu = null;
      startEditGesture(event);
      // A press outside ends the properties and then acts on what it hit, as without a mode.
      if (state.editMode || !withProperties) return;
    }

    if (state.activeTool === "select") {
      const additive = event.shiftKey;
      const worldPoint = screenToWorld(point);

      const zone = event.button === 0 ? spacingZoneAt(worldPoint) : null;
      if (zone !== null) {
        startSpacingDrag(spacingZones()[zone], event);
        event.preventDefault();
        return;
      }

      const hitStroke = hitTestCanvasStroke(state.strokes, worldPoint, transform().scale);
      if (hitStroke) {
        if (isElementLocked(hitStroke)) {
          event.preventDefault();
          return;
        }
        if (additive) {
          toggleSelection(hitStroke);
          event.preventDefault();
          return;
        }
        if (!state.selectedIds.has(hitStroke)) {
          selectOnly(hitStroke);
        }
        const stroke = strokesById().get(hitStroke);
        if (!stroke || !canMoveStroke(stroke)) {
          event.preventDefault();
          return;
        }
        dragMoved = false;
        dragState = buildElementDragState(event);
        beginDragStrokeTransform(dragState);
        (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
        event.preventDefault();
        return;
      }

      const hit = hitTestDomShape(event) ?? hitTestShape(worldPoint);
      if (hit) {
        pressShape(hit, event);
        return;
      }

      if (event.pointerType === "touch") {
        if (!additive) clearSelection();
        return;
      }
      startMarquee(event, additive);
      return;
    }

    extensionManager
      .tool(state.activeTool)
      ?.onPointerDown(screenToWorld(point), event, canvasToolContext);
    event.preventDefault();
  }

  function handleViewportDoubleClick(event: MouseEvent) {
    refreshViewportRect();
    if (state.activeTool === "draw") return;

    const editing = state.activeEditSession;
    if (editing) {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(`.canvas-shape[data-shape-id="${CSS.escape(editing.shapeId)}"]`)
      ) {
        return;
      }
    }

    const point = screenPoint(event);
    const worldPoint = screenToWorld(point);
    const strokeId = hitTestCanvasStroke(state.strokes, worldPoint, transform().scale);
    if (strokeId) {
      const stroke = strokesById().get(strokeId);
      if (stroke && !stroke.locked && host.canEdit) {
        event.preventDefault();
        enterStrokeEdit(stroke);
      }
      return;
    }
    const domHit = hitTestDomShape(event);
    const hit = domHit ?? hitTestShape(worldPoint);
    const events = hit && extensionManager.get(hit.shape.type).events;
    if (hit?.region === "title" && events?.editChrome) {
      event.preventDefault();
      events.editChrome(hit.shape, extHost);
      return;
    }
    if (hit && !hit.shape.locked && host.canEdit) {
      event.preventDefault();
      if (hasElementEditing(hit.shape)) enterElementEdit(hit.shape);
      if (events?.doubleClick) {
        events.doubleClick(hit.shape, extHost, domHit?.article ?? null);
      } else if (
        state.propertyEdit?.kind === "shape" &&
        state.propertyEdit.shapeId === hit.shape.id
      ) {
        const extension = extensionManager.get(hit.shape.type);
        const session = extension.render.editor?.(hit.shape, event);
        if (session) beginEdit(session);
      }
      return;
    }

    const target = event.target;
    if (
      target instanceof Element &&
      target.closest(".canvas-shape, .canvas-transform-controls, .canvas-context-menu")
    ) {
      return;
    }

    event.preventDefault();
    const type = extensionManager.doubleClickType();
    if (type) addShape(type, worldPoint);
  }

  /** The dragged elements as they were on the screen when let go. */
  let dropped: CanvasShape[] = [];

  function dropLift(drag: Extract<DragState, { type: "shape" }>) {
    dropped = drag.shapes.flatMap(({ id }) => shapesById().get(id) ?? []);
    const lifted = lift;
    lift = null;
    return lifted;
  }

  function landingFor(
    drag: Extract<DragState, { type: "shape" }>,
    pointer: CanvasPoint,
    goesInside: boolean,
  ): Landing | null {
    const first = drag.shapes.find(({ id }) => id === drag.outer[0]);
    if (!first) return null;
    const dragged = new Set(drag.shapes.map((shape) => shape.id));
    return autoLayout.landing(dragged, first.original, pointer, goesInside);
  }

  /** Gives the dragged elements their new container, or their place among their siblings. */
  function land(drag: Extract<DragState, { type: "shape" }>, landing: Landing) {
    const { parent } = landing;
    const placed = parent !== null && autoLayout.kindOf(parent)?.kind !== "free";
    // Several elements keep the order they had.
    const siblings = drag.outer.toSorted((a, b) => orderIn(a) - orderIn(b));
    const moved = siblings.filter((id) => autoLayout.parentOf(id) !== parent);
    for (const id of moved) {
      const shape = storedShapes.get(id);
      if (!shape) continue;
      doc.patchShape(id, "data", {
        layoutParent: parent,
        layoutHold: null,
        // Nothing there gives it the share it had, so it keeps the size it has.
        layoutSize: sizingOf(shape.data).map((sizing) =>
          typeof sizing === "number" ? "fixed" : sizing,
        ),
      });
    }
    if (parent === null) return;
    const arriving = placed ? siblings : moved;
    if (arriving.length > 0) putInto(parent, landing.before, arriving);
  }

  const orderIn = (id: string) => {
    const parent = autoLayout.parentOf(id);
    return parent === null ? 0 : autoLayout.childrenOf(parent).indexOf(id);
  };

  /** The size to snap to on each axis, if one is close. */
  function nearSizes(
    { sizeSnaps, handle }: Extract<DragState, { type: "resize" }>,
    frame: CanvasSize,
  ) {
    return AXES.flatMap((axis) => {
      if ((axis === 0 ? handle.x : handle.y) === 0) return [];
      const length = axis === 0 ? frame.width : frame.height;
      const distance = (snap: { size: number }) =>
        Math.abs(snap.size - length) * transform().scale;
      return sizeSnaps
        .filter((snap) => snap.axis === axis && distance(snap) < 8)
        .sort((a, b) => distance(a) - distance(b))
        .slice(0, 1);
    });
  }

  /** Only what can be seen is worth aligning with. */
  function snapTargetsExcept(excluded: ReadonlySet<string>): SnapTarget[] {
    return state.shapes.flatMap((shape) => {
      if (excluded.has(shape.id)) return [];
      const bounds = visibleBounds(shape);
      return bounds ? [{ id: shape.id, bounds }] : [];
    });
  }

  function snapResize(
    resize: Parameters<typeof resizeRotatedShape>[0],
    candidates: readonly SnapTarget[],
    disabled: boolean,
  ): CanvasPoint {
    const snap = disabled
      ? { pointer: resize.pointer, guides: [] }
      : snapResizePointer({
          resize,
          candidates,
          scale: transform().scale,
          camera: state.camera,
          screen: state.screen,
          fit: FIT_REFERENCE,
        });
    activeSnapGuides = snap.guides;
    scheduleInkRender();
    return snap.pointer;
  }

  function snapDragOffset(
    drag: Extract<DragState, { type: "shape" }>,
    dx: number,
    dy: number,
    disabled: boolean,
  ): { dx: number; dy: number } {
    const movingIds = new Set(drag.shapes.map((moved) => moved.id));
    const snap = snapDrag({
      bounds: drag.bounds,
      dx,
      dy,
      disabled,
      scale: transform().scale,
      camera: state.camera,
      screen: state.screen,
      fit: FIT_REFERENCE,
      candidates: snapTargetsExcept(movingIds),
    });
    activeSnapGuides = snap.guides;
    return { dx: snap.dx, dy: snap.dy };
  }

  function lockedElementAtPointer(
    event: PointerEvent,
    hit: CanvasShape | null,
  ): string | null {
    const target = event.target;
    if (target instanceof Element) {
      const shapeElement = target.closest<HTMLElement>(".canvas-shape[data-shape-id]");
      const shapeId = shapeElement?.dataset.shapeId;
      if (shapeId) {
        return isElementLocked(shapeId) ? shapeId : null;
      }
    }

    const rect = cachedViewportRect;
    if (
      !rect ||
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    ) {
      return null;
    }

    const worldPoint = screenToWorld(screenPoint(event));
    if (hasLockedStrokes()) {
      const strokeId = hitTestCanvasStroke(state.strokes, worldPoint, transform().scale);
      if (strokeId && isElementLocked(strokeId)) return strokeId;
    }

    return hit?.locked ? hit.id : null;
  }

  function updateHoveredLockedElement(event: PointerEvent, hit: CanvasShape | null) {
    const target = event.target;
    if (target instanceof Element && target.closest(".canvas-unlock-button")) return;

    const next = lockedElementAtPointer(event, hit);
    if (state.hoveredLockedElement === next) return;
    state.hoveredLockedElement = next;
  }

  function handlePointerMove(event: PointerEvent) {
    const point = screenPoint(event);
    localPointer = screenToWorld(point);
    const viewportBounds = dom.viewport?.getBoundingClientRect();
    state.localPointerScreen =
      viewportBounds &&
      event.clientX >= viewportBounds.left &&
      event.clientX <= viewportBounds.right &&
      event.clientY >= viewportBounds.top &&
      event.clientY <= viewportBounds.bottom
        ? point
        : null;

    if (moveToolPointerGesture(event)) {
      schedulePresenceUpdate();
      event.preventDefault();
      return;
    }

    const editing = state.editMode;
    const edited = editing && shapesById().get(editing.shapeId);
    if (editing && edited && !dragState) {
      const sample = [{ world: localPointer, event }];
      editing.mode.onHover?.(
        editPointer(edited, localPointer, sample, event),
        editing.session,
      );
      schedulePresenceUpdate();
      return;
    }

    const hit = dragState ? null : hitTestShape(localPointer);
    if (dragState) state.hoveredLockedElement = null;
    else updateHoveredLockedElement(event, hit?.shape ?? null);
    const hover = hoverAt(localPointer, hit);
    state.spacingZone = dragState ? null : spacingZoneAt(localPointer);
    if (state.spacingZone !== null) {
      const { axis } = spacingZones()[state.spacingZone];
      hover.cursor = axis === 0 ? "ew-resize" : "ns-resize";
    }
    state.hoverCursor = hover.cursor;
    setHoverRegion(hover.region);

    if (!dragState || dragState.pointerId !== event.pointerId) {
      schedulePresenceUpdate();
      return;
    }

    const drag = dragState;
    if (drag.type !== "pan" && drag.type !== "marquee") doc.store.beginGesture();
    dragBehavior(drag).move(drag, {
      event,
      screen: point,
      world: screenToWorld(point),
    });
  }

  type DragMove = {
    event: PointerEvent;
    screen: { x: number; y: number };
    world: { x: number; y: number };
  };

  type DragBehavior<S> = {
    move: (drag: S, at: DragMove) => void;
    commit?: (drag: S) => void;
    revert?: (drag: S) => void;
    end?: (drag: S) => void;
  };

  const DRAG_BEHAVIORS: {
    [K in DragState["type"]]: DragBehavior<Extract<DragState, { type: K }>>;
  } = {
    pan: {
      move(drag, { event }) {
        state.camera = panCameraByScreenDelta({
          camera: drag.startCamera,
          screen: state.screen,
          fit: FIT_REFERENCE,
          dxPx: drag.startPointer.x - event.clientX,
          dyPx: drag.startPointer.y - event.clientY,
        });
        schedulePresenceUpdate();
      },
      end() {
        state.isPanning = false;
      },
    },

    marquee: {
      move(drag, { screen }) {
        const rect: Rect = {
          x: Math.min(drag.startScreen.x, screen.x),
          y: Math.min(drag.startScreen.y, screen.y),
          width: Math.abs(screen.x - drag.startScreen.x),
          height: Math.abs(screen.y - drag.startScreen.y),
        };
        state.marqueeRect = rect;
        applyMarqueeSelection(drag, rect);
        scheduleInkRender();
        schedulePresenceUpdate();
      },
      end() {
        state.marqueeRect = null;
        scheduleInkRender();
      },
    },

    shape: {
      move(drag, { event, world }) {
        if (
          !dragMoved &&
          Math.hypot(world.x - drag.startPointer.x, world.y - drag.startPointer.y) *
            transform().scale >
            3
        ) {
          dragMoved = true;
        }
        const landing = dragMoved ? landingFor(drag, world, event.metaKey) : null;
        state.landing = landing;
        extHost.setTargetHighlight(landing?.parent ?? null);
        const isPlacing = landing?.line != null;
        const { dx, dy } = snapDragOffset(
          drag,
          world.x - drag.startPointer.x,
          world.y - drag.startPointer.y,
          event.metaKey || isPlacing,
        );
        if (dragMoved && drag.lifted.size > 0) {
          lift = { ids: drag.lifted, dx, dy };
          showShapes();
        }
        doc.transact(() => {
          for (const moved of drag.shapes) {
            if (drag.lifted.has(moved.id)) continue;
            const shape = shapesById().get(moved.id);
            if (!shape || !canMoveShape(shape)) continue;
            translateShape(moved.original, dx, dy);
          }
        });
        offsetStrokeTransformInteraction(dx, dy);
        scheduleInkRender();
      },
      commit(drag) {
        const preview = takeStrokePreview();
        const { landing } = state;
        const lifted = dropLift(drag);
        doc.transact(() => {
          for (const { id, original } of drag.shapes) {
            if (lifted?.ids.has(id)) translateShape(original, lifted.dx, lifted.dy);
          }
          for (const stroke of preview ? drag.strokes : []) {
            translateStroke(stroke.id, stroke.points, preview?.dx ?? 0, preview?.dy ?? 0);
          }
          if (landing) land(drag, landing);
        });
      },
      revert(drag) {
        cancelStrokeTransformInteraction();
        dropLift(drag);
      },
      end() {
        strokePreview = null;
        state.landing = null;
        extHost.setTargetHighlight(null);
        // They travel from where they were let go to their place.
        for (const shape of dropped) {
          if (!reducedMotion.matches && autoLayout.has(shape.id)) {
            autoLayout.showAt(shape.id, shapeBounds(shape));
          }
        }
        dropped = [];
        showShapes();
        animateLayout();
      },
    },

    resize: {
      move(drag, { event, world }) {
        const fontSized = drag.target.store === "shape" && drag.target.mode === "font";
        const stretch = event.metaKey && !fontSized;
        const resize = {
          initial: drag.initial,
          handle: drag.handle,
          pointer: world,
          minSize: drag.minSize,
          aspect: stretch ? undefined : drag.aspect,
        };
        // Guides are axis-aligned, and font-sized text only approximates its box.
        const cannotSnap =
          normalizeRotation(drag.initial.rotation) !== 0 ||
          fontSized ||
          autoLayout.isPlaced(drag.elementId);
        const box = resizeRotatedShape({
          ...resize,
          pointer: snapResize(resize, drag.snapTargets, event.metaKey || cannotSnap),
        });

        if (drag.target.store === "stroke") {
          const stroke = strokesById().get(drag.elementId);
          if (!stroke || !canMoveStroke(stroke)) return;
          const scaleX = box.width / drag.initial.width;
          const scaleY = box.height / drag.initial.height;
          updateStrokeTransformInteraction([
            strokeFromTransformedPoints(
              stroke,
              drag.target.initialPoints.map((point) => ({
                ...point,
                x: box.x + (point.x - drag.initial.x) * scaleX,
                y: box.y + (point.y - drag.initial.y) * scaleY,
              })),
            ),
          ]);
          return;
        }

        const shape = shapesById().get(drag.elementId);
        if (!shape || !canMoveShape(shape)) return;
        if (drag.target.mode === "font") {
          const ratio = drag.initial.width > 0 ? box.width / drag.initial.width : 1;
          const nextScale = clampFontScale(drag.target.initialScale * ratio);
          updateShapeData(
            drag.elementId,
            { fontScale: Math.round(nextScale * 1000) / 1000 },
            { transform: true },
          );
          return;
        }
        const frame = {
          x: Math.round(box.x),
          y: Math.round(box.y),
          width: Math.round(box.width),
          height: Math.round(box.height),
        };
        const snapped = event.metaKey ? [] : nearSizes(drag, frame);
        for (const { axis, size } of snapped) {
          const [start, length] = (
            [
              ["x", "width"],
              ["y", "height"],
            ] as const
          )[axis];
          if (drag.handle[start] === -1) frame[start] += frame[length] - size;
          frame[length] = size;
        }
        const sizing = drag.sizing.map((before, axis) => {
          const isResized = (axis === 0 ? drag.handle.x : drag.handle.y) !== 0;
          if (!isResized && drag.aspect === undefined) return before;
          return snapped.find((snap) => snap.axis === axis)?.sizing ?? "fixed";
        });
        doc.transact(() => {
          updateShapeFrame(drag.elementId, frame);
          if (!sameItems(sizing, sizingOf(shape.data))) {
            doc.patchShape(drag.elementId, "data", { layoutSize: sizing });
          }
        });
      },
      commit: commitElementTransform,
      revert: revertElementTransform,
      end: clearStrokePreview,
    },

    rotate: {
      move(drag, { event, world }) {
        const raw = rotationFromPointer(drag.center, world);

        if (drag.target.store === "stroke") {
          const rotation = event.shiftKey ? snapRotation(raw) : raw;
          const stroke = strokesById().get(drag.elementId);
          if (!stroke || !canMoveStroke(stroke)) return;
          const { startRotation, initialRotation, initialPoints } = drag.target;
          const delta = ((rotation - startRotation + 540) % 360) - 180;
          updateStrokeTransformInteraction([
            strokeFromTransformedPoints(
              stroke,
              initialPoints.map((point) => {
                const rotated = rotateVector(
                  { x: point.x - drag.center.x, y: point.y - drag.center.y },
                  delta,
                );
                return {
                  ...point,
                  x: drag.center.x + rotated.x,
                  y: drag.center.y + rotated.y,
                };
              }),
              normalizeRotation(initialRotation + delta),
            ),
          ]);
          return;
        }

        const shape = shapesById().get(drag.elementId);
        if (!shape || !canMoveShape(shape)) return;
        const delta = ((raw - drag.target.startRotation + 540) % 360) - 180;
        const rotation = normalizeRotation(drag.initial.rotation + delta);
        updateShapeFrame(drag.elementId, {
          rotation:
            Math.round((event.shiftKey ? snapRotation(rotation) : rotation) * 10) / 10,
        });
      },
      commit: commitElementTransform,
      revert: revertElementTransform,
      end: clearStrokePreview,
    },

    "selection-scale": {
      move(drag, { event, world: pointer }) {
        const { width, height } = drag.startBounds;
        const world = snapResize(
          {
            initial: { ...drag.startBounds, rotation: 0 },
            handle: drag.handle,
            pointer,
            minSize: {
              width: width * drag.minimumScale,
              height: height * drag.minimumScale,
            },
            aspect: width / height,
          },
          drag.snapTargets,
          event.metaKey || width <= 0 || height <= 0,
        );
        const ratioX =
          drag.handle.x === 0
            ? null
            : (drag.handle.x === 1 ? world.x - drag.anchor.x : drag.anchor.x - world.x) /
              Math.max(1, drag.startBounds.width);
        const ratioY =
          drag.handle.y === 0
            ? null
            : (drag.handle.y === 1 ? world.y - drag.anchor.y : drag.anchor.y - world.y) /
              Math.max(1, drag.startBounds.height);
        const scale = Math.max(
          drag.minimumScale,
          ratioX ?? Number.NEGATIVE_INFINITY,
          ratioY ?? Number.NEGATIVE_INFINITY,
        );
        const held = heldIds();
        doc.transact(() => {
          for (const shape of drag.shapes) {
            // Their container puts them in place.
            if (autoLayout.isPlaced(shape.id) && held.has(autoLayout.parentOf(shape.id) ?? ""))
              continue;
            const reshape = extensionManager.get(shape.original.type).behavior.reshape;
            if (reshape) {
              updateShapeData(
                shape.id,
                reshape(shape.original, (point) => ({
                  x: drag.anchor.x + (point.x - drag.anchor.x) * scale,
                  y: drag.anchor.y + (point.y - drag.anchor.y) * scale,
                })),
                { transform: true },
              );
              continue;
            }
            const nextFrame = {
              x: drag.anchor.x + (shape.frame.x - drag.anchor.x) * scale,
              y: drag.anchor.y + (shape.frame.y - drag.anchor.y) * scale,
            };
            if (shape.resizeMode === "font") {
              updateShapeFrame(shape.id, nextFrame);
              updateShapeData(
                shape.id,
                {
                  fontScale:
                    Math.round(clampFontScale(shape.fontScale * scale) * 1000) / 1000,
                },
                { transform: true },
              );
              continue;
            }
            updateShapeFrame(shape.id, {
              ...nextFrame,
              width: Math.round(shape.frame.width * scale),
              height: Math.round(shape.frame.height * scale),
            });
          }
          for (const stroke of drag.strokes) {
            updateStrokePoints(
              stroke.id,
              stroke.points.map((point) => ({
                ...point,
                x: drag.anchor.x + (point.x - drag.anchor.x) * scale,
                y: drag.anchor.y + (point.y - drag.anchor.y) * scale,
              })),
            );
          }
        });
      },
      revert() {},
    },
  };

  function dragBehavior<S extends DragState>(drag: S): DragBehavior<S> {
    return DRAG_BEHAVIORS[drag.type] as DragBehavior<S>;
  }

  function takeStrokePreview() {
    const preview = strokePreview;
    strokePreview = null;
    return preview?.changed ? preview : null;
  }

  function clearStrokePreview() {
    strokePreview = null;
  }

  function commitElementTransform(
    drag: Extract<DragState, { type: "resize" | "rotate" }>,
  ) {
    const stroke = takeStrokePreview()?.strokes[0];
    if (!stroke || drag.target.store !== "stroke") return;
    doc.transact(() => {
      updateStrokePoints(
        drag.elementId,
        stroke.points,
        drag.type === "rotate" ? stroke.rotation : undefined,
      );
    });
  }

  function revertElementTransform(
    drag: Extract<DragState, { type: "resize" | "rotate" }>,
  ) {
    if (drag.target.store === "stroke") {
      cancelStrokeTransformInteraction();
      return;
    }
  }

  function endDrag(drag: DragState) {
    doc.store.endGesture(false);
    dragBehavior(drag).end?.(drag);
    dragState = null;
    if (activeSnapGuides.length > 0) {
      activeSnapGuides = [];
      scheduleInkRender();
    }
  }

  function handlePointerUp(event: PointerEvent) {
    if (endToolPointerGesture(event)) event.preventDefault();
    if (dragState && dragState.pointerId === event.pointerId) {
      const drag = dragState;
      dragBehavior(drag).commit?.(drag);
      doc.store.endGesture(true);
      endDrag(drag);
    }
    releasePress(event);
  }

  function cancelTransformDrag() {
    const drag = dragState;
    const revert = drag && dragBehavior(drag).revert;
    if (!drag || !revert) return false;
    revert(drag);
    endDrag(drag);
    return true;
  }

  function handlePointerCancel(event: PointerEvent) {
    if (
      activeToolPointerGesture?.pointerId === event.pointerId &&
      cancelToolPointerGesture("pointercancel")
    ) {
      return;
    }
    if (!dragState || dragState.pointerId !== event.pointerId) return;
    if (cancelTransformDrag()) return;
    endDrag(dragState);
  }

  function handlePointerLeave() {
    state.editMode?.mode.onHover?.(null, state.editMode.session);
    state.hoverCursor = null;
    state.spacingZone = null;
    setHoverRegion(null);
    localPointer = null;
    state.localPointerScreen = null;
    state.hoveredLockedElement = null;
    updatePresence();
  }

  function handleDragOver(event: DragEvent) {
    refreshViewportRect();
    routeExtensionInput(
      "drop",
      event,
      event.dataTransfer,
      insertionPointFromEvent(event),
      "preview",
    );
  }

  function handleDrop(event: DragEvent) {
    refreshViewportRect();
    routeExtensionInput(
      "drop",
      event,
      event.dataTransfer,
      insertionPointFromEvent(event),
    );
  }

  function selectContextMenuTarget(event: MouseEvent) {
    const target = event.target;
    if (target instanceof Element) {
      const shapeElement = target.closest<HTMLElement>(".canvas-shape[data-shape-id]");
      const shapeId = shapeElement?.dataset.shapeId;
      if (shapeId) {
        if (isElementLocked(shapeId)) clearSelection();
        else if (!state.selectedIds.has(shapeId)) selectOnly(shapeId);
        return;
      }
    }

    const worldPoint = screenToWorld(screenPoint(event));
    const strokeId = hitTestCanvasStroke(state.strokes, worldPoint, transform().scale);
    if (strokeId) {
      if (isElementLocked(strokeId)) clearSelection();
      else if (!state.selectedIds.has(strokeId)) selectOnly(strokeId);
      return;
    }

    const shape = hitTestShape(worldPoint)?.shape ?? null;
    if (shape) {
      if (shape.locked) clearSelection();
      else if (!state.selectedIds.has(shape.id)) selectOnly(shape.id);
      return;
    }

    clearSelection();
  }

  function handleContextMenu(event: MouseEvent) {
    event.preventDefault();
    if (!dom.viewport) return;
    refreshViewportRect();

    if (state.activeTool === "draw") return;

    if (!cancelTransformDrag()) dragState = null;
    state.isPanning = false;
    selectContextMenuTarget(event);
    const rect = dom.viewport.getBoundingClientRect();
    const pos = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    contextMenuInsertWorld.current = screenToWorld(pos);
    state.contextMenuPos = pos;
  }

  function openMenu(at: CanvasClientPoint, entries: readonly CanvasMenuEntry[]) {
    const rect = dom.viewport?.getBoundingClientRect();
    if (!rect) throw new Error("A menu needs the mounted viewport");
    state.menu = {
      pos: { x: at.clientX - rect.left, y: at.clientY - rect.top },
      entries,
    };
    invalidate();
  }

  function contextMenuEntries() {
    if (state.selectedIds.size !== 1) return [];
    const [id] = state.selectedIds;
    const shape = shapesById().get(id);
    if (!shape) return [];
    return extensionManager.get(shape.type).contextMenu?.(shape, extHost) ?? [];
  }

  function pickAndUploadFiles(insertAt: CanvasPoint) {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;

    input.onchange = () => {
      const files = input.files;
      if (!files?.length) return;

      const split = extensionRuntime.input.splitFiles(files);
      void extensionRuntime.input.addDroppedFiles(split.media, split.files, insertAt);
    };

    input.click();
  }

  function uploadFromToolbar() {
    pickAndUploadFiles(insertionPointFromEvent());
  }

  function refreshUndoState() {
    state.canUndo = host.canEdit && doc.store.canUndo();
    state.canRedo = host.canEdit && doc.store.canRedo();
  }

  function undo() {
    if (!host.canEdit || !doc.store.canUndo()) return;
    leaveTextFor(doc.store.nextBody("undo"));
    doc.store.undo();
  }

  function redo() {
    if (!host.canEdit || !doc.store.canRedo()) return;
    leaveTextFor(doc.store.nextBody("redo"));
    doc.store.redo();
  }

  /** Text stays open only while the history moves through that same text. */
  function leaveTextFor(id: string | null) {
    if (state.activeEditSession && state.activeEditSession.shapeId !== id)
      stopActiveEdit();
  }

  function handleKeydown(event: KeyboardEvent) {
    const origin = event.composedPath()[0];
    const target = origin instanceof HTMLElement ? origin : null;
    if (
      target?.closest("textarea, input, select, document-view") ||
      target?.isContentEditable
    ) {
      return;
    }
    if (handlePresentingKey(event)) return;
    const editing = state.editMode;
    if (editing && !editing.mode.withProperties && event.key === "Escape") {
      exitEditMode();
      event.preventDefault();
      return;
    }
    if (editing?.mode.onKey?.(event, editing.session)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key === "Escape" && state.propertyEdit) {
      if (state.editMenu) {
        state.editMenu = null;
        invalidate();
      } else if (state.editInput) {
        cancelEditInput();
      } else if (!cancelToolPointerGesture("escape")) {
        exitElementEdit();
      }
      event.preventDefault();
      return;
    }
    if (event.key !== "Escape") return;
    if (cancelToolPointerGesture("escape") || cancelTransformDrag()) {
      event.preventDefault();
      return;
    }
    if (state.contextMenuPos) {
      state.contextMenuPos = null;
      contextMenuInsertWorld.current = null;
      invalidate();
      event.preventDefault();
      return;
    }
    if (state.menu) {
      state.menu = null;
      invalidate();
      event.preventDefault();
      return;
    }
    if (state.selectedIds.size > 0) {
      clearSelection();
      event.preventDefault();
    }
  }

  const extensionPreparationKey = () =>
    state.shapes
      .map((shape) => {
        const extension = extensionManager.get(shape.type);
        const key = extension.events?.prepare?.key(shape, extHost);
        return key ? `${shape.id}\u001e${key}` : null;
      })
      .filter((key): key is string => Boolean(key))
      .sort()
      .join("\u001f");

  function runReactions(): void {
    watch("cursorColor", host.cursorColor, () => updatePresence());

    watch("camera", state.camera, () => {
      state.editMode?.mode.onView?.(state.editMode.session);
      if (!state.isCameraMoving) state.isCameraMoving = true;
      if (cameraMoveTimer) clearTimeout(cameraMoveTimer);
      cameraMoveTimer = setTimeout(() => {
        state.isCameraMoving = false;
        loadViewport();
        refresh();
      }, 150);
    });

    watch("selection", state.selectedIds, (ids) => {
      const sections = [...ids].flatMap((id) => {
        const shape = shapesById().get(id);
        return shape && isContainerShape(shape) ? [shapeAabb(shape)] : [];
      });
      void Promise.all(
        sections.map((rect) =>
          doc.sync.ensureRegion([
            rect.x,
            rect.y,
            rect.x + rect.width,
            rect.y + rect.height,
          ]),
        ),
      )
        .then(() =>
          doc.sync.complete(
            [...selectionWithContents()].filter((id) => doc.sync.isPartial(id)),
          ),
        )
        .catch((error: unknown) =>
          host.error(error instanceof Error ? error.message : String(error)),
        );
      const edit = state.textEdit;
      if (edit && (ids.size !== 1 || !ids.has(edit.shapeId))) finishTextEdit(true);
      const mode = state.editMode;
      if (mode && (ids.size !== 1 || !ids.has(mode.shapeId))) exitEditMode();
      updatePresence();
    });

    watch("selection:layers", state.selectedIds, (ids) => {
      showLayersOf(ids);
    });

    watch("selection:edit", state.selectedIds, (ids) => {
      const editing = state.activeEditSession;
      if (editing && (ids.size !== 1 || !ids.has(editing.shapeId))) stopActiveEdit();
    });

    watch("selection:property", state.selectedIds, (ids) => {
      const editing = editingElementId();
      if (editing && (ids.size !== 1 || !ids.has(editing))) {
        exitElementEdit();
      }
    });

    watch("activeTool", state.activeTool, (tool) => {
      if (tool !== "select") {
        stopActiveEdit();
        exitEditMode();
        exitElementEdit();
      }
    });

    watch("shapes:edit", state.shapes, () => {
      const editing = state.activeEditSession;
      if (editing && !shapesById().has(editing.shapeId)) stopActiveEdit();
      if (state.textEdit && !shapesById().has(state.textEdit.shapeId)) {
        finishTextEdit(false);
      }
      const active = state.editMode;
      if (active && !shapesById().has(active.shapeId)) exitEditMode();
      else active?.mode.onView?.(active.session);
      const propertyEdit = state.propertyEdit;
      if (propertyEdit?.kind === "shape" && !shapesById().has(propertyEdit.shapeId)) {
        exitElementEdit();
      }
    });

    watch("strokes:edit", state.strokes, () => {
      const propertyEdit = state.propertyEdit;
      if (propertyEdit?.kind === "stroke" && !strokesById().has(propertyEdit.strokeId)) {
        exitElementEdit();
      }
    });

    watch("layout:fonts", loadedFontCount(), () => {
      arrangeShapes(new Set());
      showShapes();
    });

    watch("layout:sizes", state.intrinsicShapeSizes, () => {
      arrangeShapes(new Set());
      showShapes();
    });

    watch("gridType", host.gridType, (value) => applyGridType(value), {
      immediate: true,
    });

    watch(
      "extensionPreparation",
      extensionPreparationKey(),
      () => {
        for (const shape of state.shapes) {
          extensionManager.get(shape.type).events?.prepare?.run(shape, extHost);
        }
      },
      { immediate: true },
    );
  }

  function runPostRenderReactions(): void {
    watchPost("transform", transform(), () => dom.canvasToolbar?.reposition());
    focusPulledAccessibleElement();

    watchPost(
      "viewport",
      `${state.camera.centerX}:${state.camera.centerY}:${state.camera.zoom}:${state.screen.width}:${state.screen.height}`,
      () => updatePresence(),
    );

    scheduleInkRender();
  }

  const windowHandlers = (
    [
      ["keydown", handleKeydown],
      ["pointermove", handlePointerMove],
      ["pointerup", handlePointerUp],
      ["pointercancel", handlePointerCancel],
      ["copy", handleCopy],
      ["cut", handleCut],
      ["paste", handlePaste],
    ] as const
  ).map(([type, handler]) => {
    const draws = (event: Event) => {
      (handler as (event: never) => void)(event as never);
      if (type === "pointermove" && !state.editMode) refresh();
      else invalidate();
    };
    return [type, draws] as const;
  });

  const registeredActions: string[] = [];
  const mappedShortcuts = new Map<string, string[]>();

  function registerAction(
    id: string,
    title: string,
    description: string,
    run: () => void,
    shortcuts: string[] = [],
  ) {
    actionsApi.register(id, {
      title,
      description,
      group: "canvas",
      run: async () => run(),
    });
    registeredActions.push(id);
    const keys = shortcuts.filter(Boolean).map((shortcut) => shortcut.toLowerCase());
    for (const shortcut of keys) actionsApi.mapShortcut(shortcut, id);
    if (keys.length > 0) mappedShortcuts.set(id, keys);
  }

  function activateTool(tool: CanvasToolId) {
    if (!host.canEdit && tool !== "select") return;
    state.activeTool = tool;
  }

  function registerCanvasActions() {
    registerAction("canvas:undo", t("Undo"), t("Undo the last change"), undo, ["mod-z"]);
    registerAction("canvas:redo", t("Redo"), t("Redo the last undone change"), redo, [
      "mod-shift-z",
      "mod-y",
    ]);
    registerAction(
      "canvas:select-all",
      t("Select all"),
      t("Select every element in the section under the pointer, or on the canvas"),
      selectAll,
      ["mod-a"],
    );
    registerAction(
      "canvas:delete",
      t("Delete selection"),
      t("Delete the selected elements"),
      deleteSelection,
      ["delete", "backspace"],
    );
    registerAction(
      "canvas:lock",
      t("Lock selection"),
      t("Lock the selected elements"),
      lockSelectedElements,
    );
    registerAction(
      "canvas:tidy",
      t("Tidy up"),
      t("Arrange the selected elements so they do not overlap"),
      tidySelection,
      ["shift-t"],
    );
    // By character and by key, so that it works where typing a bracket needs a modifier.
    const orders = [
      ["front", t("Bring to front"), "]", "bracketright", ""],
      ["back", t("Send to back"), "[", "bracketleft", ""],
      ["forward", t("Bring forward"), "]", "bracketright", "mod-"],
      ["backward", t("Send backward"), "[", "bracketleft", "mod-"],
    ] as const;
    for (const [to, title, character, key, modifier] of orders) {
      registerAction(
        `canvas:${to}`,
        title,
        t("Change what the selected elements cover"),
        () => reorderSelection(to),
        [`${modifier}${character}`, `${modifier}${key}`, `${modifier}alt-${character}`],
      );
    }
    registerAction("canvas:fit", t("Fit view"), t("Frame all content"), () => fitView(), [
      "f",
    ]);
    registerAction(
      "canvas:present",
      t("Present"),
      t("Show the frames full screen, one after another"),
      startPresenting,
      ["mod-enter"],
    );

    const tools = [
      { id: "select" as CanvasToolId, shortcut: "Q" },
      ...extensionManager.toolShortcuts(),
    ];
    for (const tool of tools) {
      registerAction(
        `canvas:tool:${tool.id}`,
        `${t("Tool")}: ${tool.id}`,
        `Activate the ${tool.id} tool`,
        () => {
          activateTool(tool.id);
          invalidate();
        },
        [tool.shortcut],
      );
    }
  }

  function disposeCanvasActions() {
    for (const [id, shortcuts] of mappedShortcuts) {
      for (const shortcut of shortcuts) actionsApi.unmapShortcut(shortcut, id);
    }
    mappedShortcuts.clear();
    for (const id of registeredActions) actionsApi.unregister(id);
    registeredActions.length = 0;
  }

  function mount(): void {
    void platform.documents.loadDocumentView();
    refreshCssVars();

    unsubscribeStore = doc.store.listen((ids, origin) => {
      // Strokes come first, since those in a section move along when it is arranged.
      syncStrokesFromStore();
      syncShapesFromStore(
        ids,
        origin === "derived"
          ? "derived"
          : origin === "remote" || origin === "internal"
            ? "settled"
            : "edit",
      );
      invalidate();
      if (origin !== "remote") scheduleSave();
      refreshUndoState();
      fitInitialViewIfNeeded(origin === "remote");
    });

    syncShapesFromStore(new Set(doc.store.objects.keys()), "settled");
    syncStrokesFromStore();
    resize();
    loadViewport();

    viewportControls = createViewportControls({
      target: dom.viewport ?? window,
      wheelTarget: host.canvasRoot ?? dom.viewport ?? window,
      getCamera: () => state.camera,
      setCamera: (nextCamera) => {
        state.camera = nextCamera;
        refresh();
      },
      getScreen: () => state.screen,
      getFit: () => FIT_REFERENCE,
      onTouchGestureStart: () => {
        cancelToolPointerGesture("touch-gesture");
        if (!cancelTransformDrag()) dragState = null;
        state.isPanning = false;
        scheduleInkRender();
      },
      onTwoFingerTap: undo,
      onWheel: (event) => {
        if (!host.canEdit) return false;
        refreshViewportRect();
        const hit = hitTestShape(screenToWorld(screenPoint(event)));
        if (!hit || hit.shape.locked) return false;
        const wheel = extensionManager.get(hit.shape.type).events?.wheel;
        if (!wheel) return false;
        const handled = wheel(hit.shape, extHost, event);
        if (handled) requestSceneFrame();
        return handled;
      },
      minZoom: 0.15,
      maxZoom: 10,
    });

    resizeObserver = new ResizeObserver(() => {
      resize();
      invalidate();
    });
    if (dom.viewport) resizeObserver.observe(dom.viewport);

    updateThemeMode();
    themeObserver = new MutationObserver(updateThemeMode);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    colorSchemeMedia = window.matchMedia("(prefers-color-scheme: dark)");
    colorSchemeMedia.addEventListener("change", updateThemeMode);

    unsubscribePlugins = host.plugins.subscribe(invalidate);

    updatePresence();
    registerCanvasActions();
    host.collaborationChanged(doc.extensionState());
    isReady = true;
    fitInitialViewIfNeeded(true);
    for (const [type, handler] of windowHandlers) {
      window.addEventListener(type, handler);
    }
  }

  function destroy(): void {
    commentRequestToken += 1;
    cancelToolPointerGesture("unmount");
    viewportControls?.dispose();
    resizeObserver?.disconnect();
    unsubscribePlugins?.();
    imageProcessing.clear();
    themeObserver?.disconnect();
    colorSchemeMedia?.removeEventListener("change", updateThemeMode);
    host.presenceChanged([]);
    host.collaborationChanged(null);
    disposeCanvasActions();
    unsubscribeStore?.();
    doc.destroy();
    for (const [type, handler] of windowHandlers) {
      window.removeEventListener(type, handler);
    }
    if (saveTimer) clearTimeout(saveTimer);
    if (saveStateTimer) clearTimeout(saveStateTimer);
    if (cameraMoveTimer) clearTimeout(cameraMoveTimer);
    if (paintRafId !== null) cancelAnimationFrame(paintRafId);
    if (presenceRafId !== null) cancelAnimationFrame(presenceRafId);
    if (layoutRafId !== null) cancelAnimationFrame(layoutRafId);
    if (gpu) destroyCanvasGpu(gpu);
    gpu = null;
  }

  const view = {
    get state(): Readonly<typeof state> {
      return state;
    },
    activeToolProperties,
    toolPropertyValue: (id: string) => toolPropertyValue(state.activeTool, id),

    get cursorColor() {
      return host.cursorColor;
    },
    get cursorCompanion() {
      return host.cursorCompanion;
    },
    tools: CANVAS_TOOLS,
    penColors: PEN_COLORS,

    transform,
    domShapes,
    uploadPlaceholders: () => uploadPlaceholders.get(),
    hasToolProperties,
    activeToolColorPalettes,
    selectedShape,
    shapeById: (id: string) => shapesById().get(id) ?? null,
    selectedInspectors,
    elementEditShape: editingShape,
    elementEditHandles,
    elementEditFrame,
    elementEditAnchor,
    elementEditChips,
    styleChips,
    setStyle,
    beginEditHandleDrag,
    openEditInput,
    openEditChip,
    applyEditOption,
    chooseEditOption,
    setEditChipNumber,
    setEditGradient,
    setEditShadow,
    closeEditMenu,
    setEditInputValue,
    commitEditInput,
    cancelEditInput,
    exitElementEdit,
    enterElementEdit,
    selectedTransformElement,
    selectedResizeOnlyElement,
    selectedScalableSelection,
    hoveredLockedElementPosition,
    remoteCanvasPointerPresences,
    viewportCursor,
    hostContext: () => hostContext,

    articleStyle,
    findableShapes,
    accessibilityTree,
    mirroredContent,
    accessibleTabStop,
    elementTagForShape,
    elementData,
    elementChromePosition,
    boxHandlePositions,
    selectionHandlePositions,
    selectionToolbarPosition,
    canEdit: () => host.canEdit,
    canCommentOnCanvas: () => host.canComment && host.documentId != null,
    requestSelectionComment,
    requestCommentAtContextMenu,
    clearSelection,
    layoutPanel: layoutPanelView,
    layoutPanelAnchor,
    layout: layoutPanel.commands,
    layerPanel,
    selectLayer,
    setLayerOpen,
    moveLayer,
    renameLayer,
    setLayerLocked,
    highlightElement: (id: string | null) => extHost.setTargetHighlight(id),
    elementsBounds,
    worldToScreen,
    viewportElement: () => dom.viewport,

    setActiveTool: activateTool,
    setToolProperty,
    setActiveElementColor,
    setActivePenColor,
    updateShapeData: (id: string, patch: Record<string, unknown>) =>
      doc.transact(() => hostContext.updateData(id, patch)),
    resizeShape,
    startPresenting,
    contextMenuEntries,
    closeMenu: () => {
      state.menu = null;
    },
    finishTextEdit,
    beginEditMode,
    endEditMode: (mode: CanvasEditMode) => {
      if (state.editMode?.mode === mode) exitEditMode();
    },
    updateTextEdit: (value: string, selectionStart: number, selectionEnd: number) => {
      const edit = state.textEdit;
      if (!edit) return;
      state.textEdit = { ...edit, value, selectionStart, selectionEnd };
      requestSceneFrame();
    },
    closeContextMenu: () => {
      state.contextMenuPos = null;
      contextMenuInsertWorld.current = null;
    },
    undo,
    redo,
    fitView: () => fitView(),
    canExportSections: () => selectedSections().length > 0,
    exportSelectedSections,
    lockSelectedElements,
    unlockHoveredElement,
    copySelectionToClipboard,
    cutSelectionToClipboard,
    pasteFromContextMenu,
    uploadFromToolbar,
    deleteSelection,
    stopActiveEdit,
    setActiveEditorRef,

    startElementDrag,
    startRotation,
    startResize,
    startSelectionScale,
    handleContextMenu,
    handleViewportPointerDown,
    handlePointerCancel,
    handlePointerLeave,
    handleViewportDoubleClick,
    handleDragOver,
    handleDrop,
    handleBrowserFindMatch,
    handleAccessibilityFocus,
    handleAccessibilityKey,
    handleViewportKey,
  };

  const unregister = registerCanvas(invalidate);

  return {
    view,
    mount,
    invalidate,
    flush() {
      runReactions();
    },
    afterRender() {
      runPostRenderReactions();
    },
    destroy() {
      unregister();
      destroy();
    },
  };
}
