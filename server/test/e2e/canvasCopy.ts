import type { Page } from "@playwright/test";

const SPACE = process.env.VEKTOR_E2E_SPACE;

/** Opens a fresh copy of a seeded canvas, so no test sees what another one drew. */
export async function openCanvasCopy(page: Page, documentId: string | undefined) {
  if (!SPACE || !documentId) throw new Error("Run these through `make test-e2e`");
  const spaces = (await (await page.request.get("/api/v1/spaces")).json()) as Array<{
    id: string;
    slug: string;
  }>;
  const documents = `/api/v1/spaces/${spaces.find((s) => s.slug === SPACE)?.id}/documents`;
  const seeded = await (await page.request.get(`${documents}/${documentId}`)).json();
  const copy = await page.request.post(documents, {
    data: { type: "canvas", content: seeded.document.content },
  });
  if (!copy.ok()) throw new Error(`copying the canvas -> ${copy.status()}`);
  const { document } = await copy.json();
  await page.goto(`/${SPACE}/doc/${document.slug}`);
  await page.waitForSelector("vektor-canvas .canvas-viewport", { timeout: 30_000 });
}

/** The painted colour of the canvas at a point of the page. */
export function scenePixel(page: Page, point: { x: number; y: number }) {
  return page.evaluate(({ x, y }) => {
    const canvas = document.querySelector<HTMLCanvasElement>("canvas.canvas-scene");
    if (!canvas) throw new Error("no scene layer");
    const rect = canvas.getBoundingClientRect();
    const copy = document.createElement("canvas");
    copy.width = canvas.width;
    copy.height = canvas.height;
    const context = copy.getContext("2d")!;
    context.drawImage(canvas, 0, 0);
    const scale = canvas.width / rect.width;
    const px = Math.round((x - rect.left) * scale);
    const py = Math.round((y - rect.top) * scale);
    return Array.from(context.getImageData(px, py, 1, 1).data);
  }, point);
}
