import type { CanvasLayer } from "@vektorapp/canvas";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Icon } from "#components/Icon.tsx";
import { useTranslation } from "#composeables/useTranslation.ts";
import { type CanvasChrome, swallowPointer } from "./chrome.ts";

type DropTarget = { id: string; side: "above" | "below" };

/** Lists what lies in the section around the selection, topmost first. */
export function CanvasLayers(props: { chrome: CanvasChrome }) {
  const { view, frame, run } = props.chrome; // solid-reactivity-ok: stable object

  const panel = frame(() => view()?.layerPanel() ?? null);
  const selectedIds = frame(() => view()?.state.selectedIds ?? new Set<string>());
  // Kept here, so that it stays collapsed from one selection to the next.
  const [open, setOpen] = createSignal(true);
  const canEdit = frame(() => view()?.canEdit() ?? false);

  return (
    <Show when={canEdit() && panel()}>
      {(current) => (
        <LayerPanel
          open={open()}
          onToggle={() => setOpen(!open())}
          layers={current().layers}
          selectedIds={selectedIds()}
          onSelect={(layer, additive) =>
            run((canvas) => canvas.selectLayer(layer.ids, additive))
          }
          onOpen={(id, isOpen) => run((canvas) => canvas.setLayerOpen(id, isOpen))}
          onHover={(id) => run((canvas) => canvas.highlightElement(id))}
          onMove={(id, target) =>
            run((canvas) => canvas.moveLayer(id, target.id, target.side))
          }
          onRename={(id, name) => run((canvas) => canvas.renameLayer(id, name))}
          onLock={(id, locked) => run((canvas) => canvas.setLayerLocked(id, locked))}
        />
      )}
    </Show>
  );
}

function LayerPanel(props: {
  open: boolean;
  onToggle: () => void;
  layers: readonly CanvasLayer[];
  selectedIds: ReadonlySet<string>;
  onSelect: (layer: CanvasLayer, additive: boolean) => void;
  onOpen: (id: string, isOpen: boolean) => void;
  onHover: (id: string | null) => void;
  onMove: (id: string, target: DropTarget) => void;
  onRename: (id: string, name: string) => void;
  onLock: (id: string, locked: boolean) => void;
}) {
  const t = useTranslation();
  const [dragged, setDragged] = createSignal<string | null>(null);
  const [drop, setDrop] = createSignal<DropTarget | null>(null);

  // Rows are keyed by id, so that they keep their state while the elements change.
  const ids = createMemo(() => props.layers.map((layer) => layer.id));
  const byId = createMemo(() => new Map(props.layers.map((layer) => [layer.id, layer])));

  onCleanup(() => props.onHover(null));

  function endDrag() {
    setDragged(null);
    setDrop(null);
  }

  return (
    <section
      class="canvas-layers"
      classList={{ "is-open": props.open }}
      aria-label={t("Layers")}
      onPointerDown={swallowPointer}
      onPointerLeave={() => props.onHover(null)}
    >
      <button
        type="button"
        class="canvas-layers-header"
        aria-expanded={props.open}
        onClick={() => props.onToggle()}
      >
        {t("Layers")}
        <Icon class="canvas-layers-chevron" name="chevron-down" />
      </button>
      <Show when={props.open}>
        <Show
          when={ids().length > 0}
          fallback={<p class="canvas-layers-empty">{t("This section is empty")}</p>}
        >
          <ul class="canvas-layers-list" data-canvas-wheel-scroll>
            <For each={ids()}>
              {(id) => (
                <Show when={byId().get(id)}>
                  {(layer) => (
                    <LayerRow
                      layer={layer()}
                      selected={layer().ids.every((element) =>
                        props.selectedIds.has(element),
                      )}
                      dragged={dragged() === id}
                      drop={drop()?.id === id ? drop()?.side : undefined}
                      onSelect={(additive) => props.onSelect(layer(), additive)}
                      onOpen={(isOpen) => props.onOpen(id, isOpen)}
                      onHover={() => props.onHover(layer().editable ? id : null)}
                      onRename={(name) => props.onRename(id, name)}
                      onLock={(locked) => props.onLock(id, locked)}
                      onDragStart={() => setDragged(id)}
                      onDragOver={(side) => {
                        const moved = byId().get(dragged() ?? "");
                        const isSibling = moved?.sectionId === layer().sectionId;
                        if (!isSibling || moved.id === id || !layer().editable)
                          return false;
                        setDrop({ id, side });
                        return true;
                      }}
                      onDrop={() => {
                        const moved = dragged();
                        const target = drop();
                        endDrag();
                        if (moved && target) props.onMove(moved, target);
                      }}
                      onDragEnd={endDrag}
                    />
                  )}
                </Show>
              )}
            </For>
          </ul>
        </Show>
      </Show>
    </section>
  );
}

