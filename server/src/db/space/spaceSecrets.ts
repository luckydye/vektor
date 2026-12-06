import { canAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";

export type SpaceSecretMetadata = {
  name: string;
  description: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  lastUsedAt: Date | null;
};

const SPACE_SECRET_NAMESPACE_SEPARATOR = ":";

export const spaceSecretNamespaces = {
  secrets: "secrets",
} as const;

/** A key owned by application code rather than the user-facing secret store. */
export function spaceSecretKey(namespace: string, name: string): string {
  return `${namespace}${SPACE_SECRET_NAMESPACE_SEPARATOR}${name}`;
}

/**
 * Namespaced secrets are application-owned and must never be addressable through
 * the generic secrets API. Double-underscore names were the old internal-secret
 * convention and remain reserved so existing rows cannot become visible again.
 */
function isUserManagedSecretName(name: string): boolean {
  return !name.includes(SPACE_SECRET_NAMESPACE_SEPARATOR) && !name.startsWith("__");
}

export function sanitizeSecretName(value: string): string {
  const name = value.trim();
  if (!name) {
    throw new Error("Secret name is required");
  }
  if (name.length > 128) {
    throw new Error("Secret name must be <= 128 characters");
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
    throw new Error("Secret name may only contain letters, numbers, '.', '_' and '-'");
  }
  if (!isUserManagedSecretName(name)) {
    throw new Error("Secret name is reserved for internal use");
  }
  return name;
}

type CoreSpaceSecretMetadata = Omit<
  SpaceSecretMetadata,
  "createdAt" | "updatedAt" | "lastUsedAt"
> & {
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
};

function toSpaceSecretMetadata(row: CoreSpaceSecretMetadata): SpaceSecretMetadata {
  return {
    ...row,
    createdAt: new Date(row.createdAt * 1000),
    updatedAt: new Date(row.updatedAt * 1000),
    lastUsedAt: row.lastUsedAt === null ? null : new Date(row.lastUsedAt * 1000),
  };
}

export async function listSpaceSecrets(s: SpaceStore): Promise<SpaceSecretMetadata[]> {
  const rows = await invoke<CoreSpaceSecretMetadata[]>(s, "secrets.list");
  return rows.map(toSpaceSecretMetadata);
}

export async function upsertSpaceSecret(
  s: SpaceStore,
  name: string,
  value: string,
  createdBy: string,
  description?: string | null,
): Promise<SpaceSecretMetadata> {
  if (!isUserManagedSecretName(name)) {
    throw new Error("Secret name is reserved for internal use");
  }

  const row = await invoke<CoreSpaceSecretMetadata>(
    s,
    "secrets.set",
    { name, value, description },
    { userId: createdBy },
  );
  return toSpaceSecretMetadata(row);
}

export async function getSpaceSecretValue(
  s: SpaceStore,
  name: string,
): Promise<string | null> {
  return invoke<string | null>(s, "secrets.value", { name });
}

export async function deleteSpaceSecret(s: SpaceStore, name: string): Promise<boolean> {
  if (!isUserManagedSecretName(name)) {
    return false;
  }

  return invoke<boolean>(s, "secrets.delete", { name });
}

export async function userCanReadSpaceSecret(
  s: SpaceStore,
  name: string,
  userId: string,
): Promise<boolean> {
  if (!isUserManagedSecretName(name)) {
    return false;
  }

  return canAccess(
    s.platform,
    s.spaceId,
    { type: ResourceType.SPACE, id: s.spaceId },
    userId,
    Permission.OWNER,
  );
}

export async function getSpaceSecretValueForUser(
  s: SpaceStore,
  name: string,
  userId: string,
): Promise<string | null> {
  const allowed = await userCanReadSpaceSecret(s, name, userId);
  if (!allowed) {
    return null;
  }

  return getSpaceSecretValue(s, name);
}

export async function hasSpaceSecret(s: SpaceStore, name: string): Promise<boolean> {
  if (!isUserManagedSecretName(name)) {
    return false;
  }

  return invoke<boolean>(s, "secrets.has", { name });
}

export async function getSpaceSecretMetadata(
  s: SpaceStore,
  name: string,
): Promise<SpaceSecretMetadata | null> {
  if (!isUserManagedSecretName(name)) {
    return null;
  }

  const row = await invoke<CoreSpaceSecretMetadata | null>(s, "secrets.get", {
    name,
  });
  return row ? toSpaceSecretMetadata(row) : null;
}
