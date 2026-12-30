import {
  createEffect,
  createMemo,
  createSignal,
  For,
  type JSX,
  on,
  onCleanup,
  Show,
} from "solid-js";
import { Portal } from "solid-js/web";
import { useTranslation } from "#composeables/useTranslation.ts";
import { cn } from "#utils/cn.ts";
import { Icon } from "./Icon.tsx";

export interface FilterSelectOption {
  value: string;
  label: string;
  description?: string;
  icon?: () => JSX.Element;
  group?: string;
}

interface Props {
  id?: string;
  class?: string;
  ariaLabel?: string;
  disabled?: boolean;
  value: string;
  options: FilterSelectOption[];
  placeholder?: string;
  filterPlaceholder?: string;
  fallbackIcon?: () => JSX.Element;
  customValue?: (query: string) => FilterSelectOption | null;
  onChange: (value: string) => void;
}

const VISIBLE_LIMIT = 50;

const PANEL_MAX_HEIGHT = 320;
const PANEL_MIN_HEIGHT = 140;
const PANEL_GAP = 4;
const PANEL_INSET = 5;

export function FilterSelect(props: Props) {
  const t = useTranslation();

  const [isOpen, setIsOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [activeIndex, setActiveIndex] = createSignal(0);
  const [box, setBox] = createSignal({
    left: 0,
    top: 0,
    width: 0,
    inputHeight: 0,
    maxHeight: 0,
  });

  let triggerElement: HTMLButtonElement | undefined;
  let panelElement: HTMLDivElement | undefined;
  let inputElement: HTMLInputElement | undefined;
  const itemElements: HTMLButtonElement[] = [];
  let scrollActiveIntoView = false;

  const selected = createMemo(() =>
    props.options.find((option) => option.value === props.value),
  );

  const matches = createMemo(() => {
    const needle = query().trim().toLowerCase();
    if (!needle) return props.options;
    return props.options.filter(
      (option) =>
        option.label.toLowerCase().includes(needle) ||
        !!option.description?.toLowerCase().includes(needle),
    );
  });

  const custom = createMemo(() => {
    const needle = query().trim();
    if (!needle || !props.customValue) return null;
    const option = props.customValue(needle);
    if (!option) return null;
    if (props.options.some((existing) => existing.value === option.value)) return null;
    return option;
  });

  const visible = createMemo(() => {
    const listed = matches().slice(0, VISIBLE_LIMIT);
    const typed = custom();
    return typed ? [...listed, typed] : listed;
  });

  const groups = createMemo(() => {
    const byGroup = new Map<
      string,
      Array<{ option: FilterSelectOption; index: number }>
    >();
    visible().forEach((option, index) => {
      const key = option.group ?? "";
      const entries = byGroup.get(key);
      if (entries) entries.push({ option, index });
      else byGroup.set(key, [{ option, index }]);
    });
    return [...byGroup].map(([label, entries]) => ({ label, entries }));
  });

  function measure() {
    const rect = triggerElement?.getBoundingClientRect();
    if (!rect) return;
    const left = rect.left - PANEL_INSET;
    const width = rect.width + PANEL_INSET * 2;
    const top = rect.top - PANEL_INSET;
    const room = window.innerHeight - top - PANEL_GAP;
    if (room >= PANEL_MIN_HEIGHT) {
      setBox({
        left,
        top,
        width,
        inputHeight: rect.height,
        maxHeight: Math.min(PANEL_MAX_HEIGHT, room),
      });
      return;
    }
    const maxHeight = Math.min(PANEL_MAX_HEIGHT, window.innerHeight - PANEL_GAP * 2);
    setBox({
      left,
      top: Math.max(PANEL_GAP, window.innerHeight - PANEL_GAP - maxHeight),
      width,
      inputHeight: rect.height,
      maxHeight,
    });
  }

  function close() {
    setIsOpen(false);
    setQuery("");
  }

  function select(option: FilterSelectOption) {
    props.onChange(option.value);
    close();
    triggerElement?.focus();
  }

  createEffect(on(matches, () => setActiveIndex(0)));
  createEffect(
    on(activeIndex, (index) => {
      if (!scrollActiveIntoView) return;
      scrollActiveIntoView = false;
      itemElements[index]?.scrollIntoView({ block: "nearest" });
    }),
  );

  createEffect(() => {
    if (!isOpen()) return;
    measure();
    inputElement?.focus();

    const reposition = () => measure();
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (panelElement?.contains(target)) return;
      if (triggerElement?.contains(target)) return;
      close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);

    onCleanup(() => {
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
      document.removeEventListener("pointerdown", onPointerDown, true);
    });
  });

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const count = visible().length;
      if (count === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      scrollActiveIntoView = true;
      setActiveIndex((index) => (index + step + count) % count);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const option = visible()[activeIndex()];
      if (option) select(option);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      triggerElement?.focus();
    }
  }

  return (
    <>
      <button
        ref={triggerElement}
        id={props.id}
        type="button"
        disabled={props.disabled}
        aria-label={props.ariaLabel}
        onClick={() => setIsOpen((open) => !open)}
        class={cn(
          "flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-control border border-line bg-surface-sunken px-3 py-1.5 text-left transition-[border-color,box-shadow] duration-150 focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent/20 enabled:hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-60",
          props.class,
        )}
        classList={{ invisible: isOpen() }}
      >
        <Show when={selected()?.icon ?? props.fallbackIcon}>
          {(icon) => <span class="flex flex-none items-center">{icon()()}</span>}
        </Show>
        <span
          class="min-w-0 flex-1 truncate text-ui"
          classList={{
            "text-ink": !!selected() || !!props.value,
            "text-ink-subtle": !selected() && !props.value,
          }}
        >
          {selected()?.label ?? props.value ?? ""}
          <Show when={!selected() && !props.value}>
            {props.placeholder ?? t("Select…")}
          </Show>
        </span>
        <Icon class="h-4 w-4 flex-none text-ink-subtle" name="chevron-down" />
      </button>

      <Show when={isOpen()}>
        <Portal>
          <div
            ref={panelElement}
            class="fixed z-200 flex flex-col gap-1 overflow-hidden rounded-panel border border-line bg-surface-elevated p-1.5 shadow-e3"
            style={{
              left: `${box().left}px`,
              top: `${box().top}px`,
              width: `${box().width}px`,
              "max-height": `${box().maxHeight}px`,
            }}
          >
            <div
              class="flex flex-none items-center gap-1.5 rounded-control border border-line bg-surface-sunken px-2.5"
              style={{ height: `${box().inputHeight}px` }}
            >
              <Icon class="h-4 w-4 flex-none text-ink-subtle" name="search" />
              <input
                ref={inputElement}
                value={query()}
                onInput={(event) => setQuery(event.currentTarget.value)}
                onKeyDown={onKeyDown}
                type="text"
                autocomplete="off"
                placeholder={props.filterPlaceholder ?? t("Search…")}
                class="min-w-0 flex-1 bg-transparent font-normal text-ink text-ui outline-none placeholder:text-ink-subtle"
              />
            </div>

            <Show
              when={visible().length > 0}
              fallback={
                <p class="flex-none px-2.5 py-2 text-ink-subtle text-ui-sm">
                  {t("No matches")}
                </p>
              }
            >
              <ul class="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
                <For each={groups()}>
                  {(group) => (
                    <li>
                      <Show when={group.label}>
                        <div class="px-2.5 py-1 text-ink-subtle text-ui-xs">
                          {group.label}
                        </div>
                      </Show>
                      <ul class="flex flex-col gap-0.5">
                        <For each={group.entries}>
                          {(entry) => (
                            <li>
                              <button
                                ref={(element) => {
                                  itemElements[entry.index] = element;
                                }}
                                type="button"
                                onMouseDown={(event) => event.preventDefault()}
                                onMouseEnter={() => setActiveIndex(entry.index)}
                                onClick={() => select(entry.option)}
                                class="flex w-full cursor-pointer items-center gap-2 rounded-control px-2.5 py-1.5 text-left font-normal text-ink text-ui transition-colors"
                                classList={{
                                  "bg-surface-hover":
                                    entry.index === activeIndex() &&
                                    entry.option.value !== props.value,
                                  "bg-surface-selected font-medium":
                                    entry.option.value === props.value,
                                }}
                              >
                                <Show when={entry.option.icon}>
                                  {(icon) => (
                                    <span class="flex flex-none items-center">
                                      {icon()()}
                                    </span>
                                  )}
                                </Show>
                                <span class="min-w-0 flex-1">
                                  <span class="block truncate leading-[1.25]">
                                    {entry.option.label}
                                  </span>
                                  <Show when={entry.option.description}>
                                    <span class="mt-0.5 block truncate text-ink-subtle text-ui-xs">
                                      {entry.option.description}
                                    </span>
                                  </Show>
                                </span>
                              </button>
                            </li>
                          )}
                        </For>
                      </ul>
                    </li>
                  )}
                </For>
              </ul>
              <Show when={matches().length > visible().length}>
                <p class="flex-none px-2.5 py-1 text-ink-subtle text-ui-xs">
                  {t("{count} more — keep typing to narrow the list").replace(
                    "{count}",
                    String(matches().length - visible().length),
                  )}
                </p>
              </Show>
            </Show>
          </div>
        </Portal>
      </Show>
    </>
  );
}
