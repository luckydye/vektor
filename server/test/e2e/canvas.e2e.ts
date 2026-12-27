import { expect, type Page, test } from "@playwright/test";
import { openCanvasCopy, scenePixel } from "./canvasCopy.ts";

const SPACE = process.env.VEKTOR_E2E_SPACE ?? "visual";
const CANVAS = process.env.VEKTOR_E2E_CANVAS;

const SECOND_CANVAS = process.env.VEKTOR_E2E_CANVAS_SECOND ?? "other-canvas-fixture";
const CATEGORY = "Guidelines";

const SHAPES = 'vektor-canvas [role="treeitem"]';
const NOTE = '[data-shape-id="shape-fixture-note"]';
const OTHER_NOTE = '[data-shape-id="shape-fixture-other-note"]';

async function openCanvas(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

  await openCanvasCopy(page, CANVAS);
  await page.waitForSelector(SHAPES, { state: "attached", timeout: 30_000 });
  return errors;
}

function paintedPixels(page: Page, layer: string) {
  return page.evaluate((className) => {
    const canvas = document.querySelector<HTMLCanvasElement>(`canvas.${className}`);
    if (!canvas) throw new Error(`no ${className} layer`);
    const copy = document.createElement("canvas");
    copy.width = canvas.width;
    copy.height = canvas.height;
    const context = copy.getContext("2d")!;
    context.drawImage(canvas, 0, 0);
    const { data } = context.getImageData(0, 0, copy.width, copy.height);
    let painted = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] !== 0) painted++;
    return painted;
  }, layer);
}

async function grabPoint(page: Page) {
  const box = await page.locator(NOTE).boundingBox();
  if (!box) throw new Error("note shape has no box");
  return { x: box.x + box.width / 2, y: box.y + 4 };
}

async function noteLeft(page: Page) {
  const box = await page.locator(NOTE).boundingBox();
  if (!box) throw new Error("note shape has no box");
  return Math.round(box.x);
}

async function viewport(page: Page) {
  const box = await page.locator("vektor-canvas .canvas-viewport").boundingBox();
  if (!box) throw new Error("no viewport");
  return box;
}

test("upgrades the host element and paints the document", async ({ page }) => {
  const errors = await openCanvas(page);

  expect(
    await page.evaluate(() => !!customElements.get("vektor-canvas")),
    "the host element must register, or the canvas is an empty box",
  ).toBe(true);

  await expect(page.locator(SHAPES)).toHaveCount(5);
  await expect(page.locator(NOTE)).toHaveCount(1);
  expect(await paintedPixels(page, "canvas-scene")).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});

test("selects on click and clears on a click into empty space", async ({ page }) => {
  await openCanvas(page);
  const grab = await grabPoint(page);
  const box = await viewport(page);

  expect(await paintedPixels(page, "canvas-overlay")).toBe(0);

  await page.mouse.click(grab.x, grab.y);
  await expect
    .poll(() => paintedPixels(page, "canvas-overlay"), {
      message: "selecting must draw handles on the selection layer",
    })
    .toBeGreaterThan(0);

  await page.mouse.click(box.x + box.width - 40, box.y + box.height / 2);
  await expect
    .poll(() => paintedPixels(page, "canvas-overlay"), {
      message: "clicking empty canvas must clear the selection",
    })
    .toBe(0);
});

test("walks the elements with the keyboard, selection following focus", async ({
  page,
}) => {
  await openCanvas(page);
  const hidden = { includeHidden: true };
  const tree = page.getByRole("tree", { name: "Canvas", ...hidden });
  const note = tree.getByRole("treeitem", { name: "Geo: A seeded note.", ...hidden });
  const text = tree.getByRole("treeitem", { name: "Text: Seeded text", ...hidden });

  await note.focus();
  await page.keyboard.press("ArrowRight");
  await expect(text, "arrow right moves to the nearest element that way").toBeFocused();
  await expect(text).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() => paintedPixels(page, "canvas-overlay"), {
      message: "the focused element is selected, so it is painted",
    })
    .toBeGreaterThan(0);

  await page.keyboard.press("Shift+ArrowLeft");
  await expect(note).toBeFocused();
  await expect(tree.getByRole("treeitem", { selected: true, ...hidden })).toHaveCount(2);

  await page.keyboard.press("ArrowDown");
  await expect(tree.getByRole("treeitem", { name: /^Section/, ...hidden })).toBeFocused();

  await page.keyboard.press("End");
  await expect(tree.getByRole("treeitem", { name: "Drawing", ...hidden })).toBeFocused();
});

