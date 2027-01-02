import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Permission } from "#acl/permissions.ts";
import {
  api,
  type QuotaLimit as QuotaLimitView,
  type SpaceLimits as SpaceLimitsResponse,
} from "#api/client.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useToast } from "#composeables/useToast.ts";
import { billingUrl } from "#config";
import { Button } from "./Button.tsx";
import { SettingsSection } from "./SettingsSection.tsx";

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${BYTE_UNITS[unit]}`;
}

function formatQuantity(value: number, unit: string): string {
  return unit === "bytes" ? formatBytes(value) : value.toLocaleString();
}

function formatLimit(limit: number | null, unit: string): string {
  return limit === null ? "Unlimited" : formatQuantity(limit, unit);
}

function sourceLabel(source: string): string {
  switch (source) {
    case "env":
      return "Instance limit";
    case "group":
      return "Group policy";
    case "user":
      return "User policy";
    case "space":
      return "Space override";
    default:
      return "No limit";
  }
}

function initialDraft(quota: QuotaLimitView): string {
  return quota.override === null ? "" : String(quota.override);
}

function QuotaRow(props: {
  quota: QuotaLimitView;
  draft: string;
  saving: boolean;
  onDraft: (value: string) => void;
  onSave: () => void;
}) {
  const quota = () => props.quota;
  const percent = createMemo(() => {
    const limit = quota().limit;
    if (limit === null) return null;
    return Math.min(100, Math.round((quota().used / limit) * 100));
  });
  const maxLimitHint = createMemo(() => {
    const maxLimit = quota().maxLimit;
    return maxLimit !== null
      ? `Maximum: ${formatQuantity(maxLimit, quota().unit)}. `
      : "";
  });
  const changed = () => props.draft !== initialDraft(quota());

  return (
    <div class="rounded-card border border-line bg-surface-elevated p-4">
      <div class="flex flex-wrap items-start justify-between gap-4">
        <div class="min-w-0">
          <h3 class="font-medium text-ink text-ui">{quota().title}</h3>
          <p class="mt-0.5 text-ink-subtle text-ui-sm">{quota().description}</p>
        </div>
        <div class="text-right text-ink-muted text-ui-sm">
          <span class="font-medium text-ink">
            {formatQuantity(quota().used, quota().unit)}
          </span>
          <span class="text-ink-subtle">
            {" "}
            / {formatLimit(quota().limit, quota().unit)}
          </span>
        </div>
      </div>

      <div
        class="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken"
        role="progressbar"
        aria-label={`${quota().title} usage`}
        aria-valuemin="0"
        aria-valuemax={quota().limit ?? undefined}
        aria-valuenow={Math.min(quota().used, quota().limit ?? Number.POSITIVE_INFINITY)}
      >
        <div
          class="h-full rounded-full bg-accent transition-[width] duration-300"
          style={{ width: percent() === null ? "0%" : `${percent()}%` }}
        />
      </div>

      <div class="mt-3 flex flex-wrap items-end justify-between gap-3">
        <div class="min-w-0 text-ink-subtle text-ui-sm">
          <Show
            when={quota().editable}
            fallback={<span>{sourceLabel(quota().source)}</span>}
          >
            <label class="block">
              <span class="block font-medium text-ink-muted">Space limit</span>
              <span class="mt-1 flex items-center gap-2">
                <input
                  type="number"
                  min="1"
                  step="1"
                  inputMode="numeric"
                  value={props.draft}
                  placeholder={
                    quota().limit === null ? "Unlimited" : String(quota().limit)
                  }
                  onInput={(event) => props.onDraft(event.currentTarget.value)}
                  class="focus-ring h-9 w-40 rounded-control border border-line bg-surface-sunken px-3 text-ink text-ui-sm placeholder:text-ink-subtle"
                />
                <span class="text-ink-subtle">
                  {quota().unit === "bytes" ? "bytes" : quota().unit}
                </span>
              </span>
            </label>
            <p class="mt-1.5 text-ink-subtle text-ui-xs">
              {maxLimitHint()}
              Leave blank to remove the space override.
            </p>
          </Show>
          <Show when={quota().period === "week"}>
            <p class="mt-1 text-ui-xs">Resets Monday at 00:00 UTC.</p>
          </Show>
        </div>
        <Show when={quota().editable}>
          <Button
            variant="secondary"
            size="small"
            text={props.saving ? "Saving…" : "Save"}
            disabled={!changed() || props.saving}
            onClick={props.onSave}
          />
        </Show>
      </div>
    </div>
  );
}

export function SpaceLimits() {
  const { currentSpace } = useSpace();
  const toast = useToast();
  const [limits, setLimits] = createSignal<SpaceLimitsResponse | null>(null);
  const [drafts, setDrafts] = createSignal<Record<string, string>>({});
  const [error, setError] = createSignal<string | null>(null);
  const [savingKey, setSavingKey] = createSignal<string | null>(null);

  const ownedSpaceId = createMemo(() => {
    const space = currentSpace();
    return space?.userRole === Permission.OWNER ? space.id : null;
  });
  const manageBillingUrl = billingUrl();

  createEffect(() => {
    const spaceId = ownedSpaceId();
    setLimits(null);
    setDrafts({});
    setError(null);
    if (!spaceId) return;
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    void api.limits
      .get(spaceId)
      .then((result) => {
        if (cancelled) return;
        setLimits(result);
        setDrafts(
          Object.fromEntries(
            result.quotas.map((quota) => [quota.key, initialDraft(quota)]),
          ),
        );
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load space limits");
        }
      });
  });

  async function save(quota: QuotaLimitView) {
    const spaceId = ownedSpaceId();
    if (!spaceId || savingKey()) return;
    const draft = drafts()[quota.key] ?? "";
    const trimmed = draft.trim();
    let value: number | null = null;
    if (trimmed !== "") {
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        setError(`${quota.title} must be a positive integer or blank`);
        return;
      }
      value = parsed;
    }
    setError(null);
    setSavingKey(quota.key);
    try {
      const result = await api.limits.put(spaceId, { [quota.key]: value });
      if (ownedSpaceId() !== spaceId) return;
      setLimits(result);
      const saved = result.quotas.find((entry) => entry.key === quota.key);
      setDrafts((previous) => ({
        ...previous,
        [quota.key]: saved ? initialDraft(saved) : "",
      }));
      toast.success(`${quota.title} limit saved`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save space limit");
    } finally {
      setSavingKey(null);
    }
  }

  return (
    <SettingsSection
      id="limits"
      title="Usage & limits"
      description="How much this space has used, and the caps its owner has set for it. Instance limits always win."
      icon="activity"
    >
      <Show
        when={limits()}
        fallback={
          <Show
            when={error()}
            fallback={<p class="text-ink-subtle text-ui-sm">Loading limits…</p>}
          >
            <p class="text-danger-text text-ui-sm">{error()}</p>
          </Show>
        }
      >
        <div class="space-y-3">
          <For each={limits()?.quotas ?? []}>
            {(quota) => (
              <QuotaRow
                quota={quota}
                draft={drafts()[quota.key] ?? ""}
                saving={savingKey() === quota.key}
                onDraft={(value) =>
                  setDrafts((previous) => ({ ...previous, [quota.key]: value }))
                }
                onSave={() => void save(quota)}
              />
            )}
          </For>
        </div>
        <Show when={error()}>
          <p class="mt-3 text-danger-text text-ui-sm">{error()}</p>
        </Show>
        <Show when={manageBillingUrl}>
          {(url) => (
            <div class="mt-4 flex items-center justify-between gap-3 rounded-card border border-line bg-surface-elevated p-4">
              <div class="min-w-0">
                <p class="font-medium text-ink text-ui">Subscription &amp; plan</p>
                <p class="mt-0.5 text-ink-subtle text-ui-sm">
                  Manage your plan or raise your space limits.
                </p>
              </div>
              <a
                href={url()}
                target="_blank"
                rel="noopener noreferrer"
                class="button-secondary button-small shrink-0"
              >
                Manage plan
              </a>
            </div>
          )}
        </Show>
      </Show>
    </SettingsSection>
  );
}