function LayerRow(props: {
  layer: CanvasLayer;
  selected: boolean;
  dragged: boolean;
  drop: DropTarget["side"] | undefined;
  onSelect: (additive: boolean) => void;
  onOpen: (isOpen: boolean) => void;
  onHover: () => void;
  onRename: (name: string) => void;
  onLock: (locked: boolean) => void;
  onDragStart: () => void;
  /** Returns whether the dragged layer can be dropped here. */
  onDragOver: (side: DropTarget["side"]) => boolean;
  onDrop: () => void;
  onDragEnd: () => void;
}) {
  const t = useTranslation();
  const [renaming, setRenaming] = createSignal(false);
  let row!: HTMLLIElement;

  const fixed = () => !props.layer.editable || props.layer.locked;

  createEffect(() => {
    if (props.selected) row.scrollIntoView({ block: "nearest" });
  });

  function finishRename(name: string | null) {
    if (!renaming()) return;
    setRenaming(false);
    if (name !== null && name !== props.layer.name) props.onRename(name);
  }

  return (
    <li
      ref={row}
      class="canvas-layer"
      classList={{
        "is-selected": props.selected,
        "is-dragged": props.dragged,
        "is-locked": props.layer.locked,
        "is-drop-above": props.drop === "above",
        "is-drop-below": props.drop === "below",
      }}
      style={{ "--canvas-layer-depth": props.layer.depth }}
      draggable={!fixed() && !renaming()}
      onPointerEnter={() => props.onHover()}
      onDragStart={(event) => {
        if (!event.dataTransfer) throw new Error("A drag carries no data");
        // Its own type, so that the canvas does not take a dropped row for content.
        event.dataTransfer.setData("application/x-vektor-canvas-layer", props.layer.id);
        event.dataTransfer.effectAllowed = "move";
        props.onDragStart();
      }}
      onDragOver={(event) => {
        const { top, height } = event.currentTarget.getBoundingClientRect();
        const side = event.clientY < top + height / 2 ? "above" : "below";
        if (props.onDragOver(side)) event.preventDefault();
      }}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        props.onDrop();
      }}
      onDragEnd={() => props.onDragEnd()}
    >
      <Show when={props.layer.isOpen !== null}>
        <button
          type="button"
          class="canvas-layer-toggle"
          aria-expanded={props.layer.isOpen === true}
          aria-label={props.layer.isOpen ? t("Collapse") : t("Expand")}
          onClick={() => props.onOpen(!props.layer.isOpen)}
        >
          <Icon class="canvas-layers-chevron" name="chevron-down" />
        </button>
      </Show>
      <Show
        when={!renaming()}
        fallback={
          <input
            class="canvas-layer-input"
            aria-label={t("Rename")}
            value={props.layer.name}
            ref={(element) => {
              queueMicrotask(() => {
                element.focus({ preventScroll: true });
                element.select();
              });
            }}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Enter") finishRename(event.currentTarget.value);
              else if (event.key === "Escape") finishRename(null);
            }}
            onBlur={(event) => finishRename(event.currentTarget.value)}
          />
        }
      >
        <button
          type="button"
          class="canvas-layer-main"
          aria-pressed={props.selected}
          onClick={(event) =>
            props.onSelect(event.shiftKey || event.metaKey || event.ctrlKey)
          }
          onDblClick={() => {
            if (!fixed()) setRenaming(true);
          }}
        >
          <Icon class="canvas-layer-icon" svg={props.layer.icon} />
          <span class="canvas-layer-name">{props.layer.name}</span>
        </button>
      </Show>
      <Show when={props.layer.editable && !renaming()}>
        <button
          type="button"
          class="canvas-layer-lock"
          aria-label={props.layer.locked ? t("Unlock") : t("Lock")}
          data-tooltip={props.layer.locked ? t("Unlock") : t("Lock")}
          onClick={() => props.onLock(!props.layer.locked)}
        >
          <Icon
            class="canvas-layer-icon"
            name={props.layer.locked ? "lock-element" : "unlock-element"}
          />
        </button>
      </Show>
    </li>
  );
}
