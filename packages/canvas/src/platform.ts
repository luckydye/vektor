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
  downloadBlob(blob: Blob, fileName: string): void;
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
};

let activePlatform: CanvasHostPlatform | null = null;

export function configureCanvasPlatform(platform: CanvasHostPlatform): void {
  activePlatform = platform;
}

export function canvasPlatform(): CanvasHostPlatform {
  if (!activePlatform) {
    throw new Error("Configure the canvas host platform before using the canvas library");
  }
  return activePlatform;
}
