/** What an app may ask the space for, with the wording a reviewer sees. */
export const APP_PERMISSIONS = {
  "api": "Use the full Vektor API as yourself, with your own permissions, including uploads",
  "documents:read": "Read documents and databases you can open",
  "documents:write": "Create, change and archive documents you can edit",
  "jobs:run": "Run its own background jobs",
} as const;

export type AppPermission = keyof typeof APP_PERMISSIONS;

export function isAppPermission(value: unknown): value is AppPermission {
  return typeof value === "string" && Object.hasOwn(APP_PERMISSIONS, value);
}

/** `api` covers every permission, since the app gets the client the page uses. */
export function appAllows(
  permissions: readonly AppPermission[],
  permission: AppPermission,
): boolean {
  return permissions.includes("api") || permissions.includes(permission);
}
