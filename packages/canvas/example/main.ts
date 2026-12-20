import "@vektorapp/canvas";
import type { CanvasHostElement } from "@vektorapp/canvas";

const canvas = document.getElementById("canvas") as CanvasHostElement;
const toolbar = document.getElementById("toolbar") as HTMLDivElement;

canvas.canedit = true;
canvas.gridtype = "dots";

toolbar.addEventListener("pointerdown", (event) => event.stopPropagation());

function renderToolbar() {
  const view = canvas.view;
  if (!view) return;

  const activeTool = view.state.activeTool;
  const fragment = document.createDocumentFragment();

  for (const tool of view.tools) {
    const button = document.createElement("button");
    button.type = "button";
    button.title = `${tool.label} (${tool.shortcut})`;
    button.className = activeTool === tool.id ? "active" : "";
    button.innerHTML = tool.icon;
    button.addEventListener("click", () => view.setActiveTool(tool.id));
    fragment.append(button);
  }

  const shapeDivider = document.createElement("span");
  shapeDivider.className = "example-divider";
  fragment.append(shapeDivider);

  for (const item of view.shapeLibrary.slice(0, 4)) {
    const button = document.createElement("button");
    button.type = "button";
    button.title = item.label;
    button.className =
      activeTool === "shape" && view.activeShapeId === item.id ? "active" : "";
    button.innerHTML = item.icon;
    button.addEventListener("click", () => view.pickShapeLibraryItem(item));
    fragment.append(button);
  }

  if (activeTool === "draw") {
    const colorDivider = document.createElement("span");
    colorDivider.className = "example-divider";
    fragment.append(colorDivider);

    for (const color of view.penColors) {
      const swatch = document.createElement("button");
      swatch.type = "button";
      swatch.className = `example-swatch${view.state.penColor === color ? " active" : ""}`;
      swatch.style.background = color;
      swatch.title = color;
      swatch.addEventListener("click", () => view.setPenColor(color));
      fragment.append(swatch);
    }
  }

  const historyDivider = document.createElement("span");
  historyDivider.className = "example-divider";
  fragment.append(historyDivider);

  const undo = document.createElement("button");
  undo.type = "button";
  undo.textContent = "Undo";
  undo.disabled = !view.state.canUndo;
  undo.addEventListener("click", () => view.undo());
  fragment.append(undo);

  const redo = document.createElement("button");
  redo.type = "button";
  redo.textContent = "Redo";
  redo.disabled = !view.state.canRedo;
  redo.addEventListener("click", () => view.redo());
  fragment.append(redo);

  toolbar.replaceChildren(fragment);
}

canvas.onframe = renderToolbar;
renderToolbar();
