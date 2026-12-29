import { createMemo, For, Index, mergeProps, Show } from "solid-js";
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
import { formatRelativeTime } from "#utils/dateFormat.ts";
import { normalizeTimestamp } from "#utils/datetime.ts";
import { t } from "#utils/lang.ts";
import "./AvatarElement.ts";
import { useLocale, useTranslation } from "#composeables/useTranslation.ts";

interface DayActivityRow {
  id: string;
  actor: ActivityGroup["actor"];
  docId: string;
  action: string;
  isPermission: boolean;
  time: Date | string;
  entries: AuditLog[];
}

interface DayActivityBucket {
  label: string;
  rows: DayActivityRow[];
}

interface Props {
  spaceId: string;
  limit?: number;
  viewAllHref?: string;
}

function buildDayBuckets(groups: ActivityGroup[], lang: string): DayActivityBucket[] {
  const buckets: DayActivityBucket[] = [];
  const bucketMap = new Map<string, DayActivityBucket>();
  const rowMaps = new Map<string, Map<string, DayActivityRow>>();

  for (const group of groups) {
    let bucket = bucketMap.get(group.bucketLabel);
    let rowsByKey = rowMaps.get(group.bucketLabel);
    if (!bucket || !rowsByKey) {
      bucket = { label: group.bucketLabel, rows: [] };
      rowsByKey = new Map<string, DayActivityRow>();
      bucketMap.set(group.bucketLabel, bucket);
      rowMaps.set(group.bucketLabel, rowsByKey);
      buckets.push(bucket);
    }

    const actorKey = `${group.actor.userId ?? ""}:${group.actor.app ?? ""}:${group.actor.via ?? ""}`;
    for (const entry of group.items) {
      if (entry.event === "view") continue;
      const action = getAuditEventAction(entry.event, lang);
      const isPermission = isPermissionEvent(entry.event);
      const rowKey = `${actorKey}:${isPermission ? "permissions" : entry.docId}:${action}`;
      let row = rowsByKey.get(rowKey);
      if (!row) {
        row = {
          id: `${group.bucketLabel}:${rowKey}`,
          actor: group.actor,
          docId: entry.docId,
          action,
          isPermission,
          time: entry.createdAt,
          entries: [],
        };
        rowsByKey.set(rowKey, row);
        bucket.rows.push(row);
      }
      row.entries.push(entry);
    }
  }

  return buckets.filter((bucket) => bucket.rows.length > 0);
}

function getRowChanges(row: DayActivityRow, lang: string): string[] {
  const labels: string[] = [];
  const seen = new Set<string>();

  for (const entry of row.entries) {
    const label = getEntryChangeLabel(entry, lang);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
  }

  return labels;
}

function getRowSummary(row: DayActivityRow, lang: string): string | null {
  if (row.isPermission) {
    const changes = getRowChanges(row, lang);
    if (changes.length) return changes.join(", ");
  }
  const count = Math.max(getRowChanges(row, lang).length, row.entries.length);
  if (count <= 1) return null;
  return `${count} ${t("changes", lang)}`;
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

  const dayBuckets = createMemo(() =>
    buildDayBuckets(groupActivityEntries(activities(), withinActivityWindow, lang), lang),
  );

  return (
    <section class="flex flex-col gap-3">
      <div class="flex items-center justify-between gap-3">
        <h2 class="font-semibold text-ink text-ui-lg">{t("Activity")}</h2>
        <Show when={props.viewAllHref}>
          {(href) => (
            <a
              href={href()}
              class="group inline-flex shrink-0 items-center gap-1 text-ink-subtle text-ui-sm transition-colors hover:text-ink"
            >
              {t("View all")}
              <span class="transition-transform group-hover:translate-x-0.5">→</span>
            </a>
          )}
        </Show>
      </div>

      <Show when={error()}>
        <div class="form-error">{error()}</div>
      </Show>

      <Show when={!error() && isLoading()}>
        <div class="animate-pulse divide-y divide-line">
          <Index each={[0, 1, 2]}>
            {() => (
              <div class="flex items-center gap-3 py-3">
                <div class="h-7 w-7 shrink-0 rounded-full bg-skeleton-strong" />
                <div class="min-w-0 flex-1 space-y-1.5">
                  <div class="h-3.5 w-2/5 rounded-sm bg-skeleton-strong" />
                  <div class="h-3 w-1/3 rounded-sm bg-skeleton" />
                </div>
              </div>
            )}
          </Index>
        </div>
      </Show>

      <Show when={!error() && !isLoading() && dayBuckets().length === 0}>
        <div class="rounded-panel border border-line border-dashed px-6 py-10 text-center text-ink-subtle text-ui">
          {t("No recent activity")}
        </div>
      </Show>

      <Show when={!error() && !isLoading() && dayBuckets().length > 0}>
        <div class="space-y-4">
          <For each={dayBuckets()}>
            {(bucket) => (
              <div>
                <div class="border-line border-b pb-1.5 font-medium text-ink-muted text-ui-xs">
                  {bucket.label}
                </div>

                <div class="divide-y divide-line">
                  <For each={bucket.rows}>
                    {(row) => {
                      const summary = () => getRowSummary(row, lang);
                      return (
                        <a
                          href={row.isPermission ? undefined : getDocumentHref(row.docId)}
                          class="-mx-2.5 flex min-w-0 items-center gap-3 rounded-control px-2.5 py-2.5 transition-colors hover:bg-surface-hover active:bg-surface-active"
                        >
                          <vektor-avatar
                            size="28"
                            attr:user-id={row.actor.userId ?? undefined}
                            attr:app={row.actor.app ?? undefined}
                            prop:user={getUser(row.actor.userId)}
                          />

                          <div class="min-w-0 flex-1">
                            <div class="flex min-w-0 items-baseline justify-between gap-3">
                              <span class="truncate font-medium text-ink text-ui">
                                {row.isPermission
                                  ? t("Members")
                                  : getDocumentName(row.docId)}
                              </span>
                              <span class="shrink-0 text-ink-subtle text-ui-xs">
                                {formatRelativeTime(row.time, lang, {
                                  style: "narrow",
                                  maxDays: 7,
                                })}
                              </span>
                            </div>
                            <div class="mt-0.5 truncate text-ink-muted text-ui-sm">
                              {activityActorName(row.actor, getUserName)}{" "}
                              <span class="text-ink-subtle">{row.action}</span>
                              <Show when={summary()}>
                                {(text) => (
                                  <span class="text-ink-subtle"> · {text()}</span>
                                )}
                              </Show>
                              <Show when={row.actor.via}>
                                {(via) => (
                                  <span class="text-ink-subtle">
                                    {" "}
                                    · {t("via {app}").replace("{app}", via())}
                                  </span>
                                )}
                              </Show>
                            </div>
                          </div>
                        </a>
                      );
                    }}
                  </For>
                </div>
              </div>
            )}
          </For>
        </div>
      </Show>
    </section>
  );
}
