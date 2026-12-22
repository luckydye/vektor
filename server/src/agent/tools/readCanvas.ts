import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const readCanvas: VektorTool = {
  name: "read_canvas",
  description:
    "Read a canvas document as {elements, bounds}. Every element has an id, a kind (shape or stroke), a type and flat fields: " +
    "x, y, w, h, rotation, text, fill, stroke, strokeWidth, dash, radius, fontSize, textColor, align, valign, padding; " +
    "arrows use from, to, via, route, label; frames/slides use title, background, clip; ink uses stroke, strokeWidth, opacity, pointCount; pages use documentId, commit, path or src. " +
    "Elements inside a frame name it as `in`. Use these ids and fields with edit_canvas.",
  inputSchema: {
    type: "object",
    properties: { documentId: { type: "string" } },
    required: ["documentId"],
  },
  run: (args, config) =>
    spaceRequest(
      config,
      `/documents/${encodeURIComponent(expectString(args, "documentId"))}/canvas`,
    ),
};
