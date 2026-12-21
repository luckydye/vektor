import type { Editor } from "@tiptap/core";
import { type CanvasHostPlatform, configureCanvasPlatform } from "@vektorapp/canvas";
import type * as Y from "yjs";
import { api } from "#api/client.ts";
import {
  createVektorDocumentAddress,
  parseVektorDocumentAddress,
} from "#documents/address.ts";
import { propertyValueToText } from "#documents/properties.ts";
import { htmlToDoc } from "#documents/schema/parse.ts";
import { fragmentToNodes } from "#documents/schema/yDecode.ts";
import { applyDocToFragment } from "#documents/schema/yEncode.ts";
import {
  CollaborationJoinAbandoned,
  currentEditorPresenceState,
} from "#editor/collaboration.ts";
import {
  documentBodyHtml,
  documentTypeLabel,
  fetchWorkflowPreview,
  type WorkflowPreviewState,
} from "#editor/elements/document-attachment.ts";
import {
  FILE_COLORS,
  FILE_ICONS,
  getFileType,
} from "#editor/elements/file-attachment.ts";
import {
  isMediaFile,
  isModelFile,
  mediaTypeForFile,
  toAbsoluteUploadUrl,
} from "#files/fileTypes.ts";
import { withTransformParams } from "#files/transformUrl.ts";
import { gitRefsUpdatedKind } from "#realtime/changes.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { Actions } from "#utils/actions.ts";
import { getAvatarColor } from "#utils/avatarColor.ts";
import {
  canvasClipboardFromDataTransfer,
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
import { figmaClipboardToFrames } from "#utils/figma.ts";
import { sanitizeVektorDocumentPreviewHtml } from "#utils/html.ts";
import { browserLang, createTranslator } from "#utils/lang.ts";
import { renderMessageMarkdown, tiptapJsonToMarkdown } from "#utils/markdown.ts";
import { canvasCommentAnchor } from "./comments.ts";

const platform: CanvasHostPlatform = {
  translate: (key) => createTranslator(browserLang())(key),
  avatarColor: (seed) => getAvatarColor(seed),
  downloadBlob: (blob, fileName) => downloadBlob(blob, fileName),
  actions: {
    register: (id, options) => {
      Actions.register(id, options);
    },
    unregister: (id) => Actions.unregister(id),
    mapShortcut: (shortcut, id) => Actions.mapShortcut(shortcut, id),
    unmapShortcut: (shortcut, id) => Actions.unmapShortcut(shortcut, id),
  },
  clipboard: {
    createCanvasClipboard: (selection, imageSrc) =>
      createCanvasClipboard(selection, imageSrc),
    serializeCanvasClipboard: (payload) => serializeCanvasClipboard(payload),
    canvasClipboardToDocumentHtml: (payload, options) =>
      canvasClipboardToDocumentHtml(payload, options),
    canvasClipboardToPlainText: (payload) => canvasClipboardToPlainText(payload),
    canvasClipboardFromDataTransfer: (data) => canvasClipboardFromDataTransfer(data),
    documentClipboardToCanvasShapes: (params) => documentClipboardToCanvasShapes(params),
    readSystemClipboard: () => readSystemClipboard(),
    hasActiveTextSelection: (event) => hasActiveTextSelection(event),
    isTextEditingEvent: (event) => isTextEditingEvent(event),
  },
  comments: {
    createAnchor: (input) => canvasCommentAnchor(input),
  },
  files: {
    isMediaFile: (file) => isMediaFile(file),
    isModelFile: (file) => isModelFile(file),
    mediaTypeForFile: (file) => mediaTypeForFile(file),
    toAbsoluteUploadUrl: (url) => toAbsoluteUploadUrl(url),
    withTransformParams: (url, params) => withTransformParams(url, params),
    getFileType: (filename) => getFileType(filename),
    fileIcons: FILE_ICONS as unknown as Record<string, string>,
    fileColors: FILE_COLORS as unknown as Record<string, string>,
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
    clipboardToFrames: (html) => figmaClipboardToFrames(html),
  },
  links: {
    fetchMetadata: async (url) =>
      (await api.linkPreview.get(url)) as Awaited<
        ReturnType<CanvasHostPlatform["links"]["fetchMetadata"]>
      >,
  },
  documents: {
    createAddress: (input) => createVektorDocumentAddress(input),
    parseAddress: (address) => parseVektorDocumentAddress(address),
    propertyValueToText: (value) =>
      propertyValueToText(value as Parameters<typeof propertyValueToText>[0]),
    typeLabel: (type) => documentTypeLabel(type),
    bodyHtml: (params) =>
      documentBodyHtml({
        ...params,
        workflow: params.workflow as WorkflowPreviewState | null,
      }),
    fetchWorkflowPreview: (spaceId, documentId) =>
      fetchWorkflowPreview(spaceId, documentId),
    sanitizePreviewHtml: (html) => sanitizeVektorDocumentPreviewHtml(html),
    htmlToDoc: (html) => htmlToDoc(html),
    fragmentToNodes: (fragment) => fragmentToNodes(fragment as Y.XmlFragment),
    applyDocToFragment: (fragment, doc) =>
      applyDocToFragment(
        fragment as Y.XmlFragment,
        doc as Parameters<typeof applyDocToFragment>[1],
      ),
    fetchDocument: (spaceId, documentId) => api.document.get(spaceId, documentId),
    loadSpaces: () => api.spaces.get(),
    loadDocumentView: () => import("#editor/document.ts"),
    currentEditorPresenceState: (editor) =>
      currentEditorPresenceState(editor as Editor | null | undefined),
    isCollaborationJoinAbandoned: (error) => error instanceof CollaborationJoinAbandoned,
  },
  repositories: {
    entry: async (spaceId, documentId) => {
      const { empty } = await api.git.overview(spaceId, documentId);
      if (empty) return null;
      const { entries } = await api.git.tree(spaceId, documentId, "main", "");
      const pages = entries.filter(
        (entry) => entry.type === "blob" && /\.html?$/i.test(entry.name),
      );
      const entry = pages.find((page) => page.name === "index.html") ?? pages[0];
      return entry?.path ?? null;
    },
    revision: async ({ spaceId, documentId, path, commit }) => {
      const { commits } = await api.git.log(spaceId, documentId, commit ?? "main", 1);
      const version = commits[0];
      if (!version) throw new Error("This repository has no such version");
      const preview = await api.git.preview(spaceId, documentId, version.oid);
      const file = path.split("/").map(encodeURIComponent).join("/");
      return { ...version, url: `${preview.url}${file}` };
    },
    versions: async (spaceId, documentId) =>
      (await api.git.log(spaceId, documentId, "main")).commits,
    subscribe: (spaceId, documentId, callback) =>
      api.subscribeToDocument(spaceId, documentId, (event) => {
        const topic = realtimeTopics.document(documentId);
        const moved = event.events.some(
          (entry) => entry.topic === topic && entry.data?.kind === gitRefsUpdatedKind,
        );
        if (moved || event.resync) callback();
      }),
  },
};

configureCanvasPlatform(platform);

export { platform as vektorCanvasPlatform };
