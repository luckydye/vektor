export function SectionLabel(props: { text: string }) {
  return (
    <span class="sidebar-section-label block px-2 font-medium text-ink-subtle text-ui-xs uppercase tracking-[0.08em]">
      {props.text}
    </span>
  );
}
