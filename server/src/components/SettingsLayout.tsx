import { createEffect, createSignal, For, type JSX, on, onMount, Show } from "solid-js";
import { animateTabPanel } from "#utils/animate.ts";
import { cn } from "#utils/cn.ts";
import "@atrium-ui/elements/tabs";
import { Icon, type IconName } from "./Icon.tsx";

interface Tab {
  id: string;
  label: string;
  icon?: IconName;
  description?: string;
}

interface Props {
  tabs: readonly Tab[];
  activeTab?: string;
  initialTab?: string;
  activeSection?: string;
  disabledTabs?: readonly string[];
  panels: Record<string, () => JSX.Element>;
  header?: JSX.Element;
  actions?: JSX.Element;
  footer?: JSX.Element;
  class?: string;
  stickyClass?: string;
  onTabChange?: (id: string) => void;
}

type ATabsEl = HTMLElement & {
  selectTabByIndex: (index: number, focus?: boolean) => void;
};

const SETTINGS_TAB_CLASS = cn(
  "group/tab relative mr-6 inline-flex h-10 flex-none items-center whitespace-nowrap px-0.5 font-medium text-ui text-ink-subtle transition-colors last:mr-0",
  "hover:text-ink [&[selected]]:text-ink",
  "after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full after:bg-transparent after:content-['']",
  "[&[selected]]:after:bg-accent",
  "[&[inert]]:opacity-40",
);

