import { type JSX, mergeProps, Show } from "solid-js";
import { cn } from "#utils/cn.ts";
import { Icon, type IconName } from "./Icon.tsx";

export type ButtonVariant = "primary" | "secondary" | "neutral" | "ghost" | "outline";

interface VariantOptions {
  variant?: ButtonVariant;
  tone?: "default" | "danger";
  size?: "medium" | "small";
  class?: string;
}

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary: "button-primary",
  secondary: "button-secondary",
  neutral: "button-neutral",
  ghost: "button-ghost",
  outline: "button-outline",
};

/** Class recipe for controls that cannot be a `<button>` (links, labels, rows). */
export function buttonClass(options: VariantOptions = {}): string {
  return cn(
    VARIANT_CLASS[options.variant ?? "primary"],
    options.tone === "danger" && "button-danger",
    options.size === "small" && "button-small",
    options.class,
  );
}

interface Props extends VariantOptions {
  text?: string;
  icon?: IconName;
  ariaLabel?: string;
  tooltipPos?: "top" | "bottom";
  disabled?: boolean;
  type?: "button" | "submit" | "reset";
  form?: string;
  slot?: string;
  onClick?: JSX.EventHandlerUnion<HTMLButtonElement, MouseEvent>;
  children?: JSX.Element;
}

export function Button(props: Props) {
  const merged = mergeProps(
    {
      variant: "primary" as const,
      tone: "default" as const,
      size: "medium" as const,
      type: "button" as const,
    },
    props,
  );

  return (
    <button
      type={merged.type}
      class={buttonClass(merged)}
      disabled={merged.disabled}
      aria-label={merged.ariaLabel}
      title={merged.tooltipPos ? undefined : merged.ariaLabel}
      data-tooltip={merged.tooltipPos ? merged.ariaLabel : undefined}
      data-tooltip-pos={merged.tooltipPos}
      form={merged.form}
      slot={merged.slot}
      onClick={merged.onClick}
    >
      {merged.children}
      <Show when={merged.icon}>
        <Icon class="icon" name={merged.icon} />
      </Show>
      <Show when={merged.text}>
        <span>{merged.text}</span>
      </Show>
    </button>
  );
}
