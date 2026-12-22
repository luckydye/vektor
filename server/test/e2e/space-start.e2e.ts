import { expect, test } from "@playwright/test";

test("an empty space asks what it is for, and a bot builds it", async ({
  page,
  request,
}) => {
  const created = await request.post("/api/v1/spaces", {
    data: { name: "Fresh", slug: "fresh" },
  });
  const { space } = await created.json();
  const question = page.getByRole("heading", {
    name: "What do you need this space for?",
  });

  try {
    await page.goto("/fresh");
    await expect(question).toBeVisible();
    await page.getByRole("button", { name: "Track my tasks" }).click();
    const field = page.getByRole("textbox", { name: "What do you need this space for?" });
    await expect(field).toHaveValue(/what is done/);

    const request =
      "Run: vektor extension init tracker && vektor extension draft tracker";
    await field.fill(request);
    await field.press("Enter");

    await page.waitForURL(/\/fresh\/bots\//);
    await expect(page.getByText(request)).toHaveCount(1);
    await expect(
      page
        .frameLocator('iframe[title="Tracker"]')
        .getByRole("heading", { name: "Tracker" }),
    ).toBeVisible();

    await page.goto("/fresh");
    await expect(page.getByRole("heading", { name: "Space Activity" })).toBeVisible();
    await expect(question).toHaveCount(0);
  } finally {
    await request.delete(`/api/v1/spaces/${space.id}`);
  }
});
