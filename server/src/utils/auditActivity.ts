import { appLabel } from "#acl/apps.ts";
import type { AuditLog } from "#api/client.ts";
import { formatRelativeTime } from "./dateFormat.ts";
import { normalizeTimestamp } from "./datetime.ts";
import { type TranslationKey, t } from "./lang.ts";

const auditEventLabels: Record<string, TranslationKey> = {
  view: "Viewed",
  comment: "Commented",
  save: "Edited",
  publish: "Published",
  unpublish: "Unpublished",
  restore: "Restored",
  delete: "Deleted",
  create: "Created",
  lock: "Locked",
  unlock: "Unlocked",
  archive: "Archived",
  property_update: "Updated",
  property_delete: "Updated",
  acl_grant: "Access granted",
  acl_revoke: "Access removed",
};

export function getAuditEventLabel(event: string, lang: string): string {
  const key = auditEventLabels[event];
  return key ? t(key, lang) : event;
}

const auditEventActionKeys: Record<string, TranslationKey> = {
  comment: "commented",
  publish: "published",
  unpublish: "unpublished",
  delete: "deleted",
  archive: "archived",
  create: "created",
  restore: "restored",
  lock: "locked",
  unlock: "unlocked",
  save: "edited",
  property_update: "edited",
  property_delete: "edited",
  acl_grant: "changed access",
  acl_revoke: "changed access",
};

export function getAuditEventAction(event: string, lang: string): string {
  const key = auditEventActionKeys[event];
  return key ? t(key, lang) : getAuditEventLabel(event, lang).toLocaleLowerCase(lang);
}

export function hasPropertyChange(activity: AuditLog): boolean {
  return (
    (activity.event === "property_update" || activity.event === "property_delete") &&
    !!activity.details?.propertyKey
  );
}

export function formatPropertyKey(key: string | undefined, lang: string): string {
  if (!key) return t("Property", lang);
  return key
    .replace(/_/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/^\w/, (c) => c.toUpperCase());
}

export function isPermissionEvent(event: string): boolean {
  return event === "acl_grant" || event === "acl_revoke";
}

export function getPermissionTargetName(activity: AuditLog, lang: string): string {
  const details = activity.details;
  return (
    details?.targetName ||
    details?.targetGroupId ||
    details?.targetUserId ||
    t("Unknown user", lang)
  );
}

export function getPermissionChangeLabel(
  activity: AuditLog,
  lang: string,
): string | null {
  if (!isPermissionEvent(activity.event)) return null;

  const details = activity.details ?? {};
  const name = getPermissionTargetName(activity, lang);

  if (activity.event === "acl_revoke") {
    return `${t("Access removed", lang)}: ${name}`;
  }

  if (details.resourceType === "feature") {
    const feature = formatPropertyKey(details.resourceId, lang);
    const granted = details.permission !== "denied";
    return `${granted ? t("Access granted", lang) : t("Access denied", lang)}: ${name} (${feature})`;
  }

  const verb =
    details.resourceType === "space" ? t("Invited", lang) : t("Access granted", lang);

  if (details.previousValue) {
    return `${t("Role changed", lang)}: ${name} (${details.previousValue} → ${details.permission})`;
  }

  return details.permission
    ? `${verb}: ${name} (${details.permission})`
    : `${verb}: ${name}`;
}

export function getEntryChangeLabel(entry: AuditLog, lang: string): string | null {
  if (isPermissionEvent(entry.event)) return getPermissionChangeLabel(entry, lang);
  if (hasPropertyChange(entry))
    return formatPropertyKey(entry.details?.propertyKey, lang);

  const labels: Record<string, string> = {
    save: t("Content", lang),
    publish: t("Page published", lang),
    unpublish: t("Page unpublished", lang),
    create: t("Page created", lang),
    delete: t("Page deleted", lang),
    archive: t("Page archived", lang),
    restore: t("Page restored", lang),
    lock: t("Page locked", lang),
    unlock: t("Page unlocked", lang),
  };

  return labels[entry.event] ?? null;
}

export function getActivityDate(dateString: string | Date, lang: string): string {
  return normalizeTimestamp(dateString as string).toLocaleDateString(lang, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

export function getActivityBucketLabel(dateString: string | Date, lang: string): string {
  try {
    const date = normalizeTimestamp(dateString as string);
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const diffDays = Math.floor(
      (startOfToday.getTime() - startOfDate.getTime()) / 86400000,
    );

    if (diffDays === 0) return formatRelativeTime(date, lang, { maxDays: 30 });
    if (diffDays === 1) return t("Yesterday", lang);
    if (diffDays < 7) return date.toLocaleDateString(lang, { weekday: "long" });
    return date.toLocaleDateString(lang, {
      month: "short",
      day: "numeric",
      year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
    });
  } catch {
    return String(dateString);
  }
}

export interface ActivityActor {
  userId: string | null;
  name: string | null;
  app: string | null;
  via: string | null;
}

export function activityActor(entry: AuditLog): ActivityActor {
  const attribution = entry.attribution;
  const onBehalfOf = attribution?.onBehalfOf;
  if (onBehalfOf) {
    return {
      userId: onBehalfOf.userId ?? null,
      name: onBehalfOf.name,
      app: attribution.app,
      via: appLabel(attribution.app),
    };
  }
  if (entry.credential) {
    return {
      userId: entry.credential.createdBy,
      name: null,
      app: null,
      via: entry.credential.name,
    };
  }
  const app = attribution?.app ?? null;
  return { userId: entry.userId ?? null, name: null, app, via: app && appLabel(app) };
}

export function activityActorName(
  actor: ActivityActor,
  userName: (userId: string | null) => string,
): string {
  return actor.userId || !actor.name ? userName(actor.userId) : actor.name;
}

export interface ActivityGroup {
  id: string;
  actor: ActivityActor;
  time: string | Date;
  items: AuditLog[];
  date: string;
  bucketLabel: string;
  showBucket: boolean;
}

export function groupActivityEntries(
  entries: readonly AuditLog[],
  isSameBatch: (entry: AuditLog, group: ActivityGroup) => boolean,
  lang: string,
): ActivityGroup[] {
  const groups: ActivityGroup[] = [];
  let groupIndex = 0;

  for (const entry of entries) {
    const date = getActivityDate(entry.createdAt as string, lang);
    const actor = activityActor(entry);
    const previous = groups[groups.length - 1];

    if (
      previous &&
      previous.actor.userId === actor.userId &&
      previous.actor.name === actor.name &&
      previous.actor.app === actor.app &&
      previous.actor.via === actor.via &&
      previous.date === date &&
      isSameBatch(entry, previous)
    ) {
      previous.items.push(entry);
      continue;
    }

    const bucketLabel = getActivityBucketLabel(entry.createdAt as string, lang);
    groups.push({
      id: `group-${groupIndex++}`,
      actor,
      time: entry.createdAt,
      items: [entry],
      date,
      bucketLabel,
      showBucket: bucketLabel !== previous?.bucketLabel,
    });
  }

  return groups;
}
