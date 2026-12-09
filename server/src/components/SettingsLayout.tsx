import { createEffect, createSignal, For, type JSX, on, onMount, Show } from "solid-js";
import { animateTabPanel } from "#utils/animate.ts";
import "@atrium-ui/elements/tabs";
import { Tab as TabItem, TabsList } from "./Tabs.tsx";

interface Tab {
  id: string;
  label: string;
}

interface Props {
  tabs: readonly Tab[];
  activeTab?: string;
  activeSection?: string;
  panels: Record<string, () => JSX.Element>;
  class?: string;
  stickyClass?: string;
  onTabChange?: (id: string) => void;
}

type ATabsEl = HTMLElement & {
  selectTabByIndex: (index: number, focus?: boolean) => void;
};

export function SettingsLayout(props: Props) {
  let tabsEl: ATabsEl | undefined;
  let stickyEl: HTMLDivElement | undefined;
  const initialIndex = Math.max(
    props.tabs.findIndex((tab) => tab.id === props.activeTab),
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
    <div class={`flex h-full min-h-0 flex-col px-2 pb-2 ${props.class ?? ""}`}>
      <Show
        when={ready()}
        fallback={
          <>
            <div class="mt-3">
              <div class="flex h-9 w-full items-center gap-1 overflow-hidden rounded-control border border-line px-1">
                <For each={props.tabs}>
                  {(tab) => (
                    <div class="inline-flex h-7 items-center px-4">
                      <div
                        class="h-3 animate-pulse rounded bg-skeleton"
                        style={{ width: `${tab.label.length * 7}px` }}
                      />
                    </div>
                  )}
                </For>
              </div>
            </div>
            <div class="space-y-3 px-2 pt-6 pb-4">
              <div class="h-3 w-2/3 animate-pulse rounded bg-skeleton" />
              <div class="h-3 w-1/2 animate-pulse rounded bg-skeleton" />
              <div class="h-3 w-3/4 animate-pulse rounded bg-skeleton" />
            </div>
          </>
        }
      >
        {}
        <a-tabs
          ref={tabsEl}
          class="[overflow-anchor:none]"
          on:tab-selected={onTabSelected}
        >
          <div
            ref={stickyEl}
            class={`sticky top-0 z-10 pt-3 ${props.stickyClass ?? "bg-surface-elevated"}`}
          >
            <TabsList class="w-full">
              <For each={props.tabs}>
                {(tab, index) => (
                  <TabItem selected={index() === initialIndex}>{tab.label}</TabItem>
                )}
              </For>
            </TabsList>
          </div>
          <For each={props.tabs}>
            {(tab) => (
              <a-tabs-panel class="block min-w-0">
                <div class="px-2 pt-6 pb-4">{props.panels[tab.id]?.()}</div>
              </a-tabs-panel>
            )}
          </For>
        </a-tabs>
      </Show>
    </div>
  );
}