test("draws the marquee while dragging across empty space", async ({ page }) => {
  await openCanvas(page);
  const box = await viewport(page);
  const startX = box.x + box.width - 260;
  const startY = box.y + 40;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let step = 1; step <= 8; step++) {
    await page.mouse.move(startX - step * 12, startY + step * 26);
  }

  await expect
    .poll(() => paintedPixels(page, "canvas-overlay"), {
      message: "the marquee is painted on the overlay while dragging",
    })
    .toBeGreaterThan(0);

  await page.mouse.up();
  await expect.poll(() => paintedPixels(page, "canvas-overlay")).toBe(0);
});

test("repaints while a shape is dragged", async ({ page }) => {
  await openCanvas(page);
  const before = await noteLeft(page);
  const grab = await grabPoint(page);
  const inside = { x: before + 12, y: grab.y + 8 };
  const color = await scenePixel(page, inside);

  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  for (let step = 1; step <= 12; step++) {
    await page.mouse.move(grab.x + step * 14, grab.y + step * 6);
  }

  // The elements in the page hold still until the drag ends, so only the paint can tell.
  await expect
    .poll(() => scenePixel(page, { x: inside.x + 12 * 14, y: inside.y + 12 * 6 }), {
      message: "the shape must follow the pointer",
    })
    .toEqual(color);
  expect(await scenePixel(page, inside), "the shape must leave its place").not.toEqual(
    color,
  );

  await page.mouse.up();
  await expect.poll(() => noteLeft(page)).toBeGreaterThan(before + 60);
});

test("undo repaints the shape back", async ({ page }) => {
  await openCanvas(page);
  const before = await noteLeft(page);
  const grab = await grabPoint(page);

  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  for (let step = 1; step <= 12; step++) {
    await page.mouse.move(grab.x + step * 14, grab.y + step * 6);
  }
  await page.mouse.up();
  await expect.poll(() => noteLeft(page)).toBeGreaterThan(before + 60);

  await page.keyboard.press("ControlOrMeta+z");
  await expect
    .poll(() => noteLeft(page), { message: "undo has to repaint, not just revert state" })
    .toBeLessThan(before + 20);
});

function activeToolLabel(page: Page) {
  return page
    .locator('.canvas-toolbar [aria-pressed="true"]')
    .first()
    .getAttribute("aria-label");
}

test("reflects the active tool in the toolbar, by key and by click", async ({ page }) => {
  await openCanvas(page);
  expect(await activeToolLabel(page)).toBe("Select");

  await page.keyboard.press("s");
  await expect
    .poll(() => activeToolLabel(page), { message: "a shortcut must update the toolbar" })
    .toBe("Shape");

  await page.locator('.canvas-toolbar button[aria-label="Select"]').first().click();
  await expect
    .poll(() => activeToolLabel(page), { message: "a toolbar click must take effect" })
    .toBe("Select");
});

test("undo and redo buttons follow the document", async ({ page }) => {
  await openCanvas(page);
  const undo = page.locator('.canvas-toolbar button[aria-label="Undo"]');
  await expect(undo).toBeDisabled();

  const grab = await grabPoint(page);
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  for (let step = 1; step <= 12; step++) {
    await page.mouse.move(grab.x + step * 14, grab.y + step * 6);
  }
  await page.mouse.up();

  await expect(undo, "a completed drag must enable undo").toBeEnabled();
  await undo.click();
  await expect.poll(() => noteLeft(page)).toBeLessThan(grab.x);
});

test("shows tool properties only while a tool has them", async ({ page }) => {
  await openCanvas(page);
  const bar = page.locator(".canvas-tool-properties");
  await expect(bar, "the select tool configures nothing").toHaveCount(0);

  await page.keyboard.press("w");
  await expect(bar).toBeVisible();

  const swatches = page.locator(".canvas-tool-properties .canvas-color-swatch");
  await swatches.nth(2).click();
  await expect(
    page.locator(".canvas-tool-properties .canvas-color-swatch.active"),
    "picking a colour must mark it active",
  ).toHaveCount(1);

  await page.keyboard.press("q");
  await expect(bar).toHaveCount(0);
});

