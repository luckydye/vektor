import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import { hideInternalProperties } from "#agent/toolkit/properties.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const writeDocument: VektorTool = {
  name: "write_document",
  description:
    "Create or replace a document in the current Vektor space. Omit documentId to create, or provide it to replace the complete stored content (a new revision). Markdown is not converted: send HTML. " +
    'For a canvas, create a new one with type "canvas" and content "{}"; edit existing canvases with edit_canvas.',
  inputSchema: {
    type: "object",
    properties: {
      documentId: {
        type: "string",
        description: "Document ID to update. Omit to create a new document.",
      },
      content: {
        type: "string",
        description:
          "Complete stored content: HTML for ordinary documents and records (sanitized), canvas JSON ({shapes, strokes}) for canvas, script source for workflow.",
      },
      title: { type: "string", description: "Document title (create only)" },
      type: { type: "string", description: "Document type (create only)" },
      parentId: {
        type: "string",
        description:
          'Parent document ID (create only). A database only takes children of type "record".',
      },
    },
    required: ["content"],
  },
  async run(args, config) {
    const documentId = expectString(args, "documentId", { optional: true });
    const { content } = args;
    if (typeof content !== "string") throw new Error("content must be a string");
    if (documentId) {
      return hideInternalProperties(
        await spaceRequest(config, `/documents/${encodeURIComponent(documentId)}`, {
          method: "PUT",
          body: { content },
        }),
      );
    }
    const title = expectString(args, "title", { optional: true });
    return hideInternalProperties(
      await spaceRequest(config, "/documents", {
        method: "POST",
        body: {
          content,
          properties: title ? { title } : undefined,
          type: expectString(args, "type", { optional: true }),
          parentId: expectString(args, "parentId", { optional: true }),
        },
      }),
    );
  },
};
