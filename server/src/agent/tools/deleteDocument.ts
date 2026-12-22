import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const deleteDocument: VektorTool = {
  name: "delete_document",
  description:
    "Delete a document from the current Vektor space. By default archives the document (recoverable). Set permanent to true to delete permanently, which needs owner permission. Do not use this to remove canvas elements; use edit_canvas with a delete operation instead.",
  inputSchema: {
    type: "object",
    properties: {
      documentId: { type: "string", description: "Document ID to delete" },
      permanent: {
        type: "boolean",
        description: "Permanently delete instead of archiving",
      },
    },
    required: ["documentId"],
  },
  run(args, config) {
    const documentId = expectString(args, "documentId");
    return spaceRequest(config, `/documents/${encodeURIComponent(documentId)}`, {
      method: "DELETE",
      query: { permanent: args.permanent === true ? "true" : undefined },
    });
  },
};
