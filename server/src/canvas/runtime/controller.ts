import type * as Y from "yjs";
import type { CanvasTransport } from "#canvas/document/canvasSync.ts";
import type { CanvasCollaborationFactory } from "#canvas/document/collaboration.ts";
import { dataRefs } from "#canvas/document/format/object.ts";
import type { BBox } from "#canvas/document/format/records.ts";
import { shapeFromSource } from "#canvas/document/serialization.ts";
import { cloneFreehandPoint, toCanvasStroke } from "#canvas/document/strokes.ts";
import type { DocumentPreviewSource } from "#canvas/extensions/documentLink.ts";
import { PEN_COLORS } from "#canvas/extensions/drawTool.ts";
import {
  activeShapeId,
  type CanvasShapeLibraryItem,
  setActiveShapeId,
} from "#canvas/extensions/geo.ts";
import { type CanvasUploader, paintedImageUrl } from "#canvas/extensions/media.ts";
import { makeCanvasCursor } from "#canvas/render/cursor.ts";
import type { FreehandPoint, FreehandStroke } from "#canvas/render/freehand.ts";
import { FREEHAND_STYLE, maxStrokeWidth } from "#canvas/render/freehand.ts";
import { drawWorldDots, drawWorldGrid } from "#canvas/render/grid.ts";
import { pendingImageLoads } from "#canvas/render/images.ts";
import { drawActiveStroke, drawStrokes, type InkOffset } from "#canvas/render/ink.ts";
import { drawDashedRect, drawRoundedRect, rectQuad } from "#canvas/render/primitives.ts";
import { drawCanvasSelections } from "#canvas/render/selectionLayer.ts";
import { drawSnapGuides } from "#canvas/render/snapGuides.ts";
import { drawTextLayout, lineLayout, middlePlacement } from "#canvas/render/text.ts";
import { readCanvasTheme, isDarkMode as resolveDarkMode } from "#canvas/render/theme.ts";
import { type CanvasTileView, compositeTiles } from "#canvas/render/tiles.ts";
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
} from "#canvas/render/webgl.ts";
import {
  buildAccessibilityTree,
  type CanvasAccessibleElement,
  type CanvasAccessibleNode,
  flattenAccessibilityTree,
  navigateAccessibilityTree,
} from "#canvas/runtime/accessibility.ts";
import { createCanvasDocument } from "#canvas/runtime/canvasDocument.ts";
import type { CanvasElementContext } from "#canvas/runtime/elementBase.ts";
import type {
  CanvasClientPoint,
  CanvasEditSession,
  CanvasElementExtension,
  CanvasElementProperty,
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
} from "#canvas/runtime/extensionApi.ts";
import {
  strokeBounds as boundsOfPoints,
  buildTransform,
  type CanvasPoint,
  clampFontScale,
  CORNER_HANDLES,
  type FitReference,
  hitTestCanvasStroke,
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
  snapDragOffset as snapDrag,
  snapRotation,
  tidyLayout,
  unionBounds,
  type ViewportCamera,
  screenToWorld as viewportScreenToWorld,
  worldToScreen as viewportWorldToScreen,
  type WorldRect,
  worldViewportBounds,
} from "#canvas/runtime/geometry.ts";
import { createImageProcessing } from "#canvas/runtime/imageProcessing.ts";
import {
  createViewportControls,
  panCameraByScreenDelta,
  pointerGesture,
  releasePointerCapture,
  screenPoint as screenPointIn,
  type ViewportControls,
} from "#canvas/runtime/input.ts";
import type {
  CanvasEditMode,
  CanvasEditModeSession,
  CanvasEditPointer,
  CanvasLocalPoint,
  CanvasOverlayItem,
  CanvasPlugins,
} from "#canvas/runtime/plugins.ts";
import {
  type CanvasExtensionManager,
  createCanvasExtensionManager,
} from "#canvas/runtime/registry.ts";
import type {
  CanvasElementHandle,
  ScalableSelection,
  SelectionContext,
} from "#canvas/runtime/selection.ts";
import * as selection from "#canvas/runtime/selection.ts";
import { createWatchers, indexById, registerCanvas } from "#canvas/runtime/state.ts";
import { iconMarkup } from "#components/Icon.tsx";
import type { CollaborationPresenceProfile } from "#composeables/useCollaboration.ts";
import type { CanvasPresenceState } from "#editor/collaboration.ts";
import { Actions } from "#utils/actions.ts";
import { getAvatarColor } from "#utils/avatarColor.ts";
import {
  CANVAS_CLIPBOARD_MIME,
  type CanvasClipboard,
  canvasClipboardToDocumentHtml,
  canvasClipboardToPlainText,
  createCanvasClipboard,
  documentClipboardToCanvasShapes,
  hasActiveTextSelection,
  isTextEditingEvent,
  readSystemClipboard,
  serializeCanvasClipboard,
} from "#utils/clipboard.ts";
import { downloadBlob } from "#utils/download.ts";
import { createTranslator, type TranslationKey } from "#utils/lang.ts";
import "#canvas/ui/PresenceCursorElement.ts";
import "#editor/elements/rich-text-editor.ts";
import "#editor/elements/toolbar.ts";
import "@atrium-ui/elements/popover";

/**
 * Everything the canvas needs from the page around it.
 *
 * The canvas is framework-free, so it cannot call `useSpace`, `useUserProfile`
 * or any other composable. Their resolved values arrive here instead, set as
 * properties on `<vektor-canvas>` by whatever shell is hosting it. That keeps
 * the dependency pointing one way — the shell knows about the canvas, never the
 * reverse — which is what lets the canvas outlive the app's framework.
 */
export interface CanvasToolDef {
  id: CanvasToolId;
  label: TranslationKey;
  shortcut: string;
  icon: string;
}

/** Element handles the template writes and the controller reads. */
export interface CanvasDomRefs {
  viewport: HTMLElement | null;
  scene: HTMLCanvasElement | null;
  overlay: HTMLCanvasElement | null;
  shapePopover: (HTMLElement & { hide: () => void }) | null;
  canvasToolbar:
    | (HTMLElement & { editor: unknown; dismiss: () => void; reposition: () => void })
    | null;
  activeEditorElement: HTMLElement | null;
}

// Per-shape questions only the extension can answer.

/** Inline CSS for a shape's article wrapper. */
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
  // Font-resized shapes size themselves from their content; writing a box would
  // fight the measurement.
  if (extension.behavior.transform.resize !== "font") {
    style.width = `${frame.width}px`;
    style.height = `${frame.height}px`;
  }
  if (extension.render.article?.background !== false) {
    style.background = shape.style.color;
  }
  return { ...style, ...extension.render.article?.style?.(shape) };
}

/** A container accepts other shapes dropped onto it — a section, for instance. */
function shapeIsContainer(
  shape: CanvasShape | undefined,
  extensions: CanvasExtensionManager,
): boolean {
  return Boolean(shape && extensions.get(shape.type).behavior.container);
}

export interface CanvasHost {
  readonly spaceId: string;
  readonly documentId: string | undefined;
  /** Where the canvas's objects come from; `localCanvasTransport` when no document backs it. */
  readonly transport: CanvasTransport;
  readonly presenceProfiles: CollaborationPresenceProfile<CanvasPresenceState>[];
  readonly extensions: readonly CanvasElementExtension[] | undefined;
  readonly tools: readonly CanvasToolExtension[] | undefined;
  /** Inspectors and image processors app extensions register at runtime. */
  readonly plugins: CanvasPlugins;

  /** Resolved from `useUserProfile`. */
  readonly currentUserId: string | undefined;
  /** The cursor-colour override, already resolved against the avatar colour. */
  readonly cursorColor: string;
  /** Resolved from the space role — whether this user may modify the canvas. */
  readonly canEdit: boolean;
  readonly cursorCompanion: string | null;
  /** The document's `gridtype` property. */
  readonly gridType: string | undefined;
  /** Documents and spaces the shell has already loaded, for link previews. */
  readonly documents: DocumentPreviewSource[];
  readonly spaces: ReadonlyArray<{ id: string; slug?: string | null }> | undefined;
  readonly uploadFile: CanvasUploader | undefined;
  /** Opens a collaboration session for a document embedded on the canvas. */
  readonly createCollaboration: CanvasCollaborationFactory | undefined;

  save(snapshot: unknown): Promise<unknown>;
  error(message: string): void;
  presenceChanged(states: CanvasPresenceState[]): void;
  /** The Y.Doc extensions share on this canvas, or null once it is gone. */
  collaborationChanged(ydoc: Y.Doc | null): void;
  requestRender(): void;
}

// Derived from the factory, not declared: a hand-written `CanvasView` is a
// second copy of the view object below that drifts from it silently.
export type CanvasController = ReturnType<typeof createCanvasController>;
export type CanvasView = CanvasController["view"];

