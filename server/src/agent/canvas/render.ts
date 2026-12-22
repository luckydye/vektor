import { apiResponse, spacePath } from "#agent/toolkit/api.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";

export type CanvasRenderQuery = Record<string, string | number | undefined>;

export async function renderCanvasPng(
  config: ToolConfig,
  documentId: string,
  query: CanvasRenderQuery,
) {
  const response = await apiResponse(
    config,
    spacePath(
      config,
      `/documents/${encodeURIComponent(documentId)}/canvas/render`,
      query,
    ),
    { headers: { Accept: "image/png" } },
  );
  return {
    bytes: Buffer.from(await response.arrayBuffer()),
    region: response.headers.get("X-Canvas-Region"),
    scale: response.headers.get("X-Canvas-Scale"),
  };
}
