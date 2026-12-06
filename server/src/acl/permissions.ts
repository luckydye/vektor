export const ResourceType = {
  SPACE: "space",
  DOCUMENT: "document",
  DOCUMENT_TREE: "document_tree",
  CATEGORY: "category",
  EXTENSION: "extension",
  FEATURE: "feature",
} as const;

export type ResourceType = (typeof ResourceType)[keyof typeof ResourceType];

declare const permissionBrand: unique symbol;
declare const featureBrand: unique symbol;

type PermissionName = "viewer" | "editor" | "owner";
type FeatureName = "comment" | "view_history" | "view_audit" | "manage_extensions";

export const Permission = {
  VIEWER: "viewer" as "viewer" & { readonly [permissionBrand]: true },
  EDITOR: "editor" as "editor" & { readonly [permissionBrand]: true },
  OWNER: "owner" as "owner" & { readonly [permissionBrand]: true },
} as const;

export type Permission = (typeof Permission)[keyof typeof Permission];

export const Feature = {
  COMMENT: "comment" as "comment" & { readonly [featureBrand]: true },
  VIEW_HISTORY: "view_history" as "view_history" & { readonly [featureBrand]: true },
  VIEW_AUDIT: "view_audit" as "view_audit" & { readonly [featureBrand]: true },
  MANAGE_EXTENSIONS: "manage_extensions" as "manage_extensions" & {
    readonly [featureBrand]: true;
  },
} as const;

export type Feature = (typeof Feature)[keyof typeof Feature];

export type FeatureOverrides = Partial<Record<FeatureName, boolean>>;

export const PUBLIC_GROUP = "public";

export const AclKind = {
  TOKEN: "token",
  LINK: "link",
  BOT: "bot",
} as const;

export type AclKind = (typeof AclKind)[keyof typeof AclKind];

export function botPrincipal(channelId: string): string {
  return `bot:${channelId}`;
}

export function channelOfBotPrincipal(principal: string): string | null {
  return principal.startsWith("bot:") ? principal.slice("bot:".length) : null;
}

export function eventAuthor(source: string): string {
  return `event:${source}`;
}

export function sourceOfEventAuthor(author: string): string | null {
  return author.startsWith("event:") ? author.slice("event:".length) : null;
}

export const EVENT_SOURCE_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;

export const GROUP_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

export function needsDocumentFilter(viewer: AclViewer | null): viewer is AclViewer {
  return (
    viewer !== null &&
    (viewer.documentScope != null || viewer.userId.startsWith("token_"))
  );
}

export interface AclViewer {
  userId: string;
  userGroups?: string[];
  documentScope?: string[] | null;
}

const PERMISSION_HIERARCHY: Record<PermissionName, number> = {
  viewer: 1,
  editor: 3,
  owner: 5,
};

const DEFAULT_FEATURES: Record<PermissionName, Feature[]> = {
  owner: [
    Feature.COMMENT,
    Feature.VIEW_HISTORY,
    Feature.VIEW_AUDIT,
    Feature.MANAGE_EXTENSIONS,
  ],
  editor: [Feature.COMMENT, Feature.VIEW_HISTORY, Feature.VIEW_AUDIT],
  viewer: [],
};

function rankOf(name: PermissionName): number {
  return PERMISSION_HIERARCHY[name];
}

export function isPermission(value: unknown): value is Permission {
  return typeof value === "string" && Object.hasOwn(PERMISSION_HIERARCHY, value);
}

export function isFeature(value: unknown): value is Feature {
  return (
    typeof value === "string" && (Object.values(Feature) as string[]).includes(value)
  );
}

export function isResourceType(value: unknown): value is ResourceType {
  return (
    typeof value === "string" && (Object.values(ResourceType) as string[]).includes(value)
  );
}

export function allPermissions(): Permission[] {
  return (Object.keys(PERMISSION_HIERARCHY) as PermissionName[])
    .sort((a, b) => rankOf(a) - rankOf(b))
    .map((name) => name as unknown as Permission);
}

export function allFeatures(): Feature[] {
  return Object.values(Feature);
}

export function permissionLevel(permission: string | undefined): number {
  return isPermission(permission) ? rankOf(permission as unknown as PermissionName) : 0;
}

export function strongestGrant<T>(
  items: Iterable<T>,
  permissionOf: (item: T) => string | undefined,
): T | undefined {
  let best: T | undefined;
  for (const item of items) {
    if (
      best === undefined ||
      permissionLevel(permissionOf(item)) > permissionLevel(permissionOf(best))
    ) {
      best = item;
    }
  }
  return best;
}

export function weakerPermission<T extends string | undefined>(a: T, b: T): T {
  return permissionLevel(a) <= permissionLevel(b) ? a : b;
}

export function highestPermission(
  permissions: Iterable<string | undefined>,
): Permission | undefined {
  const roles = [...permissions].filter(isPermission);
  return strongestGrant(roles, (role) => role);
}

export function permissionsAtLeast(minPermission: string): string[] {
  const min = permissionLevel(minPermission);
  return Object.entries(PERMISSION_HIERARCHY)
    .filter(([, level]) => level >= min)
    .map(([permission]) => permission);
}

export function meetsPermissionLevel(
  userPermission: string | undefined,
  requiredPermission: Permission,
): boolean {
  if (!isPermission(requiredPermission)) {
    return false;
  }

  return permissionLevel(userPermission) >= permissionLevel(requiredPermission);
}

export function resolveFeature(
  role: string | undefined,
  feature: Feature,
  overrides?: FeatureOverrides,
): boolean {
  if (!role) return false;
  const override = overrides?.[feature as unknown as FeatureName];
  if (override !== undefined) return override;
  if (!isPermission(role)) return false;
  return DEFAULT_FEATURES[role as unknown as PermissionName].includes(feature);
}

export function isOwner(role: string | undefined): boolean {
  return role === Permission.OWNER;
}

export function canView(role: string | undefined): boolean {
  return meetsPermissionLevel(role, Permission.VIEWER);
}

export function canEdit(role: string | undefined): boolean {
  return meetsPermissionLevel(role, Permission.EDITOR);
}

export function canAccessSettings(role: string | undefined): boolean {
  return isOwner(role);
}

export function canComment(
  role: string | undefined,
  overrides?: FeatureOverrides,
): boolean {
  return resolveFeature(role, Feature.COMMENT, overrides);
}

export function canViewHistory(
  role: string | undefined,
  overrides?: FeatureOverrides,
): boolean {
  return resolveFeature(role, Feature.VIEW_HISTORY, overrides);
}

export function canViewAudit(
  role: string | undefined,
  overrides?: FeatureOverrides,
): boolean {
  return resolveFeature(role, Feature.VIEW_AUDIT, overrides);
}

export function canManageExtensions(
  role: string | undefined,
  overrides?: FeatureOverrides,
): boolean {
  return resolveFeature(role, Feature.MANAGE_EXTENSIONS, overrides);
}
