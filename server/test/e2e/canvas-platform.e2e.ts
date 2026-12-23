import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { openCanvasCopy } from "./canvasCopy.ts";

const CANVAS = process.env.VEKTOR_E2E_CANVAS_PLATFORM;
const IMAGE = '[data-shape-id="shape-fixture-image"]';
const SECTION = '[data-shape-id="shape-fixture-clip-section"]';

async function openCanvas(page: Page) {
  await openCanvasCopy(page, CANVAS);
  await page.waitForSelector(IMAGE, { state: "attached", timeout: 30_000 });
}

async function box(page: Page, selector: string) {
  const found = await page.locator(selector).boundingBox();
  if (!found) throw new Error(`${selector} has no box`);
  return found;
}

function scenePixel(page: Page, point: { x: number; y: number }) {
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

const isRed = ([r, g, b, a]: number[]) => a > 200 && r > 180 && g < 90 && b < 90;
const isCyan = ([r, g, b, a]: number[]) => a > 200 && r < 90 && g > 180 && b > 180;

async function imageCentre(page: Page) {
  const image = await box(page, IMAGE);
  return { x: image.x + image.width / 2, y: image.y + image.height / 2 };
}

test("an extension inspector edits the image through its processor", async ({ page }) => {
  await openCanvas(page);
  const centre = await imageCentre(page);
  await expect.poll(async () => isRed(await scenePixel(page, centre))).toBe(true);

  await page.mouse.dblclick(centre.x, centre.y);
  const invert = page.getByLabel("Invert colours");
  await page.getByRole("button", { name: "Invert", exact: true }).click();
  await expect(invert).toBeVisible();
  await invert.check();
  await expect
    .poll(async () => isCyan(await scenePixel(page, centre)), {
      message: "the processor's output has to replace the image",
    })
    .toBe(true);

  await page.locator('.canvas-toolbar button[aria-label="Undo"]').click();
  await expect
    .poll(async () => isRed(await scenePixel(page, centre)), {
      message: "undo removes the slot, so the raw image paints again",
    })
    .toBe(true);
  await expect(invert).not.toBeChecked();
});

test("an image takes the shape and outline of a shape", async ({ page }) => {
  await openCanvas(page);
  const image = await box(page, IMAGE);
  const corner = { x: image.x + 4, y: image.y + 4 };
  const centre = await imageCentre(page);
  await expect.poll(async () => isRed(await scenePixel(page, corner))).toBe(true);

  await page.mouse.dblclick(centre.x, centre.y);
  await page.getByRole("button", { name: "Shape: Rectangle" }).click();
  await page.locator(".canvas-edit-menu").getByText("Ellipse", { exact: true }).click();
  await expect
    .poll(async () => isRed(await scenePixel(page, corner)), {
      message: "the ellipse has to cut the corner off the image",
    })
    .toBe(false);
  expect(isRed(await scenePixel(page, centre))).toBe(true);
});

test("a see-through shape blurs what lies behind it", async ({ page }) => {
  await openCanvas(page);
  const image = await box(page, IMAGE);
  const middle = image.y + image.height / 2;
  const edge = { x: image.x + 4, y: middle };

  await page.keyboard.press("s");
  await page.mouse.move(image.x - 60, middle - 40);
  await page.mouse.down();
  await page.mouse.move(image.x + 60, middle + 40, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.press("Escape");
  await page.mouse.dblclick(image.x + 20, middle);
  await page.getByRole("button", { name: "Color", exact: true }).click();
  await page.getByRole("button", { name: "Color transparent" }).click();
  await expect.poll(async () => isRed(await scenePixel(page, edge))).toBe(true);

  await page.getByRole("spinbutton", { name: "Background blur" }).fill("24");
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => isRed(await scenePixel(page, edge)), {
      message: "the edge of the image has to blend with its surroundings",
    })
    .toBe(false);
});

test("a fill turns into a second colour along its angle", async ({ page }) => {
  await openCanvas(page);
  const centre = await imageCentre(page);
  const left = { x: centre.x - 24, y: centre.y + 14 };
  const right = { x: centre.x + 24, y: centre.y + 14 };
  const blueness = async (point: { x: number; y: number }) => {
    const [red, , blue] = await scenePixel(page, point);
    return blue - red;
  };

  await page.keyboard.press("s");
  await page.mouse.move(centre.x - 30, centre.y - 20);
  await page.mouse.down();
  await page.mouse.move(centre.x + 30, centre.y + 20, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.press("Escape");
  await page.mouse.dblclick(centre.x, centre.y);
  await page.getByRole("button", { name: "Color", exact: true }).click();
  await page.getByRole("button", { name: "Linear", exact: true }).click();
  await page.getByRole("spinbutton", { name: "Angle" }).fill("90");
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => (await blueness(right)) - (await blueness(left)), {
      message: "white has to turn blue from left to right",
    })
    .toBeGreaterThan(80);

  await page.getByRole("button", { name: "Solid fill" }).click();
  await expect
    .poll(async () => Math.abs((await blueness(right)) - (await blueness(left))))
    .toBeLessThan(5);
});

test("an image casts a shadow, and stops when it is switched off", async ({ page }) => {
  await openCanvas(page);
  const image = await box(page, IMAGE);
  const centre = await imageCentre(page);
  const below = { x: centre.x, y: image.y + image.height + 6 };
  const before = await scenePixel(page, below);

  await page.mouse.dblclick(centre.x, centre.y);
  await page.getByRole("button", { name: "Shadow", exact: true }).click();
  const toggle = page.getByRole("switch", { name: "Shadow" });
  await toggle.check({ force: true });
  await expect
    .poll(async () => (await scenePixel(page, below)).join(), {
      message: "the shadow has to show below the image",
    })
    .not.toBe(before.join());
  expect(isRed(await scenePixel(page, centre)), "the image covers its shadow").toBe(true);

  await toggle.uncheck({ force: true });
  await expect
    .poll(async () => (await scenePixel(page, below)).join())
    .toBe(before.join());
});

test("cropping an image narrows it, and undoes in one step", async ({ page }) => {
  await openCanvas(page);
  const before = await box(page, IMAGE);
  const centre = await imageCentre(page);
  await page.mouse.dblclick(centre.x, centre.y);

  await page.mouse.move(before.x, centre.y);
  await page.mouse.down();
  await page.mouse.move(before.x + 60, centre.y, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.press("Enter");

  const width = async () => Math.round((await box(page, IMAGE)).width);
  await expect.poll(width).toBe(Math.round(before.width - 60));
  const after = await box(page, IMAGE);
  expect(Math.round(after.x + after.width), "the other side stays put").toBe(
    Math.round(before.x + before.width),
  );
  await page.locator('.canvas-toolbar button[aria-label="Undo"]').click();
  await expect.poll(width).toBe(Math.round(before.width));
});

test("undoing several crops restores the whole image", async ({ page }) => {
  await openCanvas(page);
  const before = await box(page, IMAGE);
  const centre = await imageCentre(page);
  const drag = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 6 });
    await page.mouse.up();
  };
  const size = async () => {
    const { width, height } = await box(page, IMAGE);
    return [Math.round(width), Math.round(height)];
  };
  await page.mouse.dblclick(centre.x, centre.y);
  await drag(before, { x: before.x + 40, y: before.y + 30 });
  await drag({ x: before.x + 40, y: centre.y }, { x: before.x + 80, y: centre.y });
  await page.keyboard.press("Enter");
  const cropped = [Math.round(before.width - 80), Math.round(before.height - 30)];
  await expect.poll(size).toEqual(cropped);

  const undo = page.locator('.canvas-toolbar button[aria-label="Undo"]');
  const redo = page.locator('.canvas-toolbar button[aria-label="Redo"]');
  await undo.click();
  await undo.click();
  await expect.poll(size).toEqual([Math.round(before.width), Math.round(before.height)]);
  await redo.click();
  await redo.click();
  await expect.poll(size).toEqual(cropped);
});

