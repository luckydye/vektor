import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { Permission } from "#acl/permissions.ts";
import { type AIUsage, api } from "#api/client.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useToast } from "#composeables/useToast.ts";
import { Button } from "./Button.tsx";
import { SettingsSection } from "./SettingsSection.tsx";

function formatAIUsage(usage: AIUsage) {
  const { limit } = usage;
  return {
    used: usage.used.toLocaleString(),
    limit: limit === null ? "unlimited" : limit.toLocaleString(),
    maxLimit: usage.maxLimit === null ? "an unlimited number of" : usage.maxLimit.toLocaleString(),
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
  const toast = useToast();

  const [aiUsage, setAIUsage] = createSignal<AIUsage | null>(null);
  const [weeklyLimit, setWeeklyLimit] = createSignal("");
  const [savingAILimit, setSavingAILimit] = createSignal(false);
  const [aiLimitError, setAILimitError] = createSignal<string | null>(null);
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
    setAILimitError(null);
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
        setWeeklyLimit(usage.limit === null ? "" : String(usage.limit));
      })
      .catch((err) => {
        if (!cancelled) {
          setAILimitError(err instanceof Error ? err.message : "Failed to load AI usage");
        }
      });
  });

  async function saveAILimit(event: Event) {
    event.preventDefault();
    const space = currentSpace();
    if (!space) return;
    const limit = Number(weeklyLimit());
    const maxLimit = aiUsage()?.maxLimit ?? null;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      (maxLimit !== null && limit > maxLimit)
    ) {
      setAILimitError(
        maxLimit === null
          ? "Enter a positive whole number."
          : `Enter a limit between 1 and ${maxLimit.toLocaleString()}.`,
      );
      return;
    }
    setSavingAILimit(true);
    setAILimitError(null);
    try {
      const usage = await api.aiLimit.put(space.id, limit);
      if (currentSpace()?.id === space.id) {
        setAIUsage(usage);
        setWeeklyLimit(usage.limit === null ? "" : String(usage.limit));
      }
      toast.success("Weekly AI limit saved");
    } catch (err) {
      setAILimitError(err instanceof Error ? err.message : "Failed to save AI limit");
    } finally {
      setSavingAILimit(false);
    }
  }

  return (
    <SettingsSection
      id="ai-usage"
      title="AI usage"
      description="Every space gets free AI usage each week. You are never charged: when it runs out, AI pauses until the reset."
      icon="activity"
    >
      <Show
        when={aiUsageDisplay() || !aiLimitError()}
        fallback={<p class="text-ink-subtle text-ui-sm">Usage is unavailable.</p>}
      >
        <div class="space-y-6">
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

          <form
            class="border-line border-t pt-6"
            onSubmit={(event) => void saveAILimit(event)}
          >
            <div class="flex flex-wrap items-center justify-between gap-4">
              <div class="min-w-0 flex-1">
                <label for="ai-weekly-limit" class="block font-medium text-ink text-ui">
                  Weekly token limit
                </label>
                <p class="mt-0.5 text-ink-subtle text-ui-sm">
                  Pause AI in this space sooner. The free amount is{" "}
                  <Pending value={aiUsageDisplay()?.maxLimit} class="w-20" /> tokens per week.
                </p>
              </div>
              <div class="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                <input
                  id="ai-weekly-limit"
                  type="number"
                  min="1"
                  max={aiUsage()?.maxLimit ?? undefined}
                  required
                  disabled={!aiUsageDisplay()}
                  value={weeklyLimit()}
                  onInput={(event) => setWeeklyLimit(event.currentTarget.value)}
                  class="focus-ring min-w-0 flex-1 rounded-control border border-line bg-surface-sunken px-3 py-1.5 text-ink text-ui-lg max-md:h-11 max-md:py-0 sm:w-40 sm:flex-none"
                />
                <Button
                  type="submit"
                  disabled={
                    !aiUsage() ||
                    savingAILimit() ||
                    weeklyLimit() === String(aiUsage()?.limit)
                  }
                  text={savingAILimit() ? "Saving…" : "Save limit"}
                  class="max-md:h-11"
                />
              </div>
            </div>
          </form>
        </div>
      </Show>
      <Show when={aiLimitError()}>
        <p class="mt-2 text-danger-text text-ui-sm">{aiLimitError()}</p>
      </Show>
    </SettingsSection>
  );
}
