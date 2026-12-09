import { createMemo, createSignal, For, type JSX, Show } from "solid-js";
import { cn } from "#utils/cn.ts";
import type { AuditLog } from "#api/client.ts";
import {
  type ActivityGroup,
  activityActorName,
  getAuditEventAction,
  getAuditEventLabel,
  getEntryChangeLabel,
  groupActivityEntries,
  hasPropertyChange,
} from "#utils/auditActivity.ts";
import { normalizeTimestamp } from "#utils/datetime.ts";
import { t } from "#utils/lang.ts";
import type { DisplayUser } from "#utils/userDisplay.ts";
import "./AvatarElement.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { useLocale, useTranslation } from "#composeables/useTranslation.ts";

interface Props {
  entries: AuditLog[];
  getUserName: (userId?: string | null) => string;
  getUser?: (userId?: string | null) => DisplayUser | undefined;
  headerActions?: (items: AuditLog[]) => JSX.Element;
  entryActions?: (entry: AuditLog) => JSX.Element;
}

function getGroupAction(items: AuditLog[], lang: string): string {
  return items[0] ? getAuditEventAction(items[0].event, lang) : t("updated", lang);
}

function getDocumentActivityIcon(entry: AuditLog): IconName {
  if (entry.event === "publish") return "confirmation";
  return "edit-entry";
}

function getMoreChangesLabel(lang: string, count: number): string {
  return `${count} ${count === 1 ? t("more change", lang) : t("more changes", lang)}`;
}

function isVisibleDocumentEntry(entry: AuditLog): boolean {
  return entry.event !== "view";
}

function getHiddenDocumentEntryCount(items: AuditLog[]): number {
  return Math.max(0, items.filter(isVisibleDocumentEntry).length - 3);
}

function hasDocumentDelta(entry: AuditLog): boolean {
  return (
    hasPropertyChange(entry) &&
    (entry.details?.previousValue !== undefined ||
      entry.details?.newValue !== undefined ||
      entry.event === "property_delete")
  );
}

function activityMinute(entry?: AuditLog): string {
  if (!entry) return "";
  try {
    const date = normalizeTimestamp(entry.createdAt as string);
    date.setSeconds(0, 0);
    return date.toISOString();
  } catch {
    return String(entry.createdAt);
  }
}

function getDocumentBatchKey(entry: AuditLog | undefined, lang: string): string {
  if (!entry) return "";
  return [
    entry.docId,
    getAuditEventAction(entry.event, lang),
    entry.revisionId ?? activityMinute(entry),
  ].join(":");
}

function isSameDocumentBatch(
  entry: AuditLog,
  group: ActivityGroup,
  lang: string,
): boolean {
  return getDocumentBatchKey(group.items[0], lang) === getDocumentBatchKey(entry, lang);
}

