import { type JSX, Show } from "solid-js";
import { cn } from "#utils/cn.ts";
import { Icon, type IconName } from "./Icon.tsx";

interface Props {
  icon?: IconName;
  iconSvg?: string;
  text?: string;
  isActive?: boolean;
  href?: string;
  badge?: number;
  class?: string;
  children?: JSX.Element;
}

export function MenuLink(props: Props) {
  return (
    // biome-ignore lint/a11y/useValidAnchor: href is supplied by the caller.
    <a
      href={props.href}
      data-tooltip={props.text}
      data-tooltip-pos="right"
      aria-current={props.isActive ? "page" : undefined}
      class={cn(
        props.class,
        "group sidebar-row-pad flex min-h-[var(--sidebar-row-height,32px)] w-[var(--sidebar-row-width,100%)] mx-auto max-md:w-full max-md:min-h-11 cursor-pointer items-center gap-2.5 overflow-hidden whitespace-nowrap rounded-control text-ui font-normal",
        props.isActive
          ? "bg-surface-selected text-ink"
          : "text-ink-muted hover:bg-surface-hover hover:text-ink active:bg-surface-active",
        "[&_.svg-icon]:h-[var(--sidebar-icon-size,1rem)] [&_.svg-icon]:w-[var(--sidebar-icon-size,1rem)] [&_.svg-icon]:shrink-0",
        props.isActive
          ? "[&_.svg-icon]:text-accent-text"
          : "[&_.svg-icon]:text-ink-subtle group-hover:[&_.svg-icon]:text-ink-muted",
      )}
    >
      <span class="flex min-w-0 flex-1 items-center gap-2.5">
        <Icon name={props.icon} svg={props.iconSvg} />
        <span class="sidebar-label-fade min-w-0 flex-1 truncate">
          {props.text}
        </span>
      </span>

      {props.children}

      <Show when={props.badge !== undefined && props.badge > 0}>
        <span class="ml-auto shrink-0 rounded-pill bg-surface-sunken px-1.5 py-0.5 font-medium text-ink-muted text-ui-xs">
          {props.badge}
        </span>
      </Show>
    </a>
  );
}