test("a clipping section cuts its contents and their hit area", async ({ page }) => {
  await openCanvas(page);
  const section = await box(page, SECTION);
  const image = await box(page, IMAGE);
  const overhang = {
    x: (section.x + section.width + image.x + image.width) / 2,
    y: image.y + image.height / 2,
  };
  const inside = { x: (image.x + section.x + section.width) / 2, y: overhang.y };

  await expect.poll(async () => isRed(await scenePixel(page, inside))).toBe(true);
  expect(isRed(await scenePixel(page, overhang)), "the overhang must not paint").toBe(
    false,
  );

  const inspector = page.getByRole("button", { name: "Invert", exact: true });
  await page.mouse.dblclick(overhang.x, overhang.y);
  await expect(inspector).toHaveCount(0);
  await page.mouse.dblclick(inside.x, inside.y);
  await expect(inspector).toBeVisible();
});

test("a marquee over a whole section selects only the section", async ({ page }) => {
  await openCanvas(page);
  const section = await box(page, SECTION);
  const image = await box(page, IMAGE);
  const selected = page.locator('[role="treeitem"][aria-selected="true"]');

  await page.mouse.move(section.x - 40, section.y - 40);
  await page.mouse.down();
  await page.mouse.move(image.x + image.width + 20, section.y + section.height + 20, {
    steps: 8,
  });
  await page.mouse.up();
  await expect(selected).toHaveCount(1);
  await expect(selected).toHaveAttribute(
    "data-element-id",
    "shape-fixture-clip-section",
  );

  await page.keyboard.press("Delete");
  await expect(page.locator(SECTION)).toHaveCount(0);
  await expect(page.locator(IMAGE), "the contents go with their section").toHaveCount(0);
});

