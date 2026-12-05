import { render } from "lit-html";
import type * as Y from "yjs";
import type { CanvasTransport } from "#canvas/document/canvasSync.ts";
import type { CanvasDomRefs, CanvasView } from "#canvas/runtime/controller.ts";
import {
  type CanvasController,
  createCanvasController,
} from "#canvas/runtime/controller.ts";
import type { CollaborationPresenceProfile } from "#composeables/useCollaboration.ts";
import type { CanvasPresenceState } from "#editor/collaboration.ts";
import "#canvas/ui/PresenceCursorElement.ts";
// The stylesheet for the light-DOM tree this element builds. Imported here
// rather than in the controller: the controller is logic, and is only ever
// loaded through this module anyway.
import "#canvas/ui/canvas.css";
import { html, nothing, type TemplateResult } from "lit-html";
import { classMap } from "lit-html/directives/class-map.js";
import { guard } from "lit-html/directives/guard.js";
import { ifDefined } from "lit-html/directives/if-defined.js";
import { ref } from "lit-html/directives/ref.js";
import { repeat } from "lit-html/directives/repeat.js";
import { styleMap } from "lit-html/directives/style-map.js";
import { unsafeSVG } from "lit-html/directives/unsafe-svg.js";
import { html as staticHtml, unsafeStatic } from "lit-html/static.js";
import type { CanvasCollaborationFactory } from "#canvas/document/collaboration.ts";
import type { DocumentPreviewSource } from "#canvas/extensions/documentLink.ts";
import type { CanvasUploader } from "#canvas/extensions/media.ts";
import type { CanvasAccessibleNode } from "#canvas/runtime/accessibility.ts";
import { HostElement } from "#canvas/runtime/elementBase.ts";
import type {
  CanvasElementExtension,
  CanvasShape,
  CanvasToolExtension,
} from "#canvas/runtime/extensionApi.ts";
import type { CanvasPlugins } from "#canvas/runtime/plugins.ts";
import { iconMarkup } from "#components/Icon.tsx";
import { getAvatarColor } from "#utils/avatarColor.ts";
import { browserLang, createTranslator } from "#utils/lang.ts";

const lang = browserLang();
const t = createTranslator(lang);

export const canvasHostTag = "vektor-canvas";

// Deliberately broad: a spurious frame is a no-op diff, a missing one is a
// canvas that stopped responding.
const INPUT_EVENTS = [
  "pointerdown",
  "pointerup",
  "pointermove",
  "pointercancel",
  "click",
  "dblclick",
  "contextmenu",
  "keydown",
  "keyup",
  "wheel",
  "input",
  "change",
  "focusin",
  "focusout",
  "drop",
  "dragover",
  "paste",
] as const;

/**
 * The canvas host, as a framework-free custom element.
 *
 * Follows the editor's precedent — `DocumentView extends HTMLElement`
 * (`editor/document.ts`) — and the lifecycle `CanvasElementBase` already
 * implements for the element bodies inside the canvas: light DOM, build once,
 * patch on change, coalesce work onto a microtask.
 *
 * Why the canvas sits outside the framework: the element bodies are already
 * custom elements, and the host is 3,700 lines of viewport maths, pointer
 * handling and sync wiring that needs no framework.
 *
 * Everything the canvas cannot resolve for itself — the current user, the space
 * role, the document's grid setting, an uploader — arrives as a property. The
 * canvas never reaches back into the app, which is what lets it outlive the
 * app's framework.
 *
 * Extends `HostElement` rather than `HTMLElement` directly: the class body is
 * evaluated at module load, `HTMLElement` does not exist during SSR, and this
 * module is reachable from the server render through the component adapter.
 */
export class CanvasHostElement extends HostElement {
  private controller: CanvasController | null = null;
  private renderQueued = false;
  private started = false;
  /** The transport the live controller syncs over. See `changed()`. */
  private boundTransport: CanvasTransport | undefined;

  private readonly dom: CanvasDomRefs = {
    viewport: null,
    scene: null,
    overlay: null,
    shapePopover: null,
    canvasToolbar: null,
    activeEditorElement: null,
  };

