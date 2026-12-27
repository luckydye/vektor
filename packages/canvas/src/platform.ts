import { marked } from "marked";
import * as Y from "yjs";
import type {
  CanvasSerializedShape,
  CanvasShape,
  CanvasStrokeSnapshot,
} from "./runtime/extensionApi.ts";

export type CanvasPublicUserAppearance = {
  avatarFrame?: string;
  cursorCompanion?: string;
  caret?: string;
};

export type CanvasPresenceUser = {
  id: string;
  name: string;
  color?: string | null;
  appearance?: CanvasPublicUserAppearance;
};

export type CanvasPresenceState = {
  kind: "canvas";
  pointer: { x: number; y: number } | null;
  cursorColor?: string;
  view: { x: number; y: number; scale: number };
  selectionIds: string[];
  focusedNodeId: string | null;
  activeTool: string | null;
};

export type CanvasPresenceProfile = {
  clientId: string;
  user: CanvasPresenceUser;
  state: CanvasPresenceState | null;
};

export type CanvasCommentBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type CanvasCommentElement = {
  id: string;
  type: string;
  kind: "shape" | "stroke";
  label?: string;
  props?: Record<string, unknown>;
};

export type CanvasCommentAnchor = {
  kind: "canvas";
  selector: string;
  x: number;
  y: number;
  ids: string[];
  bounds: CanvasCommentBounds | null;
  elements?: CanvasCommentElement[];
  assistant?: boolean;
  imageKey?: string;
};

export type CanvasCommentAnchorInput = {
  ids: readonly string[];
  x: number;
  y: number;
  bounds?: CanvasCommentBounds | null;
  elements?: readonly CanvasCommentElement[];
  assistant?: boolean;
};

export type CanvasClipboardPayload = {
  "vektor-canvas-clipboard": 1;
  shapes: CanvasSerializedShape[];
  strokes: CanvasStrokeSnapshot[];
  imageSrc?: Record<string, string>;
};

export type CanvasLinkMetadata = {
  url: string;
  title: string | null;
  description: string | null;
  image: string | null;
  video: string | null;
  siteName: string | null;
  favicon: string | null;
  updatedAt: string | null;
  fetchedAt: number;
  embed?: {
    provider: "twitter";
    html: string;
  };
  vektorDocument?: {
    address: string;
    documentId: string;
    documentSlug: string;
    spaceId: string;
    spaceSlug: string;
    spaceName: string;
    type: string;
    content: string;
  };
};

export type CanvasDocumentAddress = string;

export type CanvasParsedDocumentAddress = {
  address: CanvasDocumentAddress;
  origin: string;
  spaceId: string;
  documentId: string;
  href?: string;
};

export type CanvasDocumentPreviewStatus = "loading" | "loaded" | "error";

export type CanvasWorkflowPreviewState =
  | { status: "idle" | "loading" }
  | { status: "no-run" }
  | { status: "error"; message: string }
  | { status: "loaded"; run: unknown; output: Record<string, unknown> | null };

export type CanvasDocumentPreviewSource = {
  id: string;
  properties?: Record<string, unknown>;
  type?: string | null;
};

export type CanvasDocumentBodyHtmlParams = {
  status: CanvasDocumentPreviewStatus;
  type: string | null;
  content: string;
  workflow: CanvasWorkflowPreviewState | null;
};

export type CanvasRepositoryVersion = {
  oid: string;
  shortOid: string;
  subject: string;
};

export type CanvasRepositoryRevision = CanvasRepositoryVersion & {
  /** Where the page is served from at exactly this commit. */
  url: string;
};

export type CanvasEditorPresenceState = {
  kind: "editor";
  focused?: boolean;
  selection?: {
    anchor?: unknown;
    head?: unknown;
    absoluteAnchor?: number;
    absoluteHead?: number;
  } | null;
};

export type CanvasDocumentPresenceState =
  | CanvasEditorPresenceState
  | {
      kind: "spreadsheet";
      table: {
        relativePosition?: unknown;
        absolutePosition: number;
      };
      selection: unknown;
    };

