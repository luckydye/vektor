import { expect, test } from "@playwright/test";


const SPACE = process.env.VEKTOR_E2E_SPACE ?? "visual";

test("a diff link renders the redline for both of its revisions", async ({
  page,
  request,
}) => {
  const spaces = await (await request.get("/api/v1/spaces")).json();
  const spaceId = spaces.find((s: { slug: string }) => s.slug === SPACE).id;

  const created = await (
    await request.post(`/api/v1/spaces/${spaceId}/documents`, {
      data: {
        content: "<p>Original</p>",
        type: "document",
        properties: { title: "Diff Link Fixture" },
      },
    })
  ).json();
  const { id: documentId, slug } = created.document;

  const first = await (
    await request.post(`/api/v1/spaces/${spaceId}/documents/${documentId}`, {
      data: { html: "<p>Original</p>" },
    })
  ).json();
  await request.patch(`/api/v1/spaces/${spaceId}/documents/${documentId}`, {
    data: { publishedRev: first.revision.rev },
  });
  const second = await (
    await request.post(`/api/v1/spaces/${spaceId}/documents/${documentId}`, {
      data: { html: "<p>Revised</p>" },
    })
  ).json();

  const base = first.revision.rev;
  const rev = second.revision.rev;
  await page.goto(`/${SPACE}/doc/${slug}?revision=${rev}&base=${base}`);

  await expect(
    page.getByText(`Comparing Revision ${rev} with Revision ${base}`),
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("del.diff-del")).toHaveText("Original");
  await expect(page.locator("ins.diff-ins")).toHaveText("Revised");

  await page.waitForTimeout(3_000);
  await expect(page.locator("ins.diff-ins")).toBeVisible();
  expect(new URL(page.url()).search).toBe(`?revision=${rev}&base=${base}`);
});
