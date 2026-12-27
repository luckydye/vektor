import { createSignal, Show } from "solid-js";
import type { AIChatMessage } from "#api/client.ts";
import { useLocale } from "#composeables/useTranslation.ts";
import { formatTime } from "#utils/dateFormat.ts";
import { Button } from "./Button.tsx";
import { Icon } from "./Icon.tsx";

type Approval = NonNullable<AIChatMessage["approval"]>;

const OUTCOME = {
  approved: {
    label: "Approved",
    class: "bg-success-soft text-success-text dark:text-success",
  },
  denied: { label: "Denied", class: "bg-danger-soft text-danger-text" },
  timed_out: { label: "Expired", class: "bg-surface-sunken text-ink-muted" },
  cancelled: { label: "Cancelled", class: "bg-surface-sunken text-ink-muted" },
} as const;

export function ApprovalCard(props: {
  approval: Approval;
  /** Missing for someone who may not decide. */
  onDecide?: (id: string, approved: boolean) => Promise<void>;
}) {
  const lang = useLocale();
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal("");

  async function decide(
    run: NonNullable<typeof props.onDecide>,
    approved: boolean,
  ): Promise<void> {
    setPending(true);
    setError("");
    try {
      await run(props.approval.id, approved);
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : "Could not send the decision",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <div class="my-1.5 overflow-hidden rounded-panel border border-line bg-surface shadow-xs">
      <div class="flex items-start gap-3 p-3">
        <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-card bg-accent-soft text-accent-text">
          <Icon class="h-4 w-4" name="lock-element" />
        </span>
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-2">
            <span class="break-words font-semibold text-ink text-ui-sm">
              {props.approval.action}
            </span>
            <Show when={props.approval.outcome}>
              {(outcome) => (
                <span
                  class={`rounded-full px-2 py-0.5 font-medium text-ui-xs ${OUTCOME[outcome().decision].class}`}
                >
                  {OUTCOME[outcome().decision].label}
                  {outcome().by ? ` by ${outcome().by}` : ""}
                </span>
              )}
            </Show>
          </div>
          <Show when={!props.approval.outcome}>
            <p class="mt-0.5 text-ink-subtle text-ui-xs">
              {props.onDecide ? "Needs your approval" : "Waiting for an editor"} · until{" "}
              {formatTime(props.approval.expiresAt, lang)}
            </p>
          </Show>
        </div>
      </div>

      <Show when={props.approval.details}>
        <pre class="max-h-64 overflow-auto whitespace-pre-wrap break-words border-line border-t bg-surface-sunken px-4 py-3 font-mono text-ink-muted text-ui-xs leading-relaxed">
          {props.approval.details}
        </pre>
      </Show>

      <Show when={!props.approval.outcome && props.onDecide}>
        {(run) => (
          <div class="flex justify-end gap-2 border-line border-t p-2.5">
            <Button
              variant="outline"
              size="small"
              text="Deny"
              disabled={pending()}
              onClick={() => void decide(run(), false)}
            />
            <Button
              size="small"
              text="Approve"
              disabled={pending()}
              onClick={() => void decide(run(), true)}
            />
          </div>
        )}
      </Show>

      <Show when={error()}>
        <p
          role="alert"
          class="border-line border-t px-3 py-2 text-danger-text text-ui-sm"
        >
          {error()}
        </p>
      </Show>
    </div>
  );
}
