import { For, onCleanup, Show } from "solid-js";
import { useLocale } from "#composeables/useTranslation.ts";
import { formatDateTime } from "#utils/dateFormat.ts";
import { Icon } from "./Icon.tsx";

type RunSummary = {
  runId: string;
  status: string;
  createdAt: string;
  runtimeInputs: Record<string, unknown>;
};

interface Props {
  runs: RunSummary[];
  selectedRunId: string | null;
  hasMore: boolean;
  loading?: boolean;
  busy?: boolean;
  onSelect?: (runId: string) => void;
  onLoadMore?: () => void;
}

const statusBadgeClass: Record<string, string> = {
  pending: "bg-surface-sunken text-ink-subtle",
  running: "bg-info-soft text-info-text",
  completed:
    "bg-success-soft text-success-text",
  failed: "bg-danger-soft text-danger-text",
  cancelled: "bg-surface-sunken text-ink-subtle",
};

/** Distance from the list bottom at which the next page starts loading. */
const LOAD_MORE_MARGIN = "200px";

function runTitle(run: RunSummary): string {
  const title = run.runtimeInputs?.title;
  return typeof title === "string" && title ? title : "Untitled";
}

export function WorkflowRunHistory(props: Props) {
  const lang = useLocale();
  let observer: IntersectionObserver | null = null;

  // The sentinel mounts and unmounts with the list, so (re-)observe on attach.
  function attachSentinel(el: HTMLDivElement) {
    observer ??= new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) props.onLoadMore?.();
      },
      { rootMargin: LOAD_MORE_MARGIN },
    );
    observer.disconnect();
    observer.observe(el);
  }

  onCleanup(() => observer?.disconnect());

  return (
    <section class="min-w-0">
      <Show
        when={props.runs.length > 0 || props.loading}
        fallback={<p class="text-ink-subtle text-size-medium">No runs yet.</p>}
      >
        <div class="space-y-1">
          <For each={props.runs}>
            {(run) => (
              <button
                type="button"
                class="flex w-full min-w-0 flex-col gap-1 rounded-lg border border-transparent px-3 py-2 text-left transition-colors"
                classList={{
                  "bg-surface-selected": props.selectedRunId === run.runId,
                  "hover:bg-surface-hover": props.selectedRunId !== run.runId,
                }}
                aria-current={props.selectedRunId === run.runId ? "true" : undefined}
                onClick={() => props.onSelect?.(run.runId)}
              >
                <span
                  class="w-full truncate font-medium text-ink text-size-medium"
                  title={runTitle(run)}
                >
                  {runTitle(run)}
                </span>
                <span class="flex w-full items-center justify-between gap-2">
                  <span class="truncate text-ink-subtle text-size-small tabular-nums">
                    {formatDateTime(run.createdAt, lang)}
                  </span>
                  <span
                    class={`inline-flex flex-none items-center gap-1 rounded-sm px-1.5 py-0.5 font-medium text-size-extra-small capitalize ${
                      statusBadgeClass[run.status] ?? "bg-surface-sunken text-ink-subtle"
                    }`}
                  >
                    <Show when={run.status === "running" || run.status === "pending"}>
                      <Icon class="h-2.5 w-2.5 animate-spin" name="spinner" />
                    </Show>
                    {run.status}
                  </span>
                </span>
              </button>
            )}
          </For>

          <Show when={props.hasMore || props.busy}>
            <div ref={attachSentinel} class="flex justify-center py-2">
              <Show when={props.busy}>
                <Icon class="h-4 w-4 animate-spin text-ink-subtle" name="spinner" />
              </Show>
            </div>
          </Show>
        </div>
      </Show>
    </section>
  );
}
