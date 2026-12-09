import { play } from "cuelume";
import { Show } from "solid-js";

interface Props {
  value: boolean;
  disabled?: boolean;
  label?: string;
  ariaLabel?: string;
  onInput?: (value: boolean) => void;
}

export function SwitchToggle(props: Props) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the input below is the control.
    <label
      class="inline-flex items-center gap-2"
      classList={{
        "cursor-not-allowed": props.disabled,
        "cursor-pointer": !props.disabled,
      }}
    >
      <input
        type="checkbox"
        class="peer sr-only"
        checked={props.value}
        disabled={props.disabled}
        role="switch"
        aria-checked={props.value}
        aria-label={props.ariaLabel}
        onChange={(event) => {
          play("toggle");
          props.onInput?.(event.currentTarget.checked);
        }}
      />
      <span class="relative inline-flex h-5 w-9 shrink-0 rounded-full bg-surface-active transition-colors after:absolute after:top-0.5 after:left-0.5 after:h-4 after:w-4 after:rounded-full after:bg-surface after:shadow-e1 after:transition-transform peer-checked:bg-accent peer-checked:after:translate-x-4 peer-focus-visible:outline-2 peer-focus-visible:outline-accent peer-focus-visible:outline-offset-2 peer-disabled:opacity-50" />
      <Show when={props.label}>
        <span class="text-ink-muted text-ui-sm">{props.label}</span>
      </Show>
    </label>
  );
}
