import "@vektorapp/canvas";
import type { CanvasHostElement, CanvasView } from "@vektorapp/canvas";

const canvas = document.getElementById("canvas") as CanvasHostElement;
const toolbar = document.getElementById("toolbar") as HTMLDivElement;

canvas.canedit = true;
canvas.gridtype = "dots";

toolbar.addEventListener("pointerdown", (event) => event.stopPropagation());

function run(command: (view: CanvasView) => void) {
  const view = canvas.view;
  if (!view) return;
  command(view);
  canvas.requestFrame();
}

let lastKey = "";

function renderToolbar() {
  const view = canvas.view;
  if (!view) return;

  const activeTool = view.state.activeTool;
  const key = [
    activeTool,
    JSON.stringify(view.state.toolProperties),
    view.state.penColor,
    view.state.canUndo,
    view.state.canRedo,
  ].join("|");
  if (key === lastKey) return;
  lastKey = key;

  const fragment = document.createDocumentFragment();

  for (const tool of view.tools) {
    const button = document.createElement("button");
    button.type = "button";
    button.title = `${tool.label} (${tool.shortcut})`;
    button.className = activeTool === tool.id ? "active" : "";
    button.innerHTML = tool.icon;
    button.addEventListener("click", () => run((v) => v.setActiveTool(tool.id)));
    fragment.append(button);
  }

  for (const property of view.activeToolProperties()) {
    if (property.kind !== "choice") continue;
    const choiceDivider = document.createElement("span");
    choiceDivider.className = "example-divider";
    fragment.append(choiceDivider);

    for (const option of property.options) {
      const button = document.createElement("button");
      button.type = "button";
      button.title = option.label;
      button.className = view.toolPropertyValue(property.id) === option.id ? "active" : "";
      button.innerHTML = option.icon;
      button.addEventListener("click", () =>
        run((v) => v.setToolProperty(property.id, option.id)),
      );
      fragment.append(button);
    }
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
      swatch.addEventListener("click", () => run((v) => v.setActivePenColor(color)));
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
  undo.addEventListener("click", () => run((v) => v.undo()));
  fragment.append(undo);

  const redo = document.createElement("button");
  redo.type = "button";
  redo.textContent = "Redo";
  redo.disabled = !view.state.canRedo;
  redo.addEventListener("click", () => run((v) => v.redo()));
  fragment.append(redo);

  toolbar.replaceChildren(fragment);
}

canvas.onframe = renderToolbar;
renderToolbar();
