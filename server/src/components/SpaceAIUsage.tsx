import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { Permission } from "#acl/permissions.ts";
import { type AIUsage, api } from "#api/client.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { SettingsSection } from "./SettingsSection.tsx";

function formatAIUsage(usage: AIUsage) {
  const { limit } = usage;
  return {
    used: usage.used.toLocaleString(),
    limit: limit === null ? "unlimited" : limit.toLocaleString(),
    remaining:
      limit === null ? "Unlimited" : Math.max(0, limit - usage.used).toLocaleString(),
    percentLabel:
      limit === null ? "No limit" : `${Math.round((usage.used / limit) * 100)}% used`,
    progressWidth:
      limit === null ? "0%" : `${Math.min(100, (usage.used / limit) * 100)}%`,
  };
}

function Pending(props: { value: string | undefined; class: string }) {
  return (
    <Show
      when={props.value}
      fallback={
        <span
          class={`inline-block h-[0.8em] animate-pulse rounded bg-skeleton ${props.class}`}
        />
      }
    >
      {props.value}
    </Show>
  );
}

export function SpaceAIUsage() {
  const { currentSpace } = useSpace();

  const [aiUsage, setAIUsage] = createSignal<AIUsage | null>(null);
  const [aiUsageError, setAIUsageError] = createSignal<string | null>(null);
  const aiUsageDisplay = createMemo(() => {
    const usage = aiUsage();
    return usage ? formatAIUsage(usage) : null;
  });

  const ownedSpaceId = createMemo(() => {
    const space = currentSpace();
    return space?.userRole === Permission.OWNER ? space.id : null;
  });

  createEffect(() => {
    const spaceId = ownedSpaceId();
    setAIUsage(null);
    setAIUsageError(null);
    if (!spaceId) return;
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    void api.aiLimit
      .get(spaceId)
      .then((usage) => {
        if (cancelled) return;
        setAIUsage(usage);
      })
      .catch((err) => {
        if (!cancelled) {
          setAIUsageError(err instanceof Error ? err.message : "Failed to load AI usage");
        }
      });
  });

  return (
    <SettingsSection
      id="ai-usage"
      title="AI usage"
      description="Every space gets free AI usage each week. You are never charged: when it runs out, AI pauses until the reset."
      icon="activity"
    >
      <Show
        when={aiUsageDisplay() || !aiUsageError()}
        fallback={<p class="text-ink-subtle text-ui-sm">Usage is unavailable.</p>}
      >
        <div>
          <div class="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p class="font-medium text-ink-subtle text-ui-sm">Free usage this week</p>
              <div class="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span class="font-semibold text-ink text-size-display">
                  <Pending value={aiUsageDisplay()?.used} class="w-8" />
                </span>
                <span class="text-ink-muted text-ui-lg">
                  / <Pending value={aiUsageDisplay()?.limit} class="w-20" />
                  {aiUsage()?.limit === null
                    ? " (estimated tokens)"
                    : " estimated tokens"}
                </span>
              </div>
            </div>
            <span class="rounded-full bg-accent-soft px-3 py-1 font-medium text-accent-text text-ui-sm">
              <Pending value={aiUsageDisplay()?.percentLabel} class="w-14" />
            </span>
          </div>

          <div
            class="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken"
            role="progressbar"
            aria-label="Weekly AI token usage"
            aria-valuemin="0"
            aria-valuemax={aiUsage()?.limit ?? undefined}
            aria-valuenow={Math.min(
              aiUsage()?.used ?? 0,
              aiUsage()?.limit ?? Number.POSITIVE_INFINITY,
            )}
            aria-valuetext={
              aiUsageDisplay()
                ? `${aiUsageDisplay()?.used} of ${aiUsageDisplay()?.limit} tokens used`
                : undefined
            }
          >
            <div
              class="h-full rounded-full bg-accent transition-[width] duration-300"
              style={{ width: aiUsageDisplay()?.progressWidth ?? "0%" }}
            />
          </div>
          <div class="mt-2 flex flex-wrap justify-between gap-x-4 text-ink-subtle text-ui-sm">
            <span>
              <Pending value={aiUsageDisplay()?.remaining} class="w-20" /> free
              tokens left
            </span>
            <span>Resets Monday at 00:00 UTC</span>
          </div>
        </div>
      </Show>
      <Show when={aiUsageError()}>
        <p class="mt-2 text-danger-text text-ui-sm">{aiUsageError()}</p>
      </Show>
    </SettingsSection>
  );
}
