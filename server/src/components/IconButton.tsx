import { type JSX, mergeProps } from "solid-js";
import { cn } from "#utils/cn.ts";
import { Icon, type IconName } from "./Icon.tsx";

export type IconButtonVariant = "ghost" | "outline" | "solid";

interface Props {
  icon: IconName;
  label: string;
  variant?: IconButtonVariant;
  size?: "small" | "medium";
  disabled?: boolean;
  type?: "button" | "submit" | "reset";
  class?: string;
  slot?: string;
  tooltipPos?: "top" | "bottom";
  onClick?: JSX.EventHandlerUnion<HTMLButtonElement, MouseEvent>;
}

const VARIANT_CLASS: Record<IconButtonVariant, string> = {
  ghost:
    "text-ink-subtle enabled:hover:bg-surface-hover enabled:hover:text-ink enabled:active:bg-surface-active",
  outline:
    "border border-line bg-surface text-ink-muted shadow-e1 enabled:hover:bg-surface-hover enabled:hover:text-ink enabled:active:bg-surface-active",
  solid:
    "bg-accent text-ink-on-accent enabled:hover:bg-accent-hover enabled:active:bg-accent-hover",
};

const SIZE_CLASS = {
  small: "h-7 w-7 [&_.svg-icon]:h-4 [&_.svg-icon]:w-4",
  medium: "h-8 w-8 [&_.svg-icon]:h-[18px] [&_.svg-icon]:w-[18px]",
} as const;

export function IconButton(props: Props) {
  const merged = mergeProps(
    {
      type: "button" as const,
      variant: "ghost" as const,
      size: "small" as const,
    },
    props,
  );

  return (
    <button
      type={merged.type}
      class={cn(
        "button-icon flex-none",
        VARIANT_CLASS[merged.variant],
        SIZE_CLASS[merged.size],
        merged.class,
      )}
      disabled={merged.disabled}
      aria-label={merged.label}
      title={merged.tooltipPos ? undefined : merged.label}
      data-tooltip={merged.tooltipPos ? merged.label : undefined}
      data-tooltip-pos={merged.tooltipPos}
      slot={merged.slot}
      onClick={merged.onClick}
    >
      <Icon name={merged.icon} />
    </button>
  );
}
