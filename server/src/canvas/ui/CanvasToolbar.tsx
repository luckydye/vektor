import { For, Show } from "solid-js";
import { Icon } from "#components/Icon.tsx";
import { useTranslation } from "#composeables/useTranslation.ts";
import { type CanvasChrome, swallowPointer } from "./chrome.ts";

export function CanvasToolbar(props: { chrome: CanvasChrome }) {
  const t = useTranslation();

  const { view, frame, run } = props.chrome; // solid-reactivity-ok: stable object

  const activeTool = frame(() => view()?.state.activeTool);
  const canUndo = frame(() => view()?.state.canUndo ?? false);
  const canRedo = frame(() => view()?.state.canRedo ?? false);
  const canEdit = frame(() => view()?.canEdit ?? false);
  const tools = frame(() => view()?.tools ?? []);

  return (
    <div class="canvas-toolbar" onPointerDown={swallowPointer}>
      <For each={tools()}>
        {(tool) => (
          <button
            type="button"
            classList={{ "canvas-tool": true, active: activeTool() === tool.id }}
            aria-label={t(tool.label)}
            aria-pressed={activeTool() === tool.id}
            data-tooltip={`${t(tool.label)} · ${tool.shortcut}`}
            onClick={() => run((canvas) => canvas.setActiveTool(tool.id))}
          >
            <Icon class="canvas-tool-icon" svg={tool.icon} />
          </button>
        )}
      </For>

      <Show when={canEdit()}>
        <button
          type="button"
          class="canvas-tool"
          aria-label={t("Upload file")}
          data-tooltip={t("Upload file")}
          onClick={() => run((canvas) => canvas.uploadFromToolbar())}
        >
          <Icon class="canvas-tool-icon" name="upload-file" />
        </button>
      </Show>

      <span class="canvas-divider" />

      <button
        type="button"
        class="canvas-tool"
        aria-label={t("Undo")}
        data-tooltip={`${t("Undo")} · ⌘Z`}
        disabled={!canUndo()}
        onClick={() => run((canvas) => canvas.undo())}
      >
        <Icon class="canvas-tool-icon" name="undo" />
      </button>
      <button
        type="button"
        class="canvas-tool"
        aria-label={t("Redo")}
        data-tooltip={`${t("Redo")} · ⌘⇧Z`}
        disabled={!canRedo()}
        onClick={() => run((canvas) => canvas.redo())}
      >
        <Icon class="canvas-tool-icon" name="redo" />
      </button>
    </div>
  );
}
