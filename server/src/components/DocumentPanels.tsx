import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import {
  MIN_CONTENT_PANE_WIDTH,
  MIN_DOCKED_PANEL_WIDTH,
} from "#composeables/useDockedWindows.ts";
import { useDocumentDrag } from "#composeables/useDocumentDrag.ts";
import {
  type PanelSide,
  parseDraggedDocument,
  useDocumentPanels,
} from "#composeables/useDocumentPanels.ts";
import { useMediaQuery } from "#composeables/useIsDesktop.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import { useVisualViewport } from "#composeables/useVisualViewport.ts";
import { documentTypeIcon } from "#documents/icons.ts";
import { cn } from "#utils/cn.ts";
import { getInsets, type Insets, onInsets } from "#utils/insets.ts";
import { DOCUMENT_PANEL_DEFAULTS, DocumentPanel } from "./DocumentPanel.tsx";
import { Icon } from "./Icon.tsx";

const DOCK_MARGIN = 8;
const DROP_SIDES: readonly PanelSide[] = ["left", "right"];

export function DocumentPanels() {
  const t = useTranslation();
  const { currentSpaceId } = useSpace();
  const { draggedDocument } = useDocumentDrag();
  const { panels, openPanel, closePanel } = useDocumentPanels();
  const hasRoom = useMediaQuery("(width >= 48rem)");
  const viewport = useVisualViewport();

  const [insets, setInsets] = createSignal<Insets>(getInsets());
  const [zonesReady, setZonesReady] = createSignal(false);
  const [hoveredSide, setHoveredSide] = createSignal<PanelSide | null>(null);

  onMount(() => {
    const stopInsets = onInsets(setInsets);
    onCleanup(() => stopInsets());
  });

  const canDock = () =>
    hasRoom() &&
    viewport().width >=
      insets().sidebar +
        MIN_CONTENT_PANE_WIDTH +
        MIN_DOCKED_PANEL_WIDTH +
        DOCK_MARGIN;

  createEffect(() => {
    if (!draggedDocument() || !canDock()) {
      setZonesReady(false);
      setHoveredSide(null);
      return;
    }
    const frame = requestAnimationFrame(() => setZonesReady(true));
    onCleanup(() => cancelAnimationFrame(frame));
  });

  function verticalStyle() {
    return {
      top: `calc(${viewport().offsetTop}px + var(--content-top))`,
      height: `calc(${viewport().height - DOCK_MARGIN}px - var(--content-top))`,
    };
  }

  function handleDragEnter(side: PanelSide, event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    setHoveredSide(side);
  }

  function handleDragOver(side: PanelSide, event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    setHoveredSide(side);
  }

  function handleDragLeave(side: PanelSide, event: DragEvent) {
    const target = event.currentTarget as HTMLElement | null;
    const next = event.relatedTarget as Node | null;
    if (target && next && target.contains(next)) return;
    if (hoveredSide() === side) setHoveredSide(null);
  }

  function handleDrop(side: PanelSide, event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    setHoveredSide(null);

    const documentId =
      parseDraggedDocument(event.dataTransfer, currentSpaceId()) ??
      draggedDocument()?.id ??
      null;
    if (!documentId) return;

    openPanel(documentId, side);
  }

  return (
    <Show when={currentSpaceId()}>
      {(spaceId) => (
        <>
          <For each={panels()}>
            {(panel) => (
              <DocumentPanel
                id={panel.id}
                reference={{ id: panel.documentId }}
                spaceId={spaceId()}
                defaultSide={panel.side}
                defaultWidth={DOCUMENT_PANEL_DEFAULTS.width}
                onClose={() => closePanel(panel.documentId)}
              />
            )}
          </For>

          <Show when={zonesReady() && draggedDocument()}>
            {(dragged) => (
              <For each={DROP_SIDES}>
                {(side) => {
                  const isHovered = () => hoveredSide() === side;
                  const edgeOffset = () =>
                    side === "left"
                      ? { left: `${insets().left}px` }
                      : { right: `${insets().right}px` };
                  const previewOffset = () =>
                    side === "left"
                      ? { left: `${insets().left + DOCK_MARGIN}px` }
                      : { right: `${insets().right + DOCK_MARGIN}px` };

                  return (
                    <>
                      <div
                        aria-hidden="true"
                        class={cn(
                          "pointer-events-none fixed z-40 flex items-center justify-center rounded-panel border-2 border-accent border-dashed bg-accent/10 shadow-e2 backdrop-blur-[2px] transition-[width,opacity] duration-150 ease-out",
                          isHovered() ? "opacity-100" : "opacity-0",
                        )}
                        style={{
                          ...verticalStyle(),
                          ...previewOffset(),
                          width: isHovered() ? "min(380px, 38vw)" : "40px",
                        }}
                      >
                        <Show when={isHovered()}>
                          <div class="flex items-center gap-2 rounded-pill border border-accent/30 bg-surface/95 px-3 py-1.5 font-medium text-accent text-ui-sm shadow-e1">
                            <Icon
                              class="h-4 w-4 flex-none"
                              name={documentTypeIcon(dragged().type)}
                            />
                            <span>
                              {side === "left" ? t("Open on left") : t("Open on right")}
                            </span>
                          </div>
                        </Show>
                      </div>

                      {/* biome-ignore lint/a11y/noStaticElementInteractions: a drag-and-drop edge zone, not a control. */}
                      <div
                        class="fixed z-40 w-28"
                        style={{
                          ...verticalStyle(),
                          ...edgeOffset(),
                        }}
                        onDragEnter={(e) => handleDragEnter(side, e)}
                        onDragOver={(e) => handleDragOver(side, e)}
                        onDragLeave={(e) => handleDragLeave(side, e)}
                        onDrop={(e) => handleDrop(side, e)}
                      />
                    </>
                  );
                }}
              </For>
            )}
          </Show>
        </>
      )}
    </Show>
  );
}
