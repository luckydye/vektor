import { renderCanvasPng } from "#agent/canvas/render.ts";
import {
  expectNumber,
  expectString,
  expectStringArray,
} from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";
import { uploadedImage } from "#agent/toolkit/uploads.ts";

export const viewCanvas: VektorTool = {
  name: "view_canvas",
  description:
    "Look at a canvas: renders one element (`element`) or several elements side-by-side (`elements`, unoccluded and labeled with their ids), one frame or slide (`frame`), a world region (`x, y, w, h`), or the whole canvas as an image you can see. " +
    "`ids: true` tags every element with its id. A page is drawn as a card with its title, not as its rendered HTML. Use it to inspect details or check after editing.",
  inputSchema: {
    type: "object",
    properties: {
      documentId: { type: "string" },
      element: {
        type: "string",
        description:
          "Id of a single element to render on its own, unoccluded by other elements.",
      },
      elements: {
        type: "array",
        items: { type: "string" },
        description:
          "Ids of multiple elements to render side-by-side in one unoccluded, labeled grid image.",
      },
      frame: { type: "string", description: "Id of a frame or slide to show." },
      x: { type: "number" },
      y: { type: "number" },
      w: { type: "number" },
      h: { type: "number" },
      ids: { type: "boolean" },
    },
    required: ["documentId"],
  },
  async run(args, config) {
    const aliases = config.idAliases;
    const elementId = (id: string | undefined) => (id && aliases?.[id]) || id;
    const element = expectString(args, "element", { optional: true });
    const elements = expectStringArray(args, "elements") ?? [];
    const showIds = args.ids === true || elements.length > 0;
    const { bytes, region, scale } = await renderCanvasPng(
      config,
      expectString(args, "documentId"),
      {
        element: elementId(element),
        elements: elements.length > 0 ? elements.map(elementId).join(",") : undefined,
        frame: elementId(expectString(args, "frame", { optional: true })),
        x: expectNumber(args, "x", { optional: true }),
        y: expectNumber(args, "y", { optional: true }),
        w: expectNumber(args, "w", { optional: true }),
        h: expectNumber(args, "h", { optional: true }),
        ids: showIds ? "true" : undefined,
        aliases: showIds && aliases ? JSON.stringify(aliases) : undefined,
      },
    );
    const area = `world region x,y,w,h = ${region} at scale ${scale}`;
    return await uploadedImage(config, {
      filename: `canvas-view-${Date.now()}.png`,
      bytes,
      description:
        elements.length > 0
          ? `Rendered elements ${elements.join(", ")} side-by-side (labeled with ids).`
          : element
            ? `Rendered element ${element} (${area}).`
            : `Rendered ${area}.`,
    });
  },
};
