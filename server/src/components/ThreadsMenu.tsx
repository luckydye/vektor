import { For, Show } from "solid-js";
import type { ChatSession } from "#api/client.ts";
import { Icon } from "#components/Icon.tsx";
import { useLocale } from "#composeables/useTranslation.ts";
import { formatRelativeTime } from "#utils/dateFormat.ts";
import "@atrium-ui/elements/popover";

export type ThreadGroups = {
  running: ChatSession[];
  recent: ChatSession[];
  older: ChatSession[];
};

export function ThreadsMenu(props: {
  threads: ThreadGroups;
  openThreadId?: string;
  onOpen: (threadId: string) => void;
}) {
  const lang = useLocale();

  const rows = (threads: ChatSession[]) => (
    <For each={threads}>
      {(thread) => (
        <button
          type="button"
          class="menu-item aria-[current=true]:bg-surface-selected"
          aria-current={thread.id === props.openThreadId}
          onClick={(event) => {
            event.currentTarget.dispatchEvent(new CustomEvent("exit", { bubbles: true }));
            props.onOpen(thread.id);
          }}
        >
          <Icon
            name={thread.running ? "spinner" : "comment"}
            class={`h-4 w-4 flex-none text-ink-subtle ${thread.running ? "animate-spin" : ""}`}
          />
          <span class="min-w-0 flex-1 truncate text-left">{thread.title}</span>
          <span class="flex-none text-ink-subtle text-ui-xs">
            {thread.running
              ? "Working"
              : formatRelativeTime(thread.updatedAt, lang, { style: "narrow" })}
          </span>
        </button>
      )}
    </For>
  );

  const group = (label: string, threads: ChatSession[]) => (
    <Show when={threads.length}>
      <div class="px-2 pt-2 pb-1 font-medium text-ink-subtle text-ui-xs">{label}</div>
      {rows(threads)}
    </Show>
  );

  return (
    <a-popover-trigger class="relative z-10 flex-none">
      <button
        type="button"
        slot="trigger"
        aria-label="Threads"
        title="Threads"
        class="relative flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-control text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 aria-expanded:bg-neutral-100 aria-expanded:text-neutral-900 max-md:h-11 max-md:w-11 max-md:active:bg-neutral-200"
      >
        <Icon name="comment" class="h-4 w-4 max-md:h-5 max-md:w-5" />
        <Show when={props.threads.running.length}>
          <span class="absolute top-1 right-1 h-2 w-2 rounded-full bg-accent" />
        </Show>
      </button>

      <a-popover class="group popover-sheet" placements="bottom-end">
        <div class="w-max p-2">
          <div class="surface-menu max-h-[min(30rem,70vh)] origin-top-right scale-95 overflow-y-auto rounded-panel p-1.5 text-ui opacity-0 transition-all duration-150 group-[&[enabled]]:scale-100 group-[&[enabled]]:opacity-100 md:w-80">
            {group("Running", props.threads.running)}
            {group("Recently finished", props.threads.recent)}
            <Show when={props.threads.older.length}>
              <details class="group/older">
                <summary class="menu-item cursor-pointer list-none text-ink-subtle">
                  <Icon
                    name="chevron-right-small"
                    class="h-4 w-4 flex-none transition-transform group-open/older:rotate-90"
                  />
                  Older ({props.threads.older.length})
                </summary>
                {rows(props.threads.older)}
              </details>
            </Show>
            <Show when={!props.threads.running.length && !props.threads.recent.length}>
              <div class="px-2 py-3 text-center text-ink-subtle text-ui-sm">
                No threads yet.
              </div>
            </Show>
          </div>
        </div>
      </a-popover>
    </a-popover-trigger>
  );
}
