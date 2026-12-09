import { createEffect, type JSX, mergeProps, Show } from "solid-js";
import { cn } from "#utils/cn.ts";
import { CategoryBadge, type CategoryBadgeData } from "./CategoryBadge.tsx";
import { Icon, type IconName } from "./Icon.tsx";

interface Props {
  icon?: IconName;
  iconSvg?: string;
  badge?: CategoryBadgeData;
  label?: string;
  selected?: boolean;
  active?: boolean;
  onClick?: JSX.EventHandlerUnion<HTMLButtonElement, MouseEvent>;
}

export function SelectItem(props: Props) {
  const merged = mergeProps({ label: "Item", selected: false }, props);
  let buttonElement: HTMLButtonElement | undefined;

  createEffect(() => {
    if (merged.active) buttonElement?.scrollIntoView({ block: "nearest" });
  });

  return (
    <button
      ref={buttonElement}
      type="button"
      class={cn(
        "menu-item [&_svg]:h-4 [&_svg]:w-4 [&_svg]:text-ink-subtle",
        merged.selected && "menu-item-selected",
        merged.active && !merged.selected && "bg-surface-hover text-ink",
      )}
      onClick={merged.onClick}
    >
      <Show when={merged.badge}>{(badge) => <CategoryBadge category={badge()} />}</Show>
      <Show when={!merged.badge && (merged.icon || merged.iconSvg)}>
        <Icon
          class="h-4 w-4 shrink-0"
          name={merged.icon}
          svg={merged.iconSvg}
        />
      </Show>
      <span class="min-w-0 flex-1 truncate font-normal capitalize" title={merged.label}>
        {merged.label}
      </span>
    </button>
  );
}
