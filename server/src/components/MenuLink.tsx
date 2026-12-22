import { type JSX, Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import { cn } from "#utils/cn.ts";
import { Icon, type IconName } from "./Icon.tsx";

interface Props {
  icon?: IconName;
  iconSvg?: string;
  text?: string;
  isActive?: boolean;
  /** Set for an entry that toggles a panel. An outline marks it open, a fill the current page. */
  isOpen?: boolean;
  /** Leave it out for an entry that runs `onClick` instead of going somewhere. */
  href?: string;
  onClick?: () => void;
  badge?: number;
  class?: string;
  children?: JSX.Element;
}

export function MenuLink(props: Props) {
  return (
    <Dynamic
      component={props.href === undefined ? "button" : "a"}
      type={props.href === undefined ? "button" : undefined}
      onClick={() => props.onClick?.()}
      href={props.href}
      data-tooltip={props.text}
      data-tooltip-pos="right"
      aria-expanded={props.isOpen}
      aria-current={props.isActive ? "page" : undefined}
      class={cn(
        props.class,
        "group sidebar-row-pad flex min-h-[var(--sidebar-row-height,32px)] w-[var(--sidebar-row-width,100%)] mx-auto max-md:w-full max-md:min-h-11 cursor-pointer items-center gap-2.5 overflow-hidden whitespace-nowrap rounded-control text-left text-ui font-normal",
        props.isActive
          ? "bg-surface-selected text-ink"
          : props.isOpen
            ? "bg-accent-soft text-ink ring-1 ring-accent ring-inset"
            : "text-ink-muted hover:bg-surface-hover hover:text-ink active:bg-surface-active",
        "[&_.svg-icon]:h-[var(--sidebar-icon-size,1rem)] [&_.svg-icon]:w-[var(--sidebar-icon-size,1rem)] [&_.svg-icon]:shrink-0",
        props.isActive || props.isOpen
          ? "[&_.svg-icon]:text-accent-text"
          : "[&_.svg-icon]:text-ink-subtle group-hover:[&_.svg-icon]:text-ink-muted",
      )}
    >
      <span class="flex min-w-0 flex-1 items-center gap-2.5">
        <Icon name={props.icon} svg={props.iconSvg} />
        <span class="sidebar-label-fade min-w-0 flex-1 truncate">{props.text}</span>
      </span>

      {props.children}

      <Show when={props.badge !== undefined && props.badge > 0}>
        <span class="ml-auto shrink-0 rounded-pill bg-surface-sunken px-1.5 py-0.5 font-medium text-ink-muted text-ui-xs">
          {props.badge}
        </span>
      </Show>
    </Dynamic>
  );
}
