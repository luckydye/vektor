/** Capabilities a sandboxed app may ask the space for via the app bridge. */
export const APP_PERMISSIONS = {
  api: "Use the full Vektor API as yourself, with your own permissions, including uploads",
  "documents:read": "Read documents and databases you can open",
  "documents:write": "Create, change and archive documents you can edit",
  "jobs:run": "Run its own background jobs",
} as const;

export type AppPermission = keyof typeof APP_PERMISSIONS;

/** Capabilities an extension may ask the space for, with the wording a reviewer sees. */
export const EXTENSION_PERMISSIONS = {
  ...APP_PERMISSIONS,
  "mcp:local": "Run local stdio MCP commands on this machine",
} as const;

export type ExtensionPermission = keyof typeof EXTENSION_PERMISSIONS;

export function isExtensionPermission(value: unknown): value is ExtensionPermission {
  return typeof value === "string" && Object.hasOwn(EXTENSION_PERMISSIONS, value);
}

/** `api` covers every app bridge permission, since the app gets the client the page uses. */
export function appAllows(
  permissions: readonly ExtensionPermission[],
  permission: AppPermission,
): boolean {
  return permissions.includes("api") || permissions.includes(permission);
}
