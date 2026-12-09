import { readFileSync } from "node:fs";
import { getNativeImage } from "#platform/bun/native.ts";
import { createZipBuffer } from "#utils/zip.ts";

export const SEED = {
  space: { name: "Visual Fixture", slug: "visual" },
  documents: [
    { title: "Getting started", content: "# Getting started\n\nA seeded document." },
    { title: "Second page", content: "# Second page\n\nMore seeded content." },
  ],
  category: { name: "Guidelines", slug: "guidelines", color: "#4ECDC4" },
  canvas: {
    title: "Canvas fixture",
    shapes: [
      {
        id: "shape-fixture-note",
        type: "note",
        frame: { x: -220, y: -140, width: 220, height: 140, rotation: 0 },
        style: { color: "#fde68a" },
        data: { text: "A seeded note." },
        updatedAt: 1_000,
      },
      {
        id: "shape-fixture-text",
        type: "text",
        frame: { x: 80, y: -120, width: 240, height: 60, rotation: 0 },
        style: { color: "transparent" },
        data: { text: "Seeded text" },
        updatedAt: 2_000,
      },
      {
        id: "shape-fixture-section",
        type: "section",
        frame: { x: -260, y: 60, width: 560, height: 220, rotation: 0 },
        style: { color: "#bfdbfe" },
        data: { title: "Seeded section" },
        updatedAt: 3_000,
      },
      {
        id: "shape-fixture-geo",
        type: "geo",
        frame: { x: 340, y: -160, width: 200, height: 140, rotation: 0 },
        style: { color: "#ffffff" },
        data: {
          kind: "rect",
          text: "",
          radius: 0,
          stroke: "#334155",
          strokeWidth: 2,
          dash: "solid",
          fontSize: 18,
        },
        updatedAt: 5_000,
      },
    ],
    strokes: [
      {
        id: "stroke-fixture",
        kind: "freehand",
        rotation: 0,
        style: { color: "#111827", width: 3 },
        points: [
          { x: 340, y: 120, pressure: 0.5 },
          { x: 400, y: 160, pressure: 0.5 },
          { x: 460, y: 110, pressure: 0.5 },
        ],
        updatedAt: 4_000,
      },
    ],
  },
  secondCanvas: {
    title: "Other canvas fixture",
    shapes: [
      {
        id: "shape-fixture-other-note",
        type: "note",
        frame: { x: -120, y: -80, width: 220, height: 140, rotation: 0 },
        style: { color: "#bbf7d0" },
        data: { text: "The other canvas." },
        updatedAt: 1_000,
      },
    ],
  },
  platformCanvas: {
    title: "Platform canvas fixture",
    image: { width: 400, height: 200, rgb: [220, 40, 40] as const },
    shapes: [
      {
        id: "shape-fixture-clip-section",
        type: "section",
        frame: { x: 0, y: 0, width: 400, height: 300, rotation: 0 },
        style: { color: "#bfdbfe" },
        data: { text: "Clip", clip: true },
        updatedAt: 1_000,
      },
      {
        id: "shape-fixture-image",
        type: "image",
        frame: { x: 100, y: 50, width: 400, height: 200, rotation: 0 },
        style: { color: "transparent" },
        updatedAt: 2_000,
      },
    ],
  },
} as const;

export interface SeededSpace {
  spaceId: string;
  slug: string;
  documentSlugs: string[];
  canvasSlug: string;
  secondCanvasSlug: string;
  platformCanvasSlug: string;
}

export async function seed(baseUrl: string): Promise<SeededSpace> {
  const api = `${baseUrl}/api/v1`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${api}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${path} -> ${response.status}`);
    return response.json();
  };

  const { space } = await post("/spaces", SEED.space);
  await post(`/spaces/${space.id}/categories`, SEED.category).catch(() => {
  });

  const documentSlugs: string[] = [];
  for (const doc of SEED.documents) {
    const { document } = await post(`/spaces/${space.id}/documents`, {
      ...doc,
      type: "document",
    });
    documentSlugs.push(document.slug);
  }

  const { document: canvas } = await post(`/spaces/${space.id}/documents`, {
    title: SEED.canvas.title,
    type: "canvas",
    content: JSON.stringify({
      version: 1,
      shapes: SEED.canvas.shapes,
      strokes: SEED.canvas.strokes,
    }),
  });

  const { document: secondCanvas } = await post(`/spaces/${space.id}/documents`, {
    properties: {
      title: SEED.secondCanvas.title,
      category: SEED.category.slug,
    },
    type: "canvas",
    content: JSON.stringify({
      version: 1,
      shapes: SEED.secondCanvas.shapes,
      strokes: [],
    }),
  });

  const native = await getNativeImage();
  if (!native) throw new Error("The platform fixture needs the native image addon");
  const { width, height, rgb } = SEED.platformCanvas.image;
  const png = Buffer.from(native.encodeSolid(width, height, ...rgb, "png", 80));
  const upload = await fetch(`${api}/spaces/${space.id}/uploads?filename=fixture.png`, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: png,
  });
  if (!upload.ok) throw new Error(`upload -> ${upload.status}`);
  const { url } = await upload.json();
  const fixture = new URL("./fixtures/canvas-invert/", import.meta.url);
  const extension = new FormData();
  extension.append(
    "file",
    new Blob([
      createZipBuffer(
        ["manifest.json", "index.js"].map((name) => ({
          name,
          data: readFileSync(new URL(name, fixture)),
        })),
      ),
    ]),
    "canvas-invert.zip",
  );
  const installed = await fetch(`${api}/spaces/${space.id}/extensions`, {
    method: "POST",
    body: extension,
  });
  if (!installed.ok) throw new Error(`extension install -> ${installed.status}`);

  const { document: platformCanvas } = await post(`/spaces/${space.id}/documents`, {
    title: SEED.platformCanvas.title,
    type: "canvas",
    content: JSON.stringify({
      version: 1,
      shapes: SEED.platformCanvas.shapes.map((shape) =>
        shape.type === "image" ? { ...shape, data: { src: url, alt: "fixture" } } : shape,
      ),
      strokes: [],
    }),
  });

  return {
    spaceId: space.id,
    slug: space.slug,
    documentSlugs,
    canvasSlug: canvas.slug,
    secondCanvasSlug: secondCanvas.slug,
    platformCanvasSlug: platformCanvas.slug,
  };
}
