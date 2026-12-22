import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import { hideInternalProperties } from "#agent/toolkit/properties.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const editDocument: VektorTool = {
  name: "edit_document",
  description:
    "Apply partial edit operations to a document. Edits go through the collaboration channel, so they merge with concurrent changes from other users instead of overwriting them. Line operations (insert/replace/delete) edit HTML/text content by 1-based line numbers; json operations (set/unset/push) edit JSON content via simplified jq paths like .a.b[0].",
  inputSchema: {
    type: "object",
    properties: {
      documentId: { type: "string", description: "Document ID to edit" },
      operations: {
        type: "array",
        description:
          "Applied in order; any failing op rejects the whole batch. " +
          'Line ops (1-based, inclusive, "$" = last line): {op:"insert", line:"5"|"$", content} inserts before line 5 ("$": after the last line), ' +
          '{op:"replace", range:"10:14", content}, {op:"delete", range:"3" or "3:$"}. ' +
          'Regex: {op:"sub", pattern, replacement} (JS regex, flags gs, $1 allowed, replacement defaults to ""; fails if the content is unchanged). ' +
          'JSON ops: {op:"set", path:".a.b[0]", value} (the parent must exist), {op:"unset", path} (must exist), {op:"push", path, value} (onto an existing array).',
        items: { type: "object" },
      },
    },
    required: ["documentId", "operations"],
  },
  async run(args, config) {
    const documentId = expectString(args, "documentId");
    const { operations } = args;
    if (!Array.isArray(operations) || operations.length === 0) {
      throw new Error("operations must be a non-empty array");
    }
    return hideInternalProperties(
      await spaceRequest(config, `/documents/${encodeURIComponent(documentId)}/edit`, {
        method: "POST",
        body: { operations },
      }),
    );
  },
};