  /**
   * Properties, not attributes: a transport cannot be serialised into markup.
   * Single-word names because a template that lowercases kebab-cased bindings
   * reaches a single-word setter and silently misses a camelCase one.
   */
  spaceid = "";
  documentid: string | undefined;
  transport: CanvasTransport | undefined;
  currentuserid: string | undefined;
  cursorcolor = "#3b82f6";
  cursorcompanion: string | null = null;
  canedit = false;
  gridtype: string | undefined;
  uploadfile: CanvasUploader | undefined;
  createcollaboration: CanvasCollaborationFactory | undefined;
  documents: (() => DocumentPreviewSource[]) | undefined;
  spaces:
    | (() => ReadonlyArray<{ id: string; slug?: string | null }> | undefined)
    | undefined;
  save: ((snapshot: unknown) => Promise<unknown>) | undefined;
  error: ((message: string) => void) | undefined;
  onpresence: ((states: CanvasPresenceState[]) => void) | undefined;
  /** Receives the Y.Doc extensions share on this canvas, and null when it goes. */
  oncollaboration: ((ydoc: Y.Doc | null) => void) | undefined;
  plugins: CanvasPlugins | undefined;

  /**
   * Called after every frame this element paints.
   *
   * The canvas is immediate-mode and tracks nothing, so it cannot say *what*
   * changed — only that it drew. Solid chrome outside the element turns that
   * into a signal and lets its own memos decide whether anything it renders
   * actually moved.
   */
  onframe: (() => void) | undefined;

  #presence: CollaborationPresenceProfile<CanvasPresenceState>[] = [];
  #extensions: readonly CanvasElementExtension[] | undefined;
  #tools: readonly CanvasToolExtension[] | undefined;

  set presence(value: CollaborationPresenceProfile<CanvasPresenceState>[] | undefined) {
    this.#presence = value ?? [];
    this.hostPropertyChanged();
  }

  get presence(): CollaborationPresenceProfile<CanvasPresenceState>[] {
    return this.#presence;
  }

  set extensions(value: readonly CanvasElementExtension[] | undefined) {
    this.#extensions = value;
    this.hostPropertyChanged();
  }
  get extensions(): readonly CanvasElementExtension[] | undefined {
    return this.#extensions;
  }

  set tools(value: readonly CanvasToolExtension[] | undefined) {
    this.#tools = value;
    this.hostPropertyChanged();
  }
  get tools(): readonly CanvasToolExtension[] | undefined {
    return this.#tools;
  }

  /**
   * Call after writing several properties at once.
   *
   * Plain fields cannot notify on their own; the shell sets a batch and then
   * says so. The render is still microtask-batched, so saying so twice costs
   * one render.
   */
  changed(): void {
    // A new transport is a new canvas, and the controller is bound to one for
    // its whole life. Keyed on the transport, not `documentid`, which changes
    // first — restarting on the mismatched pair writes the old shapes into the new canvas.
    if (this.started && this.transport !== this.boundTransport) this.stop();

    // Also the start signal. The shell sets `transport` after the element is in the
    // document, so `connectedCallback` alone is too early — whichever of the
    // two happens last is the one that starts the canvas.
    this.start();
    this.hostPropertyChanged();
  }

  /**
   * A host property changed, so the canvas needs another frame.
   *
   * Host properties sit on the element rather than in the controller's state
   * proxy, so writing one does not mark the canvas dirty by itself.
   */
  private hostPropertyChanged(): void {
    this.controller?.invalidate();
    this.requestRender();
  }

  connectedCallback(): void {
    this.start();
  }

  /**
   * Deliberately does **not** tear down.
   *
   * A parent reordering its children disconnects and reconnects this element,
   * and rebuilding on every reconnect would destroy the sync wiring and every
   * element body inside — the same trap `CanvasElementBase` documents. Teardown
   * belongs in an explicit `destroy()`, not in a callback that fires on a move.
   */
  disconnectedCallback(): void {}

