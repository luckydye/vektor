import type { Page } from "@playwright/test";

const SPACE = process.env.VEKTOR_E2E_SPACE;

/** Opens a fresh copy of a seeded canvas, so no test sees what another one drew. */
export async function openCanvasCopy(page: Page, documentId: string | undefined) {
  if (!SPACE || !documentId) throw new Error("Run these through `task test:e2e`");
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
