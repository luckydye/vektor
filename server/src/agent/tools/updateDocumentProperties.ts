import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectObject, expectString } from "#agent/toolkit/arguments.ts";
import { hideInternalProperties } from "#agent/toolkit/properties.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const updateDocumentProperties: VektorTool = {
  name: "update_document_properties",
  description: "Update properties (e.g. title) on a document. Keys match ignoring case.",
  inputSchema: {
    type: "object",
    properties: {
      documentId: { type: "string", description: "Document ID" },
      properties: {
        type: "object",
        description:
          'Key-value pairs. Values are stored as strings or string lists; {value, type} also sets a type, e.g. {value:"2026-10-01", type:"date"}. null deletes the property.',
      },
    },
    required: ["documentId", "properties"],
  },
  async run(args, config) {
    const documentId = expectString(args, "documentId");
    const properties = expectObject(args, "properties");
    return hideInternalProperties(
      await spaceRequest(config, `/documents/${encodeURIComponent(documentId)}`, {
        method: "PATCH",
        body: { properties },
      }),
      Object.keys(properties),
    );
  },
};
