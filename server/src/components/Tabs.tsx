import type { JSX } from "solid-js";
import { Show } from "solid-js";
import { cn } from "#utils/cn.ts";
import { Icon, type IconName } from "./Icon.tsx";
import "@atrium-ui/elements/tabs";

interface TabsElement extends HTMLElement {
  selectTabByIndex(index: number, focus?: boolean): void;
}

interface TabsProps {
  onSelect: (index: number) => void;
  class?: string;
  children: JSX.Element;
}

export function TabsList(props: { class?: string; children: JSX.Element }) {
  return (
    <a-tabs-list
      class={`inline-flex h-auto max-w-full items-center overflow-x-auto rounded-none border-0 bg-transparent p-0 ${props.class ?? ""}`}
    >
      {props.children}
    </a-tabs-list>
  );
}

export function Tabs(props: TabsProps) {
  let element: TabsElement | undefined;

  function onTabSelected(event: Event) {
    const { index } = (event as CustomEvent<{ index: number }>).detail;
    element?.selectTabByIndex(index, false);
    props.onSelect(index);
  }

  return (
    <a-tabs ref={element as never} on:tab-selected={onTabSelected}>
      <TabsList class={props.class}>{props.children}</TabsList>
    </a-tabs>
  );
}

function TabPill(props: { icon?: IconName; children: JSX.Element }) {
  return (
    <span class="inline-flex h-7 items-center justify-center gap-2 rounded-sm px-4 text-ink-muted max-md:h-9 [[aria-selected=true]>&]:bg-surface-sunken [[aria-selected=true]>&]:text-ink [[selected]>&]:bg-surface-sunken [[selected]>&]:text-ink">
      <Show when={props.icon}>{(icon) => <Icon class="h-4 w-4" name={icon()} />}</Show>
      {props.children}
    </span>
  );
}

const TAB_CLASS =
  "group/tab inline-flex h-7 max-md:h-9 items-center justify-center rounded-sm text-label opacity-60 hover:opacity-100 [&[aria-selected=true]]:opacity-100 [&[selected]]:opacity-100";

/** Page-level tabs in the underline style of the settings layout. */
const UNDERLINE_TAB_CLASS = cn(
  "group/tab relative mr-6 inline-flex h-10 flex-none items-center px-0.5 whitespace-nowrap font-medium text-ui text-ink-subtle transition-colors last:mr-0",
  "hover:text-ink [&[aria-selected=true]]:text-ink [&[selected]]:text-ink",
  "after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full after:bg-transparent after:content-['']",
  "[&[aria-selected=true]]:after:bg-accent [&[selected]]:after:bg-accent",
  "[&[inert]]:opacity-40",
);

function TabLabel(props: { icon?: IconName; children: JSX.Element }) {
  return (
    <span class="inline-flex items-center gap-1.5">
      <Show when={props.icon}>
        {(icon) => <Icon class="h-[15px] w-[15px]" name={icon()} />}
      </Show>
      {props.children}
    </span>
  );
}

interface TabProps {
  selected?: boolean;
  icon?: IconName;
  class?: string;
  children: JSX.Element;
}

export function Tab(props: TabProps) {
  return (
    <a-tabs-tab
      attr:selected={props.selected ? "" : undefined}
      class={`${UNDERLINE_TAB_CLASS} ${props.class ?? ""}`}
    >
      <TabLabel icon={props.icon}>{props.children}</TabLabel>
    </a-tabs-tab>
  );
}

interface TabButtonProps {
  selected: boolean;
  icon?: IconName;
  onClick: () => void;
  children: JSX.Element;
}

export function TabButton(props: TabButtonProps) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={props.selected}
      tabIndex={props.selected ? 0 : -1}
      class={TAB_CLASS}
      onClick={() => props.onClick()}
    >
      <TabPill icon={props.icon}>{props.children}</TabPill>
    </button>
  );
}
