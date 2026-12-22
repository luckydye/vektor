import {
  type ModelViewPreset,
  inspectModel as measureModel,
  renderModelPng,
  renderModelSheetPng,
} from "@vektorapp/canvas/server";
import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectNumber, expectObject, expectString } from "#agent/toolkit/arguments.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";
import { readUpload, uploadedImage } from "#agent/toolkit/uploads.ts";
import { uploadKeyFromUrl } from "#core/native/addon.ts";

export const inspectModel: VektorTool = {
  name: "inspect_model",
  description:
    "Inspect, measure, and visually render a 3D model (.glb, .gltf, .obj) by upload URL (`src`) or by canvas element (`documentId` + `elementId`). " +
    "Returns exact 3D bounding box (min, max, size, center, diagonal), surface area, volume, vertex/triangle counts, optional cross-section (`slice`), " +
    "raycast thickness/intersections (`ray`), point-to-point distance (`measure`), and by default a 2x2 multi-angle image (isometric, front, right, top) so you can verify geometry.",
  inputSchema: {
    type: "object",
    properties: {
      src: {
        type: "string",
        description:
          "URL of the 3D model (.glb, .gltf, .obj), e.g. from read_canvas or upload_artifact.",
      },
      documentId: {
        type: "string",
        description: "Canvas document id (used with elementId to look up a model's src).",
      },
      elementId: {
        type: "string",
        description: "Id of a model element on the canvas.",
      },
      view: {
        type: "string",
        enum: ["sheet", "iso", "front", "back", "left", "right", "top", "bottom", "none"],
        description:
          'Visual view to render: "sheet" (2x2 iso/front/right/top, default), a single preset view, or "none" for JSON metrics only.',
      },
      projection: {
        type: "string",
        enum: ["perspective", "orthographic"],
        description: "Camera projection for single-angle renders.",
      },
      yaw: { type: "number", description: "Custom camera yaw in radians." },
      pitch: { type: "number", description: "Custom camera pitch in radians." },
      slice: {
        type: "object",
        description:
          "Measure the cross-section bounding box where an axis-aligned plane cuts the mesh.",
        properties: {
          axis: { type: "string", enum: ["x", "y", "z"] },
          at: { type: "number" },
        },
        required: ["axis", "at"],
      },
      ray: {
        type: "object",
        description:
          "Cast a 3D ray through the mesh to measure surface hits and thickness/span.",
        properties: {
          origin: {
            type: "array",
            items: { type: "number" },
            minItems: 3,
            maxItems: 3,
          },
          direction: {
            type: "array",
            items: { type: "number" },
            minItems: 3,
            maxItems: 3,
          },
        },
        required: ["origin", "direction"],
      },
      measure: {
        type: "object",
        description: "Measure Euclidean distance and [dx, dy, dz] between two 3D points.",
        properties: {
          from: {
            type: "array",
            items: { type: "number" },
            minItems: 3,
            maxItems: 3,
          },
          to: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 },
        },
        required: ["from", "to"],
      },
    },
  },
  async run(args, config) {
    const model = await loadModel(config, await modelUrl(args, config));
    const slice = expectObject(args, "slice", { optional: true });
    const ray = expectObject(args, "ray", { optional: true });
    const measure = expectObject(args, "measure", { optional: true });
    const inspection = await measureModel(model, {
      slice: slice && {
        axis: expectString(slice, "axis") as "x" | "y" | "z",
        at: expectNumber(slice, "at"),
      },
      ray: ray && { origin: vec3(ray.origin), direction: vec3(ray.direction) },
      measure: measure && { from: vec3(measure.from), to: vec3(measure.to) },
    });

    const view = expectString(args, "view", { optional: true }) ?? "sheet";
    if (view === "none") return inspection;
    const { format } = inspection;
    const png =
      view === "sheet"
        ? await renderModelSheetPng(model, { format })
        : await renderModelPng(model, {
            format,
            view: view as ModelViewPreset,
            projection: expectString(args, "projection", { optional: true }) as
              | "perspective"
              | "orthographic"
              | undefined,
            yaw: expectNumber(args, "yaw", { optional: true }),
            pitch: expectNumber(args, "pitch", { optional: true }),
            width: 512,
            height: 512,
          });
    return await uploadedImage(config, {
      filename: `model-inspect-${Date.now()}.png`,
      bytes: Buffer.from(png),
      description: JSON.stringify(inspection),
    });
  },
};

async function modelUrl(
  args: Record<string, unknown>,
  config: ToolConfig,
): Promise<string> {
  const src = expectString(args, "src", { optional: true });
  if (src) return src;
  const documentId = expectString(args, "documentId", { optional: true });
  const elementId = expectString(args, "elementId", { optional: true });
  if (!documentId || !elementId) {
    throw new Error("Provide either src or both documentId and elementId");
  }
  const { elements } = await spaceRequest<{ elements: Array<Record<string, unknown>> }>(
    config,
    `/documents/${encodeURIComponent(documentId)}/canvas`,
  );
  const id = config.idAliases?.[elementId] ?? elementId;
  const element = elements.find((candidate) => candidate.id === id);
  if (typeof element?.src !== "string") {
    throw new Error(`Model element ${elementId} not found on canvas`);
  }
  return element.src;
}

async function loadModel(config: ToolConfig, src: string): Promise<Uint8Array> {
  const uploadKey = uploadKeyFromUrl(config.spaceId, src);
  if (uploadKey) return await readUpload(config, uploadKey);
  if (!/^https?:\/\//i.test(src)) throw new Error("Unsupported model URL");
  const response = await config.fetch(src, {
    method: "GET",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Failed to fetch model (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

function vec3(value: unknown): [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3 || !value.every(Number.isFinite)) {
    throw new Error("Expected a [x, y, z] 3D vector of numbers");
  }
  return [value[0], value[1], value[2]];
}
