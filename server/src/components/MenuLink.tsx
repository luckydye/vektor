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
        "group flex w-full min-h-[32px] max-md:min-h-11 cursor-pointer items-center gap-2.5 overflow-hidden whitespace-nowrap rounded-control px-2 text-ui font-normal @max-rail:mx-auto @max-rail:w-11 @max-rail:min-h-11 @max-rail:justify-center @max-rail:px-0",
        props.isActive
          ? "bg-surface-selected text-ink"
          : "text-ink-muted hover:bg-surface-hover hover:text-ink active:bg-surface-active",
        "[&_.svg-icon]:h-4 [&_.svg-icon]:w-4 [&_.svg-icon]:shrink-0",
        "@max-rail:[&_.svg-icon]:h-6 @max-rail:[&_.svg-icon]:w-6",
        props.isActive
          ? "[&_.svg-icon]:text-accent-text"
          : "[&_.svg-icon]:text-ink-subtle group-hover:[&_.svg-icon]:text-ink-muted",
      )}
    >
      <span class="flex min-w-0 flex-1 items-center gap-2.5 @max-rail:flex-none">
        <Icon name={props.icon} svg={props.iconSvg} />
        <span class="truncate @max-rail:hidden">{props.text}</span>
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
