import { expect, test } from "@playwright/test";

const SPACE = process.env.VEKTOR_E2E_SPACE ?? "visual";

test("a bot's answer streams in with its thinking and tools, and can be stopped", async ({
  page,
  request,
}) => {
  const spaces = await (await request.get("/api/v1/spaces")).json();
  const { id: spaceId } = spaces.find((space: { slug: string }) => space.slug === SPACE);
  const opened = await request.post("/api/v1/chat/acp", {
    headers: { "X-Space-Id": spaceId },
    data: {
      jsonrpc: "2.0",
      id: 1,
      method: "session/new",
      params: { visibility: "space", title: "Scout" },
    },
  });
  const { result } = await opened.json();
  await page.goto(`/${SPACE}/bots/${result.sessionId}`);

  const composer = page.locator(".chat-composer-slot [contenteditable=true]");
  await composer.click();
  await page.keyboard.type("Try the shell");
  await page.keyboard.press("Enter");

  await expect(page.locator(".thinking-content")).toHaveText("Weighing the options");
  await expect(page.getByText("The command worked.")).toBeVisible();
  await page.getByRole("button", { name: "Ran a command" }).click();
  await page.getByRole("button", { name: "Command", exact: true }).click();
  await expect(page.getByText("from-the-shell").first()).toBeVisible();

  await composer.click();
  await page.keyboard.type("Now wait");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Still working")).toBeVisible();
  await page.getByRole("button", { name: /stop/i }).click();
  await expect(page.getByText("Response stopped.")).toBeVisible();
  await expect(page.getByText("Sorry, I encountered an error")).toHaveCount(0);
});
