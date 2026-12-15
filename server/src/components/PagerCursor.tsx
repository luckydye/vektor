import { Show } from "solid-js";

interface Props {
  hasPrevPage: boolean;
  hasNextPage: boolean;
  disabled?: boolean;
  alwaysVisible?: boolean;
  class?: string;
  onPrev?: () => void;
  onNext?: () => void;
}

export function PagerCursor(props: Props) {
  return (
    <Show when={props.alwaysVisible || props.hasPrevPage || props.hasNextPage}>
      <div
        class={`flex items-center justify-between border-line border-t pt-2 ${props.class ?? ""}`}
      >
        <button
          type="button"
          disabled={props.disabled || !props.hasPrevPage}
          class="rounded-control border border-line bg-surface px-2.5 py-1 font-medium text-ink-muted text-ui-sm transition-colors hover:border-line-strong hover:bg-surface-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
          onClick={() => props.onPrev?.()}
        >
          Previous
        </button>
        <button
          type="button"
          disabled={props.disabled || !props.hasNextPage}
          class="rounded-control border border-line bg-surface px-2.5 py-1 font-medium text-ink-muted text-ui-sm transition-colors hover:border-line-strong hover:bg-surface-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
          onClick={() => props.onNext?.()}
        >
          Next
        </button>
      </div>
    </Show>
  );
}
