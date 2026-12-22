/** What an app may ask the space for, with the wording a reviewer sees. */
export const APP_PERMISSIONS = {
  "documents:read": "Read documents and databases you can open",
  "documents:write": "Create, change and archive documents you can edit",
  "jobs:run": "Run its own background jobs",
} as const;

export type AppPermission = keyof typeof APP_PERMISSIONS;

export function isAppPermission(value: unknown): value is AppPermission {
  return typeof value === "string" && Object.hasOwn(APP_PERMISSIONS, value);
}
