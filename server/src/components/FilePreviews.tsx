import "@atrium-ui/elements/lightbox";
import {
  createMemo,
  createSignal,
  For,
  type JSX,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { twMerge } from "tailwind-merge";
import { useSpace } from "#composeables/useSpace.ts";
import { withTransformParams } from "#files/transformUrl.ts";
import { formatFileSize } from "#utils/utils.ts";
import { Icon } from "./Icon.tsx";
import { useTranslation } from "#composeables/useTranslation.ts";

export interface FilePreviewItem {
  id: string;
  title: string;
  url: string;
  size?: number;
  documentUrl: string;
}

interface Props {
  items: FilePreviewItem[];
  class?: string;
  selectedIds: Set<string>;
  onToggleSelect: (id: string, event: { shiftKey: boolean }) => void;
  expanded: boolean;
  onExpand: () => void;
}

type GroupLightbox = HTMLElement & {
  opened: boolean;
  lastActiveElement: HTMLElement | null;
  show: () => Promise<void>;
  hide: () => Promise<void>;
};

const COLLAPSED_TILES = 11;

function thumbnailUrl(item: FilePreviewItem) {
  return withTransformParams(item.url, { w: 320, format: "webp" });
}

function viewUrl(item: FilePreviewItem) {
  return withTransformParams(item.url, { w: 1280, format: "webp" });
}

function openWithoutViewTransition(element: HTMLElement) {
  (
    element as HTMLElement & { requireStartViewTransition: () => unknown }
  ).requireStartViewTransition = () => (update: () => unknown) => {
    const done = Promise.resolve(update()).then(() => undefined);
    return { updateCallbackDone: done, ready: done, finished: done };
  };
}

function ThumbnailFrame(props: { selected: boolean; children: JSX.Element }) {
  return (
    <div
      class="relative flex aspect-[4/3] items-center justify-center overflow-hidden rounded-md border border-neutral-100 bg-neutral-50"
      classList={{ "ring-2 ring-primary-500": props.selected }}
    >
      {props.children}
    </div>
  );
}

interface TileProps {
  item: FilePreviewItem;
  selected: boolean;
  onToggleSelect: (id: string, event: { shiftKey: boolean }) => void;
  onTrigger: (element: HTMLButtonElement) => void;
  onOpen: () => void;
}

function FilePreviewTile(props: TileProps) {
  const { currentSpace } = useSpace();
  const [broken, setBroken] = createSignal(false);

  return (
    <page-target
      attr:data-document-id={props.item.id}
      attr:data-document-type="file"
      attr:data-space-id={currentSpace()?.id}
      attr:data-document-url={props.item.documentUrl}
      class="group/preview relative block [&[data-dragging]]:opacity-50"
    >
      <Show
        when={!broken()}
        fallback={
          <ThumbnailFrame selected={props.selected}>
            <Icon class="h-6 w-6 text-neutral-300" name="image" />
          </ThumbnailFrame>
        }
      >
        <button
          ref={props.onTrigger}
          type="button"
          aria-haspopup="dialog"
          class="block w-full cursor-zoom-in rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2"
          title={props.item.title}
          onClick={() => props.onOpen()}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            props.onToggleSelect(props.item.id, event);
          }}
        >
          <ThumbnailFrame selected={props.selected}>
            <img
              src={thumbnailUrl(props.item)}
              onError={() => setBroken(true)}
              loading="lazy"
              class="h-full w-full object-cover"
              alt={props.item.title}
            />
          </ThumbnailFrame>
        </button>
      </Show>

      {/* biome-ignore lint/a11y/noStaticElementInteractions: the wrapper only stops the tile's click from reaching the lightbox trigger; the checkbox is the control. */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: nothing is activated here, so there is no keyboard equivalent to add. */}
      <div
        class="absolute top-1 left-1 rounded bg-background/90 p-1 opacity-0 transition-opacity group-focus-within/preview:opacity-100 group-hover/preview:opacity-100"
        classList={{ "!opacity-100": props.selected }}
        onClick={(event) => event.stopPropagation()}
      >
        <input
          type="checkbox"
          checked={props.selected}
          onClick={(event) => props.onToggleSelect(props.item.id, event)}
          tabindex={-1}
          class="block h-3.5 w-3.5 cursor-pointer accent-primary-500"
        />
      </div>

      {}
      <a
        href={props.item.url}
        target="_blank"
        rel="noopener noreferrer"
        tabindex={-1}
        class="mt-1.5 block"
      >
        <p class="truncate text-neutral-700 text-size-extra-small hover:underline">
          {props.item.title}
        </p>
        <Show when={props.item.size !== undefined}>
          <p class="text-neutral-400 text-size-extra-small tabular-nums">
            {formatFileSize(props.item.size ?? 0)}
          </p>
        </Show>
      </a>
    </page-target>
  );
}

