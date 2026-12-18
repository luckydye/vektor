import type * as Y from "yjs";
import { BODY_FIELD } from "#canvas-lib/document/format/object.ts";
import type { TranslationKey } from "#canvas-lib/lang.ts";
import { canvasPlatform } from "#canvas-lib/platform.ts";
import type { CanvasShape } from "./extensionApi.ts";

export interface RichTextEditorElementApi extends HTMLElement {
  fragment: Y.XmlFragment | null;
  readonly editorInstance: import("@tiptap/core").Editor | null;
  focus(options?: FocusOptions): void;
  isMentionSuggestionOpen(): boolean;
}

export interface CanvasElementContext {
  t: (key: TranslationKey) => string;
  spaceId: string;
  wasDragged: () => boolean;

  updateData: (shapeId: string, patch: Record<string, unknown>) => void;
  body: (shapeId: string) => Y.Doc;
  removeShape: (shapeId: string) => void;
  selectShape: (shapeId: string) => void;
  setFormattingEditor: (editor: unknown | null) => void;

  reportSize: (shapeId: string, size: { width?: number; height?: number }) => void;
}

export const HostElement: typeof HTMLElement =
  typeof HTMLElement !== "undefined"
    ? HTMLElement
    : (class {} as unknown as typeof HTMLElement);

export function dragOnPointerDown(
  element: HTMLElement,
  emit: (event: PointerEvent) => void,
) {
  element.addEventListener("pointerdown", (event) => {
    event.stopPropagation();
    emit(event);
  });
}

export const CANVAS_ELEMENT_EVENTS = {
  requestDrag: "request-drag",
  documentClick: "document-click",
} as const;

export abstract class CanvasElementBase extends HostElement {
  protected shapeData: CanvasShape | null = null;
  protected services: CanvasElementContext | null = null;
  protected extra: unknown = null;
  private mounted = false;
  private renderQueued = false;

  set shape(value: CanvasShape | null) {
    this.shapeData = value;
    this.scheduleRender();
  }
  get shape(): CanvasShape | null {
    return this.shapeData;
  }

  set context(value: CanvasElementContext | null) {
    this.services = value;
    this.scheduleRender();
  }

  set data(value: unknown) {
    this.extra = value;
    this.scheduleRender();
  }

  connectedCallback() {
    this.style.display = "contents";
    this.flush();
  }

  disconnectedCallback() {}

  private scheduleRender() {
    if (!this.isConnected || this.renderQueued) return;
    this.renderQueued = true;
    queueMicrotask(() => {
      this.renderQueued = false;
      this.flush();
    });
  }

  private flush() {
    if (!this.shapeData) return;
    if (!this.mounted) {
      this.replaceChildren();
      this.mount();
      this.mounted = true;
    }
    this.update();
  }

  protected emit(name: string, detail?: unknown) {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }

  protected abstract mount(): void;
  protected abstract update(): void;
}

export abstract class CanvasRichTextElement extends CanvasElementBase {
  protected abstract readonly showHandle: boolean;
  protected abstract readonly removeWhenEmpty: boolean;
  protected readonly tracksSize: boolean = false;

  private editorEl: RichTextEditorElementApi | null = null;
  private pendingCaret: { clientX: number; clientY: number } | null = null;
  private sizeObserver: ResizeObserver | null = null;

  set caret(value: { clientX: number; clientY: number } | null) {
    this.pendingCaret = value;
  }

  protected mount() {
    if (this.showHandle) {
      const handle = document.createElement("div");
      handle.className = "canvas-shape-handle";
      handle.addEventListener("pointerdown", (event) => {
        event.stopPropagation();
        this.emit(CANVAS_ELEMENT_EVENTS.requestDrag, event);
      });
      this.appendChild(handle);
    }

    const editor = document.createElement(
      canvasPlatform().richText.editorTag,
    ) as RichTextEditorElementApi;
    editor.className = "canvas-shape-textwrap";
    editor.setAttribute("headings", "");
    const id = this.shapeData?.id;
    if (!id || !this.services)
      throw new Error("A rich-text element needs its shape and context");
    editor.fragment = this.services.body(id).getXmlFragment(BODY_FIELD);

    editor.addEventListener("content-change", (event) => {
      const id = this.shapeData?.id;
      if (id) this.services?.updateData(id, { text: (event as CustomEvent).detail });
    });
    editor.addEventListener("editor-focus", () => {
      const id = this.shapeData?.id;
      if (!id) return;
      this.services?.selectShape(id);
      this.services?.setFormattingEditor(editor.editorInstance);
    });
    editor.addEventListener("editor-blur", (event) => {
      const id = this.shapeData?.id;
      if (!id) return;
      const value = String((event as CustomEvent).detail ?? "");
      if (this.removeWhenEmpty && value.trim() === "") this.services?.removeShape(id);
    });
    editor.addEventListener("editor-keydown", (event) => {
      const key = (event as CustomEvent<KeyboardEvent>).detail;
      if (key.key === "Escape" && !editor.isMentionSuggestionOpen()) {
        this.emit("exit-edit");
      }
    });
    editor.addEventListener("pointerdown", (event) => event.stopPropagation());
    this.appendChild(editor);
    this.editorEl = editor;

    if (this.tracksSize && typeof ResizeObserver !== "undefined") {
      this.sizeObserver = new ResizeObserver(() => this.reportBoxSize());
      if (this.parentElement) this.sizeObserver.observe(this.parentElement);
      this.reportBoxSize();
    }

    requestAnimationFrame(() => {
      if (this.isConnected) this.placeCaret();
    });
  }

  disconnectedCallback() {
    this.sizeObserver?.disconnect();
    this.sizeObserver = null;
    super.disconnectedCallback();
  }

  private reportBoxSize() {
    const id = this.shapeData?.id;
    const box = this.parentElement;
    if (!id || !box || !this.services) return;
    if (box.offsetWidth === 0 || box.offsetHeight === 0) return;
    this.services.reportSize(id, {
      width: box.offsetWidth,
      height: box.offsetHeight,
    });
  }

  protected update() {}

  focus(options?: FocusOptions) {
    this.editorEl?.focus(options);
  }

  private placeCaret() {
    const editor = this.editorEl?.editorInstance;
    if (!editor) throw new Error("The rich-text editor did not mount");
    const at = this.pendingCaret;
    this.pendingCaret = null;
    const position = at
      ? editor.view.posAtCoords({ left: at.clientX, top: at.clientY })?.pos
      : undefined;
    editor
      .chain()
      .focus(position ?? "end")
      .run();
  }
}
