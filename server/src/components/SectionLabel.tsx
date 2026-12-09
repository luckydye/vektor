export function SectionLabel(props: { text: string }) {
  return (
    <span class="@max-rail:hidden block px-2 pt-3 pb-1.5 font-medium text-ink-subtle text-ui-xs uppercase tracking-[0.08em]">
      {props.text}
    </span>
  );
}