export function SettingsLayout(props: Props) {
  let tabsEl: ATabsEl | undefined;
  let stickyEl: HTMLDivElement | undefined;
  const requestedTab = props.activeTab ?? props.initialTab;
  const initialIndex = Math.max(
    props.tabs.findIndex((tab) => tab.id === requestedTab),
    0,
  );
  const [ready, setReady] = createSignal(false);
  const [selectedIndex, setSelectedIndex] = createSignal(initialIndex);

  function animatePanel(index: number, direction: "next" | "previous") {
    requestAnimationFrame(() => {
      const panel = tabsEl?.querySelectorAll("a-tabs-panel").item(index);
      const content = panel?.firstElementChild as HTMLElement | null;
      if (content) animateTabPanel(content, direction);
    });
  }

  function scrollToPanelStart() {
    if (!tabsEl || !stickyEl) throw new Error("Tab selected before the tab bar mounted");
    const stuck =
      stickyEl.getBoundingClientRect().top > tabsEl.getBoundingClientRect().top;
    if (stuck) tabsEl.scrollIntoView({ block: "start" });
  }

  function showTab(index: number) {
    tabsEl?.selectTabByIndex(index, false);
    requestAnimationFrame(() => {
      tabsEl
        ?.querySelector("a-tabs-tab[selected]")
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    if (index !== selectedIndex()) {
      const direction = index > selectedIndex() ? "next" : "previous";
      scrollToPanelStart();
      setSelectedIndex(index);
      animatePanel(index, direction);
    }
  }

  function onTabSelected(event: Event) {
    const { index } = (event as CustomEvent<{ index: number }>).detail;
    showTab(index);
    const tab = props.tabs[index];
    if (tab) props.onTabChange?.(tab.id);
  }

  function scrollToSection(id: string) {
    requestAnimationFrame(() => {
      tabsEl
        ?.querySelector(`#${CSS.escape(id)}`)
        ?.scrollIntoView({ block: "start", behavior: "smooth" });
    });
  }

  createEffect(
    on(
      [ready, () => props.activeTab, () => props.activeSection],
      ([isReady, tabId, section]) => {
        if (!isReady) return;
        const index = props.tabs.findIndex((tab) => tab.id === tabId);
        if (index >= 0) showTab(index);
        if (section) scrollToSection(section);
      },
    ),
  );

  onMount(async () => {
    await customElements.whenDefined("a-tabs");
    setReady(true);
  });

  return (
    <div class={cn("flex min-h-full flex-col", props.class)}>
      <Show
        when={ready()}
        fallback={
          <>
            <div class="border-line border-b px-10 pt-5 pb-3 max-md:px-6">
              <div class="flex items-center gap-2.5">
                <div class="h-7 w-7 animate-pulse rounded-control bg-skeleton" />
                <div class="h-3 w-36 animate-pulse rounded bg-skeleton" />
              </div>
            </div>
            <div class="flex gap-6 border-line border-b px-10 max-md:px-6">
              <For each={props.tabs}>
                {(tab) => (
                  <div class="flex h-10 items-center">
                    <div
                      class="h-3 animate-pulse rounded bg-skeleton"
                      style={{ width: `${tab.label.length * 7}px` }}
                    />
                  </div>
                )}
              </For>
            </div>
            <div class="space-y-3 px-10 pt-7 pb-16 max-md:px-6 max-md:pt-6 max-md:pb-[calc(var(--mobile-dock-space)+0.5rem)]">
              <div class="h-6 w-40 animate-pulse rounded bg-skeleton" />
              <div class="h-3 w-2/3 animate-pulse rounded bg-skeleton" />
              <div class="h-3 w-1/2 animate-pulse rounded bg-skeleton" />
            </div>
          </>
        }
      >
        {}
        <a-tabs
          ref={tabsEl}
          class="flex-1 [overflow-anchor:none]"
          on:tab-selected={onTabSelected}
        >
          <div
            ref={stickyEl}
            class={cn(
              "sticky top-(--titlebar-height) z-20 flex-none border-line border-b bg-surface-elevated/95 backdrop-blur-md max-md:-mt-(--safe-area-top) max-md:pt-(--safe-area-top)",
              props.stickyClass,
            )}
          >
            <Show when={props.header || props.actions}>
              <div class="flex min-h-14 items-center gap-3 px-10 pt-4 max-md:min-h-16 max-md:gap-4 max-md:px-6 max-md:pt-4">
                <div class="min-w-0 flex-1">{props.header}</div>
                <div class="flex flex-none items-center gap-2">{props.actions}</div>
              </div>
            </Show>
            <div class="overflow-x-auto px-10 max-md:px-6">
              <a-tabs-list class="flex h-auto w-full items-center overflow-visible rounded-none border-0 bg-transparent p-0">
                <For each={props.tabs}>
                  {(tab, index) => (
                    <a-tabs-tab
                      attr:selected={index() === initialIndex ? "" : undefined}
                      prop:inert={props.disabledTabs?.includes(tab.id) ?? false}
                      class={SETTINGS_TAB_CLASS}
                    >
                      <span class="inline-flex items-center gap-1.5">
                        <Show when={tab.icon}>
                          {(icon) => <Icon class="h-[15px] w-[15px]" name={icon()} />}
                        </Show>
                        {tab.label}
                      </span>
                    </a-tabs-tab>
                  )}
                </For>
              </a-tabs-list>
            </div>
          </div>
          <For each={props.tabs}>
            {(tab) => (
              <a-tabs-panel class="block min-w-0">
                <div class="px-10 pt-7 pb-20 max-md:px-6 max-md:pt-6 max-md:pb-[calc(var(--mobile-dock-space)+0.5rem)]">
                  <Show when={tab.description}>
                    <div class="mb-7">
                      <h1 class="font-semibold text-[1.5rem] text-ink leading-[1.25] tracking-[-0.02em]">
                        {tab.label}
                      </h1>
                      <p class="mt-1.5 text-ink-muted text-ui">{tab.description}</p>
                    </div>
                  </Show>
                  {props.panels[tab.id]?.()}
                </div>
              </a-tabs-panel>
            )}
          </For>
        </a-tabs>
        <Show when={props.footer}>
          <div class="sticky bottom-0 z-20 mt-auto flex-none border-line border-t bg-surface-elevated/95 px-10 py-3 backdrop-blur-md max-md:bottom-(--mobile-dock-space) max-md:px-6">
            {props.footer}
          </div>
        </Show>
      </Show>
    </div>
  );
}