  private start(): void {
    const transport = this.transport;
    if (this.started || !transport) return;
    const plugins = this.plugins;
    if (!plugins) throw new Error("Set `plugins` on the canvas before `transport`");
    this.started = true;
    this.boundTransport = transport;

    // Getters, not a snapshot: the reactions compare each of these against the
    // previous flush, so a property the shell rewrites later has to be visible
    // through the same reference the controller captured at construction.
    const element = this;
    this.controller = createCanvasController(
      {
        get spaceId() {
          return element.spaceid;
        },
        get documentId() {
          return element.documentid;
        },
        transport,
        get presenceProfiles() {
          return element.#presence;
        },
        get extensions() {
          return element.#extensions;
        },
        get tools() {
          return element.#tools;
        },
        plugins,
        get currentUserId() {
          return element.currentuserid;
        },
        get cursorColor() {
          return element.cursorcolor;
        },
        get canEdit() {
          return element.canedit;
        },
        get cursorCompanion() {
          return element.cursorcompanion;
        },
        get gridType() {
          return element.gridtype;
        },
        get documents() {
          return element.documents?.() ?? [];
        },
        get spaces() {
          return element.spaces?.();
        },
        get uploadFile() {
          return element.uploadfile;
        },
        get createCollaboration() {
          return element.createcollaboration;
        },
        save: (snapshot) => element.save?.(snapshot) ?? Promise.resolve(),
        error: (message) => element.error?.(message),
        presenceChanged: (states) => element.onpresence?.(states),
        collaborationChanged: (ydoc) => element.oncollaboration?.(ydoc),
        requestRender: () => element.requestRender(),
      },
      this.dom,
      lang,
    );

    // Idempotent on a restart: same type, listener and capture flag.
    this.watchInput();

    // First paint has to happen before mount: the controller measures the
    // viewport and attaches observers to the canvas layers, and none of those
    // elements exist until the template has run once.
    this.renderNow();
    this.controller.mount();
    this.renderNow();
  }

  /**
   * One listener per event type, so no write site can forget to ask for a frame.
   * Capture phase: chrome inside the canvas calls `stopPropagation`, which would
   * hide those interactions from a bubble listener, and the render is batched
   * onto a microtask so asking early still paints after the handlers.
   */
  private watchInput(): void {
    for (const type of INPUT_EVENTS) {
      this.addEventListener(type, this.boundRequestRender, { capture: true });
    }
  }

  private readonly boundRequestRender = () => this.requestRender();

  /**
   * Ask for a frame from outside the element.
   *
   * The Solid chrome renders beside this element, not inside it, so its clicks
   * never reach the capture listener above — it says so itself instead.
   */
  requestFrame(): void {
    this.requestRender();
  }

  private requestRender(): void {
    if (this.renderQueued || !this.controller) return;
    this.renderQueued = true;
    queueMicrotask(() => {
      this.renderQueued = false;
      this.renderNow();
    });
  }

  private renderNow(): void {
    const controller = this.controller;
    if (!controller) return;
    controller.flush();
    render(canvasTemplate(controller.view, this.dom), this);
    controller.afterRender();
    this.onframe?.();
  }

  /**
   * The view model the chrome reads.
   *
   * Null until the element starts. The Solid chrome rendered beside this
   * element reads state through here and calls commands on it, the same object
   * the lit template inside gets.
   */
  get view(): CanvasView | null {
    return this.controller?.view ?? null;
  }

  /**
   * Drop the controller, keep the tree it painted. lit's render state lives on
   * this element, so clearing the children would leave it patching detached
   * nodes; the next `start()` renders over the same tree instead.
   */
  private stop(): void {
    this.controller?.destroy();
    this.controller = null;
    this.started = false;
    this.boundTransport = undefined;
  }

  /** Explicit teardown. Not called on disconnect — see `disconnectedCallback`. */
  destroy(): void {
    this.stop();
    this.replaceChildren();
  }
}

if (
  typeof customElements !== "undefined" &&
  typeof HTMLElement !== "undefined" &&
  !customElements.get(canvasHostTag)
) {
  customElements.define(canvasHostTag, CanvasHostElement);
}

// --- the lit template ------------------------------------------------------
// Here because `renderNow()` above is its only caller.

