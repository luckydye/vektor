import { expect, type Page, test } from "@playwright/test";


test.use({ contextOptions: { reducedMotion: "no-preference" } });

const SPACE = process.env.VEKTOR_E2E_SPACE ?? "visual";
const DOCUMENT = process.env.VEKTOR_E2E_DOCUMENT ?? "untitled";

function toastOpacity(page: Page) {
  return page.evaluate(() => {
    const toast = document.querySelector("#toast-container > div");
    return toast ? Number(getComputedStyle(toast).opacity) : -1;
  });
}

test("a toast fades in, stays readable, then leaves", async ({ page }) => {
  await page.goto(`/${SPACE}/doc/${DOCUMENT}`);

  await page.waitForSelector("#toast-container", { state: "attached", timeout: 30_000 });
  await page.waitForSelector(".ProseMirror", { timeout: 30_000 });
  const publish = page.locator('#document-actions button:has-text("Publish")').first();
  await expect(publish).toBeVisible();

  await publish.click();

  const toast = page.locator("#toast-container > div");
  await expect(toast).toBeVisible();
  await expect
    .poll(() => toastOpacity(page), {
      message: "the toast must become opaque, not merely exist",
      timeout: 5_000,
    })
    .toBeGreaterThan(0.9);

  await page.waitForTimeout(600);
  expect(await toastOpacity(page)).toBeGreaterThan(0.9);

  const opacities = await page.evaluate(
    () =>
      new Promise<number[]>((resolve) => {
        const samples: number[] = [];
        const started = performance.now();
        const tick = () => {
          const el = document.querySelector("#toast-container > div");
          if (!el || performance.now() - started > 12_000) return resolve(samples);
          samples.push(Number(getComputedStyle(el).opacity));
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
  );

  await expect(toast).toHaveCount(0);

  const fadeStart = opacities.findIndex((value) => value < 0.5);
  expect(fadeStart, "the toast must visibly fade before it goes").toBeGreaterThan(-1);
  expect(
    Math.max(...opacities.slice(fadeStart)),
    "once fading, it must not come back — that is the leave playing twice",
  ).toBeLessThan(0.5);
});