test("edits an element in place without a properties panel", async ({ page }) => {
  await openCanvas(page);
  const editor = page.locator(".canvas-edit-layer");
  await expect(page.locator(".canvas-properties-sidebar")).toHaveCount(0);

  const geo = page.locator('.canvas-text-mirror [data-shape-id="shape-fixture-geo"]');
  const box = await geo.boundingBox();
  if (!box) throw new Error("geo fixture has no box");
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

  await page.mouse.click(point.x, point.y);
  await expect(editor, "selecting alone must not open the editor").toHaveCount(0);

  await page.mouse.dblclick(point.x, point.y);
  await expect(editor).toBeVisible();
  await expect(page.locator(".canvas-edit-chip-row")).toBeVisible();
  await expect(
    page.locator('.canvas-edit-chip[aria-label="Outline"]:has(.canvas-edit-chip-swatch)'),
    "element properties are edited on the element",
  ).toBeVisible();

  const radius = page.locator('.canvas-edit-handle[aria-label^="Corner radius"]');
  await expect(radius).toBeVisible();
  const handle = await radius.boundingBox();
  if (!handle) throw new Error("radius handle has no box");

  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 32, handle.y + handle.height / 2);
  await page.mouse.up();
  await expect(
    radius.locator(".canvas-edit-handle-value"),
    "dragging the corner handle changes the radius",
  ).toHaveText(/^[1-9]\d* px$/);

  await page.keyboard.press("ControlOrMeta+z");
  await expect(
    radius.locator(".canvas-edit-handle-value"),
    "a whole handle drag must undo as one step",
  ).toHaveText("0 px");

  await page.mouse.click(handle.x + handle.width / 2, handle.y + handle.height / 2);
  const input = page.locator(".canvas-edit-input");
  await expect(input).toBeVisible();
  await input.fill("24");
  await input.press("Enter");
  await expect(radius.locator(".canvas-edit-handle-value")).toHaveText("24 px");

  await page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);

  const viewportBox = await viewport(page);
  await page.mouse.click(viewportBox.x + 320, viewportBox.y + 80);
  await expect(editor).toHaveCount(0);
});

test("edits a text element in place", async ({ page }) => {
  await openCanvas(page);
  const text = page.locator('.canvas-text-mirror [data-shape-id="shape-fixture-text"]');
  const box = await text.boundingBox();
  if (!box) throw new Error("text fixture has no box");

  await page.mouse.dblclick(box.x + 20, box.y + box.height / 2);
  await expect(page.locator(".canvas-edit-layer")).toBeVisible();
  const fontSize = page.locator('.canvas-edit-handle[aria-label^="Font size"]');
  await expect(fontSize).toBeVisible();
  await expect(fontSize.locator(".canvas-edit-handle-value")).toHaveText(/\d+ px/);
});

test("paints a text the same while it is edited as after", async ({ page }) => {
  await openCanvas(page);
  const text = page.locator('.canvas-text-mirror [data-shape-id="shape-fixture-text"]');
  const box = await text.boundingBox();
  if (!box) throw new Error("text fixture has no box");
  const scene = () =>
    page.evaluate(({ x, y, width, height }) => {
      const canvas = document.querySelector<HTMLCanvasElement>("canvas.canvas-scene");
      if (!canvas) throw new Error("no scene layer");
      const bounds = canvas.getBoundingClientRect();
      const ratio = canvas.width / bounds.width;
      const copy = document.createElement("canvas");
      copy.width = Math.ceil(width * 2 * ratio);
      copy.height = Math.ceil(height * ratio);
      copy
        .getContext("2d")!
        .drawImage(canvas, (bounds.x - x) * ratio, (bounds.y - y) * ratio);
      return copy.toDataURL();
    }, box);
  const caret = page.locator(".canvas-text-caret");

  const before = await scene();
  await page.mouse.dblclick(box.x + 20, box.y + box.height / 2);
  await expect(caret).toBeVisible();
  expect(await scene(), "opening the editor must not move the text").toBe(before);

  await page.keyboard.press("End");
  await page.keyboard.type(" and more");
  await expect.poll(scene, { message: "typing shows in the scene" }).not.toBe(before);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Last");
  await page.waitForTimeout(200);
  const edited = await scene();

  await page.keyboard.press("Escape");
  await expect(caret).toHaveCount(0);
  await expect.poll(scene, { message: "closing the editor keeps the text" }).toBe(edited);
});

test("typed text is part of the undo history", async ({ page }) => {
  await openCanvas(page);
  const text = page.locator('.canvas-text-mirror [data-shape-id="shape-fixture-text"]');
  const box = await text.boundingBox();
  if (!box) throw new Error("text fixture has no box");
  const caret = page.locator(".canvas-text-caret");
  const write = async () => {
    await page.mouse.dblclick(box.x + 20, box.y + box.height / 2);
    await expect(caret).toBeVisible();
    await page.keyboard.press("End");
    await page.keyboard.type("!");
  };

  await write();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(caret, "undoing the text keeps it open").toBeVisible();
  await page.keyboard.press("Escape");
  await expect(text).toHaveText("Seeded text");

  await write();
  await page.keyboard.press("Escape");
  await expect(text).toHaveText("Seeded text!");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(text, "undo reaches text that is no longer open").toHaveText(
    "Seeded text",
  );
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(text).toHaveText("Seeded text!");
});