/**
 * The canvas shell, as lit-html.
 *
 * Note that `<canvas-presence-cursor>` takes `x`/`y`/`name`/`companion-id` as
 * *attributes* — it declares them in `observedAttributes` and reads them with
 * `getAttribute`. A lit `.x=` property binding sets a field it never looks at,
 * which leaves every cursor at the origin and its cosmetic companion with
 * nothing to follow.
 *
 * Two rendering choices here are load-bearing:
 *
 * 1. Shape articles are rendered with `repeat()` keyed by shape id. lit's
 *    default list handling patches by index, which would move a shape's data
 *    onto a different element on every reorder — and shapes reorder constantly,
 *    since a drag bumps `updatedAt`. `repeat()` moves the DOM node instead,
 *    which is what keeps the element bodies (and their focus, editors and
 *    upload state) alive across a move.
 * 2. Varying element tags go through `lit-html/static.js`. A lit template is
 *    identified by its string literal, so a tag name that varies cannot be an
 *    ordinary binding — `unsafeStatic` makes the tag part of the literal, and a
 *    different tag produces a different template and therefore a fresh element,
 *    which is the required behaviour when a shape changes type.
 */

const svgIcon = (markup: string, className = "svg-icon") =>
  html`<div class=${className} aria-hidden="true">${unsafeSVG(markup)}</div>`;

// Editors whose session props were assigned; lit re-runs `ref` every render.
const mountedEditors = new WeakSet<Element>();

/** Keeps chrome clicks away from the viewport's marquee selection. */
const stopPointer = (event: Event) => event.stopPropagation();

/** How far outside a corner the invisible rotation target sits, in CSS pixels. */
const ROTATION_ZONE_OFFSET = 18;

/**
 * One shape article.
 *
 * The two branches build a differently-tagged custom element, so each is wrapped
 * built with a static tag, so a shape that changes type gets a new element
 * rather than a `<canvas-geo>` patched into a `<canvas-link>`.
 */
function shapeArticle(view: CanvasView, shape: CanvasShape) {
  const tag = view.elementTagForShape(shape);
  const session = view.state.activeEditSession;

  let body: unknown = nothing;
  if (tag) {
    const element = unsafeStatic(tag);
    body = staticHtml`<${element}
      .shape=${shape}
      .context=${view.hostContext()}
      @request-drag=${(event: Event) =>
        view.startElementDrag(shape, (event as CustomEvent).detail)}
    ></${element}>`;
  } else if (session?.shapeId === shape.id && session.tag) {
    // A shape being edited in place mounts its extension's live editor; at rest
    // it is painted. The session's props are type-erased and vary per editor,
    // so they are assigned on mount rather than bound — lit has no spread.
    const element = unsafeStatic(session.tag);
    body = staticHtml`<${element}
      class=${ifDefined(session.className)}
      ${ref((instance) => {
        if (instance && !mountedEditors.has(instance)) {
          mountedEditors.add(instance);
          Object.assign(instance, session.props ?? {});
        }
        view.setActiveEditorRef(instance ?? null);
      })}
      .shape=${shape}
      .context=${view.hostContext()}
      @request-drag=${(event: Event) =>
        view.startElementDrag(shape, (event as CustomEvent).detail)}
      @drag-start=${(event: Event) =>
        view.startElementDrag(shape, (event as CustomEvent).detail[0])}
      @exit-edit=${() => view.stopActiveEdit()}
    ></${element}>`;
  }

  return html`
    <article
      class=${classMap({
        "canvas-shape": true,
        [shape.type]: true,
        selected: view.state.selectedIds.has(shape.id),
      })}
      style=${styleMap(view.articleStyle(shape))}
      data-shape-id=${shape.id}
    >
      ${body}
    </article>
  `;
}

/**
 * The grab handles around the selection.
 *
 * One block for both stores: whether the selected thing is a shape or a stamped
 * ink primitive is a question its `CanvasElementHandle` already answers, so the
 * markup only asks what the element can be transformed into.
 */