export type CanvasDocumentPresenceProfile = {
  clientId: string;
  user: CanvasPresenceUser;
  state: CanvasDocumentPresenceState | null;
};

export type CanvasDocumentCollaboration = {
  ydoc(): import("yjs").Doc;
  joinUntilReady(): Promise<void>;
  setPresenceState(state: CanvasDocumentPresenceState): void;
  setupPresence(): Promise<void> | void;
  updatePresence(): void;
  presenceProfiles(): CanvasDocumentPresenceProfile[];
  appearance(): CanvasPublicUserAppearance | undefined;
  subscribe(listener: () => void): () => void;
  dispose(): void;
};

export type CanvasCollaborationFactory = (options: {
  spaceId: string;
  documentId: string;
}) => CanvasDocumentCollaboration;

export type CanvasActionOptions = {
  title?: string;
  description?: string;
  icon?: () => string;
  group?: string;
  order?: number;
  available?: () => boolean;
  run: () => Promise<void>;
};

export type CanvasFigmaFrame = {
  svg: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type CanvasHostPlatform = {
  translate(key: string): string;
  avatarColor(seed: string | null | undefined): string;
  downloadBlob(blob: Blob, fileName: string): void | Promise<void>;
  actions: {
    register(id: string, options: CanvasActionOptions): void;
    unregister(id: string): void;
    mapShortcut(shortcut: string, id: string): void;
    unmapShortcut(shortcut: string, id: string): void;
  };
  clipboard: {
    createCanvasClipboard(
      selection: {
        shapes: CanvasSerializedShape[];
        strokes: CanvasStrokeSnapshot[];
      },
      imageSrc?: Record<string, string>,
    ): CanvasClipboardPayload | null;
    serializeCanvasClipboard(payload: CanvasClipboardPayload): string;
    canvasClipboardToDocumentHtml(
      payload: CanvasClipboardPayload,
      options?: { includeMetadata?: boolean },
    ): string;
    canvasClipboardToPlainText(payload: CanvasClipboardPayload): string;
    canvasClipboardFromDataTransfer(
      data: DataTransfer | null | undefined,
    ): CanvasClipboardPayload | null;
    documentClipboardToCanvasShapes(params: {
      html?: string | null;
      text?: string | null;
      at: { x: number; y: number };
    }): CanvasShape[];
    readSystemClipboard(): Promise<{
      canvasJson: string;
      html: string;
      text: string;
    }>;
    hasActiveTextSelection(event: Event): boolean;
    isTextEditingEvent(event: Event): boolean;
  };
  comments: {
    createAnchor(input: CanvasCommentAnchorInput): CanvasCommentAnchor;
  };
  files: {
    isMediaFile(file: File): boolean;
    isModelFile(file: File): boolean;
    mediaTypeForFile(file: File): "image" | "video" | "audio" | null;
    toAbsoluteUploadUrl(url: string): string;
    withTransformParams(
      url: string,
      params: { w?: number; format?: "webp" | "jpeg" | "png"; q?: number },
    ): string;
    getFileType(filename: string): string;
    fileIcons: Record<string, string>;
    fileColors: Record<string, string>;
  };
  richText: {
    editorTag: string;
    toolbarTag: string;
  };
  markdown: {
    renderMessageMarkdown(content: string): string;
    tiptapJsonToMarkdown(document: unknown): string;
  };
  figma: {
    clipboardToFrames(html: string): Promise<CanvasFigmaFrame[] | null>;
  };
  links: {
    fetchMetadata(url: string): Promise<CanvasLinkMetadata | null>;
  };
  documents: {
    createAddress(input: {
      origin: string;
      spaceId: string;
      documentId: string;
      href?: string | null;
    }): CanvasDocumentAddress;
    parseAddress(address: string | null | undefined): CanvasParsedDocumentAddress | null;
    propertyValueToText(value: unknown): string;
    typeLabel(type: string | null): string;
    bodyHtml(params: CanvasDocumentBodyHtmlParams): string;
    fetchWorkflowPreview(
      spaceId: string,
      documentId: string,
    ): Promise<CanvasWorkflowPreviewState>;
    sanitizePreviewHtml(html: string): string;
    htmlToDoc(html: string): unknown;
    fragmentToNodes(fragment: unknown): unknown[];
    applyDocToFragment(fragment: unknown, doc: unknown): void;
    fetchDocument(
      spaceId: string,
      documentId: string,
    ): Promise<CanvasDocumentPreviewSource & { content?: unknown; readonly?: boolean }>;
    loadSpaces(): Promise<Array<{ id: string; slug?: string | null }>>;
    loadDocumentView(): Promise<unknown>;
    currentEditorPresenceState(editor: unknown): CanvasEditorPresenceState;
    isCollaborationJoinAbandoned(error: unknown): boolean;
  };
  repositories: {
    /** The page a repository opens with, or `null` when it holds none. */
    entry(spaceId: string, documentId: string): Promise<string | null>;
    /** A `null` commit resolves to the newest one. */
    revision(page: {
      spaceId: string;
      documentId: string;
      path: string;
      commit: string | null;
    }): Promise<CanvasRepositoryRevision>;
    versions(spaceId: string, documentId: string): Promise<CanvasRepositoryVersion[]>;
    /** Calls back whenever the repository may have new commits. */
    subscribe(spaceId: string, documentId: string, callback: () => void): () => void;
  };
};

export type CanvasPlatformOptions = {
  translate?: CanvasHostPlatform["translate"];
  avatarColor?: CanvasHostPlatform["avatarColor"];
  downloadBlob?: CanvasHostPlatform["downloadBlob"];
  actions?: Partial<CanvasHostPlatform["actions"]>;
  clipboard?: Partial<CanvasHostPlatform["clipboard"]>;
  comments?: Partial<CanvasHostPlatform["comments"]>;
  files?: Partial<CanvasHostPlatform["files"]>;
  richText?: Partial<CanvasHostPlatform["richText"]>;
  markdown?: Partial<CanvasHostPlatform["markdown"]>;
  figma?: Partial<CanvasHostPlatform["figma"]>;
  links?: Partial<CanvasHostPlatform["links"]>;
  documents?: Partial<CanvasHostPlatform["documents"]>;
  repositories?: CanvasHostPlatform["repositories"];
};

const AVATAR_PALETTE = [
  "#3b82f6",
  "#8b5cf6",
  "#ec4899",
  "#ef4444",
  "#f97316",
  "#eab308",
  "#22c55e",
  "#14b8a6",
  "#06b6d4",
];

function defaultAvatarColor(seed: string | null | undefined): string {
  if (!seed) return AVATAR_PALETTE[0];
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return AVATAR_PALETTE[Math.abs(hash) % AVATAR_PALETTE.length];
}

function defaultDownloadBlob(blob: Blob, fileName: string): void {
  if (typeof document === "undefined") return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "ogg", "m4v"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus"]);
const MODEL_EXTS = new Set(["glb", "gltf", "obj"]);

function fileExtension(name: string): string {
  const clean = name.split("?")[0].split("#")[0];
  const dot = clean.lastIndexOf(".");
  return dot >= 0 ? clean.slice(dot + 1).toLowerCase() : "";
}

function defaultMediaType(file: File): "image" | "video" | "audio" | null {
  if (file.type.startsWith("image/")) return "image";
  if (file.type.startsWith("video/")) return "video";
  if (file.type.startsWith("audio/")) return "audio";
  const ext = fileExtension(file.name);
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return null;
}

type SimpleDocNode = {
  type: string;
  text?: string;
  content?: SimpleDocNode[];
};

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function defaultHtmlToDoc(html: string): SimpleDocNode {
  const normalized = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  const text = decodeHtmlEntities(normalized).replace(/\r\n/g, "\n").replace(/\n+$/, "");
  if (!text) return { type: "doc", content: [] };
  return {
    type: "doc",
    content: text.split("\n").map((line) => ({
      type: "paragraph",
      content: line ? [{ type: "text", text: line }] : [],
    })),
  };
}

function defaultApplyDocToFragment(fragment: unknown, doc: unknown): void {
  const xml = fragment as Y.XmlFragment;
  const root = doc as SimpleDocNode | null | undefined;
  const apply = () => {
    if (xml.length > 0) xml.delete(0, xml.length);
    const nodes = root?.content ?? [];
    for (const node of nodes) {
      const el = new Y.XmlElement(node.type || "paragraph");
      const text = (node.content ?? []).map((child) => child.text ?? "").join("");
      if (text) {
        const xmlText = new Y.XmlText();
        xmlText.insert(0, text);
        el.insert(0, [xmlText]);
      }
      xml.insert(xml.length, [el]);
    }
  };
  if (xml.doc) xml.doc.transact(apply);
  else apply();
}

function defaultFragmentToNodes(fragment: unknown): SimpleDocNode[] {
  const xml = fragment as Y.XmlFragment;
  const nodes: SimpleDocNode[] = [];
  for (let i = 0; i < xml.length; i++) {
    const child = xml.get(i);
    if (child instanceof Y.XmlElement) {
      let text = "";
      for (let j = 0; j < child.length; j++) {
        const inner = child.get(j);
        if (inner instanceof Y.XmlText) text += String(inner.toString());
      }
      nodes.push({
        type: child.nodeName || "paragraph",
        content: text ? [{ type: "text", text }] : [],
      });
    } else if (child instanceof Y.XmlText) {
      const text = String(child.toString());
      nodes.push({
        type: "paragraph",
        content: text ? [{ type: "text", text }] : [],
      });
    }
  }
  return nodes;
}

function defaultTiptapJsonToMarkdown(doc: unknown): string {
  const root = doc as SimpleDocNode | null | undefined;
  if (!root?.content?.length) return "";
  return root.content
    .map((node) => (node.content ?? []).map((child) => child.text ?? "").join(""))
    .join("\n");
}

const DEFAULT_PLATFORM: CanvasHostPlatform = {
  translate: (key) => key,
  avatarColor: defaultAvatarColor,
  downloadBlob: defaultDownloadBlob,
  actions: {
    register: () => {},
    unregister: () => {},
    mapShortcut: () => {},
    unmapShortcut: () => {},
  },
  clipboard: {
    createCanvasClipboard: (selection, imageSrc) =>
      selection.shapes.length === 0 && selection.strokes.length === 0
        ? null
        : {
            "vektor-canvas-clipboard": 1,
            shapes: selection.shapes,
            strokes: selection.strokes,
            ...(imageSrc ? { imageSrc } : {}),
          },
    serializeCanvasClipboard: (payload) => JSON.stringify(payload),
    canvasClipboardToDocumentHtml: () => "",
    canvasClipboardToPlainText: (payload) =>
      payload.shapes
        .map((shape) => (typeof shape.data?.text === "string" ? shape.data.text : ""))
        .filter(Boolean)
        .join("\n\n"),
    canvasClipboardFromDataTransfer: (data) => {
      const raw = data?.getData("application/x-vektor-canvas");
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as CanvasClipboardPayload;
        return parsed?.["vektor-canvas-clipboard"] === 1 ? parsed : null;
      } catch {
        return null;
      }
    },
    documentClipboardToCanvasShapes: ({ text, at }) => {
      const trimmed = text?.trim();
      if (!trimmed) return [];
      return [
        {
          id: crypto.randomUUID(),
          type: "text",
          frame: { x: at.x, y: at.y, width: 280, height: 88, rotation: 0 },
          style: { color: "transparent" },
          data: { text: trimmed },
          updatedAt: Date.now(),
        },
      ];
    },
    readSystemClipboard: async () => {
      if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
        return { canvasJson: "", html: "", text: "" };
      }
      try {
        return { canvasJson: "", html: "", text: await navigator.clipboard.readText() };
      } catch {
        return { canvasJson: "", html: "", text: "" };
      }
    },
    hasActiveTextSelection: () => {
      if (typeof window === "undefined") return false;
      const selection = window.getSelection();
      return Boolean(
        selection && !selection.isCollapsed && selection.toString().length > 0,
      );
    },
    isTextEditingEvent: (event) => {
      const target = event.target as HTMLElement | null;
      if (!target) return false;
      return Boolean(
        target.isContentEditable ||
          target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA",
      );
    },
  },
  comments: {
    createAnchor: (input) => ({
      kind: "canvas",
      selector: input.ids.join(","),
      x: input.x,
      y: input.y,
      ids: [...input.ids],
      bounds: input.bounds ?? null,
      elements: input.elements ? [...input.elements] : undefined,
      assistant: input.assistant,
    }),
  },
  files: {
    isMediaFile: (file) => defaultMediaType(file) !== null,
    isModelFile: (file) => MODEL_EXTS.has(fileExtension(file.name)),
    mediaTypeForFile: defaultMediaType,
    toAbsoluteUploadUrl: (url) => url,
    withTransformParams: (url) => url,
    getFileType: (filename) => fileExtension(filename) || "file",
    fileIcons: {},
    fileColors: {},
  },
  richText: {
    editorTag: "",
    toolbarTag: "",
  },
  markdown: {
    renderMessageMarkdown: (content) => String(marked.parse(content, { async: false })),
    tiptapJsonToMarkdown: defaultTiptapJsonToMarkdown,
  },
  figma: {
    clipboardToFrames: async () => null,
  },
  links: {
    fetchMetadata: async () => null,
  },
  documents: {
    createAddress: ({ origin, spaceId, documentId }) =>
      `${origin}/${spaceId}/${documentId}`,
    parseAddress: () => null,
    propertyValueToText: (value) => (value == null ? "" : String(value)),
    typeLabel: (type) => type ?? "document",
    bodyHtml: ({ content }) => content,
    fetchWorkflowPreview: async () => ({ status: "no-run" }),
    sanitizePreviewHtml: (html) => html,
    htmlToDoc: defaultHtmlToDoc,
    fragmentToNodes: defaultFragmentToNodes,
    applyDocToFragment: defaultApplyDocToFragment,
    fetchDocument: async (_spaceId, documentId) => ({ id: documentId }),
    loadSpaces: async () => [],
    loadDocumentView: async () => undefined,
    currentEditorPresenceState: () => ({
      kind: "editor",
      focused: false,
      selection: null,
    }),
    isCollaborationJoinAbandoned: () => false,
  },
  repositories: {
    entry: async () => null,
    revision: async () => {
      throw new Error("No repositories configured for this canvas");
    },
    versions: async () => [],
    subscribe: () => () => {},
  },
};