test("edits a drawing on the canvas", async ({ page }) => {
  await openCanvas(page);
  const note = await page.locator(NOTE).boundingBox();
  if (!note) throw new Error("note fixture has no box");
  const scale = note.width / 220;
  const x = note.x + 620 * scale;
  const y = note.y + 285 * scale;

  await page.mouse.dblclick(x, y);
  await expect(page.locator(".canvas-edit-layer")).toBeVisible();
  await expect(
    page.locator('.canvas-edit-chip[aria-label="Color"]'),
    "a drawing gets its colour on the stroke",
  ).toBeVisible();
  await expect(page.locator(".canvas-edit-handle")).toHaveCount(0);
});

test("opens the element palette from the element", async ({ page }) => {
  await openCanvas(page);
  const geo = page.locator('.canvas-text-mirror [data-shape-id="shape-fixture-geo"]');
  const box = await geo.boundingBox();
  if (!box) throw new Error("geo fixture has no box");

  await page.mouse.dblclick(box.x + 30, box.y + box.height / 2);
  const fill = page.locator('.canvas-edit-chip[aria-label="Color"]');
  await fill.click();
  const menu = page.locator(".canvas-edit-menu");
  await expect(menu).toBeVisible();
  await expect(menu.locator(".canvas-color-swatch")).not.toHaveCount(0);
  await menu.locator(".canvas-color-swatch").nth(2).click();
  await expect(menu).toHaveCount(0);
});

test("inserts a shape by dragging with a tool, and undoes it", async ({ page }) => {
  await openCanvas(page);
  const shapes = page.locator(SHAPES);
  const before = await shapes.count();
  const box = await viewport(page);

  await page.keyboard.press("s");
  const startX = box.x + 300;
  const startY = box.y + box.height - 150;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let step = 1; step <= 10; step++) {
    await page.mouse.move(startX + step * 18, startY + step * 8);
  }
  await page.mouse.up();

  await expect
    .poll(() => shapes.count(), { message: "the new shape must appear" })
    .toBe(before + 1);

  await page.mouse.click(box.x + 320, box.y + 80);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => shapes.count()).toBe(before);
});

test("draws ink on the overlay, commits it to the scene, and undoes it", async ({
  page,
}) => {
  const errors = await openCanvas(page);
  const box = await viewport(page);
  const sceneBefore = await paintedPixels(page, "canvas-scene");

  await page.keyboard.press("w");
  const startX = box.x + box.width - 300;
  const startY = box.y + box.height - 200;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let step = 1; step <= 12; step++) {
    await page.mouse.move(startX + step * 14, startY + Math.sin(step / 2) * 30);
  }
  await expect
    .poll(() => paintedPixels(page, "canvas-overlay"), {
      message: "the stroke under the pen must draw on the overlay",
    })
    .toBeGreaterThan(0);
  await page.mouse.up();

  await expect
    .poll(() => paintedPixels(page, "canvas-scene"), {
      message: "a finished stroke must be tessellated onto the scene",
    })
    .toBeGreaterThan(sceneBefore);

  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => paintedPixels(page, "canvas-scene")).toBe(sceneBefore);
  expect(errors).toEqual([]);
});

test("switching to another canvas paints the other document", async ({ page }) => {
  const errors = await openCanvas(page);
  await expect(page.locator(NOTE)).toHaveCount(1);

  await page.locator(`nav button:has-text("${CATEGORY}")`).first().click();
  const link = page.locator(`a[href="/${SPACE}/doc/${SECOND_CANVAS}"]`);
  await link.click();

  await expect(page.locator(OTHER_NOTE)).toHaveCount(1);
  await expect(
    page.locator(NOTE),
    "the shapes of the canvas we left must be gone",
  ).toHaveCount(0);
  expect(errors).toEqual([]);

  await page.goBack();
  await expect(page.locator(NOTE)).toHaveCount(1);
  await expect(page.locator(OTHER_NOTE)).toHaveCount(0);
  expect(
    await paintedPixels(page, "canvas-scene"),
    "the painted layers belong to the controller, and it is a new one",
  ).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});