function transformControls(view: CanvasView) {
  // A shape being edited point by point is reshaped by its points, not its box.
  if (view.state.editMode) return nothing;
  const transformElement = view.selectedTransformElement();
  const resizeElement = view.selectedResizeOnlyElement();
  const scalable = view.selectedScalableSelection();
  const element = transformElement ?? resizeElement;
  const boxHandles = element ? view.boxHandlePositions(element) : [];
  const selectionHandles = scalable
    ? view.selectionHandlePositions(scalable.bounds)
    : [];
  // Figma lets a rotated corner be grabbed just outside the box, where the
  // cursor turns into a rotate arrow, instead of drawing a rotation handle.
  const rotateZones =
    transformElement && boxHandles.length > 0
      ? (() => {
          const center = boxHandles.reduce(
            (point, { at }) => ({ x: point.x + at.x, y: point.y + at.y }),
            { x: 0, y: 0 },
          );
          center.x /= boxHandles.length;
          center.y /= boxHandles.length;
          return boxHandles.map(({ at }) => {
            const dx = at.x - center.x;
            const dy = at.y - center.y;
            const distance = Math.hypot(dx, dy) || 1;
            return {
              x: at.x + (dx / distance) * ROTATION_ZONE_OFFSET,
              y: at.y + (dy / distance) * ROTATION_ZONE_OFFSET,
            };
          });
        })()
      : [];

  return html`
    ${
      element
        ? html`<div class="canvas-transform-controls">
            ${rotateZones.map(
              (at) => html`<button
                type="button"
                class="canvas-rotate-zone"
                aria-label=${`${t("Rotate")} ${element.type}`}
                style=${styleMap(handleAt(at))}
                @pointerdown=${(event: PointerEvent) => {
                  event.stopPropagation();
                  view.startRotation(element, event);
                }}
              ></button>`,
            )}
            ${boxHandles.map(
              ({ handle, at }) => html`<button
                type="button"
                class="canvas-box-handle"
                aria-label=${`${t("Resize")} ${element.type}`}
                style=${styleMap({
                  ...handleAt(at),
                  cursor: `${handleCursor(handle)}-resize`,
                })}
                @pointerdown=${(event: PointerEvent) => {
                  event.stopPropagation();
                  view.startResize(element, event, handle);
                }}
              ></button>`,
            )}
          </div>`
        : nothing
    }
    ${
      scalable
        ? html`<div class="canvas-transform-controls">
            ${selectionHandles.map(
              ({ handle, at }) => html`<button
                type="button"
                class="canvas-box-handle"
                aria-label=${t("Scale selection")}
                style=${styleMap({
                  ...handleAt(at),
                  cursor: `${handleCursor(handle)}-resize`,
                })}
                @pointerdown=${(event: PointerEvent) => {
                  event.stopPropagation();
                  view.startSelectionScale(scalable, event, handle);
                }}
              ></button>`,
            )}
          </div>`
        : nothing
    }
  `;
}

