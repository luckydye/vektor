import { render } from "lit-html";
import type * as Y from "yjs";
import type { CanvasTransport } from "#canvas-lib/document/canvasSync.ts";
import {
  type CanvasPresenceProfile,
  type CanvasPresenceState,
  canvasPlatform,
} from "#canvas-lib/platform.ts";
import { localCanvasTransport } from "#canvas-lib/runtime/canvasDocument.ts";
import type {
  CanvasCommentDraft,
  CanvasDomRefs,
  CanvasView,
} from "#canvas-lib/runtime/controller.ts";
import {
  type CanvasController,
  createCanvasController,
} from "#canvas-lib/runtime/controller.ts";
import "./PresenceCursorElement.ts";
import "./canvas.css";
import { html, nothing, type TemplateResult } from "lit-html";
import { classMap } from "lit-html/directives/class-map.js";
import { guard } from "lit-html/directives/guard.js";
import { ifDefined } from "lit-html/directives/if-defined.js";
import { ref } from "lit-html/directives/ref.js";
import { repeat } from "lit-html/directives/repeat.js";
import { styleMap } from "lit-html/directives/style-map.js";
import { unsafeSVG } from "lit-html/directives/unsafe-svg.js";
import { html as staticHtml, unsafeStatic } from "lit-html/static.js";
import type { CanvasCollaborationFactory } from "#canvas-lib/document/collaboration.ts";
import type { DocumentPreviewSource } from "#canvas-lib/extensions/documentLink.ts";
import type { CanvasUploader } from "#canvas-lib/extensions/media.ts";
import { iconMarkup } from "#canvas-lib/icons.ts";
import type { CanvasAccessibleNode } from "#canvas-lib/runtime/accessibility.ts";
import { HostElement } from "#canvas-lib/runtime/elementBase.ts";
import type {
  CanvasElementExtension,
  CanvasShape,
  CanvasToolExtension,
} from "#canvas-lib/runtime/extensionApi.ts";
import { type CanvasPlugins, createCanvasPlugins } from "#canvas-lib/runtime/plugins.ts";

const t = (key: string) => canvasPlatform().translate(key);

export const canvasHostTag = "vektor-canvas";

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

export class CanvasHostElement extends HostElement {
  private controller: CanvasController | null = null;
  private renderQueued = false;
  private started = false;
  private boundTransport: CanvasTransport | undefined;

  private readonly dom: CanvasDomRefs = {
    viewport: null,
    scene: null,
    overlay: null,
    canvasToolbar: null,
    activeEditorElement: null,
  };

  spaceid = "";
  documentid: string | undefined;
  transport: CanvasTransport | undefined;
  currentuserid: string | undefined;
  cursorcolor = "#3b82f6";
  cursorcompanion: string | null = null;
  canedit = false;
  cancomment = false;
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
  oncollaboration: ((ydoc: Y.Doc | null) => void) | undefined;
  oncomment: ((draft: CanvasCommentDraft) => void) | undefined;
  plugins: CanvasPlugins | undefined;

  onframe: (() => void) | undefined;

  #presence: CanvasPresenceProfile[] = [];
  #extensions: readonly CanvasElementExtension[] | undefined;
  #tools: readonly CanvasToolExtension[] | undefined;

  set presence(value: CanvasPresenceProfile[] | undefined) {
    this.#presence = value ?? [];
    this.requestRender();
  }

  get presence(): CanvasPresenceProfile[] {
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

  changed(): void {
    if (this.started && this.transport && this.transport !== this.boundTransport) {
      this.stop();
    }

    if (this.isConnected) this.start();
    this.hostPropertyChanged();
  }

  private hostPropertyChanged(): void {
    this.controller?.invalidate();
    this.requestRender();
  }

  connectedCallback(): void {
    this.start();
  }

  disconnectedCallback(): void {}

  private start(): void {
    if (this.started) return;
    const transport = this.transport ?? localCanvasTransport();
    const plugins = this.plugins ?? createCanvasPlugins();
    this.started = true;
    this.boundTransport = transport;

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
        get canComment() {
          return element.cancomment;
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
        comment: (draft) => element.oncomment?.(draft),
        requestRender: () => element.requestRender(),
        get canvasRoot() {
          return element.parentElement;
        },
      },
      this.dom,
      "",
    );

    this.watchInput();

    this.renderNow();
    this.controller.mount();
    this.renderNow();
  }

  private watchInput(): void {
    for (const type of INPUT_EVENTS) {
      this.addEventListener(type, this.boundRequestRender, { capture: true });
    }
  }

  private readonly boundRequestRender = (event: Event) => {
    if (event.type === "pointermove" || event.type === "wheel") this.requestRender();
    else this.hostPropertyChanged();
  };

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

  get view(): CanvasView | null {
    return this.controller?.view ?? null;
  }

