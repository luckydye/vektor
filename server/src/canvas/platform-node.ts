import { configureCanvasPlatform } from "@vektorapp/canvas/server";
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

configureCanvasPlatform({
  markdown: {
    renderMessageMarkdown,
    tiptapJsonToMarkdown: (document) =>
      tiptapJsonToMarkdown(document as Parameters<typeof tiptapJsonToMarkdown>[0]),
  },
  documents: {
    createAddress: createVektorDocumentAddress,
    parseAddress: parseVektorDocumentAddress,
    propertyValueToText,
    htmlToDoc,
    fragmentToNodes: (fragment) => fragmentToNodes(fragment as Y.XmlFragment),
    applyDocToFragment: (fragment, doc) =>
      applyDocToFragment(
        fragment as Y.XmlFragment,
        doc as Parameters<typeof applyDocToFragment>[1],
      ),
  },
});
