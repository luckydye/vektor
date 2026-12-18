import {
  type CanvasHostPlatform,
  configureCanvasPlatform,
} from "@vektorapp/canvas/platform.ts";
import type * as Y from "yjs";
import {
  createVektorDocumentAddress,
  parseVektorDocumentAddress,
} from "#documents/address.ts";
import { propertyValueToText } from "#documents/properties.ts";
import { htmlToDoc } from "#documents/schema/parse.ts";
import { fragmentToNodes } from "#documents/schema/yDecode.ts";
import { applyDocToFragment } from "#documents/schema/yEncode.ts";
import { renderMessageMarkdown, tiptapJsonToMarkdown } from "#utils/markdown.ts";

function unsupported(name: string): () => never {
  return () => {
    throw new Error(`${name} is not available in the Node canvas platform`);
  };
}

const asyncUnsupported =
  (name: string): (() => Promise<never>) =>
  async () => {
    throw new Error(`${name} is not available in the Node canvas platform`);
  };

const nodePlatform: CanvasHostPlatform = {
  translate: (key) => key,
  avatarColor: () => "#3b82f6",
  downloadBlob: unsupported("downloadBlob"),
  actions: {
    register: unsupported("actions.register"),
    unregister: unsupported("actions.unregister"),
    mapShortcut: unsupported("actions.mapShortcut"),
    unmapShortcut: unsupported("actions.unmapShortcut"),
  },
  clipboard: {
    createCanvasClipboard: unsupported("clipboard.createCanvasClipboard"),
    serializeCanvasClipboard: unsupported("clipboard.serializeCanvasClipboard"),
    canvasClipboardToDocumentHtml: unsupported("clipboard.canvasClipboardToDocumentHtml"),
    canvasClipboardToPlainText: unsupported("clipboard.canvasClipboardToPlainText"),
    canvasClipboardFromDataTransfer: unsupported(
      "clipboard.canvasClipboardFromDataTransfer",
    ),
    documentClipboardToCanvasShapes: unsupported(
      "clipboard.documentClipboardToCanvasShapes",
    ),
    readSystemClipboard: asyncUnsupported("clipboard.readSystemClipboard"),
    hasActiveTextSelection: unsupported("clipboard.hasActiveTextSelection"),
    isTextEditingEvent: unsupported("clipboard.isTextEditingEvent"),
  },
  comments: {
    createAnchor: unsupported("comments.createAnchor"),
  },
  files: {
    isMediaFile: unsupported("files.isMediaFile"),
    isModelFile: unsupported("files.isModelFile"),
    mediaTypeForFile: unsupported("files.mediaTypeForFile"),
    toAbsoluteUploadUrl: unsupported("files.toAbsoluteUploadUrl"),
    withTransformParams: unsupported("files.withTransformParams"),
    getFileType: () => "unknown",
    fileIcons: {},
    fileColors: {},
  },
  richText: {
    editorTag: "rich-text-editor",
    toolbarTag: "document-toolbar",
  },
  markdown: {
    renderMessageMarkdown: (content) => renderMessageMarkdown(content),
    tiptapJsonToMarkdown: (document) =>
      tiptapJsonToMarkdown(document as Parameters<typeof tiptapJsonToMarkdown>[0]),
  },
  figma: {
    clipboardToFrames: asyncUnsupported("figma.clipboardToFrames"),
  },
  links: {
    fetchMetadata: asyncUnsupported("links.fetchMetadata"),
  },
  documents: {
    createAddress: (input) => createVektorDocumentAddress(input),
    parseAddress: (address) => parseVektorDocumentAddress(address),
    propertyValueToText: (value) =>
      propertyValueToText(value as Parameters<typeof propertyValueToText>[0]),
    typeLabel: () => "Document",
    bodyHtml: unsupported("documents.bodyHtml"),
    fetchWorkflowPreview: asyncUnsupported("documents.fetchWorkflowPreview"),
    sanitizePreviewHtml: (html) => html,
    htmlToDoc: (html) => htmlToDoc(html),
    fragmentToNodes: (fragment) => fragmentToNodes(fragment as Y.XmlFragment),
    applyDocToFragment: (fragment, doc) =>
      applyDocToFragment(
        fragment as Y.XmlFragment,
        doc as Parameters<typeof applyDocToFragment>[1],
      ),
    fetchDocument: asyncUnsupported("documents.fetchDocument"),
    loadSpaces: asyncUnsupported("documents.loadSpaces"),
    loadDocumentView: asyncUnsupported("documents.loadDocumentView"),
    currentEditorPresenceState: unsupported("documents.currentEditorPresenceState"),
    isCollaborationJoinAbandoned: () => false,
  },
};

configureCanvasPlatform(nodePlatform);

export { nodePlatform as vektorCanvasNodePlatform };
