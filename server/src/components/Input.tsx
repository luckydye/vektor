import { mergeProps } from "solid-js";
import { cn } from "#utils/cn.ts";

interface Props {
  placeholder?: string;
  value?: string;
  type?: string;
  disabled?: boolean;
  class?: string;
  onInput?: (value: string) => void;
}

export function Input(props: Props) {
  const merged = mergeProps(
    { placeholder: "Placeholder", value: "", type: "text", disabled: false },
    props,
  );

  return (
    <input
      class={cn("form-control", merged.class)}
      value={merged.value}
      placeholder={merged.placeholder}
      type={merged.type}
      disabled={merged.disabled}
      onInput={(event) => merged.onInput?.(event.currentTarget.value)}
    />
  );
}
