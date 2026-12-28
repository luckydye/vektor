export function CanvasNumberInput(props: {
  label: string;
  /** Null leaves the field empty. */
  value: number | null;
  placeholder?: string;
  onFocus?: () => void;
  /** Gets NaN for an empty field. Returns the value now in effect, which can differ. */
  onChange: (value: number) => number | null | undefined;
}) {
  return (
    <input
      class="canvas-edit-chip-number"
      type="number"
      aria-label={props.label}
      placeholder={props.placeholder}
      value={props.value ?? ""}
      onFocus={(event) => {
        event.currentTarget.select();
        props.onFocus?.();
      }}
      onChange={(event) => {
        const input = event.currentTarget;
        input.value = String(props.onChange(input.valueAsNumber) ?? "");
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key !== "Enter" && event.key !== "Escape") return;
        event.preventDefault();
        const input = event.currentTarget;
        if (event.key === "Escape") input.value = String(props.value ?? "");
        input.blur();
      }}
    />
  );
}
