import type * as Y from "yjs";
import { fragmentMarkdown, writeBodyMarkdown } from "#canvas-lib/document/bodyText.ts";
import { BODY_FIELD } from "#canvas-lib/document/format/object.ts";
import type { CanvasPoint } from "#canvas-lib/geometry.ts";
import type { TranslationKey } from "#canvas-lib/lang.ts";
import { canvasPlatform } from "#canvas-lib/platform.ts";
import type { LiveText } from "#canvas-lib/render/richText.ts";
import type { TextLayout } from "#canvas-lib/render/textLayout.ts";
import type { CanvasClientPoint, CanvasShape } from "./extensionApi.ts";
import {
  caretLines,
  caretRect,
  movedCaret,
  paragraphAt,
  positionAt,
  selectionRects,
  wordAt,
} from "./textEditing.ts";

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
  /** The history of the whole canvas, which edited text is part of. */
  undo: () => void;
  redo: () => void;
  removeShape: (shapeId: string) => void;
  selectShape: (shapeId: string) => void;
  setFormattingEditor: (editor: unknown | null) => void;

  /** Repaints the scene. */
  invalidate: () => void;
  /** Where a pointer is, relative to the element's unrotated frame. */
  localPoint: (shapeId: string, pointer: CanvasClientPoint) => CanvasPoint;

  reportSize: (shapeId: string, size: { width?: number; height?: number }) => void;
}

/** What the scene needs to know of the element that edits a shape. */
export interface CanvasActiveEditor extends HTMLElement {
  /** The text for the scene to paint, null until the editor holds it. */
  liveText?: LiveText | null;
  /** Whether the editor shows the text itself. */
  showsText?: boolean;
}