/** Actions for a multi-selection, floating above its box. */
function selectionToolbar(view: CanvasView) {
  const position = view.selectionToolbarPosition();
  if (!position) return nothing;
  const action = (label: string, icon: unknown, run: () => void) => html`
    <button
      type="button"
      class="canvas-selection-action"
      aria-label=${label}
      data-tooltip=${label}
      @click=${run}
    >
      ${icon}
    </button>
  `;
  return html`
    <div
      class="canvas-selection-toolbar"
      role="toolbar"
      aria-label=${t("Selection")}
      style=${styleMap({ transform: `translate(${position.x}px, ${position.y}px)` })}
      @pointerdown=${stopPointer}
    >
      ${
        view.canTidySelection()
          ? html`${action(
              t("Tidy up"),
              svgIcon(iconMarkup("tidy-up"), "svg-icon canvas-selection-icon"),
              () => view.tidySelection(),
            )}<div class="canvas-selection-rule"></div>`
          : nothing
      }
      ${action(
        t("Cut"),
        html`<svg class="canvas-selection-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="m8.5 7.5 11 8M8.5 16.5l11-8"/></svg>`,
        () => view.cutSelectionToClipboard(),
      )}
      ${action(
        t("Delete"),
        html`<svg class="canvas-selection-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V7M6.5 7l.8 12.1A1.5 1.5 0 0 0 8.8 20.5h6.4a1.5 1.5 0 0 0 1.5-1.4L17.5 7M10 11v6M14 11v6"/></svg>`,
        () => view.deleteSelection(),
      )}
      ${action(
        t("Clear selection"),
        html`<svg class="canvas-selection-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8.5V5.5A1.5 1.5 0 0 1 5.5 4h3M15.5 4h3A1.5 1.5 0 0 1 20 5.5v3M20 15.5v3a1.5 1.5 0 0 1-1.5 1.5h-3M8.5 20h-3A1.5 1.5 0 0 1 4 18.5v-3"/><path d="m9 9 6 6M15 9l-6 6"/></svg>`,
        () => view.clearSelection(),
      )}
    </div>
  `;
}

function handleCursor(handle: { x: number; y: number }) {
  if (handle.x === 0) return "ns";
  if (handle.y === 0) return "ew";
  return handle.x === handle.y ? "nwse" : "nesw";
}

const handleAt = (point: { x: number; y: number }) => ({
  left: `${point.x}px`,
  top: `${point.y}px`,
});

// Stable, so lit calls it once per input rather than on every render. A frame
// later, so the double-click that opened the edit has settled first.
const focusCapture = (element: Element | undefined) => {
  if (!(element instanceof HTMLInputElement)) return;
  requestAnimationFrame(() => {
    element.focus({ preventScroll: true });
    element.select();
  });
};

/**
 * The invisible input behind a painted text edit. It owns keys, IME and the
 * selection; the element paints what it holds, so nothing floats over the canvas.
 */
function textCapture(view: CanvasView) {
  const edit = view.state.textEdit;
  if (!edit) return nothing;
  const sync = (input: HTMLInputElement) =>
    view.updateTextEdit(input.value, input.selectionStart ?? 0, input.selectionEnd ?? 0);
  return html`
    <input
      class="canvas-text-capture"
      aria-label=${t(edit.label)}
      value=${edit.value}
      ${ref(focusCapture)}
      @input=${(event: Event) => sync(event.currentTarget as HTMLInputElement)}
      @select=${(event: Event) => sync(event.currentTarget as HTMLInputElement)}
      @keydown=${(event: KeyboardEvent) => {
        event.stopPropagation();
        if (event.key === "Enter") return view.finishTextEdit(true);
        if (event.key === "Escape") return view.finishTextEdit(false);
        // Caret keys move the selection after this handler runs.
        const input = event.currentTarget as HTMLInputElement;
        requestAnimationFrame(() => sync(input));
      }}
      @blur=${() => view.finishTextEdit(true)}
    />
  `;
}

function chromeMenu(view: CanvasView) {
  const menu = view.state.menu;
  if (!menu) return nothing;
  return html`
    <div
      class="canvas-menu"
      role="menu"
      style=${styleMap({ transform: `translate(${menu.pos.x}px, ${menu.pos.y}px)` })}
      @pointerdown=${stopPointer}
    >
      ${menu.entries.map(
        (entry) => html`
          <button
            type="button"
            role="menuitem"
            class=${classMap({ "canvas-menu-item": true, active: entry.checked === true })}
            @click=${() => {
              view.closeMenu();
              entry.run();
            }}
          >
            ${entry.label}
          </button>
        `,
      )}
    </div>
  `;
}

function contextMenu(view: CanvasView) {
  const position = view.state.contextMenuPos;
  if (!position) return nothing;
  const hasSelection = view.state.selectedIds.size > 0;
  // Per-type entries contributed by the selected shape's extension. Read once
  // per open rather than per button, since the hook may inspect live state.
  const extensionEntries = view.contextMenuEntries();
  const run = (action: () => void) => () => {
    action();
    view.closeContextMenu();
  };

  return html`
    <div
      class="canvas-context-menu"
      style=${styleMap({ transform: `translate(${position.x}px, ${position.y}px)` })}
      @pointerdown=${stopPointer}
    >
      ${
        hasSelection
          ? html`
              <button
                type="button"
                class="canvas-tool"
                aria-label=${t("Lock")}
                @click=${run(() => view.lockSelectedElements())}
              >
                ${svgIcon(iconMarkup("lock-element"), "svg-icon canvas-tool-icon")}
              </button>
              <span class="canvas-divider"></span>
              <button
                type="button"
                class="canvas-tool"
                aria-label=${t("Copy")}
                @click=${run(() => view.copySelectionToClipboard())}
              >
                ${svgIcon(iconMarkup("copy"), "svg-icon canvas-tool-icon")}
              </button>
              <button
                type="button"
                class="canvas-tool"
                aria-label=${t("Cut")}
                @click=${run(() => view.cutSelectionToClipboard())}
              >
                ${svgIcon(iconMarkup("cut"), "svg-icon canvas-tool-icon")}
              </button>
              <span class="canvas-divider"></span>
            `
          : nothing
      }
      <button
        type="button"
        class="canvas-tool"
        aria-label=${t("Paste")}
        @click=${() => view.pasteFromContextMenu()}
      >
        ${svgIcon(iconMarkup("paste"), "svg-icon canvas-tool-icon")}
      </button>
      <button
        type="button"
        class="canvas-tool"
        aria-label=${t("Upload file")}
        @click=${() => view.uploadFromContextMenu()}
      >
        ${svgIcon(iconMarkup("upload-file"), "svg-icon canvas-tool-icon")}
      </button>
      ${
        extensionEntries.length > 0
          ? html`
              <span class="canvas-divider"></span>
              ${extensionEntries.map(
                (entry) => html`
                  <button
                    type="button"
                    class=${entry.danger ? "canvas-tool danger" : "canvas-tool"}
                    aria-label=${t(entry.label)}
                    @click=${run(() => entry.run())}
                  >
                    ${svgIcon(entry.icon, "svg-icon canvas-tool-icon")}
                  </button>
                `,
              )}
            `
          : nothing
      }
      ${
        hasSelection
          ? html`
              <span class="canvas-divider"></span>
              <button
                type="button"
                class="canvas-tool danger"
                aria-label=${t("Delete")}
                @click=${run(() => view.deleteSelection())}
              >
                ${svgIcon(iconMarkup("delete-element"), "svg-icon canvas-tool-icon")}
              </button>
            `
          : nothing
      }
    </div>
  `;
}

/**
 * The painted elements as an ARIA tree, rendered as the scene canvas's fallback
 * content: never drawn, but exposed to assistive tech and focusable.
 */
function accessibilityTree(view: CanvasView) {
  const tabStop = view.accessibleTabStop();
  const item = (node: CanvasAccessibleNode): TemplateResult => {
    return html`<li
      role="treeitem"
      tabindex=${node.id === tabStop ? 0 : -1}
      aria-label=${node.label}
      aria-selected=${view.state.selectedIds.has(node.id)}
      aria-expanded=${ifDefined(node.children.length > 0 ? "true" : undefined)}
      aria-disabled=${ifDefined(node.locked ? "true" : undefined)}
      data-element-id=${node.id}
    >
      ${
        node.children.length > 0
          ? html`<ul role="group">${repeat(node.children, (child) => child.id, item)}</ul>`
          : nothing
      }
    </li>`;
  };
  return html`<ul
    role="tree"
    aria-label=${t("Canvas")}
    aria-multiselectable="true"
    @focusin=${(event: FocusEvent) => view.handleAccessibilityFocus(event)}
    @keydown=${(event: KeyboardEvent) => view.handleAccessibilityKey(event)}
  >
    ${repeat(view.accessibilityTree(), (node) => node.id, item)}
  </ul>`;
}

export function canvasTemplate(view: CanvasView, dom: CanvasDomRefs): TemplateResult {
  const transform = view.transform();
  const lockPosition = view.hoveredLockedElementPosition();
  const localPointer = view.state.localPointerScreen;

  return html`
    <div class=${classMap({ "canvas-root": true, "is-dark": view.state.isDarkMode })}>
      <div
        class="canvas-viewport"
        tabindex="-1"
        style=${styleMap({ cursor: view.viewportCursor() })}
        ${ref((element) => {
          dom.viewport = (element as HTMLElement) ?? null;
        })}
        @contextmenu=${(event: MouseEvent) => view.handleContextMenu(event)}
        @pointerdown=${(event: PointerEvent) => view.handleViewportPointerDown(event)}
        @keydown=${(event: KeyboardEvent) => view.handleViewportKey(event)}
        @pointercancel=${(event: PointerEvent) => view.handlePointerCancel(event)}
        @pointerleave=${() => view.handlePointerLeave()}
        @dblclick=${(event: MouseEvent) => view.handleViewportDoubleClick(event)}
        @dragover=${(event: DragEvent) => view.handleDragOver(event)}
        @drop=${(event: DragEvent) => view.handleDrop(event)}
      >
        <canvas
          class="canvas-scene"
          ${ref((element) => {
            dom.scene = (element as HTMLCanvasElement) ?? null;
          })}
        >
          ${guard(
            [
              view.accessibilityTree(),
              view.state.selectedIds,
              view.state.accessibleFocusId,
            ],
            () => accessibilityTree(view),
          )}
        </canvas>
        <canvas
          class="canvas-overlay"
          ${ref((element) => {
            dom.overlay = (element as HTMLCanvasElement) ?? null;
          })}
        ></canvas>

        <div
          class="canvas-world"
          style=${styleMap({
            transform: `translate(${transform.dx}px, ${transform.dy}px) scale(${transform.scale})`,
          })}
          @beforematch=${(event: Event) => view.handleBrowserFindMatch(event)}
        >
          ${repeat(
            view.domShapes(),
            (shape) => shape.id,
            (shape) => shapeArticle(view, shape),
          )}
          <ul class="canvas-text-mirror" aria-hidden="true">
            ${
              // World-space, under the transformed world: it only changes with
              // the shapes (and which one is edited as live DOM), not the camera,
              // and would otherwise be diffed on every pointer move.
              guard([view.state.shapes, view.state.activeEditSession], () =>
                repeat(
                  view.findableShapes(),
                  (item) => item.id,
                  (
                    item,
                  ) => html`<li data-shape-id=${item.id} style=${styleMap(item.style)}>
                    <div hidden="until-found" data-find-shape-id=${item.id}>${item.text}</div>
                  </li>`,
                ),
              )
            }
          </ul>
          ${repeat(
            view.uploadPlaceholders(),
            (placeholder) => placeholder.id,
            (placeholder) => html`
              <div
                class="canvas-upload-placeholder"
                style=${styleMap({
                  left: `${placeholder.x}px`,
                  top: `${placeholder.y}px`,
                  width: `${placeholder.width}px`,
                  height: `${placeholder.height}px`,
                })}
              >
                <div class="canvas-upload-spinner" aria-hidden="true"></div>
                <div class="canvas-upload-name">${placeholder.filename}</div>
              </div>
            `,
          )}
        </div>

        ${transformControls(view)}

        ${selectionToolbar(view)}

        ${
          lockPosition
            ? html`<button
                type="button"
                class="canvas-unlock-button"
                aria-label=${t("Unlock")}
                data-tooltip=${t("Unlock")}
                style=${styleMap({
                  transform: `translate(${lockPosition.x}px, ${lockPosition.y}px) translate(-50%, -50%)`,
                })}
                @pointerdown=${stopPointer}
                @click=${(event: Event) => {
                  event.stopPropagation();
                  view.unlockHoveredElement();
                }}
              >
                ${svgIcon(iconMarkup("unlock-element"))}
              </button>`
            : nothing
        }

        ${
          localPointer && view.cursorCompanion
            ? html`<canvas-presence-cursor
                hide-pointer
                hide-label
                companion-id=${view.cursorCompanion}
                x=${localPointer.x}
                y=${localPointer.y}
                style=${styleMap({ "--presence-color": view.cursorColor })}
              ></canvas-presence-cursor>`
            : nothing
        }

        ${repeat(
          view.remoteCanvasPointerPresences(),
          (presence) => presence.clientId,
          (presence) => {
            const pointer = presence.state?.pointer;
            if (!pointer) return nothing;
            const at = view.worldToScreen(pointer);
            return html`<canvas-presence-cursor
              class=${classMap({ "is-instant": view.state.isCameraMoving })}
              name=${ifDefined(presence.user.name)}
              companion-id=${ifDefined(presence.user.appearance?.cursorCompanion ?? undefined)}
              x=${at.x}
              y=${at.y}
              style=${styleMap({
                "--presence-color":
                  presence.state?.cursorColor ||
                  presence.user.color ||
                  getAvatarColor(presence.user.id),
              })}
            ></canvas-presence-cursor>`;
          },
        )}

        ${contextMenu(view)}
        ${chromeMenu(view)}
        ${textCapture(view)}
      </div>

      <document-toolbar
        variant="canvas"
        standalone
        ${ref((element) => {
          dom.canvasToolbar = (element as CanvasDomRefs["canvasToolbar"]) ?? null;
        })}
      ></document-toolbar>
    </div>
  `;
}