let activePlatform: CanvasHostPlatform = DEFAULT_PLATFORM;

export function configureCanvasPlatform(options: CanvasPlatformOptions): void {
  activePlatform = {
    translate: options.translate ?? DEFAULT_PLATFORM.translate,
    avatarColor: options.avatarColor ?? DEFAULT_PLATFORM.avatarColor,
    downloadBlob: options.downloadBlob ?? DEFAULT_PLATFORM.downloadBlob,
    actions: { ...DEFAULT_PLATFORM.actions, ...options.actions },
    clipboard: { ...DEFAULT_PLATFORM.clipboard, ...options.clipboard },
    comments: { ...DEFAULT_PLATFORM.comments, ...options.comments },
    files: { ...DEFAULT_PLATFORM.files, ...options.files },
    richText: { ...DEFAULT_PLATFORM.richText, ...options.richText },
    markdown: { ...DEFAULT_PLATFORM.markdown, ...options.markdown },
    figma: { ...DEFAULT_PLATFORM.figma, ...options.figma },
    links: { ...DEFAULT_PLATFORM.links, ...options.links },
    documents: { ...DEFAULT_PLATFORM.documents, ...options.documents },
    repositories: options.repositories ?? DEFAULT_PLATFORM.repositories,
  };
}

export function canvasPlatform(): CanvasHostPlatform {
  return activePlatform;
}
