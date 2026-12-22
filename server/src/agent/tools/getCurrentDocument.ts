import { spaceRequest } from "#agent/toolkit/api.ts";
import { hideInternalProperties } from "#agent/toolkit/properties.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const getCurrentDocument: VektorTool = {
  name: "get_current_document",
  description: "Get current document from AI chat context.",
  inputSchema: {
    type: "object",
    properties: {},
  },
  available: (config) => config.documentId !== undefined,
  async run(_args, config) {
    return hideInternalProperties(
      await spaceRequest(
        config,
        `/documents/${encodeURIComponent(String(config.documentId))}`,
        { query: { live: "true" } },
      ),
    );
  },
};