export function FilePreviews(props: Props) {
  const t = useTranslation();

  const visible = createMemo(() =>
    props.expanded ? props.items : props.items.slice(0, COLLAPSED_TILES),
  );
  const hiddenCount = createMemo(() => props.items.length - visible().length);

  const [viewedIndex, setViewedIndex] = createSignal(0);
  const viewed = createMemo(() => visible()[viewedIndex()]);
  const triggers: HTMLButtonElement[] = [];
  let lightbox: GroupLightbox | undefined;
  let content: HTMLImageElement | undefined;
  let animation: Animation | undefined;
  const [cursor, setCursor] = createSignal(0);
  let generation = 0;

  function preload(index: number) {
    const item = visible()[index];
    if (!item) return Promise.resolve();

    const image = new Image();
    image.src = viewUrl(item);
    return image.decode?.().catch(() => {}) ?? Promise.resolve();
  }

  function open(index: number) {
    setCursor(index);
    setViewedIndex(index);
    void preload(index - 1);
    void preload(index + 1);
    void lightbox?.show();
  }

  async function swap(index: number, offset: number) {
    const image = content;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (!image || reduced) {
      await preload(index);
      setViewedIndex(index);
      return;
    }

    const token = ++generation;
    animation?.cancel();
    animation = image.animate(
      [{ opacity: 0, transform: `translateX(${offset * -24}px)` }],
      { duration: 90, easing: "ease-in", fill: "forwards" },
    );

    await Promise.all([animation.finished.catch(() => {}), preload(index)]);
    if (token !== generation) return;

    setViewedIndex(index);
    animation.cancel();
    animation = image.animate(
      [
        { opacity: 0, transform: `translateX(${offset * 24}px)` },
        { opacity: 1, transform: "none" },
      ],
      { duration: 140, easing: "ease-out" },
    );
  }

  function step(offset: number) {
    const next = cursor() + offset;
    if (next < 0 || next >= visible().length) return;

    setCursor(next);
    void preload(next + offset);
    void swap(next, offset);

    const trigger = triggers[next];
    if (lightbox && trigger) lightbox.lastActiveElement = trigger;
  }

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!lightbox?.opened) return;

      const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      if (offset === 0) return;

      event.preventDefault();
      step(offset);
    };

    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  });

  return (
    <>
      <div
        class={twMerge(
          "grid grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] gap-3",
          props.class,
        )}
      >
        <For each={visible()}>
          {(item, index) => (
            <FilePreviewTile
              item={item}
              selected={props.selectedIds.has(item.id)}
              onToggleSelect={props.onToggleSelect}
              onTrigger={(element) => {
                triggers[index()] = element;
              }}
              onOpen={() => open(index())}
            />
          )}
        </For>

        <Show when={hiddenCount() > 0}>
          <button
            type="button"
            onClick={() => props.onExpand()}
            class="flex aspect-[4/3] items-center justify-center rounded-md border border-neutral-100 border-dashed font-medium text-neutral-500 text-size-small transition-colors hover:border-neutral-300 hover:text-neutral-700"
            title={t("Show all images")}
          >
            +{hiddenCount()}
          </button>
        </Show>
      </div>

      {}
      <Show when={viewed()}>
        {(item) => (
          <a-lightbox
            ref={(el) => {
              lightbox = el as GroupLightbox;
              openWithoutViewTransition(el);
            }}
            class="pointer-events-none fixed h-0 w-0 overflow-hidden opacity-0"
          >
            {}
            <img slot="trigger" src={thumbnailUrl(item())} alt="" aria-hidden="true" />

            {}
            <img
              ref={(el) => {
                content = el;
              }}
              slot="content"
              src={viewUrl(item())}
              loading="lazy"
              class="max-h-[85vh] max-w-[90vw] rounded-lg object-contain shadow-2xl"
              alt={item().title}
            />

            {}
            <div slot="content" class="fixed top-4 right-4 flex items-center gap-4xs">
              {}
              <a href={item().url} download={item().title} class="button-primary">
                <Icon name="download" />
                <span>{t("Download")}</span>
              </a>

              {}
              <button
                type="button"
                class="button-primary"
                on:click={() => void lightbox?.hide()}
                aria-label={t("Close")}
                title={t("Close")}
              >
                <Icon name="cancel" />
              </button>
            </div>

            {}
            <div slot="content" class="pointer-events-none fixed inset-0">
              <Show when={cursor() > 0}>
                <button
                  type="button"
                  class="button-primary pointer-events-auto absolute top-1/2 left-4 -translate-y-1/2"
                  on:click={() => step(-1)}
                  aria-label={t("Previous image")}
                  title={t("Previous image")}
                >
                  <Icon name="chevron-left-thin" />
                </button>
              </Show>

              <Show when={cursor() < visible().length - 1}>
                <button
                  type="button"
                  class="button-primary pointer-events-auto absolute top-1/2 right-4 -translate-y-1/2"
                  on:click={() => step(1)}
                  aria-label={t("Next image")}
                  title={t("Next image")}
                >
                  <Icon name="chevron-right-thin" />
                </button>
              </Show>
            </div>
          </a-lightbox>
        )}
      </Show>
    </>
  );
}
