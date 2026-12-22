import { spaceRequest } from "#agent/toolkit/api.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const listSeries: VektorTool = {
  name: "list_series",
  description:
    "List the space's time series: name, kind, owning documentId, pointCount and retention.",
  inputSchema: { type: "object", properties: {} },
  run: (_args, config) => spaceRequest(config, "/series"),
};