interface PlacedText {
  text: TextLayout;
  at: CanvasPoint;
  /** Room for a line, which can be wider than the text. */
  width: number;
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

export abstract class CanvasRichTextElement
  extends CanvasElementBase
  implements CanvasActiveEditor
{
  protected abstract readonly showHandle: boolean;
  protected abstract readonly removeWhenEmpty: boolean;
  protected readonly tracksSize: boolean = false;
  /** Lays the edited text out exactly as it is painted; null until its fonts are loaded. */
  protected abstract placeText(
    shape: CanvasShape,
    live: LiveText,
    invalidate: () => void,
  ): PlacedText | null;

  liveText: LiveText | null = null;
  showsText = false;

  private editorEl: RichTextEditorElementApi | null = null;
  private plainEditorEl: HTMLDivElement | null = null;
  private caretEl: HTMLDivElement | null = null;
  private pendingCaret: CanvasClientPoint | null = null;
  private caretFrame = 0;
  private placed: PlacedText | null = null;
  private lines: ReturnType<typeof caretLines> = [];
  private goal: number | null = null;

  set caret(value: CanvasClientPoint | null) {
    this.pendingCaret = value;
  }

  connectedCallback() {
    super.connectedCallback();
    this.caretFrame = requestAnimationFrame(() => this.placeCaret());
  }

  disconnectedCallback() {
    cancelAnimationFrame(this.caretFrame);
    this.liveText = null;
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

    const id = this.shapeData?.id;
    if (!id || !this.services)
      throw new Error("A rich-text element needs its shape and context");

    const editorTag = canvasPlatform().richText.editorTag;
    if (!editorTag) {
      const body = this.services.body(id);
      const editor = document.createElement("div");
      editor.className = "canvas-shape-textwrap canvas-plain-editor";
      editor.contentEditable = "true";
      editor.textContent =
        typeof this.shapeData?.data?.text === "string" ? this.shapeData.data.text : "";

      editor.addEventListener("input", () => {
        const currentId = this.shapeData?.id;
        if (!currentId) return;
        const text = editor.innerText.replace(/\n$/, "");
        writeBodyMarkdown(body, text);
        this.services?.updateData(currentId, { text });
      });
      editor.addEventListener("focus", () => {
        const currentId = this.shapeData?.id;
        if (currentId) this.services?.selectShape(currentId);
      });
      editor.addEventListener("blur", () => {
        const currentId = this.shapeData?.id;
        if (!currentId) return;
        if (this.removeWhenEmpty && editor.innerText.trim() === "") {
          this.services?.removeShape(currentId);
        }
      });
      editor.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          this.emit("exit-edit");
        }
      });
      editor.addEventListener("pointerdown", (event) => event.stopPropagation());
      this.appendChild(editor);
      this.plainEditorEl = editor;
      this.showsText = true;
    } else {
      const editor = document.createElement(editorTag) as RichTextEditorElementApi;
      editor.className = "canvas-shape-textwrap canvas-text-input";
      editor.setAttribute("headings", "");
      const fragment = this.services.body(id).getXmlFragment(BODY_FIELD);
      editor.fragment = fragment;

      editor.addEventListener("content-change", () => {
        const currentId = this.shapeData?.id;
        if (currentId)
          this.services?.updateData(currentId, { text: fragmentMarkdown(fragment) });
      });
      editor.addEventListener("editor-focus", () => {
        const currentId = this.shapeData?.id;
        if (!currentId) return;
        this.services?.selectShape(currentId);
        this.services?.setFormattingEditor(editor.editorInstance);
      });
      editor.addEventListener("editor-blur", (event) => {
        const currentId = this.shapeData?.id;
        if (!currentId) return;
        const value = String((event as CustomEvent).detail ?? "");
        if (this.removeWhenEmpty && value.trim() === "")
          this.services?.removeShape(currentId);
      });
      editor.addEventListener("editor-keydown", (event) => {
        const key = (event as CustomEvent<KeyboardEvent>).detail;
        const name = key.key.toLowerCase();
        if ((key.metaKey || key.ctrlKey) && !key.altKey && (name === "z" || name === "y")) {
          key.preventDefault();
          if (name === "y" || key.shiftKey) this.services?.redo();
          else this.services?.undo();
          return;
        }
        if (editor.isMentionSuggestionOpen()) return;
        if (key.key === "Escape") this.emit("exit-edit");
        else this.moveCaret(key);
      });
      const caret = document.createElement("div");
      caret.className = "canvas-text-carets";
      this.handlePointers(caret, editor);
      this.append(editor, caret);
      this.editorEl = editor;
      this.caretEl = caret;
    }
  }

  protected update() {
    if (this.liveText) this.showText(this.liveText);
  }

  /** The canvas paints the text; this only adds the caret and the selection. */
  private showText(live: LiveText) {
    const { shapeData: shape, services, caretEl } = this;
    const editor = this.editorEl?.editorInstance;
    if (!shape || !services || !caretEl || !editor) return;
    if (live !== this.liveText) {
      this.liveText = live;
      services.invalidate();
    }
    this.placed = this.placeText(shape, live, () => {
      if (this.isConnected) this.update();
    });
    if (!this.placed) return;
    const { text, at, width } = this.placed;
    this.lines = caretLines(text.lines, editor);
    if (this.tracksSize) {
      const size = { width: Math.ceil(text.width), height: Math.ceil(text.height) };
      services.reportSize(shape.id, size);
    }
    Object.assign(caretEl.style, {
      left: `${at.x}px`,
      top: `${at.y}px`,
      width: `${width}px`,
      height: `${text.height}px`,
    });
    const { from, to, head, empty } = editor.state.selection;
    const marks = selectionRects(this.lines, from, to).map((rect) => ({
      rect,
      name: "canvas-text-selection",
    }));
    if (empty && this.lines.length > 0)
      marks.push({ rect: caretRect(this.lines, head), name: "canvas-text-caret" });
    caretEl.replaceChildren(
      ...marks.map(({ rect, name }) => {
        const mark = document.createElement("div");
        mark.className = name;
        Object.assign(mark.style, {
          left: `${rect.x}px`,
          top: `${rect.y}px`,
          width: empty ? "" : `${rect.width}px`,
          height: `${rect.height}px`,
        });
        return mark;
      }),
    );
  }

  private select(anchor: number, head: number) {
    const editor = this.editorEl?.editorInstance;
    if (!editor) throw new Error("The rich-text editor did not mount");
    editor.commands.setTextSelection({ from: anchor, to: head });
  }

  private textPoint(pointer: CanvasClientPoint) {
    const { shapeData: shape, services, placed, lines } = this;
    if (!shape || !services || !placed || lines.length === 0) return null;
    const point = services.localPoint(shape.id, pointer);
    return { x: point.x - placed.at.x, y: point.y - placed.at.y };
  }

  private handlePointers(caretEl: HTMLDivElement, editorEl: RichTextEditorElementApi) {
    const position = (event: MouseEvent) => {
      const point = this.textPoint(event);
      return point && positionAt(this.lines, point);
    };
    const mounted = () => {
      const editor = editorEl.editorInstance;
      if (!editor) throw new Error("The rich-text editor did not mount");
      return editor;
    };
    // Keeps the focus in the editor.
    caretEl.addEventListener("mousedown", (event) => event.preventDefault());
    caretEl.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
      const point = this.textPoint(event);
      if (event.button !== 0 || !point) return;
      const editor = mounted();
      if (!editor.isFocused) editor.view.focus();
      const checkbox = this.placed?.text.checkboxes.find(
        ({ x, y, size }) =>
          point.x >= x && point.x <= x + size && point.y >= y && point.y <= y + size,
      );
      if (checkbox) {
        const inputs = this.liveText?.root.querySelectorAll<HTMLInputElement>(
          "input[type=checkbox]",
        );
        inputs?.[checkbox.index].click();
        return;
      }
      this.goal = null;
      const pos = positionAt(this.lines, point);
      this.select(event.shiftKey ? editor.state.selection.anchor : pos, pos);
      caretEl.setPointerCapture(event.pointerId);
    });
    caretEl.addEventListener("pointermove", (event) => {
      if (!caretEl.hasPointerCapture(event.pointerId)) return;
      event.stopPropagation();
      const pos = position(event);
      const { state } = mounted();
      if (pos !== null && pos !== state.selection.head)
        this.select(state.selection.anchor, pos);
    });
    caretEl.addEventListener("click", (event) => {
      event.stopPropagation();
      const pos = position(event);
      if (event.detail < 2 || pos === null) return;
      const editor = mounted();
      const { from, to } = (event.detail === 2 ? wordAt : paragraphAt)(editor, pos);
      this.select(from, to);
    });
    caretEl.addEventListener("dblclick", (event) => event.stopPropagation());
  }

  /** Moves the caret by the painted lines, which the browser's own can differ from. */
  private moveCaret(event: KeyboardEvent) {
    const editor = this.editorEl?.editorInstance;
    if (!editor || this.lines.length === 0) return;
    const { anchor, head } = editor.state.selection;
    const goal = this.goal ?? caretRect(this.lines, head).x;
    const moved = movedCaret(this.lines, event, head, goal);
    this.goal = moved?.vertical ? goal : null;
    if (!moved) return;
    event.preventDefault();
    this.select(event.shiftKey ? anchor : moved.pos, moved.pos);
  }

  focus(options?: FocusOptions) {
    (this.editorEl ?? this.plainEditorEl)?.focus(options);
  }

  private placeCaret() {
    if (this.plainEditorEl) {
      this.plainEditorEl.focus();
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(this.plainEditorEl);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      return;
    }
    const editor = this.editorEl?.editorInstance;
    if (!editor) throw new Error("The rich-text editor did not mount");
    const showCurrent = () => this.showText({ root: editor.view.dom });
    editor.on("transaction", showCurrent);
    showCurrent();
    const at = this.pendingCaret;
    this.pendingCaret = null;
    const point = at && this.textPoint(at);
    editor
      .chain()
      .focus(point ? positionAt(this.lines, point) : "end")
      .run();
  }
}
