import { createMemo, For, Index, mergeProps, Show } from "solid-js";
import { cn } from "#utils/cn.ts";
import type { AuditLog } from "#api/client.ts";
import { useSpaceActivity } from "#composeables/useSpaceActivity.ts";
import {
  type ActivityGroup,
  activityActorName,
  getAuditEventAction,
  getEntryChangeLabel,
  groupActivityEntries,
  isPermissionEvent,
} from "#utils/auditActivity.ts";
import { normalizeTimestamp } from "#utils/datetime.ts";
import { t } from "#utils/lang.ts";
import "./AvatarElement.ts";
import { useLocale, useTranslation } from "#composeables/useTranslation.ts";
import { Icon } from "./Icon.tsx";

interface CompactActivityBatch {
  id: string;
  docId: string;
  action: string;
  isPermission: boolean;
  entries: AuditLog[];
}

interface Props {
  spaceId: string;
  limit?: number;
  viewAllHref?: string;
}

function getCompactActivityBatches(
  items: AuditLog[],
  lang: string,
): CompactActivityBatch[] {
  const batches: CompactActivityBatch[] = [];
  const batchMap = new Map<string, CompactActivityBatch>();

  for (const entry of items) {
    if (entry.event === "view") continue;

    const action = getAuditEventAction(entry.event, lang);
    const isPermission = isPermissionEvent(entry.event);
    const key = `${isPermission ? "permissions" : entry.docId}:${action}`;
    let batch = batchMap.get(key);

    if (!batch) {
      batch = { id: key, docId: entry.docId, action, isPermission, entries: [] };
      batchMap.set(key, batch);
      batches.push(batch);
    }

    batch.entries.push(entry);
  }

  return batches;
}

function getBatchChanges(batch: CompactActivityBatch, lang: string): string[] {
  const labels: string[] = [];
  const seen = new Set<string>();

  for (const entry of batch.entries) {
    const label = getEntryChangeLabel(entry, lang);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
  }

  return labels;
}

function getBatchChangeCount(batch: CompactActivityBatch, lang: string): number {
  return Math.max(getBatchChanges(batch, lang).length, batch.entries.length);
}

function getChangeCountLabel(lang: string, count: number): string {
  return `${count} ${count === 1 ? t("change", lang) : t("changes", lang)}`;
}

function getBatchSummary(batch: CompactActivityBatch, lang: string): string {
  if (batch.isPermission) {
    const changes = getBatchChanges(batch, lang);
    if (changes.length) return changes.join(", ");
  }
  return getChangeCountLabel(lang, getBatchChangeCount(batch, lang));
}

function activityTimeMs(dateString: string | Date): number {
  try {
    return normalizeTimestamp(dateString as string).getTime();
  } catch {
    return 0;
  }
}

function withinActivityWindow(entry: AuditLog, group: ActivityGroup): boolean {
  return Math.abs(activityTimeMs(group.time) - activityTimeMs(entry.createdAt)) <= 900000;
}

export function SpaceActivityFeed(props: Props) {
  const t = useTranslation();
  const lang = useLocale();

  const merged = mergeProps({ limit: 10 }, props);

  const {
    activities,
    isLoading,
    error,
    getUser,
    getUserName,
    getDocumentName,
    getDocumentHref,
  } = useSpaceActivity(
    () => merged.spaceId,
    lang,
    () => merged.limit,
  );

  const activityGroups = createMemo(() =>
    groupActivityEntries(activities(), withinActivityWindow, lang),
  );

  return (
    <div class="flex flex-col gap-3">
      <div class="flex items-center justify-between">
        <h2 class="text-ink-subtle text-ui-lg">
          {t("Space Activity")}
        </h2>
        <Show when={props.viewAllHref}>
          {(href) => (
            <a
              href={href()}
              class="group inline-flex shrink-0 items-center gap-1.5 text-ink-subtle text-ui-lg transition-colors hover:text-ink-muted"
            >
              {t("View all")}
              <span class="transition-transform group-hover:translate-x-0.5">→</span>
            </a>
          )}
        </Show>
      </div>

      <Show when={error()}>
        <div class="rounded-sm border border-danger-line bg-danger-soft p-4 text-danger-text">
          {error()}
        </div>
      </Show>

      <Show when={!error() && isLoading()}>
        <div class="animate-pulse space-y-3">
          <div class="h-3.5 w-20 rounded-sm bg-skeleton px-1" />
          <div class="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface">
            <Index each={[0, 1, 2]}>
              {() => (
                <div class="flex items-center gap-2.5 px-3 py-2">
                  <div class="h-6 w-6 shrink-0 rounded-full bg-skeleton-strong" />
                  <div class="min-w-0 flex-1 space-y-1.5">
                    <div class="h-3.5 w-2/5 rounded-sm bg-skeleton-strong" />
                    <div class="h-3 w-1/4 rounded-sm bg-skeleton" />
                  </div>
                </div>
              )}
            </Index>
          </div>
        </div>
      </Show>

      <Show when={!error() && !isLoading() && activities().length === 0}>
        <div class="py-8 text-center text-ink-subtle">{t("No recent activity")}</div>
      </Show>

      <Show when={!error() && !isLoading() && activities().length > 0}>
        <div class="space-y-3">
          <For each={activityGroups()}>
            {(group) => (
              <>
                <Show when={group.showBucket}>
                  <div class="px-1 font-medium text-ink-subtle text-ui-xs">
                    {group.bucketLabel}
                  </div>
                </Show>

                <div class="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface">
                  <For each={getCompactActivityBatches(group.items, lang)}>
                    {(batch) => (
                      <a
                        href={
                          batch.isPermission ? undefined : getDocumentHref(batch.docId)
                        }
                        class="flex min-w-0 items-center gap-2.5 px-3 py-2 transition-colors hover:bg-surface-hover"
                      >
                        <vektor-avatar
                          size="24"
                          attr:user-id={group.actor.userId ?? undefined}
                          attr:app={group.actor.app ?? undefined}
                          prop:user={getUser(group.actor.userId)}
                        />

                        <div class="min-w-0 flex-1">
                          <div class="flex min-w-0 items-baseline gap-1 text-ui-sm leading-medium">
                            <span class="truncate font-medium text-ink">
                              {activityActorName(group.actor, getUserName)}
                            </span>
                            <span class="shrink-0 text-ink-muted">{batch.action}</span>
                            <span class="min-w-0 truncate text-ink-subtle">
                              ·{" "}
                              {batch.isPermission
                                ? t("Members")
                                : getDocumentName(batch.docId)}
                            </span>
                          </div>
                          <div class="truncate text-ink-subtle text-ui-xs">
                            {getBatchSummary(batch, lang)}
                            <Show when={group.actor.via}>
                              {(via) => (
                                <span>
                                  {" "}
                                  · {t("via {app}").replace("{app}", via())}
                                </span>
                              )}
                            </Show>
                          </div>
                        </div>

                        <Icon
                          class={cn(
                            "h-4 w-4 shrink-0 text-ink-subtle",
                            batch.isPermission && "invisible",
                          )}
                          name="chevron-right-thin"
                        />
                      </a>
                    )}
                  </For>
                </div>
              </>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