test("elements reorder with the bracket keys and in the layer panel", async ({ page }) => {
  await openCanvas(page);
  const centre = await imageCentre(page);
  const covered = async () => !isRed(await scenePixel(page, centre));

  await page.keyboard.press("s");
  await page.mouse.move(centre.x - 30, centre.y - 20);
  await page.mouse.down();
  await page.mouse.move(centre.x + 30, centre.y + 20, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.press("Escape");
  await page.mouse.click(centre.x, centre.y);
  await expect.poll(covered, { message: "a new shape lies on top" }).toBe(true);

  await page.keyboard.press("[");
  await expect.poll(covered, { message: "[ sends it to the back" }).toBe(false);
  await page.keyboard.press("]");
  await expect.poll(covered, { message: "] brings it to the front" }).toBe(true);

  const layers = page.getByRole("region", { name: "Layers" }).getByRole("listitem");
  await expect(layers.first(), "an element shows its section's layers").toContainText(
    "Rectangle",
  );
  const section = await box(page, SECTION);
  await page.keyboard.press("Escape");
  await expect(layers).toHaveCount(0);
  await page.mouse.click(section.x + 10, section.y - 15);
  await expect(layers.first()).toContainText("Rectangle");
  await layers.last().dragTo(layers.first(), { targetPosition: { x: 40, y: 4 } });
  await expect(layers.first()).not.toContainText("Rectangle");
  await layers.first().getByRole("button").first().click();
  await expect(layers.first(), "the panel stays open for its own layers").toBeVisible();
});

test("a section exports its contents at the chosen scale", async ({ page }) => {
  await openCanvas(page);
  // A section only shows its export controls when it is wide enough on screen for them.
  const before = await box(page, SECTION);
  await page.keyboard.press("f");
  await expect
    .poll(async () => (await box(page, SECTION)).width)
    .toBeGreaterThan(before.width);
  const section = await box(page, SECTION);
  const row = section.y - 26 + 11;
  const right = section.x + section.width;

  const scaleMenu = page.getByRole("menuitem", { name: "2×" });
  await page.mouse.click(right - 75, row);
  await expect(scaleMenu, "only a selected section has controls").toHaveCount(0);
  await page.mouse.click(section.x + 10, row);
  await page.mouse.click(right - 75, row);
  await scaleMenu.click();

  const download = page.waitForEvent("download");
  await page.mouse.click(right - 8, row);
  await page.getByRole("menuitem", { name: "PNG" }).click();
  const file = await (await download).path();
  const png = readFileSync(file);
  expect(png.readUInt32BE(16), "width").toBe(800);
  expect(png.readUInt32BE(20), "height").toBe(600);

  const pixel = await page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    return Array.from(context.getImageData(600, 300, 1, 1).data);
  }, png.toString("base64"));
  expect(isRed(pixel), `exported pixel ${pixel}`).toBe(true);
});

test("selected sections export into one PDF, a page each", async ({ page }) => {
  await openCanvas(page);
  const viewport = await box(page, "vektor-canvas .canvas-viewport");
  const start = { x: viewport.x + 320, y: viewport.y + viewport.height - 260 };
  await page.keyboard.press("t");
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 240, start.y + 160, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.press("Escape");
  await page.mouse.move(viewport.x + viewport.width - 20, viewport.y + 20);
  await page.keyboard.press("ControlOrMeta+a");

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export as PDF" }).click();
  const pdf = readFileSync(await (await download).path()).toString("latin1");
  expect(pdf.startsWith("%PDF-")).toBe(true);
  expect(pdf.match(/\/Type \/Page /g)).toHaveLength(2);
  expect(pdf, "a 400×300 section is 300×225 points").toContain(
    "/MediaBox [0 0 300.00 225.00]",
  );
  const table = Number(/startxref\n(\d+)/.exec(pdf)?.[1]);
  expect(pdf.slice(table, table + 4)).toBe("xref");
});

test("the section tool sizes a new frame by dragging", async ({ page }) => {
  await openCanvas(page);
  const mirrors = page.locator("vektor-canvas .canvas-text-mirror > li");
  const before = await mirrors.count();
  const viewport = await box(page, "vektor-canvas .canvas-viewport");
  const start = { x: viewport.x + 320, y: viewport.y + viewport.height - 260 };

  await page.keyboard.press("t");
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let step = 1; step <= 10; step++) {
    await page.mouse.move(start.x + step * 24, start.y + step * 16);
  }
  await page.mouse.up();

  await expect.poll(() => mirrors.count()).toBe(before + 1);
  const sizes = await mirrors.evaluateAll((items) =>
    items.map((item) => {
      const rect = item.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }),
  );
  const created = sizes.find(
    (rect) => Math.abs(rect.x - start.x) < 2 && Math.abs(rect.y - start.y) < 2,
  );
  expect(created, "a frame from the drag start").toBeDefined();
  expect(created?.width).toBeCloseTo(240, -1);
  expect(created?.height).toBeCloseTo(160, -1);

  await page.keyboard.press("Escape");
  await page.locator('.canvas-toolbar button[aria-label="Undo"]').click();
  await expect.poll(() => mirrors.count()).toBe(before);
});
