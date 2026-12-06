import { createHmac, timingSafeEqual } from "node:crypto";
import type { ResourceType } from "#acl/permissions.ts";
import { config } from "#config";
import { invoke } from "#core/client.ts";
import { getIndexedSpace, getIndexedSpaceBySlug } from "#db/auth/spaceIndex.ts";
import { initializeDatabases } from "#db/client/db.ts";
import { openSpaceStore, type SpaceStore } from "#db/client/store.ts";
import type { AclEntry } from "#db/schema/space.ts";
import type { Platform } from "#platform/platform.ts";

interface CreateShareLinkOptions {
  name: string;
  resourceType: ResourceType;
  resourceId: string;
  expiresAt: Date;
  password?: string;
  createdBy: string;
}

interface ShareLinkSummary {
  id: string;
  name: string | null;
  resourceType: string;
  resourceId: string;
  hasPassword: boolean;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  createdBy: string | null;
  revokedAt: Date | null;
}

type ValidatedShareLink = AclEntry & { userId: string };

/** A core `acl` row: Unix seconds, and the credential verifier included. */
type CoreAclRow = {
  resourceType: string;
  resourceId: string;
  userId: string | null;
  groupId: string | null;
  permission: string;
  createdAt: number;
  updatedAt: number;
  name: string | null;
  secret: string | null;
  kind: string | null;
  expiresAt: number | null;
  lastUsedAt: number | null;
  createdBy: string | null;
  revokedAt: number | null;
};

type CoreShareLinkSummary = {
  id: string;
  name: string | null;
  resourceType: string;
  resourceId: string;
  hasPassword: boolean;
  expiresAt: number | null;
  lastUsedAt: number | null;
  createdAt: number;
  createdBy: string | null;
  revokedAt: number | null;
};

const fromSeconds = (value: number): Date => new Date(value * 1000);
const fromOptionalSeconds = (value: number | null): Date | null =>
  value === null ? null : fromSeconds(value);

function toAclEntry(row: CoreAclRow): AclEntry {
  return {
    ...row,
    createdAt: fromSeconds(row.createdAt),
    updatedAt: fromSeconds(row.updatedAt),
    expiresAt: fromOptionalSeconds(row.expiresAt),
    lastUsedAt: fromOptionalSeconds(row.lastUsedAt),
    revokedAt: fromOptionalSeconds(row.revokedAt),
  };
}

function toSummary(row: CoreShareLinkSummary): ShareLinkSummary {
  return {
    ...row,
    expiresAt: fromOptionalSeconds(row.expiresAt),
    lastUsedAt: fromOptionalSeconds(row.lastUsedAt),
    createdAt: fromSeconds(row.createdAt),
    revokedAt: fromOptionalSeconds(row.revokedAt),
  };
}

export async function createShareLink(
  s: SpaceStore,
  options: CreateShareLinkOptions,
): Promise<{ id: string; path: string }> {
  const space = await getIndexedSpace(s.platform, s.spaceId);
  if (!space) throw new Error(`Active space not found: ${s.spaceId}`);

  return invoke<{ id: string; path: string }>(
    s,
    "access.createShareLink",
    {
      name: options.name,
      resourceType: options.resourceType,
      resourceId: options.resourceId,
      expiresAt: options.expiresAt,
      password: options.password,
      spaceSlug: space.slug,
    },
    { userId: options.createdBy },
  );
}

export async function validateShareLink(
  s: SpaceStore,
  linkId: string,
): Promise<ValidatedShareLink | null> {
  const row = await invoke<CoreAclRow | null>(s, "access.validateShareLink", {
    linkId,
  });

  if (!row) return null;
  if (!row.userId) throw new Error(`Validated share link ${linkId} has no id`);

  return { ...toAclEntry(row), userId: row.userId };
}

/** Resolve only the space named by the URL; invented ids must not scan all spaces. */
export async function findShareLink(
  platform: Platform,
  spaceSlug: string,
  linkId: string,
): Promise<{ link: ValidatedShareLink; spaceId: string } | null> {
  await initializeDatabases(platform);

  const space = await getIndexedSpaceBySlug(platform, spaceSlug);
  if (!space) return null;

  const result = await validateShareLink(
    await openSpaceStore(platform, space.spaceId),
    linkId,
  );
  return result ? { link: result, spaceId: space.spaceId } : null;
}

/**
 * HMAC proof bound to the stored verifier, so password changes invalidate it.
 * Returning null without AUTH_SECRET fails protected attachment access closed.
 */
export function shareLinkProof(link: AclEntry): string | null {
  if (!link.secret || !link.userId) return null;

  const key = config().AUTH_SECRET?.trim();
  if (!key) return null;

  return createHmac("sha256", key)
    .update(`share-link:${link.userId}:${link.secret}`)
    .digest("hex");
}

/** Constant-time proof check; an unprotected link needs no proof. */
export function verifyShareLinkProof(link: AclEntry, proof: string | null): boolean {
  if (!link.secret) return true;

  const expected = shareLinkProof(link);
  if (!expected || !proof || proof.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(proof), Buffer.from(expected));
}

export async function markShareLinkUsed(s: SpaceStore, linkId: string): Promise<void> {
  await invoke(s, "access.markShareLinkUsed", { linkId });
}

export async function listShareLinks(
  s: SpaceStore,
  resource?: { resourceId: string; resourceTypes: ResourceType[] },
): Promise<ShareLinkSummary[]> {
  const rows = await invoke<CoreShareLinkSummary[]>(s, "access.shareLinks", {
    resourceId: resource?.resourceId,
    resourceTypes: resource?.resourceTypes,
  });
  return rows.map(toSummary);
}

export async function getShareLink(
  s: SpaceStore,
  linkId: string,
): Promise<ShareLinkSummary | null> {
  const row = await invoke<CoreShareLinkSummary | null>(s, "access.getShareLink", {
    linkId,
  });
  return row ? toSummary(row) : null;
}

export async function revokeShareLink(
  s: SpaceStore,
  link: ShareLinkSummary,
  actorUserId: string,
): Promise<void> {
  await invoke(s, "access.revokeShareLink", { linkId: link.id }, { userId: actorUserId });
}