export function DocumentActivityFeed(props: Props) {
  const t = useTranslation();
  const lang = useLocale();

  const [expandedGroups, setExpandedGroups] = createSignal(new Set<string>());

  function isGroupExpanded(groupId: string): boolean {
    return expandedGroups().has(groupId);
  }

  function toggleGroup(groupId: string): void {
    const next = new Set(expandedGroups());
    if (next.has(groupId)) {
      next.delete(groupId);
    } else {
      next.add(groupId);
    }
    setExpandedGroups(next);
  }

  function getDocumentEntries(group: ActivityGroup): AuditLog[] {
    const entries = group.items.filter(isVisibleDocumentEntry);
    return isGroupExpanded(group.id) ? entries : entries.slice(0, 3);
  }

  function entryTime(entry?: AuditLog): string {
    if (!entry) return "";
    try {
      return new Date(normalizeTimestamp(entry.createdAt as string)).toLocaleTimeString(
        lang,
        { hour: "numeric", minute: "2-digit" },
      );
    } catch {
      return "";
    }
  }

  const activityGroups = createMemo(() =>
    groupActivityEntries(
      props.entries,
      (entry, group) => isSameDocumentBatch(entry, group, lang),
      lang,
    ),
  );

  return (
    <div class="@container">
      <For each={activityGroups()}>
        {(group) => (
          <div>
            <Show when={group.showBucket}>
              <div class="sticky top-0 z-10 bg-surface px-1 pt-3 pb-1.5 font-medium text-ink-subtle text-ui-xs uppercase tracking-[0.08em]">
                {group.bucketLabel}
              </div>
            </Show>

            <article class="border-line border-b px-1 py-3">
              <div class="flex items-start gap-2.5">
                <vektor-avatar
                  size="small"
                  attr:user-id={group.actor.userId ?? undefined}
                  attr:app={group.actor.app ?? undefined}
                  prop:user={props.getUser?.(group.actor.userId)}
                />

                <div class="min-w-0 flex-1">
                  <div class="flex min-w-0 items-baseline gap-1.5">
                    <span class="truncate font-semibold text-ink text-ui-sm">
                      {activityActorName(group.actor, props.getUserName)}
                    </span>
                    <span class="shrink-0 text-ink-subtle text-ui-sm">
                      {getGroupAction(group.items, lang)}
                    </span>
                    <Show when={group.actor.via}>
                      {(via) => (
                        <span class="shrink-0 text-ink-subtle text-ui-sm">
                          {t("via {app}").replace("{app}", via())}
                        </span>
                      )}
                    </Show>
                    <div class="ml-auto flex shrink-0 items-center gap-1">
                      <time class="text-ink-disabled text-ui-xs tabular-nums">
                        {entryTime(group.items[0])}
                      </time>
                      {props.headerActions?.(group.items)}
                    </div>
                  </div>

                  <div class="mt-1.5 space-y-1">
                    <For each={getDocumentEntries(group)}>
                      {(entry) => (
                        <div class="flex min-w-0 items-center gap-2">
                          <Icon
                            class="h-3.5 w-3.5 shrink-0 text-ink-disabled"
                            name={getDocumentActivityIcon(entry)}
                          />
                          <span class="min-w-0 flex-1 truncate text-ink-muted text-ui-sm">
                            {getEntryChangeLabel(entry, lang) ??
                              getAuditEventLabel(entry.event, lang)}
                          </span>

                          <Show when={hasDocumentDelta(entry)}>
                            <span class="flex min-w-0 shrink-0 items-center gap-1 text-ui-xs">
                              <span
                                class="max-w-[9ch] truncate text-ink-subtle"
                                title={entry.details?.previousValue}
                              >
                                {entry.details?.previousValue || "—"}
                              </span>
                              <span class="text-ink-disabled">→</span>
                              <Show
                                when={entry.event === "property_delete"}
                                fallback={
                                  <span
                                    class="max-w-[11ch] truncate font-medium text-ink"
                                    title={entry.details?.newValue}
                                  >
                                    {entry.details?.newValue || "—"}
                                  </span>
                                }
                              >
                                <span class="shrink-0 text-danger">{t("removed")}</span>
                              </Show>
                            </span>
                          </Show>

                          {props.entryActions?.(entry)}
                        </div>
                      )}
                    </For>

                    <Show when={getHiddenDocumentEntryCount(group.items) > 0}>
                      <button
                        type="button"
                        class="button-link button-link-muted gap-2 text-ui-sm"
                        onClick={() => toggleGroup(group.id)}
                      >
                        <Icon
                          class={cn(
                            "h-3.5 w-3.5 shrink-0 transition-transform",
                            isGroupExpanded(group.id) && "rotate-45",
                          )}
                          name="add"
                        />
                        <span>
                          {isGroupExpanded(group.id)
                            ? t("Show fewer changes")
                            : getMoreChangesLabel(
                                lang,
                                getHiddenDocumentEntryCount(group.items),
                              )}
                        </span>
                      </button>
                    </Show>
                  </div>
                </div>
              </div>
            </article>
          </div>
        )}
      </For>
    </div>
  );
}