  private stop(): void {
    this.controller?.destroy();
    this.controller = null;
    this.started = false;
    this.boundTransport = undefined;
  }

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

const svgIcon = (markup: string, className = "svg-icon") =>
  html`<div class=${className} aria-hidden="true">${unsafeSVG(markup)}</div>`;

const mountedEditors = new WeakSet<Element>();

const stopPointer = (event: Event) => event.stopPropagation();

const ROTATION_ZONE_OFFSET = 18;

function shapeArticle(view: CanvasView, shape: CanvasShape) {
  const tag = view.elementTagForShape(shape);
  const session = view.state.activeEditSession;

  let body: unknown = nothing;
  if (tag) {
    const element = unsafeStatic(tag);
    body = staticHtml`<${element}
      .shape=${shape}
      .context=${view.hostContext()}
      .data=${view.elementData(shape)}
      @request-drag=${(event: Event) =>
        view.startElementDrag(shape, (event as CustomEvent).detail)}
    ></${element}>`;
  } else if (session?.shapeId === shape.id && session.tag) {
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

function transformControls(view: CanvasView) {
  if (view.state.editMode || view.state.propertyEdit) return nothing;
  const transformElement = view.selectedTransformElement();
  const resizeElement = view.selectedResizeOnlyElement();
  const scalable = view.selectedScalableSelection();
  const element = transformElement ?? resizeElement;
  const boxHandles = element ? view.boxHandlePositions(element) : [];
  const selectionHandles = scalable ? view.selectionHandlePositions(scalable.bounds) : [];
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

function selectionToolbar(view: CanvasView) {
  if (view.state.editMode || view.state.propertyEdit) return nothing;
  const position = view.selectionToolbarPosition();
  if (!position) return nothing;
  const action = (label: string, icon: unknown, run: () => void, busy = false) => html`
    <button
      type="button"
      class="canvas-selection-action"
      ?disabled=${busy}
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
        view.canCommentOnCanvas()
          ? html`${action(
              t("Comment with AI"),
              html`<svg class="canvas-selection-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 11.5a8.2 8.2 0 0 1-8.5 8.2 9.7 9.7 0 0 1-3.2-.6L3.5 21l1.8-4.6a8 8 0 0 1-1.3-4.9A8.2 8.2 0 0 1 12.5 3.3a8.2 8.2 0 0 1 8 8.2Z"/><path d="M12 7.8 13 10.3 15.5 11.3 13 12.3 12 14.8 11 12.3 8.5 11.3 11 10.3 12 7.8Z"/></svg>`,
              () => view.requestSelectionComment(),
            )}<div class="canvas-selection-rule"></div>`
          : nothing
      }
      ${action(
        t("Copy"),
        html`<svg class="canvas-selection-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M15 5H6a2 2 0 0 0-2 2v9"/></svg>`,
        () => view.copySelectionToClipboard(),
      )}
      ${action(
        t("Cut"),
        html`<svg class="canvas-selection-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="m8.5 7.5 11 8M8.5 16.5l11-8"/></svg>`,
        () => view.cutSelectionToClipboard(),
      )}
      ${
        view.canExportSections()
          ? action(
              view.state.exportingPdf ? t("Exporting PDF…") : t("Export as PDF"),
              svgIcon(iconMarkup("export-pdf"), "svg-icon canvas-selection-icon"),
              () => view.exportSelectedSections(),
              view.state.exportingPdf,
            )
          : nothing
      }
      ${action(
        t("Delete"),
        html`<svg class="canvas-selection-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V7M6.5 7l.8 12.1A1.5 1.5 0 0 0 8.8 20.5h6.4a1.5 1.5 0 0 0 1.5-1.4L17.5 7M10 11v6M14 11v6"/></svg>`,
        () => view.deleteSelection(),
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

const focusCapture = (element: Element | undefined) => {
  if (!(element instanceof HTMLInputElement)) return;
  requestAnimationFrame(() => {
    element.focus({ preventScroll: true });
    element.select();
  });
};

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
      data-canvas-wheel-scroll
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
        view.canCommentOnCanvas()
          ? html`<button
              type="button"
              class="canvas-selection-action"
              aria-label=${t("Comment with AI")}
              data-tooltip=${t("Comment with AI")}
              @click=${() => view.requestCommentAtContextMenu()}
            >
              <svg
                class="canvas-selection-icon"
                viewBox="0 0 24 24"
                aria-hidden="true"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M20.5 11.5a8.2 8.2 0 0 1-8.5 8.2 9.7 9.7 0 0 1-3.2-.6L3.5 21l1.8-4.6a8 8 0 0 1-1.3-4.9A8.2 8.2 0 0 1 12.5 3.3a8.2 8.2 0 0 1 8 8.2Z" />
                <path d="M12 7.8 13 10.3 15.5 11.3 13 12.3 12 14.8 11 12.3 8.5 11.3 11 10.3 12 7.8Z" />
              </svg>
            </button><div class="canvas-selection-rule"></div>`
          : nothing
      }
      ${
        hasSelection
          ? html`
              <button
                type="button"
                class="canvas-selection-action"
                aria-label=${t("Lock")}
                data-tooltip=${t("Lock")}
                @click=${run(() => view.lockSelectedElements())}
              >
                ${svgIcon(iconMarkup("lock-element"), "svg-icon canvas-selection-icon")}
              </button>
              <div class="canvas-selection-rule"></div>
              <button
                type="button"
                class="canvas-selection-action"
                aria-label=${t("Copy")}
                data-tooltip=${t("Copy")}
                @click=${run(() => view.copySelectionToClipboard())}
              >
                ${svgIcon(iconMarkup("copy"), "svg-icon canvas-selection-icon")}
              </button>
              <button
                type="button"
                class="canvas-selection-action"
                aria-label=${t("Cut")}
                data-tooltip=${t("Cut")}
                @click=${run(() => view.cutSelectionToClipboard())}
              >
                ${svgIcon(iconMarkup("cut"), "svg-icon canvas-selection-icon")}
              </button>
              <div class="canvas-selection-rule"></div>
            `
          : nothing
      }
      <button
        type="button"
        class="canvas-selection-action"
        aria-label=${t("Paste")}
        data-tooltip=${t("Paste")}
        @click=${() => view.pasteFromContextMenu()}
      >
        ${svgIcon(iconMarkup("paste"), "svg-icon canvas-selection-icon")}
      </button>
      ${
        view.canExportSections()
          ? html`<button
              type="button"
              class="canvas-selection-action"
              ?disabled=${view.state.exportingPdf}
              aria-label=${t("Export as PDF")}
              data-tooltip=${t("Export as PDF")}
              @click=${run(() => view.exportSelectedSections())}
            >
              ${svgIcon(iconMarkup("export-pdf"), "svg-icon canvas-selection-icon")}
            </button>`
          : nothing
      }
      ${
        extensionEntries.length > 0
          ? html`
              <div class="canvas-selection-rule"></div>
              ${extensionEntries.map(
                (entry) => html`
                  <button
                    type="button"
                    class=${
                      entry.danger
                        ? "canvas-selection-action danger"
                        : "canvas-selection-action"
                    }
                    aria-label=${t(entry.label)}
                    data-tooltip=${t(entry.label)}
                    @click=${run(() => entry.run())}
                  >
                    ${svgIcon(entry.icon, "svg-icon canvas-selection-icon")}
                  </button>
                `,
              )}
            `
          : nothing
      }
      ${
        hasSelection
          ? html`
              <div class="canvas-selection-rule"></div>
              <button
                type="button"
                class="canvas-selection-action danger"
                aria-label=${t("Delete")}
                data-tooltip=${t("Delete")}
                @click=${run(() => view.deleteSelection())}
              >
                ${svgIcon(iconMarkup("delete-element"), "svg-icon canvas-selection-icon")}
              </button>
            `
          : nothing
      }
    </div>
  `;
}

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

function canvasTemplate(view: CanvasView, dom: CanvasDomRefs): TemplateResult {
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
            [...view.mirroredContent(), view.state.accessibleFocusId],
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
            "--canvas-scale": String(transform.scale),
          })}
          @beforematch=${(event: Event) => view.handleBrowserFindMatch(event)}
        >
          ${repeat(
            view.domShapes(),
            (shape) => shape.id,
            (shape) => shapeArticle(view, shape),
          )}
          <ul class="canvas-text-mirror" aria-hidden="true">
            ${guard([view.mirroredContent()[0], view.state.activeEditSession], () =>
              repeat(
                view.findableShapes(),
                (item) => item.id,
                (item) => html`<li data-shape-id=${item.id} style=${styleMap(item.style)}>
                    <div hidden="until-found" data-find-shape-id=${item.id}>${item.text}</div>
                  </li>`,
              ),
            )}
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
                  canvasPlatform().avatarColor(presence.user.id),
              })}
            ></canvas-presence-cursor>`;
          },
        )}

        ${contextMenu(view)}
        ${chromeMenu(view)}
        ${textCapture(view)}
      </div>

      ${
        canvasPlatform().richText.toolbarTag
          ? staticHtml`<${unsafeStatic(
              canvasPlatform().richText.toolbarTag,
            )} variant="canvas" standalone ${ref((element) => {
              dom.canvasToolbar = (element as CanvasDomRefs["canvasToolbar"]) ?? null;
            })}></${unsafeStatic(canvasPlatform().richText.toolbarTag)}>`
          : nothing
      }
    </div>
  `;
}