export function createCanvasController(
  host: CanvasHost,
  dom: CanvasDomRefs,
  lang: string,
) {
  const t = createTranslator(lang);
  type DragState =
    | {
        type: "shape";
        pointerId: number;
        startPointer: { x: number; y: number };
        // Every shape and stroke that moves with this drag (the grabbed shape,
        // anything else in the selection, and the contents of any dragged
        // section), captured at their starting positions.
        shapes: { id: string; x: number; y: number; original: CanvasShape }[];
        strokes: { id: string; points: FreehandPoint[] }[];
      }
    | {
        type: "resize";
        pointerId: number;
        elementId: string;
        handle: ResizeHandle;
        minSize: { width: number; height: number };
        // Locked width/height ratio for media; undefined lets the axes move freely.
        aspect?: number;
        // The box the gesture started from; `rotation` is the frame's own.
        initial: CanvasFrame;
        target: ResizeTarget;
      }
    | {
        type: "selection-scale";
        pointerId: number;
        handle: ResizeHandle;
        /** The point the scale keeps fixed: the opposite corner, edge centre or middle. */
        anchor: { x: number; y: number };
        startBounds: Rect;
        minimumScale: number;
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

  /**
   * Where a resize or rotate writes its result.
   *
   * The pointer maths is the same whichever store the element came from — it is
   * a box and an angle either way — so the two gestures are one drag each, and
   * only the write is dispatched. Nesting the discriminant keeps the per-store
   * start data from leaking into the other branch as optional fields.
   */
  type ResizeTarget =
    // "font" scales the type size and lets the element re-measure; text has no
    // stored box to resize.
    | { store: "shape"; mode: "box" | "font"; initialScale: number }
    | { store: "stroke"; initialPoints: FreehandPoint[] };

  type RotateTarget =
    | { store: "shape" }
    | {
        store: "stroke";
        // Ink bakes rotation into its points, so the gesture tracks the angle it
        // started from and applies the delta.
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

  // Element tools come from the registry, so adding an element type surfaces
  // its tool without editing the host.
  // Select is the engine's default, not an extension: it is what "no tool
  // active" means. The rest arrive through the registry.
  const CANVAS_TOOLS: ToolDef[] = [
    { id: "select", label: "Select", shortcut: "Q", icon: iconMarkup("select-tool") },
    ...extensionManager.toolbarTools(),
  ];

  // Alignment guides shown while dragging shapes; empty when no edge/center of
  // the dragged group is snapped to another shape. Drawn on the ink overlay.
  let activeSnapGuides: SnapGuide[] = [];

  const colorPalettes = extensionManager.colorPalettes();

  // --- state -------------------------------------------------------------
  /**
   * Everything a render reads. Writing a field does nothing on its own —
   * exactly like writing a local — and the entry points that change it ask for
   * a frame when they are done.
   */
  const state = {
    shapes: [] as CanvasShape[],
    strokes: [] as CanvasStroke[],
    // One set for both stores: ids are prefixed and unique across them, and
    // nothing that reads the selection cares which store an id came from.
    selectedIds: new Set<string>(),
    // Locked elements are intentionally excluded from normal hit testing. Keep a
    // separate hover target so their small unlock control remains reachable.
    hoveredLockedElement: null as string | null,
    // Cursor the shape under the pointer asks for, while nothing is dragged.
    hoverCursor: null as string | null,
    // The shape region under the pointer, so chrome can paint a hover state.
    hoverRegion: null as { shapeId: string; region: string } | null,
    // The box a drag-to-create tool is sizing, in world units.
    draftRect: null as Rect | null,
    // A shape a gesture would attach to, such as a connector end's target.
    targetHighlight: null as string | null,
    // The frame shown full screen while presenting, by its place in `slides()`.
    presenting: null as { index: number } | null,
    // An extension's pointer handling for one shape, such as a healing brush.
    editMode: null as {
      shapeId: string;
      mode: CanvasEditMode;
      session: CanvasEditModeSession;
      cursor: string | null;
      overlay: readonly CanvasOverlayItem[];
    } | null,
    // A text field an element paints in its chrome, with the hidden input's selection.
    textEdit: null as
      | (CanvasTextEdit & { selectionStart: number; selectionEnd: number })
      | null,
    // Section chrome is painted on the canvas. This transient input only appears
    // while its title is actively being edited.
    // Live screen-space rectangle while drag-selecting; null when not marqueeing.
    marqueeRect: null as Rect | null,
    // True only while a pan drag is in progress, so the viewport shows the
    // grabbing hand during panning and a resting cursor otherwise.
    isPanning: false,
    activeTool: "select" as CanvasToolId,
    // Active swatch per color-capable element type, seeded from each
    // extension's palette. Recoloring a selected shape writes here too.
    activeColors: Object.fromEntries(
      colorPalettes.map((entry) => [entry.type, entry.palette[0]]),
    ) as Record<string, string>,
    penColor: PEN_COLORS[0] as string,
    // Tool property values, keyed by tool then property id. Seeded from each
    // tool's declared defaults so a tool can read a property before the reader
    // has touched one.
    toolProperties: extensionManager.toolPropertyDefaults(),
    // Backdrop grid style, driven by the document's "gridtype" property.
    gridType: "dots" as GridType,
    saveState: "idle" as "idle" | "saving" | "saved",
    isDarkMode: false,
    localPointerScreen: null as { x: number; y: number } | null,
    camera: { centerX: 0, centerY: 0, zoom: 1 } as ViewportCamera,
    screen: { width: 1, height: 1 } as ScreenSize,
    // Singleton extension-owned editor session. The host only mounts the
    // supplied tag/props and invokes its finish callback.
    activeEditSession: null as CanvasEditSession | null,
    // Screen-space position of the long-press context menu, null when hidden.
    contextMenuPos: null as { x: number; y: number } | null,
    // A text menu an element opened from its chrome, in viewport px.
    menu: null as {
      pos: { x: number; y: number };
      entries: readonly CanvasMenuEntry[];
    } | null,
    intrinsicShapeSizes: new Map<string, { width: number; height: number }>(),
    // Remote pointers arrive as discrete presence updates; a CSS transition on
    // the cursor smooths the jumps. While the local camera moves the transition
    // is suspended, so cursors stay locked to the canvas instead of lagging.
    isCameraMoving: false,
    canUndo: false,
    canRedo: false,
    // The tree item keyboard focus rests on: the one Tab reaches.
    accessibleFocusId: null as string | null,
  };

  /** Ask for a frame. Batched onto a microtask by the host. */
  const invalidate = () => host.requestRender();
  const watch = createWatchers();
  const watchPost = createWatchers();

  // "grid" draws ruled lines, "dots" a dot grid, "clean" leaves it empty.
  type GridType = "grid" | "clean" | "dots";

  let localPointer: { x: number; y: number } | null = null;

  const currentOrigin =
    typeof window === "undefined" ? "http://localhost" : window.location.origin;

  /** The document's bounds as the server last reported them; the client may not hold every object. */
  let documentBounds: BBox | null = null;

  const doc = createCanvasDocument({
    transport: host.transport,
    extensions: extensionManager,
    bounds: summaryBounds,
    pinned: () =>
      new Set([
        ...state.selectedIds,
        ...(state.activeEditSession ? [state.activeEditSession.shapeId] : []),
      ]),
    onBounds: (bounds) => {
      documentBounds = bounds;
      fitInitialViewIfNeeded(true);
    },
    onReload: () => {
      clearSelection();
      stopActiveEdit();
      // The restore dropped the old state doc with everything else.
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
  // True once a shape drag has actually moved the selection. Interactive
  // extensions use it to distinguish activation from repositioning.
  let dragMoved = false;
  type ActiveToolPointerGesture = {
    pointerId: number;
    captureTarget: HTMLElement | null;
    handlers: CanvasPointerGestureHandlers;
  };
  let activeToolPointerGesture: ActiveToolPointerGesture | null = null;
  let activeFreehandStroke: FreehandStroke | null = null;
  // World-space insertion point captured when the context menu was opened.
  // A ref, because `document/clipboard.ts` consumes and clears it too.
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

  /**
   * Ink mid-gesture: the stored strokes are untouched until the pointer is
   * released, and the scene paints this in their place meanwhile.
   *
   * `strokes` carries replacement geometry for a resize or rotate; a plain move
   * leaves it as the originals and offsets them by `dx`/`dy` at paint time, so
   * dragging a hundred strokes does not rebuild a hundred point arrays a frame.
   */
  let strokePreview: {
    strokes: CanvasStroke[];
    dx: number;
    dy: number;
    // False until the gesture actually moves something, so a click that lands on
    // a transform handle without dragging commits nothing.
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
    // Server-backed data the shell already has loaded; the canvas holds no query
    // composables of its own.
    documents: () => host.documents,
    spaces: () => host.spaces,
    uploadFile: (file, uploadOptions) =>
      host.uploadFile
        ? host.uploadFile(file, uploadOptions)
        : Promise.reject(new Error("No uploader configured for this canvas")),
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
      renderScene();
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
        // Connectors and frames are not things to point at; a frame's inside is open space.
        if (shape.id === except || behavior.reshape || behavior.container) continue;
        if (pointInRotatedShape(point, shapeBounds(shape))) return shape;
      }
      return null;
    },
    shape: (id) => shapesById().get(id),
    setTargetHighlight: (id) => {
      if (state.targetHighlight === id) return;
      state.targetHighlight = id;
      renderOverlay();
    },
    beginEditMode: (shapeId, mode) => beginEditMode(shapeId, mode),
  });

  /** One undoable resize, kept above the type's minimum; locked shapes are left alone. */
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
              getAvatarColor(presence.user.id),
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
        getAvatarColor(presence.user.id),
    }));

  let cameraMoveTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Resolves a selected id to the engine's uniform view of it.
   *
   * The two stores stay separate — a board holds tens of shapes and can hold
   * thousands of strokes, and the stroke list is deliberately the cheap one —
   * but selection, locking, permissions and transform handles do not care which
   * store an id came from, so they come through here instead of branching.
   */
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
    // Mid-gesture the box and handles follow the preview, not the stored points.
    const preview = strokePreview;
    const previewed = preview?.strokes.find((item) => item.id === id);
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
      // Ink scales as part of a group whatever it is, but only a stamped
      // primitive has a box worth grabbing on its own.
      transform: { move: true, resize: "box", rotate: stroke.kind === "shape" },
      handles: stroke.kind === "shape",
    };
  }

  /**
   * Built once with getters: the selectors below run every frame. It stays a
   * separate object because that is the seam `canvas-selection.vitest.ts`
   * drives the maths through.
   */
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
  const selectedGroupBounds = () => selection.selectedGroupBounds(selectionModel);
  const selectedScalableSelection = () =>
    selection.selectedScalableSelection(selectionModel);

  /** The single selected shape, when the selection is exactly one shape. */
  const selectedShape = () => {
    const element = selectedElement();
    return element?.kind === "shape" ? (shapesById().get(element.id) ?? null) : null;
  };

  /** A box's corner handles, in screen space. */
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

  /**
   * Screen positions of a single element's corner handles. Empty for elements
   * with no box handles (lines, whose points carry the geometry).
   */
  function boxHandlePositions(element: CanvasElementHandle) {
    if (element.kind === "stroke") {
      // A stamped ink primitive has a box; freehand ink is edited as points.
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

  /** The same four handles around a multi-element selection box. */
  function selectionHandlePositions(bounds: Rect) {
    return cornerHandlesFor(bounds, 0);
  }

  // Custom-element tag of a shape that stays live DOM (a PDF viewer).
  function elementTagForShape(shape: CanvasShape): string | null {
    const tag = extensionManager.get(shape.type).render.tag;
    if (!tag || typeof customElements === "undefined" || !customElements.get(tag)) {
      return null;
    }
    // While an extension edits inline, the host swaps in the editor supplied by
    // that extension's active edit session.
    if (state.activeEditSession?.shapeId === shape.id) {
      return null;
    }
    return tag;
  }

  // Inline style for a shape's <article> wrapper, driven by extension metadata
  // rather than type-name checks. Font-resize types (text) auto-size to their
  // content, so they set a font-size variable instead of a fixed box; types that
  // paint their own visual (image) opt out of the card background.
  function articleStyle(shape: CanvasShape): Record<string, string> {
    return shapeArticleStyle(shape, extensionManager);
  }

  // Sets the host-owned singleton slot for an extension-supplied editor.
  function beginEdit(session: CanvasEditSession) {
    if (state.activeEditSession?.shapeId === session.shapeId) return;
    stopActiveEdit();
    selectOnly(session.shapeId);
    state.activeEditSession = session;
  }

  const extHost = extensionRuntime.host;

  // Stable helpers/data handed to every element custom element via its
  // `canvasContext` property. Per-shape reactive values flow through `shape`/`data`.
  const hostContext: CanvasElementContext = {
    t,
    spaceId: host.spaceId,
    wasDragged: () => dragMoved,
    updateData: (id, patch) => {
      const shape = shapesById().get(id);
      if (!shape || shape.locked) return;
      // Text travels in the body the editor is bound to; the rest is properties.
      const { text: _text, ...properties } = patch;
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
    body: (id) => doc.store.editBody(id),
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
        renderScene();
        // Only a client lays out text: a summary computed without it gets corrected.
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

  // Live DOM: shapes WebGL cannot draw, plus the one being edited in place.
  const domShapes = () =>
    state.shapes.filter(
      (shape) => extensionManager.rendersInDom(shape) || isEditing(shape),
    );

  // Shapes WebGL draws: everything not mounted as live DOM.
  const canvasShapes = () =>
    state.shapes.filter(
      (shape) =>
        !extensionManager.rendersInDom(shape) &&
        (!isEditing(shape) || extensionManager.get(shape.type).render.editorOverlay),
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

  const selectedStrokeColor = () => {
    let color: string | null = null;
    for (const id of state.selectedIds) {
      const stroke = strokesById().get(id);
      if (!stroke) continue;
      if (color === null) color = stroke.style.color;
      else if (stroke.style.color !== color) return null;
    }
    return color;
  };

  const shapeIndex = indexById<CanvasShape>();
  const strokeIndex = indexById<CanvasStroke>();
  const shapesById = () => shapeIndex(state.shapes);
  const strokesById = () => strokeIndex(state.strokes);
  const hasLockedStrokes = () => state.strokes.some((stroke) => stroke.locked);

  function canMoveUserScopedElement(authorId: string | undefined): boolean {
    // `authorId` is an internal creation-time capability, not a user-facing
    // canvas setting. Future cosmetic/sticker creators set it to the active
    // user's id; every movement path below then honors that ownership.
    return !authorId || authorId === host.currentUserId;
  }

  function canMoveShape(shape: CanvasShape): boolean {
    return !shape.locked && canMoveUserScopedElement(shape.authorId);
  }

  function canMoveStroke(stroke: CanvasStroke): boolean {
    return !stroke.locked && canMoveUserScopedElement(stroke.authorId);
  }

  // Screen position of the unlock control: the element's top-right corner. A
  // shape's box can be rotated and the control rides the rotated corner; ink
  // bakes its rotation into its points, so its box is already axis-aligned.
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

  /** Replaces the selection with one element. */
  function selectOnly(id: string) {
    if (isElementLocked(id)) return;
    setSelection(new Set([id]));
  }

  /** Adds or removes one element, leaving the rest of the selection alone. */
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

  // Selection outlines are painted, so every change to the set needs a frame.
  function setSelection(ids: Set<string>) {
    state.selectedIds = ids;
    renderInk();
  }

  function deselect(id: string) {
    if (!state.selectedIds.has(id)) return;
    const next = new Set(state.selectedIds);
    next.delete(id);
    setSelection(next);
  }

  /** Drops ids that no longer resolve, or that have since been locked. */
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
    return (
      measurement?.measure?.(shape) ??
      state.intrinsicShapeSizes.get(shape.id) ??
      measurement?.fallback?.(shape) ??
      extensionManager.get(shape.type).defaults.size
    );
  }

  // Auto-sizing (font-resize) shapes report a measured box that the host caches;
  // their persisted width/height is a placeholder, so geometry uses the cache.
  // Every other type is sized by its stored box.
  function shapeBounds(shape: CanvasShape) {
    const frame =
      extensionManager.get(shape.type).behavior.transform.resize === "font"
        ? { ...shape.frame, ...intrinsicShapeSize(shape) }
        : shape.frame;
    return { ...frame, id: shape.id, type: shape.type };
  }

  // Container extensions cascade drag/lock/marquee to their contents.
  function isContainerShape(shape: CanvasShape | undefined): boolean {
    return shapeIsContainer(shape, extensionManager);
  }

  // Whether the host should preventDefault a shape's pointer interaction. Types
  // whose whole body is a live editor (text) opt out so native focus/caret works.

  function shapeAabb(shape: CanvasShape): Rect {
    return rotatedShapeBounds(shapeBounds(shape));
  }

  function strokeBounds(stroke: Pick<CanvasStroke, "points">): Rect | null {
    return boundsOfPoints(stroke.points);
  }

  /**
   * The bbox a record's summary carries: the shape as laid out, a connector's
   * route with its endpoints, a stroke's points with their width.
   */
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

  /** Binds the ambient page origin and space id; the parsing itself is shared. */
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

  /** Rebuilds the shapes from the store. A type no extension claims is left out, not deleted. */
  function syncShapesFromStore() {
    state.shapes = resolveShapes(
      doc
        .shapeItems()
        .map((item) => toShape(String(item.id), item))
        .filter((shape): shape is CanvasShape =>
          Boolean(shape && extensionManager.isValid(shape)),
        )
        .sort(
          (a, b) =>
            extensionManager.zOrder(a.type) - extensionManager.zOrder(b.type) ||
            (a.z ?? 0) - (b.z ?? 0) ||
            a.id.localeCompare(b.id),
        ),
    );

    pruneSelection();

    // Drop cached measured sizes for shapes that no longer exist (text elements
    // report their intrinsic size via reportSize; the element can't clean up
    // after itself once it's gone).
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

  /**
   * Runs each type's `behavior.resolve` against the shapes as measured, so a
   * connector's route follows what it joins. Derived shapes may join derived
   * shapes, so a resolve sees only the unresolved ones.
   */
  function resolveShapes(shapes: CanvasShape[]): CanvasShape[] {
    const byId = new Map(shapes.map((shape) => [shape.id, shape]));
    const lookup = (id: string) => {
      const shape = byId.get(id);
      return shape && { ...shape, frame: shapeBounds(shape) };
    };
    return shapes.map((shape) => {
      const resolve = extensionManager.get(shape.type).behavior.resolve;
      return resolve ? resolve(shape, lookup) : shape;
    });
  }

  /** What each stroke was decoded from; the same values give the same stroke. */
  const strokeSources = new WeakMap<
    CanvasStroke,
    { points: unknown; updatedAt: unknown }
  >();

  function syncStrokesFromStore() {
    const previous = new Map(state.strokes.map((stroke) => [stroke.id, stroke]));
    // Unchanged strokes keep their object identity: `strokePointBounds` memoizes
    // against it, and culling asks for those bounds on every frame.
    const next = doc
      .strokeEntries()
      .map((entry) => {
        const existing = previous.get(entry.id);
        const source = existing && strokeSources.get(existing);
        // Every stroke write moves `updatedAt`; the points are compared as well
        // because a gesture can rewrite them within one millisecond.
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

    state.strokes = next;
    pruneSelection();
    renderInk();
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

  async function manualSave() {
    if (!isReady) return;

    // A collaborative canvas is persisted server-side straight from the Yjs
    // update stream (see scheduleYRoomDraftPersist in the realtime websocket
    // handler): every local edit is already broadcast to the server, which
    // serializes and stores it. PUTing the whole serialized snapshot from the
    // client would just duplicate that work — and a large canvas is tens of MB,
    // so echoing it on every edit stalled the single-threaded server for every
    // connected client. So for a document-backed canvas we only reflect save
    // status locally and let the server own persistence.
    if (host.documentId) {
      markSaved();
      return;
    }

    // Legacy path: a canvas not yet backed by a document has no Yjs room, so it
    // still needs an explicit create.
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

  function screenPoint(event: MouseEvent) {
    return screenPointIn(event, cachedViewportRect);
  }

  /**
   * A docked panel can move without resizing — the sidebar collapsing, another
   * docked panel opening — and the resize observer does not see that. Refresh
   * before a gesture starts so its first coordinates are against the real rect.
   */
  function refreshViewportRect() {
    const rect = dom.viewport?.getBoundingClientRect();
    if (rect) cachedViewportRect = rect;
  }

  const transform = () => buildTransform(state.camera, state.screen, FIT_REFERENCE);

  // --- camera ----------------------------------------------------------------
  // The canvas's entire scroll model; the viewport element never scrolls.

  // Owned here rather than by the controller: only `fitInitialView` reads it,
  // and it exists to make that call happen exactly once per document.
  let hasFitInitialView = false;

  /**
   * How much of the viewport's left edge the docked sidebar covers.
   *
   * Content is centred in the part the reader can actually see, not in the
   * full viewport, or it sits half behind the sidebar.
   */
  function reservedSidebarWidth(): number {
    if (typeof window === "undefined") return 0;
    // Below the md breakpoint the sidebar is an overlay drawer and reserves no space.
    if (!window.matchMedia("(min-width: 768px)").matches) return 0;
    const rect = document.querySelector(".sidebar")?.getBoundingClientRect();
    return Math.max(0, rect?.right ?? 0);
  }

  function moveToBounds(bounds: Rect) {
    const inset = reservedSidebarWidth();
    const scale = transform().scale;
    state.camera = {
      ...state.camera,
      // Center within the unobscured part of the canvas, not behind the sidebar.
      centerX: bounds.x + bounds.width / 2 - inset / (2 * scale),
      centerY: bounds.y + bounds.height / 2,
    };
    invalidate();
  }

  // --- presenting --------------------------------------------------------------

  /** Frames in reading order: rows top to bottom, each left to right. */
  function slides(): CanvasShape[] {
    const frames = state.shapes.filter(
      (shape) => extensionManager.get(shape.type).behavior.container,
    );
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
    // Starts at the frame under the pointer, else the first.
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

  /** The server's document bounds, or null for an empty document or none known yet. */
  function documentContentBounds(): BBox | null {
    const bounds = documentBounds;
    return bounds && (bounds[2] > bounds[0] || bounds[3] > bounds[1]) ? bounds : null;
  }

  /** Loads the objects around what the viewport shows, and lets go of those far away. */
  function loadViewport() {
    const rect = worldViewportBounds(state.camera, state.screen, FIT_REFERENCE);
    doc.sync.setViewport([rect.x, rect.y, rect.x + rect.width, rect.y + rect.height]);
  }

  /** The world box around the selection, or null when nothing is selected. */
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
    // Accumulated rather than spread into Math.min/max: a freehand stroke can
    // carry tens of thousands of points, which overflows the argument stack.
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let hasContent = false;

    // A selection is what the viewer is looking at; the whole canvas is the
    // fallback when there is none.
    const selected = selectionContentBounds();
    if (selected) {
      [minX, minY, maxX, maxY] = selected;
      hasContent = true;
    } else {
      // The client holds only the objects around its view; the document's extent is the server's.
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
      // Center the world origin within the visible region (right of the nav).
      state.camera = { centerX: -inset / (2 * baseScale), centerY: 0, zoom: 1 };
      invalidate();
      return;
    }

    const width = Math.max(1, maxX - minX + 160);
    const height = Math.max(1, maxY - minY + 160);
    // Fit the content into the visible width, not the full (occluded) viewport.
    const availableWidth = Math.max(1, state.screen.width - inset);
    const fitScale = Math.min(availableWidth / width, state.screen.height / height);
    const zoom = Math.max(0.25, Math.min(maxZoom, fitScale / baseScale));
    const appliedScale = baseScale * zoom;

    state.camera = {
      // Shift the camera left by half the inset so the content centers in the
      // visible region rather than the full viewport.
      centerX: (minX + maxX) / 2 - inset / (2 * appliedScale),
      centerY: (minY + maxY) / 2,
      zoom,
    };
    invalidate();
  }

  /**
   * Frame the document the first time it has content, and never again.
   *
   * Content can arrive before or after the viewport is measured, so both the
   * Yjs sync and mount call this and whichever is second does the work.
   */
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
    // Frame the content but never magnify past 100% on load.
    if (isInitialContent) fitView(1);
  }

  /**
   * Bring a shape revealed by the browser's own find-in-page into view.
   *
   * Shapes are marked `hidden=until-found` so native find can reach their text.
   */
  // The shape a find-in-page match revealed, outlined while it fades out.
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

    // The browser removes hidden=until-found after beforematch. Restore the
    // marker once it has finished revealing this match so advancing to another
    // result in the same shape emits beforematch again.
    requestAnimationFrame(() => {
      if (article.isConnected) article.setAttribute("hidden", "until-found");
      // Native find may try to scroll the overflow-hidden viewport as well as
      // revealing the match. Camera state is the canvas's only scroll model.
      dom.viewport?.scrollTo(0, 0);
    });
  }

  const fitInitialViewIfNeeded = fitInitialView;

  // --- clipboard -------------------------------------------------------------
  // Copy, cut and paste are document I/O: they convert between shapes and an
  // external representation, and every change goes through the Yjs document.
  // Native clipboard events are synchronous and fire on `window`, so the window
  // handlers below pass the event straight in.

  async function pasteFromContextMenu() {
    const insertAt = contextMenuInsertWorld.current ?? insertionPointFromEvent();
    state.contextMenuPos = null;
    contextMenuInsertWorld.current = null;
    const clipboard = await readSystemClipboard();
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
      // Only the four members the paste path reads; a real DataTransfer cannot be
      // constructed with content.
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
    const selShapes = state.shapes
      .filter((shape) => state.selectedIds.has(shape.id) && !shape.locked)
      .map((shape) => extensionManager.serialize(shape));
    const selStrokes = state.strokes
      .filter((stroke) => state.selectedIds.has(stroke.id) && !stroke.locked)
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
    // The HTML flavor names the resized variant the canvas is showing, so a
    // paste into a document loads those bytes instead of the full-size original.
    const imageSrc: Record<string, string> = {};
    for (const shape of selection.shapes) {
      if (shape.type !== "image") continue;
      const src = shape.data.src;
      if (typeof src !== "string" || !src) continue;
      const rendered = paintedImageUrl(
        src,
        shape.frame.width ?? 0,
        transform().scale,
        dpr,
      );
      if (rendered !== src) imageSrc[shape.id] = rendered;
    }
    return createCanvasClipboard(selection, imageSrc);
  }

  /** True when the user has a real text selection (let the browser copy that instead). */
  // Native clipboard events are synchronous and land in the system clipboard, so
  // copies work across documents, canvases, tabs, and spaces.
  function handleCopy(event: ClipboardEvent) {
    if (hasActiveTextSelection(event)) return;
    const payload = selectedCanvasClipboard();
    if (!payload) return;
    const json = serializeCanvasClipboard(payload);
    event.preventDefault();
    event.clipboardData?.setData(CANVAS_CLIPBOARD_MIME, json);
    event.clipboardData?.setData(
      "text/html",
      canvasClipboardToDocumentHtml(payload, { includeMetadata: true }),
    );
    event.clipboardData?.setData("text/plain", canvasClipboardToPlainText(payload));
  }

  function handleCut(event: ClipboardEvent) {
    if (hasActiveTextSelection(event)) return;
    const payload = selectedCanvasClipboard();
    if (!payload) return;
    const json = serializeCanvasClipboard(payload);
    event.preventDefault();
    event.clipboardData?.setData(CANVAS_CLIPBOARD_MIME, json);
    event.clipboardData?.setData(
      "text/html",
      canvasClipboardToDocumentHtml(payload, { includeMetadata: true }),
    );
    event.clipboardData?.setData("text/plain", canvasClipboardToPlainText(payload));
    deleteSelection();
  }

  function copySelectionToClipboard() {
    const payload = selectedCanvasClipboard();
    if (!payload) return;
    const html = canvasClipboardToDocumentHtml(payload, { includeMetadata: true });
    const text = canvasClipboardToPlainText(payload);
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
    const html = canvasClipboardToDocumentHtml(payload, { includeMetadata: true });
    const text = canvasClipboardToPlainText(payload);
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

  /**
   * Recreates clipboard shapes/strokes with fresh ids, translated so the group's
   * top-left lands at the insertion point. One transaction = one undo step.
   */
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
          data: { ...shape.data, ...behavior.rebind?.(shape as CanvasShape, copies) },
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
          // A pasted personal element belongs to the person who pasted it,
          // never the author of the source clipboard item.
          authorId: shape.authorId ? host.currentUserId : undefined,
          updatedAt: now,
          // On top of everything, in the order they were copied.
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

    setSelection(new Set([...pastedShapeIds, ...pastedStrokeIds]));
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
            documentClipboardToCanvasShapes(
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
    if (isTextEditingEvent(event)) return;
    routeExtensionInput("paste", event, event.clipboardData, insertionPointFromEvent());
  }

  // The canvas moves shapes by transforming the viewport, which fires no
  // scroll/resize event — so the fixed-position formatting toolbar won't follow
  // on its own. Re-anchor it after each transform is painted, so the editor DOM
  // reflects the new position when we read its coords.
  // Panning (middle/right-drag) shows the grabbing hand; otherwise the canvas uses
  // a local colored cursor that matches the color broadcast to collaborators.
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

  // Cached CSS variable values — read once at mount and on theme change.
  // getComputedStyle().getPropertyValue() forces a style recalc so we must
  // not call it per-frame.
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
    renderInk();
  }

  function applyGridType(value: unknown) {
    const next: GridType =
      value === "clean" || value === "dots" || value === "grid" ? value : "dots";
    if (next === state.gridType) return;
    state.gridType = next;
    renderScene();
  }

  function defaultInkColor() {
    return cssInkColor;
  }

  /**
   * The strokes as the user currently sees them: stored geometry, with anything
   * under an in-flight gesture swapped for its preview. A move is an offset at
   * paint time, so dragging strokes never re-tessellates them.
   */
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

  const selectionSnapshot = () => {
    const ink = renderedInk();
    return {
      strokes: new Map(ink.strokes.map((stroke) => [stroke.id, stroke])),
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

  // One context renders both passes; it is created on the first frame, once the
  // canvases exist, and rebuilt from scratch after a context loss.
  let gpu: CanvasGpu | null = null;
  function gpuView() {
    gpu ??= createCanvasGpu(renderInk, true);
    return gpu.lost ? null : gpu;
  }

  // The scene: everything below the transformed DOM world.
  function renderScene() {
    const canvas = dom.scene;
    const target = canvas ? gpuView() : null;
    if (!canvas || !target) return;

    const view = { transform: transform(), screen: state.screen, dpr };
    beginPass(target, view);
    renderGrid(target);
    const helpers = paintHelpers(view, {
      invalidate: repaint,
      host: extHost,
      chrome: true,
    });
    const visible = worldViewportBounds(state.camera, state.screen, FIT_REFERENCE, 64);
    renderContent(target, helpers, visible, renderScene);
    // After the content, so a shape overlapping a section never covers its title row.
    for (const shape of state.presenting ? [] : canvasShapes()) {
      const chrome = extensionManager.get(shape.type).render.chrome;
      if (chrome && rectsIntersect(visible, shapeAabb(shape)))
        chrome.paint(target, shape, helpers);
    }
    imageProcessing.retain((id) => shapesById().has(id));
    presentPass(target, canvas);
  }

  /** Shapes, tiles and ink: everything a scene or an export shows. */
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

  /**
   * Renders a world region into its own context and downloads it. Repaints
   * until images and processors have settled, so nothing exports half-loaded.
   */
  async function exportRegion(options: CanvasExportOptions) {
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
        if (options.format === "jpg") {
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
      const blob = await target.canvas.convertToBlob({ type, quality: 0.92 });
      downloadBlob(blob, `${options.name}.${options.format}`);
    } finally {
      processing.clear();
      destroyCanvasGpu(target);
    }
  }

  /**
   * The overlay above the DOM world: the stroke under the pen, snap guides and
   * selection outlines — an outline around a card must not be covered by it.
   */
  let overlayPainted = false;
  function renderOverlay() {
    const canvas = dom.overlay;
    const target = canvas ? gpuView() : null;
    if (!canvas || !target) return;

    // Most frames have nothing above the DOM world; skipping the pass spares the
    // GPU a full-screen multisampled clear and resolve.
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

  /** The lone selected shape's own grab points, and what a gesture would attach to. */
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

  /** A drag-to-create box: dashed, with its size in a pill above the end corner. */
  function drawDraft(target: CanvasGpu, rect: Rect) {
    const { scale, dx, dy } = transform();
    const screen = {
      x: rect.x * scale + dx,
      y: rect.y * scale + dy,
      width: rect.width * scale,
      height: rect.height * scale,
    };
    drawDashedRect(target, screen, parseColor("#2563eb"));
    const label = lineLayout(
      `${Math.round(rect.width)}×${Math.round(rect.height)}`,
      { face: "regular", size: 11, color: themeColor("--canvas-muted") },
      renderOverlay,
    );
    if (!label) return;
    const width = Math.ceil(label.width) + 14;
    const pill = { x: screen.x + screen.width - width, y: screen.y - 26, height: 18 };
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

  /**
   * Shapes that paint from cached tiles. `refresh` decides for itself whether the
   * zoom moved far enough to re-rasterize; the engine cannot know.
   */
  function renderTileShapes(target: CanvasGpu, visible: Rect, refresh: () => void) {
    const view: CanvasTileView = {
      scale: target.view.transform.scale,
      dpr: target.view.dpr,
      visibleWorld: visible,
    };
    const containers = clippingContainers();
    for (const shape of state.shapes) {
      const source = extensionManager.get(shape.type).render.tiles;
      if (!source) continue;
      if (!rectsIntersect(visible, shapeAabb(shape))) continue;
      source.refresh?.(shape, view, refresh);
      const tiles = source.tiles(shape, view);
      if (!tiles?.length) continue;
      clipped(target, shape, containers, () =>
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

  // Theme colours painters ask for, resolved once per theme.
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

  // Animated painters (video, GIFs, a spinning model) ask for the next frame.
  let sceneFrameId: number | null = null;
  function requestSceneFrame() {
    if (sceneFrameId !== null) return;
    sceneFrameId = requestAnimationFrame(() => {
      sceneFrameId = null;
      renderScene();
    });
  }

  // A late asset (font, image, preview) can change sizes and handles too.
  function repaint() {
    renderInk();
    invalidate();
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
      // Painting must not write the document mid-frame.
      reportSize: (id, size) => queueMicrotask(() => hostContext.reportSize(id, size)),
      t,
      chromeTextColor: cssChromeText,
      textEdit: (id) =>
        options.chrome && state.textEdit?.shapeId === id ? state.textEdit : null,
      hoveredRegion: (id) =>
        options.chrome && state.hoverRegion?.shapeId === id
          ? state.hoverRegion.region
          : null,
      chromePosition: elementChromePosition,
      chromeSize: elementChromeSize,
      editing: (id) => state.activeEditSession?.shapeId === id,
    };
  }

  // In z-order, culled to the viewport with room for chrome drawn outside a
  // frame, such as a section's title.
  function renderShapes(
    target: CanvasGpu,
    helpers: CanvasPaintHelpers,
    visible: Rect,
    exclude?: string,
  ) {
    const containers = clippingContainers();
    for (const shape of canvasShapes()) {
      if (shape.id === exclude || !rectsIntersect(visible, shapeAabb(shape))) continue;
      const paint = extensionManager.get(shape.type).render.paint;
      if (paint) clipped(target, shape, containers, () => paint(target, shape, helpers));
    }
  }

  /** Runs `paint` cut to the shape's clipping containers, if any hold it. */
  function clipped(
    target: CanvasGpu,
    shape: CanvasShape,
    containers: readonly CanvasShape[],
    paint: () => void,
  ) {
    const clip = clipRectFor(shape, containers);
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

  // Input events outrun frames; their repaints coalesce onto one per frame. A
  // frame that already painted (a camera change) passes it on to the next.
  let inkRafId: number | null = null;
  let inkDirty = false;
  let paintedAt = 0;
  function scheduleInkRender() {
    inkDirty = true;
    if (inkRafId !== null) return;
    inkRafId = requestAnimationFrame((frameStart) => {
      inkRafId = null;
      if (!inkDirty) return;
      if (paintedAt >= frameStart) scheduleInkRender();
      else renderInk();
    });
  }

  let presenceRafId: number | null = null;
  function schedulePresenceUpdate() {
    if (presenceRafId !== null) return;
    presenceRafId = requestAnimationFrame(() => {
      presenceRafId = null;
      updatePresence();
    });
  }

  function renderInk() {
    inkDirty = false;
    paintedAt = performance.now();
    renderScene();
    renderOverlay();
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
    renderInk();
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
    dom.activeEditorElement = (instance as HTMLElement | null) ?? null;
  }

  function stopActiveEdit() {
    const session = state.activeEditSession;
    if (!session) return;
    session.finish?.(dom.activeEditorElement);
    state.activeEditSession = null;
    dom.activeEditorElement = null;
    returnAccessibleFocus(session.shapeId);
  }

  // Insertion/engine services the tool extensions (draw/shape/create) drive.
  const canvasToolContext: CanvasToolContext = {
    penColor: () => state.penColor,
    property: <T extends CanvasToolPropertyValue>(id: string) =>
      toolPropertyValue(state.activeTool, id) as T,
    viewportScale: () => transform().scale,
    beginPointerGesture,
    clearSelection,
    setActiveStroke: (stroke) => {
      activeFreehandStroke = stroke;
      renderOverlay();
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
      renderOverlay();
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
    const extension = extensionManager.get(type);
    // The active swatch (if the type has a palette) feeds the factory; text has none.
    const created = extension.creation?.create(at, { color: state.activeColors[type] });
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

    // Enter edit mode per the extension: a canvas-painted title overlay, or the
    // element's own rich-text editor.
    if (extension.creation?.editOnCreate === "chrome") {
      extension.events?.editChrome?.(shape, extHost);
    } else if (extension.creation?.editOnCreate === "element") {
      const session = extension.render.editor?.(shape, null);
      if (!session) throw new Error(`${shape.type} edits on create but has no editor`);
      beginEdit(session);
    }
  }

  function clippingContainers(): CanvasShape[] {
    return state.shapes.filter((shape) =>
      extensionManager.get(shape.type).behavior.container?.clips?.(shape),
    );
  }

  /**
   * The world rect `shape` is cut to, or null when no clipping container holds
   * it. An empty overlap of nested clips collapses to a zero-size rect.
   */
  function clipRectFor(
    shape: CanvasShape,
    containers: readonly CanvasShape[] = clippingContainers(),
  ): Rect | null {
    let clip: Rect | null = null;
    const bounds = shapeAabb(shape);
    for (const container of containers) {
      if (container.id === shape.id) continue;
      const behavior = extensionManager.get(container.type).behavior.container;
      if (!behavior?.containsBounds(container, bounds)) continue;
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
    return clip;
  }

  function getContainerContents(container: CanvasShape, includeImmovable = false) {
    const extension = extensionManager.get(container.type);
    return {
      shapes: state.shapes
        .filter(
          (shape) =>
            shape.id !== container.id &&
            (includeImmovable || canMoveShape(shape)) &&
            extension.behavior.container?.containsBounds(container, shapeAabb(shape)),
        )
        .map((shape) => ({
          id: shape.id,
          x: shape.frame.x,
          y: shape.frame.y,
          original: shape,
        })),
      strokes: state.strokes
        .filter(
          (stroke) =>
            (includeImmovable || canMoveStroke(stroke)) &&
            stroke.points.length > 0 &&
            stroke.points.every((point) =>
              extension.behavior.container?.containsPoint(container, point),
            ),
        )
        .map((stroke) => ({
          id: stroke.id,
          points: stroke.points.map(cloneFreehandPoint),
        })),
    };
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

  // Sets the swatch used by the active creation tool. This deliberately does not
  // affect a selected shape: tool defaults and selected-element properties are
  // rendered in separate toolbars.
  function setActiveElementColor(type: CanvasShapeType, color: string) {
    state.activeColors = { ...state.activeColors, [type]: color };
  }

  /** The element a resize/rotate drag is acting on, if either is in progress. */
  function draggingElementId(): string | undefined {
    return dragState && "elementId" in dragState ? dragState.elementId : undefined;
  }

  // Recolors only the selected shape. Creation defaults remain owned by the
  // active-tool toolbar.
  function setSelectedElementColor(type: CanvasShapeType, color: string) {
    const shape = selectedShape();
    if (shape?.type === type) updateShapeStyle(shape.id, { color });
  }

  function toolPropertyValue(tool: CanvasToolId, id: string): CanvasToolPropertyValue {
    const current = state.toolProperties[tool]?.[id];
    if (current !== undefined) return current;
    // A tool registered after state was seeded still answers with its default.
    const declared = extensionManager.toolProperties(tool).find((p) => p.id === id);
    return declared?.default ?? "";
  }

  /** Controls the active tool contributes to the properties bar. */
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

  const selectedShapeColorPalette = () =>
    colorPalettes.find((entry) => entry.type === selectedShape()?.type);

  const selectedElementProperties = () => {
    const shape = selectedShape();
    return shape
      ? (extensionManager.get(shape.type).properties ?? []).filter(
          (property) => property.when?.(shape) ?? true,
        )
      : [];
  };

  const selectedInspectors = () => {
    const shape = selectedShape();
    return shape ? host.plugins.inspectorsFor(shape.type) : [];
  };

  const hasSelectedElementProperties = () =>
    selectedShapeColorPalette() !== undefined ||
    selectedStrokeColor() !== null ||
    selectedElementProperties().length > 0 ||
    selectedInspectors().length > 0;

  const hasToolProperties = () =>
    activeToolProperties().length > 0 || activeToolColorPalettes().length > 0;

  function pickShapeLibraryItem(item: CanvasShapeLibraryItem) {
    setActiveShapeId(item.id);
    state.activeTool = "shape";
    dom.shapePopover?.hide();
  }

  function setActivePenColor(color: string) {
    state.penColor = color;
  }

  function setSelectedStrokeColor(color: string) {
    doc.transact(() => {
      for (const id of state.selectedIds) {
        if (strokesById().has(id)) doc.setStrokeStyle(id, { color });
      }
    });
  }

  function updateShapeFrame(id: string, patch: Partial<CanvasFrame>) {
    const currentShape = shapesById().get(id);
    if (!currentShape || !canMoveShape(currentShape)) return;
    const persistsSize = extensionManager.persistsSize(currentShape.type);
    doc.patchShape(
      id,
      "frame",
      Object.fromEntries(
        Object.entries(patch).filter(
          ([key]) => persistsSize || (key !== "width" && key !== "height"),
        ),
      ),
    );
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
    if (!doc.has(id)) return;
    doc.setLocked(id, locked);
  }

  function lockSelectedElements() {
    if (state.selectedIds.size === 0) return;
    const shapeIds = new Set<string>();
    const strokeIds = new Set<string>();
    for (const id of state.selectedIds) {
      if (shapesById().has(id)) shapeIds.add(id);
      else if (strokesById().has(id)) strokeIds.add(id);
    }

    // A container cascades locking to everything inside its bounds, including
    // elements already locked or user-scoped to someone else.
    for (const id of state.selectedIds) {
      const container = shapesById().get(id);
      if (!isContainerShape(container) || !container) continue;
      const contents = getContainerContents(container, true);
      for (const shape of contents.shapes) shapeIds.add(shape.id);
      for (const stroke of contents.strokes) strokeIds.add(stroke.id);
    }

    doc.transact(() => {
      for (const id of [...shapeIds, ...strokeIds]) setElementLocked(id, true);
    });
    clearSelection();
  }

  function unlockHoveredElement() {
    const id = state.hoveredLockedElement;
    if (!id) return;
    setElementLocked(id, false);
    state.hoveredLockedElement = null;
  }

  /**
   * Selects the contents of the innermost section under the pointer, or
   * everything when there is none or its contents are already selected.
   */
  /** Every object is loaded first: the client holds only those around its view. */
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
    const scoped = contents
      ? [...contents.shapes, ...contents.strokes]
          .map((element) => element.id)
          .filter((id) => selectable.has(id))
      : [];
    const alreadySelected =
      scoped.length === state.selectedIds.size &&
      scoped.every((id) => state.selectedIds.has(id));
    setSelection(scoped.length > 0 && !alreadySelected ? new Set(scoped) : selectable);
  }

  function deleteSelection() {
    if (state.selectedIds.size === 0) return;
    doc.transact(() => {
      for (const id of state.selectedIds) {
        if (isElementLocked(id)) continue;
        doc.remove(id);
      }
    });
    clearSelection();
  }

  /**
   * The selected elements a tidy-up lays out, or null for fewer than two. A
   * selected section's contents ride along with it rather than being laid out.
   */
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

  /** Moves a shape from where `original` had it; data-shaped geometry goes through `reshape`. */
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

  /** Rearranges the selection into non-overlapping rows. */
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

  /** Screen point above the middle of a multi-selection, for its toolbar. */
  function selectionToolbarPosition() {
    const bounds = selectedGroupBounds();
    if (!bounds) return null;
    return worldToScreen({ x: bounds.x + bounds.width / 2, y: bounds.y });
  }

  // Snapshots the start positions of everything that should move with a shape
  // drag: the whole current selection, plus the contents of any selected
  // section. Strokes are deduped against section contents so a stroke that is
  // both selected and inside a dragged section only moves once.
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

    return {
      type: "shape",
      pointerId: event.pointerId,
      startPointer: screenToWorld(screenPoint(event)),
      shapes: [...moveShapes.values()],
      strokes: [...moveStrokes.values()],
    };
  }

  function startStrokeTransformInteraction(strokesToMove: CanvasStroke[]) {
    if (strokesToMove.length === 0) return;
    strokePreview = { strokes: strokesToMove, dx: 0, dy: 0, changed: false };
    renderInk();
  }

  /** Replacement geometry, for the gestures that reshape a stroke. */
  function updateStrokeTransformInteraction(transformedStrokes: CanvasStroke[]) {
    if (!strokePreview) return;
    strokePreview = { strokes: transformedStrokes, dx: 0, dy: 0, changed: true };
    scheduleInkRender();
    invalidate();
  }

  /** A plain move, which leaves the captured geometry alone. */
  function offsetStrokeTransformInteraction(dx: number, dy: number) {
    if (!strokePreview) return;
    strokePreview = { ...strokePreview, dx, dy, changed: true };
    scheduleInkRender();
    invalidate();
  }

  function cancelStrokeTransformInteraction() {
    if (!strokePreview) return;
    strokePreview = null;
    renderInk();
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

    // Shift toggles membership and does not begin a drag.
    event.preventDefault();
    if (event.shiftKey) {
      toggleSelection(shape.id);
      return;
    }

    // Clicking a shape outside the current selection collapses to just it;
    // clicking one already inside keeps the selection so the whole group drags.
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
    // Text auto-sizes to its content, so drive off its measured box.
    const bounds = shapeBounds(shape);
    const transform = extensionManager.get(shape.type).behavior.transform;
    const usesIntrinsicScale = transform?.resize === "font";
    const keepAspect = Boolean(transform?.aspectLocked) || usesIntrinsicScale;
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
      // Scaling from a corner keeps the opposite corner still; an edge keeps the
      // opposite edge still and the other axis centred.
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
      // Keep every selected item above its own supported minimum size.
      minimumScale,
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

  /** Starts a rotate on whichever store the element lives in. */
  function startRotation(element: CanvasElementHandle, event: PointerEvent) {
    refreshViewportRect();
    const stroke = strokesById().get(element.id);
    if (stroke) return startStrokeRotation(stroke, event);
    const shape = shapesById().get(element.id);
    if (shape) startShapeRotation(shape, event);
  }

  /** Starts a resize on whichever store the element lives in. */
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
    dragState = {
      type: "rotate",
      pointerId: event.pointerId,
      elementId: shape.id,
      center: {
        x: shape.frame.x + bounds.width / 2,
        y: shape.frame.y + bounds.height / 2,
      },
      initial: {
        x: shape.frame.x,
        y: shape.frame.y,
        width: bounds.width,
        height: bounds.height,
        rotation: shape.frame.rotation,
      },
      target: { store: "shape" },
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
      // Ink has no declared minimum; this keeps a stroke grabbable after it has
      // been scaled all the way down.
      minSize: { width: 32, height: 32 },
      initial: { ...bounds, rotation: 0 },
      target: { store: "stroke", initialPoints: stroke.points.map(cloneFreehandPoint) },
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

  // Recomputes the selection from the marquee rectangle. Sections must be fully
  // enclosed to be picked up (a marquee inside a big section selects its
  // contents, not the section); every other shape selects on intersection.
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
    const containers = clippingContainers();
    for (const shape of state.shapes) {
      if (shape.locked) continue;
      const clip = clipRectFor(shape, containers);
      const bounds = clip ? rectIntersection(shapeAabb(shape), clip) : shapeAabb(shape);
      if (!bounds) continue;
      const hit = isContainerShape(shape)
        ? rectContains(worldRect, bounds)
        : rectsIntersect(worldRect, bounds);
      if (hit) ids.add(shape.id);
    }
    for (const stroke of state.strokes) {
      if (stroke.locked) continue;
      if (stroke.points.some((point) => isPointInRect(point, worldRect))) {
        ids.add(stroke.id);
      }
    }

    setSelection(ids);
  }

  // Shared geometry the canvas-painted extensions' hitTest hooks need. The host
  // keeps the z-order (below) and calls ext.hitTest per shape.
  const hitTestHelpers: CanvasHitTestHelpers = {
    worldToScreen: (point) => worldToScreen(point),
    t,
    chromePosition: elementChromePosition,
    chromeSize: elementChromeSize,
  };

  // WebGL-drawn shapes, topmost first, via each shape's own hitTest hook (a
  // rotated-box "body" without one). A null region is click-through, like a
  // section's interior.
  function hitTestShape(
    worldPoint: CanvasPoint,
  ): { shape: CanvasShape; region: string } | null {
    const shapes = canvasShapes();
    // Chrome is painted above every shape, so it is hit first.
    for (let i = shapes.length - 1; i >= 0; i--) {
      const shape = shapes[i];
      const region = extensionManager
        .get(shape.type)
        .render.chrome?.hitTest?.(shape, worldPoint, hitTestHelpers);
      if (region) return { shape, region };
    }
    const containers = clippingContainers();
    for (let i = shapes.length - 1; i >= 0; i--) {
      const shape = shapes[i];
      const clip = clipRectFor(shape, containers);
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

  // A press on a shape that has not moved yet: released in place, it is a click.
  let pendingClick: { shape: CanvasShape; region: string; local: CanvasPoint } | null =
    null;

  function pressShape(hit: { shape: CanvasShape; region: string }, event: PointerEvent) {
    const { shape, region } = hit;
    const extension = extensionManager.get(shape.type);
    const press = extension.behavior.press?.(shape, region) ?? "drag";
    if (press === "edit" && !shape.locked && host.canEdit && !event.shiftKey) {
      const session = extension.render.editor?.(shape, event);
      if (!session) throw new Error(`${shape.type} edits on press but has no editor`);
      event.preventDefault();
      beginEdit(session);
      return;
    }
    const grab = extension.events?.grab;
    if (press === "grab" && grab && !shape.locked && !event.shiftKey) {
      event.preventDefault();
      if (!state.selectedIds.has(shape.id)) selectOnly(shape.id);
      const handlers = grab(shape, extHost, region);
      beginPointerGesture(event, {
        ...handlers,
        onMove: (input, ctx) => {
          handlers.onMove?.(input, ctx);
          renderScene();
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

  // Fires the pending click when its press ends without having dragged.
  function releasePress(event: PointerEvent) {
    const press = pendingClick;
    pendingClick = null;
    if (!press || dragMoved || event.button !== 0) return;
    const click = extensionManager.get(press.shape.type).events?.click;
    if (!click) return;
    click(press.shape, extHost, { region: press.region, local: press.local, event });
    renderScene();
  }

  // Cursor and region under the pointer, from the extension that drew it.
  function hoverAt(worldPoint: CanvasPoint): {
    cursor: string | null;
    region: { shapeId: string; region: string } | null;
  } {
    if (state.activeTool !== "select" || dragState) return { cursor: null, region: null };
    if (hitTestCanvasStroke(state.strokes, worldPoint, transform().scale)) {
      return { cursor: "move", region: null };
    }
    const hit = hitTestShape(worldPoint);
    if (!hit) return { cursor: null, region: null };
    const cursor = extensionManager.get(hit.shape.type).render.cursor;
    return {
      cursor: cursor ? cursor(hit.shape, hit.region) : "move",
      region: { shapeId: hit.shape.id, region: hit.region },
    };
  }

  // Repaints only when the hovered region changes, which chrome styles by.
  function setHoverRegion(region: { shapeId: string; region: string } | null) {
    const current = state.hoverRegion;
    if (current?.shapeId === region?.shapeId && current?.region === region?.region)
      return;
    state.hoverRegion = region;
    renderScene();
  }

  /** Text the browser's find-in-page sees for painted shapes. */
  function findableShapes() {
    return canvasShapes().map((shape) => {
      const data = shape.data;
      const text = [data.text, data.alt, data.src]
        .filter((value): value is string => typeof value === "string" && value !== "")
        .join(" ");
      const bounds = shapeBounds(shape);
      // Laid over the painted shape, so a match reveals the right spot.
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

  // --- accessibility tree ---------------------------------------------------
  // Painted elements have no DOM, so the template gives the scene canvas a tree
  // of plain items as fallback content. Rebuilt only when the elements change.

  let accessibility: { key: readonly unknown[]; tree: CanvasAccessibleNode[] } | null =
    null;

  function accessibilityTree(): CanvasAccessibleNode[] {
    const key = [state.shapes, state.strokes];
    if (accessibility?.key.every((value, index) => value === key[index])) {
      return accessibility.tree;
    }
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
    accessibility = { key, tree: buildAccessibilityTree([...shapes, ...strokes]) };
    return accessibility.tree;
  }

  const accessibleIds = () =>
    flattenAccessibilityTree(accessibilityTree()).map((node) => node.id);

  /** The one item in the tab order: the focused one, else the selection, else the first. */
  function accessibleTabStop(): string | null {
    const ids = accessibleIds();
    const focused = state.accessibleFocusId;
    if (focused && ids.includes(focused)) return focused;
    return ids.find((id) => state.selectedIds.has(id)) ?? ids[0] ?? null;
  }

  // Set when the keyboard moved focus; DOM focus follows after the next render.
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

  // An edit ending inside the focused element hands focus back to its item.
  function returnAccessibleFocus(id: string) {
    if (state.accessibleFocusId === id) pullAccessibleFocus = true;
  }

  function focusPulledAccessibleElement() {
    const id = state.accessibleFocusId;
    if (!pullAccessibleFocus || !id) return;
    pullAccessibleFocus = false;
    // Never steal focus from something outside the canvas.
    const active = document.activeElement;
    if (active !== document.body && !dom.viewport?.contains(active)) return;
    const item = dom.scene?.querySelector<HTMLElement>(
      `[data-element-id="${CSS.escape(id)}"]`,
    );
    if (!item) throw new Error(`Canvas element ${id} has no tree item`);
    item.focus({ preventScroll: true });
  }

  /** Opens an element's editor, as a press or a double-click on its title would. */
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

  // Arrows on the canvas itself, after a click, step into the tree at the selection.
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
      // Focus moves on to whatever takes the deleted item's place.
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

  // --- edit modes ---------------------------------------------------------

  function beginEditMode(shapeId: string, mode: CanvasEditMode) {
    if (shapesById().get(shapeId)?.locked) return null;
    exitEditMode();
    const shape = () => {
      const found = shapesById().get(shapeId);
      if (!found) throw new Error(`Edited shape ${shapeId} is gone`);
      return found;
    };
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
        renderOverlay();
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
    if (!active) return;
    state.editMode = null;
    if (activeToolPointerGesture) cancelToolPointerGesture("cancelled");
    active.mode.onExit?.();
    invalidate();
    renderOverlay();
  }

  /** A pointer in the edited shape's own space: 0..1 across the frame. */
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
      onMove: (gesture) => mode.onPointerMove(input(gesture), session),
      onEnd: (gesture) => mode.onPointerUp(input(gesture), session),
      onCancel: (reason) => mode.onCancel?.(reason, session),
    });
    mode.onPointerDown(input(pointerGestureEvent(event)), session);
    event.preventDefault();
  }

  /** Paints an edit mode's overlay over its shape, in the overlay pass only. */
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
    // Local lengths are fractions of the frame width.
    const pixels = (value: number, unit: "local" | "screen" = "local") =>
      unit === "screen" ? value : value * bounds.width * scale;
    const paint = (item: { fill?: string; stroke?: string; strokeWidth?: number }) => ({
      fill: item.fill ? parseColor(item.fill) : undefined,
      stroke: item.stroke ? parseColor(item.stroke) : undefined,
      strokeWidth: item.strokeWidth ?? 1,
    });
    for (const item of active.overlay) {
      if (item.kind === "path") {
        // Ink is drawn in world units and covers each pixel once, so a
        // translucent brush preview does not darken where it overlaps itself.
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

  /** Ends the painted text edit, applying it unless cancelled; safe to call twice. */
  function finishTextEdit(commit: boolean) {
    const edit = state.textEdit;
    if (!edit) return;
    state.textEdit = null;
    if (commit) edit.commit(edit.value);
    returnAccessibleFocus(edit.shapeId);
    renderScene();
  }

  function handleViewportPointerDown(event: PointerEvent) {
    refreshViewportRect();
    if (event.pointerType === "touch" && !event.isPrimary) return;
    // A click while presenting advances, like a clicker; nothing is editable.
    if (state.presenting) {
      if (event.button === 0) showSlide(state.presenting.index + 1);
      event.preventDefault();
      return;
    }

    // Dismiss context menu on any tap outside of it (the menu itself stops
    // propagation with @pointerdown.stop so taps inside it don't reach here).
    state.menu = null;
    if (state.contextMenuPos) {
      state.contextMenuPos = null;
      contextMenuInsertWorld.current = null;
      return;
    }

    // The handlers below call preventDefault(), which suppresses the browser's
    // default focus shift — so without this the canvas never holds focus and
    // copy/cut/paste events are never dispatched to it. Shape/text pointerdowns
    // use @pointerdown.stop, so this only fires for empty-canvas/stroke clicks
    // and won't pull focus out of a text shape being edited.
    dom.viewport?.focus({ preventScroll: true });

    const point = screenPoint(event);
    localPointer = screenToWorld(point);
    state.localPointerScreen = point;

    if (event.button === 1 || event.button === 2) {
      startPan(event);
      event.preventDefault();
      return;
    }

    if (state.editMode) {
      startEditGesture(event);
      return;
    }

    if (state.activeTool === "select") {
      const additive = event.shiftKey;
      const worldPoint = screenToWorld(point);

      const hitStroke = hitTestCanvasStroke(state.strokes, worldPoint, transform().scale);
      if (hitStroke) {
        if (isElementLocked(hitStroke)) {
          event.preventDefault();
          return;
        }
        // Match regular shapes: Shift only changes selection membership, while
        // a normal pointerdown selects the stroke and starts a drag for the
        // current stroke selection.
        if (additive) {
          toggleSelection(hitStroke);
          event.preventDefault();
          return;
        }
        // Grabbing a stroke that's already part of the selection keeps the whole
        // group (including any selected shapes/text) so it all drags together;
        // grabbing an unselected stroke collapses to just it.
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

      const hit = hitTestShape(worldPoint);
      if (hit) {
        pressShape(hit, event);
        return;
      }

      // Empty space: touch leaves panning/zooming to the two-finger gesture
      // handler; mouse/pen drag-selects with a marquee.
      if (event.pointerType === "touch") {
        if (!additive) clearSelection();
        return;
      }
      startMarquee(event, additive);
      return;
    }

    // Non-select tools (draw / shape / text / section) dispatch to their tool
    // extension.
    extensionManager
      .tool(state.activeTool)
      ?.onPointerDown(screenToWorld(point), event, canvasToolContext);
    event.preventDefault();
  }

  function handleViewportDoubleClick(event: MouseEvent) {
    refreshViewportRect();
    // A double-click is an empty-canvas shortcut for text. A section title is
    // the exception: it opens that title for editing.
    if (state.activeTool === "draw") return;

    const point = screenPoint(event);
    const worldPoint = screenToWorld(point);
    const hit = hitTestShape(worldPoint);
    const events = hit && extensionManager.get(hit.shape.type).events;
    if (hit?.region === "title" && events?.editChrome) {
      event.preventDefault();
      events.editChrome(hit.shape, extHost);
      return;
    }
    if (hit && events?.doubleClick && !hit.shape.locked && host.canEdit) {
      event.preventDefault();
      events.doubleClick(hit.shape, extHost);
      return;
    }

    const target = event.target;
    if (
      target instanceof Element &&
      target.closest(".canvas-shape, .canvas-transform-controls, .canvas-context-menu")
    ) {
      return;
    }

    if (hit || hitTestCanvasStroke(state.strokes, worldPoint, transform().scale)) {
      return;
    }

    event.preventDefault();
    const type = extensionManager.doubleClickType();
    if (type) addShape(type, worldPoint);
  }

  // World-space bounding box of everything moving in a shape drag, at its
  // starting position. Stroke point extents are included so freehand selections
  // snap by their drawn bounds too.
  function movingGroupBounds(
    drag: Extract<DragState, { type: "shape" }>,
  ): WorldRect | null {
    const boxes: Rect[] = [];
    for (const moved of drag.shapes) {
      const shape = shapesById().get(moved.id);
      if (!shape) continue;
      boxes.push(
        shapeAabb({ ...shape, frame: { ...shape.frame, x: moved.x, y: moved.y } }),
      );
    }
    for (const stroke of drag.strokes) {
      const bounds = boundsOfPoints(stroke.points);
      if (bounds) boxes.push(bounds);
    }
    return unionBounds(boxes);
  }

  /** Binds the drag's moving group and the shapes it can snap against. */
  function snapDragOffset(
    drag: Extract<DragState, { type: "shape" }>,
    dx: number,
    dy: number,
    disabled: boolean,
  ): { dx: number; dy: number } {
    const movingIds = new Set(drag.shapes.map((moved) => moved.id));
    const snap = snapDrag({
      bounds: movingGroupBounds(drag),
      dx,
      dy,
      disabled,
      scale: transform().scale,
      camera: state.camera,
      screen: state.screen,
      fit: FIT_REFERENCE,
      candidates: state.shapes
        .filter((shape) => !movingIds.has(shape.id))
        .map((shape) => ({ id: shape.id, bounds: shapeAabb(shape) })),
    });
    activeSnapGuides = snap.guides;
    return { dx: snap.dx, dy: snap.dy };
  }

  function lockedElementAtPointer(event: PointerEvent): string | null {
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

    const shape = hitTestShape(worldPoint)?.shape ?? null;
    return shape?.locked ? shape.id : null;
  }

  function updateHoveredLockedElement(event: PointerEvent) {
    const target = event.target;
    if (target instanceof Element && target.closest(".canvas-unlock-button")) return;

    const next = lockedElementAtPointer(event);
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

    updateHoveredLockedElement(event);
    const hover = hoverAt(localPointer);
    state.hoverCursor = hover.cursor;
    setHoverRegion(hover.region);

    if (!dragState || dragState.pointerId !== event.pointerId) {
      schedulePresenceUpdate();
      return;
    }

    const drag = dragState;
    // A gesture is previewed locally and written once, when the pointer is released.
    if (drag.type !== "pan" && drag.type !== "marquee") doc.store.beginGesture();
    dragBehavior(drag).move(drag, {
      event,
      screen: point,
      world: screenToWorld(point),
    });
  }

  type DragMove = {
    event: PointerEvent;
    /** Pointer in viewport pixels. */
    screen: { x: number; y: number };
    /** The same point in world coordinates. */
    world: { x: number; y: number };
  };

  /**
   * What one kind of drag does, in one place.
   *
   * A drag used to be spelled out four times — in the `DragState` union, in its
   * `startX`, in a branch of `handlePointerMove`, and again in the commit and
   * cancel paths — several hundred lines apart, so adding a gesture meant
   * finding all four. Here a gesture is a `DragState` variant and one entry.
   */
  type DragBehavior<S> = {
    move: (drag: S, at: DragMove) => void;
    /** Applied when the pointer is released. */
    commit?: (drag: S) => void;
    /** Puts back what the gesture changed. Present only where Escape aborts it. */
    revert?: (drag: S) => void;
    /** Runs however the gesture ended, before `dragState` is cleared. */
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
        renderOverlay();
      },
    },

    shape: {
      move(drag, { event, world }) {
        // A few pixels of travel (in screen space) promotes this from a click to
        // a drag, so a click on a document card opens it instead of nudging it.
        if (
          !dragMoved &&
          Math.hypot(world.x - drag.startPointer.x, world.y - drag.startPointer.y) *
            transform().scale >
            3
        ) {
          dragMoved = true;
        }
        const { dx, dy } = snapDragOffset(
          drag,
          world.x - drag.startPointer.x,
          world.y - drag.startPointer.y,
          event.metaKey,
        );
        doc.transact(() => {
          for (const moved of drag.shapes) {
            const shape = shapesById().get(moved.id);
            if (!shape || !canMoveShape(shape)) continue;
            translateShape(moved.original, dx, dy);
          }
        });
        offsetStrokeTransformInteraction(dx, dy);
        // Yjs shape edits don't trigger an ink redraw, so guides won't appear
        // without this explicit render.
        scheduleInkRender();
      },
      commit(drag) {
        const preview = takeStrokePreview();
        if (!preview) return;
        // Only the strokes this drag captured move; `state.strokes` would sweep
        // up every stroke on the canvas.
        doc.transact(() => {
          for (const stroke of drag.strokes) {
            translateStroke(stroke.id, stroke.points, preview.dx, preview.dy);
          }
        });
      },
      end() {
        strokePreview = null;
      },
    },

    resize: {
      move(drag, { world }) {
        const box = resizeRotatedShape({
          initial: drag.initial,
          handle: drag.handle,
          pointer: world,
          minSize: drag.minSize,
          aspect: drag.aspect,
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
          // Text has no stored box; translate the drag into a proportional font
          // scale and let the node re-measure its own width/height. Top-left
          // stays put, so it grows toward the corner being dragged.
          const ratio = drag.initial.width > 0 ? box.width / drag.initial.width : 1;
          const nextScale = clampFontScale(drag.target.initialScale * ratio);
          updateShapeData(
            drag.elementId,
            { fontScale: Math.round(nextScale * 1000) / 1000 },
            { transform: true },
          );
          return;
        }
        updateShapeFrame(drag.elementId, {
          x: Math.round(box.x),
          y: Math.round(box.y),
          width: Math.round(box.width),
          height: Math.round(box.height),
        });
      },
      commit: commitElementTransform,
      revert: revertElementTransform,
      end: clearStrokePreview,
    },

    rotate: {
      move(drag, { event, world }) {
        const raw = rotationFromPointer(drag.center, world);
        const rotation = event.shiftKey ? snapRotation(raw) : raw;

        if (drag.target.store === "stroke") {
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
        updateShapeFrame(drag.elementId, { rotation: Math.round(rotation * 10) / 10 });
      },
      commit: commitElementTransform,
      revert: revertElementTransform,
      end: clearStrokePreview,
    },

    "selection-scale": {
      move(drag, { world }) {
        // A corner follows its farthest axis, as an aspect-locked box does; an
        // edge scales from that one axis.
        const ratioX =
          drag.handle.x === 0
            ? null
            : (drag.handle.x === 1
                ? world.x - drag.anchor.x
                : drag.anchor.x - world.x) / Math.max(1, drag.startBounds.width);
        const ratioY =
          drag.handle.y === 0
            ? null
            : (drag.handle.y === 1
                ? world.y - drag.anchor.y
                : drag.anchor.y - world.y) / Math.max(1, drag.startBounds.height);
        const scale = Math.max(
          drag.minimumScale,
          ratioX ?? Number.NEGATIVE_INFINITY,
          ratioY ?? Number.NEGATIVE_INFINITY,
        );
        doc.transact(() => {
          for (const shape of drag.shapes) {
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
      // The gesture only previewed its shapes and strokes; ending it drops them.
      revert() {},
    },
  };

  // One cast, so every call site below stays type-safe: the table is keyed by
  // the same discriminant the state carries, which TypeScript cannot follow
  // through an index on a union.
  function dragBehavior<S extends DragState>(drag: S): DragBehavior<S> {
    return DRAG_BEHAVIORS[drag.type] as DragBehavior<S>;
  }

  /** The pending preview, cleared, or null when the gesture changed nothing. */
  function takeStrokePreview() {
    const preview = strokePreview;
    strokePreview = null;
    return preview?.changed ? preview : null;
  }

  function clearStrokePreview() {
    strokePreview = null;
  }

  /**
   * Writes a finished resize or rotate back to whichever store it came from.
   *
   * A shape has been written to Yjs throughout the drag and needs nothing here;
   * ink was only previewed, so this is where its new points land.
   */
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
    // A shape was only previewed; ending the gesture drops it.
  }

  /** Ends the active drag, clearing the transient state every gesture leaves. */
  function endDrag(drag: DragState) {
    // An interrupted gesture commits nothing; a committed one has already ended.
    doc.store.endGesture(false);
    dragBehavior(drag).end?.(drag);
    dragState = null;
    if (activeSnapGuides.length > 0) {
      activeSnapGuides = [];
      renderInk();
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

  /**
   * Aborts a drag that changed the document, putting it back. Reports whether
   * there was one, so Escape can fall through to whatever else it does.
   */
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
    // Always prevent the native context menu / iOS callout.
    event.preventDefault();
    if (!dom.viewport) return;
    refreshViewportRect();

    // Don't open the menu when the draw tool is active.
    if (state.activeTool === "draw") return;

    dragState = null;
    state.isPanning = false;
    selectContextMenuTarget(event);
    const rect = dom.viewport.getBoundingClientRect();
    const pos = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    contextMenuInsertWorld.current = screenToWorld(pos);
    state.contextMenuPos = pos;
  }

  /**
   * Per-type context-menu entries contributed by the selected shape's extension.
   *
   * Only for a lone selected shape: an extension's action is about *its* shape,
   * and a mixed or multiple selection has no single type to ask.
   */
  function openMenu(at: CanvasClientPoint, entries: readonly CanvasMenuEntry[]) {
    const rect = dom.viewport?.getBoundingClientRect();
    if (!rect) throw new Error("A menu needs the mounted viewport");
    state.menu = {
      pos: { x: at.clientX - rect.left, y: at.clientY - rect.top },
      entries,
    };
  }

  function contextMenuEntries() {
    if (state.selectedIds.size !== 1) return [];
    const [id] = state.selectedIds;
    const shape = shapesById().get(id);
    if (!shape) return [];
    return extensionManager.get(shape.type).contextMenu?.(shape, extHost) ?? [];
  }

  function uploadFromContextMenu() {
    const insertAt = contextMenuInsertWorld.current ?? insertionPointFromEvent();
    state.contextMenuPos = null;
    contextMenuInsertWorld.current = null;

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

  // Centers the viewport on the document's content the first time it loads, so a
  // saved canvas opens framed instead of pinned to world origin. Fires at most
  // once: `isInitialContent` is false for the user's own first edit (Yjs origin
  // null), which only disarms the one-shot rather than recentering their view.

  function refreshUndoState() {
    state.canUndo = doc.store.canUndo();
    state.canRedo = doc.store.canRedo();
  }

  function undo() {
    doc.store.undo();
  }

  function redo() {
    doc.store.redo();
  }

  /**
   * Escape only; every other shortcut is a `canvas:*` action (`runtime/actions.ts`).
   * It cancels an in-flight gesture rather than selecting a command, so it has to
   * beat the global `escape` binding — hence handled locally.
   */
  function handleKeydown(event: KeyboardEvent) {
    // The origin, not `target`: keys typed into an inspector's shadow root
    // retarget to its host and would otherwise reach the edit mode.
    const origin = event.composedPath()[0];
    const target = origin instanceof HTMLElement ? origin : null;
    // document-view hosts the embedded document editor; shadow-DOM events
    // retarget to the host element, so closest() must match the host itself.
    if (target?.closest("textarea, input, select, document-view")) return;
    if (handlePresentingKey(event)) return;
    const editing = state.editMode;
    if (editing && event.key === "Escape") {
      exitEditMode();
      event.preventDefault();
      return;
    }
    if (editing?.mode.onKey?.(event, editing.session)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key !== "Escape") return;
    if (cancelToolPointerGesture("escape") || cancelTransformDrag()) {
      event.preventDefault();
    }
  }

  // Moving a card changes updatedAt and refreshes the shapes array, so watch a
  // stable key of the actual preview inputs instead — visual edits then never
  // cause preview work. The loaders remain responsible for caching.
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

  // --- reactions ---------------------------------------------------------
  /**
   * Each entry fires when the value it is handed differs from the previous
   * flush. The order they appear in is the order they run in — that is the
   * point of the single pass, rather than reactions declared far apart whose
   * relative order is an accident of where they sit in the file.
   */
  function runReactions(): void {
    watch("cursorColor", host.cursorColor, () => updatePresence());

    watch("camera", state.camera, () => {
      state.editMode?.mode.onView?.(state.editMode.session);
      if (!state.isCameraMoving) state.isCameraMoving = true;
      if (cameraMoveTimer) clearTimeout(cameraMoveTimer);
      cameraMoveTimer = setTimeout(() => {
        state.isCameraMoving = false;
        loadViewport();
        invalidate();
      }, 150);
    });

    watch("selection", state.selectedIds, (ids) => {
      // Before an edit: a partial object brings in what references it, and a
      // section brings in everything inside it, which moves with it.
      const sections = [...ids].flatMap((id) => {
        const shape = shapesById().get(id);
        return shape && isContainerShape(shape) ? [shapeAabb(shape)] : [];
      });
      void Promise.all([
        doc.sync.complete([...ids].filter((id) => doc.sync.isPartial(id))),
        ...sections.map((rect) =>
          doc.sync.ensureRegion([
            rect.x,
            rect.y,
            rect.x + rect.width,
            rect.y + rect.height,
          ]),
        ),
      ]).catch((error: unknown) =>
        host.error(error instanceof Error ? error.message : String(error)),
      );
      const edit = state.textEdit;
      if (edit && (ids.size !== 1 || !ids.has(edit.shapeId))) finishTextEdit(true);
      const mode = state.editMode;
      if (mode && (ids.size !== 1 || !ids.has(mode.shapeId))) exitEditMode();
      updatePresence();
    });

    watch("selection:edit", state.selectedIds, (ids) => {
      const editing = state.activeEditSession;
      if (editing && (ids.size !== 1 || !ids.has(editing.shapeId))) stopActiveEdit();
    });

    watch("activeTool", state.activeTool, (tool) => {
      if (tool !== "select") {
        stopActiveEdit();
        exitEditMode();
      }
    });

    watch("shapes:edit", state.shapes, () => {
      const editing = state.activeEditSession;
      if (editing && !shapesById().has(editing.shapeId)) stopActiveEdit();
      if (state.textEdit && !shapesById().has(state.textEdit.shapeId)) {
        finishTextEdit(false);
      }
      if (state.editMode && !shapesById().has(state.editMode.shapeId)) exitEditMode();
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

  /**
   * Reactions that need the DOM to already show the new state: the canvas
   * layers are drawn from measured element geometry, so running them before the
   * template is patched would paint against the previous frame's layout.
   */
  function runPostRenderReactions(): void {
    watchPost("transform", transform(), () => dom.canvasToolbar?.reposition());
    focusPulledAccessibleElement();

    watchPost(
      "viewport",
      `${state.camera.centerX}:${state.camera.centerY}:${state.camera.zoom}:${state.screen.width}:${state.screen.height}`,
      () => updatePresence(),
    );

    // Repainted after every flush rather than watched: the values a watch would
    // compare are rebuilt on each read. The host flushes per input event, so the
    // paint itself waits for the frame.
    scheduleInkRender();
  }

  // --- lifecycle ---------------------------------------------------------
  /**
   * Input handled on `window` rather than on the element: a drag has to keep
   * tracking once the pointer leaves the canvas, and the keyboard has no
   * position at all. The host's own input listener never sees these, so each
   * one asks for a frame itself.
   */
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
      invalidate();
    };
    return [type, draws] as const;
  });

  // --- canvas:* actions ------------------------------------------------------
  // Registered on mount so the command palette lists them and every shortcut has
  // one definition. Bindings are mapped here rather than in `shortcuts.json`:
  // tool keys come from whatever extensions are loaded, and `mod-z` is already
  // bound to `format:undo` — `getActionForShortcut` returns the *last* match, so
  // mapping on mount makes the canvas win while it is mounted and hands the
  // binding back on dispose. A focused document editor still wins, because its
  // Tiptap keymap calls preventDefault and `Actions.handleKey` honours that.
  const registeredActions: string[] = [];
  const mappedShortcuts = new Map<string, string[]>();

  function registerAction(
    id: string,
    title: string,
    description: string,
    run: () => void,
    shortcuts: string[] = [],
  ) {
    Actions.register(id, { title, description, group: "canvas", run: async () => run() });
    registeredActions.push(id);
    const keys = shortcuts.filter(Boolean).map((shortcut) => shortcut.toLowerCase());
    for (const shortcut of keys) Actions.mapShortcut(shortcut, id);
    if (keys.length > 0) mappedShortcuts.set(id, keys);
  }

  function registerCanvasActions() {
    registerAction(
      "canvas:save",
      t("Save"),
      t("Save the canvas"),
      () => void manualSave(),
      ["mod-s"],
    );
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
    );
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

    // Select is the engine's default rather than a registered tool, so its key is
    // contributed here alongside the ones extensions declare.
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
          state.activeTool = tool.id;
          invalidate();
        },
        [tool.shortcut],
      );
    }
  }

  function disposeCanvasActions() {
    for (const [id, shortcuts] of mappedShortcuts) {
      for (const shortcut of shortcuts) Actions.unmapShortcut(shortcut, id);
    }
    mappedShortcuts.clear();
    for (const id of registeredActions) Actions.unregister(id);
    registeredActions.length = 0;
  }

  function mount(): void {
    void import("#editor/document.ts");
    refreshCssVars();

    unsubscribeStore = doc.store.listen((_ids, origin) => {
      syncShapesFromStore();
      syncStrokesFromStore();
      // Nobody touched the canvas — the document changed underneath it, whether
      // from a peer, an undo, or a load arriving.
      invalidate();
      // Only this client's own edits report a save; the server persists every record.
      if (origin !== "remote") scheduleSave();
      refreshUndoState();
      fitInitialViewIfNeeded(origin === "remote");
    });

    syncShapesFromStore();
    syncStrokesFromStore();
    resize();
    loadViewport();

    viewportControls = createViewportControls({
      target: dom.viewport ?? window,
      getCamera: () => state.camera,
      setCamera: (nextCamera) => {
        state.camera = nextCamera;
        // Painted now, inside the frame that moved the camera; a scheduled paint
        // would land a frame late. The DOM layers follow from the flush below.
        renderInk();
        // Must ask for the frame itself. The host's capture-phase input listener
        // already fired for the `wheel` event that scheduled this, and its
        // microtask drained before the rAF that runs `flushWheel` — so without
        // this the new camera is not painted until the *next* input event, which
        // trails every layer by a frame and drops the last step of a zoom.
        invalidate();
      },
      getScreen: () => state.screen,
      getFit: () => FIT_REFERENCE,
      onTouchGestureStart: () => {
        cancelToolPointerGesture("touch-gesture");
        dragState = null;
        state.isPanning = false;
        renderInk();
      },
      onTwoFingerTap: undo,
      minZoom: 0.15,
      maxZoom: 10,
    });

    // Neither the viewport resizing nor the theme flipping is an interaction,
    // so both say so themselves.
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

    // A processor appearing or going away changes what images paint.
    unsubscribePlugins = host.plugins.subscribe(invalidate);

    updatePresence();
    registerCanvasActions();
    host.collaborationChanged(doc.extensionState());
    isReady = true;
    // If the room state already arrived before mount, frame it now that the
    // screen has been measured; otherwise the Yjs observer frames it on first
    // sync. Either way the first content to land counts as initial.
    fitInitialViewIfNeeded(true);
    for (const [type, handler] of windowHandlers) {
      window.addEventListener(type, handler);
    }
  }

  function destroy(): void {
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
    if (inkRafId !== null) cancelAnimationFrame(inkRafId);
    if (presenceRafId !== null) cancelAnimationFrame(presenceRafId);
    if (sceneFrameId !== null) cancelAnimationFrame(sceneFrameId);
    if (gpu) destroyCanvasGpu(gpu);
    gpu = null;
  }

  // --- view --------------------------------------------------------------
  /**
   * Everything the template is allowed to touch — an explicit surface rather
   * than the whole closure, so this list is what rendering depends on, and the
   * template can live in its own module.
   */
  const view = {
    // state
    // Read wholesale: the proxy is already the live object, and a per-field
    // getter list has to be extended by hand every time state gains a field.
    get state(): Readonly<typeof state> {
      return state;
    },
    activeToolProperties,
    toolPropertyValue: (id: string) => toolPropertyValue(state.activeTool, id),
    get activeShapeId() {
      return activeShapeId.get();
    },

    // host-supplied
    get cursorColor() {
      return host.cursorColor;
    },
    get cursorCompanion() {
      return host.cursorCompanion;
    },
    tools: CANVAS_TOOLS,

    // derived
    transform,
    domShapes,
    uploadPlaceholders: () => uploadPlaceholders.get(),
    hasToolProperties,
    hasSelectedElementProperties,
    activeToolColorPalettes,
    selectedShapeColorPalette,
    selectedShape,
    shapeById: (id: string) => shapesById().get(id) ?? null,
    selectedElementProperties,
    elementPropertyValue: (property: CanvasElementProperty) =>
      selectedShape()?.data[property.id] ?? property.default,
    selectedInspectors,
    selectedStrokeColor,
    selectedTransformElement,
    selectedResizeOnlyElement,
    selectedScalableSelection,
    hoveredLockedElementPosition,
    remoteCanvasPointerPresences,
    viewportCursor,
    hostContext: () => hostContext,

    // per-shape queries
    articleStyle,
    findableShapes,
    accessibilityTree,
    accessibleTabStop,
    elementTagForShape,
    elementChromePosition,
    boxHandlePositions,
    selectionHandlePositions,
    selectionToolbarPosition,
    canTidySelection: () => tidyItems() != null,
    clearSelection,
    worldToScreen,

    // commands
    setActiveTool: (tool: CanvasToolId) => {
      state.activeTool = tool;
    },
    setToolProperty,
    setActiveElementColor,
    setActivePenColor,
    setSelectedElementColor,
    setSelectedStrokeColor,
    /** One undoable edit; locked shapes are left alone. */
    updateShapeData: (id: string, patch: Record<string, unknown>) =>
      doc.transact(() => hostContext.updateData(id, patch)),
    resizeShape,
    pickShapeLibraryItem,
    startPresenting,
    contextMenuEntries,
    closeMenu: () => {
      state.menu = null;
    },
    finishTextEdit,
    beginEditMode,
    /** Ends `mode` if it is still the one running, e.g. when its panel closes. */
    endEditMode: (mode: CanvasEditMode) => {
      if (state.editMode?.mode === mode) exitEditMode();
    },
    /** Mirrors the hidden input into the painted field. */
    updateTextEdit: (value: string, selectionStart: number, selectionEnd: number) => {
      const edit = state.textEdit;
      if (!edit) return;
      state.textEdit = { ...edit, value, selectionStart, selectionEnd };
      renderScene();
    },
    closeContextMenu: () => {
      state.contextMenuPos = null;
      contextMenuInsertWorld.current = null;
    },
    undo,
    redo,
    fitView: () => fitView(),
    lockSelectedElements,
    unlockHoveredElement,
    copySelectionToClipboard,
    cutSelectionToClipboard,
    pasteFromContextMenu,
    uploadFromContextMenu,
    deleteSelection,
    tidySelection,
    stopActiveEdit,
    setActiveEditorRef,

    // pointer / drag entry points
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

  // Page-level values live outside this host's revision counter, so the host
  // says once that it is on screen and wants repainting when any of them move.
  const unregister = registerCanvas(invalidate);

  return {
    /** The live view model the template reads. */
    view,
    mount,
    /** Marks the canvas dirty — host properties live outside the state proxy,
     * so writing one schedules nothing on its own. */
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
