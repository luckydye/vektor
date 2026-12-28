import { createHmac, timingSafeEqual } from "node:crypto";
import type { Database } from "@vektorapp/identity";
import { Permission, type ResourceType } from "#acl/permissions.ts";
import { config } from "#config";
import { invoke } from "#core/client.ts";
import type { CredentialRow, ShareLinkSummary } from "#core/types.ts";
import { getIndexedSpace, getIndexedSpaceBySlug } from "#db/spaceIndex.ts";
import { spaceUrl } from "#utils/spaceAddress.ts";

interface CreateShareLinkOptions {
  name: string;
  resourceType: ResourceType;
  resourceId: string;
  expiresAt: Date;
  password?: string;
  createdBy: string;
}

type ValidatedShareLink = CredentialRow & { userId: string };

export async function createShareLink(
  authDb: Database,
  spaceId: string,
  options: CreateShareLinkOptions,
): Promise<{ id: string; path: string }> {
  const space = await getIndexedSpace(authDb, spaceId);
  if (!space) throw new Error(`Active space not found: ${spaceId}`);

  const id = await invoke(
    spaceId,
    "access.createShareLink",
    {
      name: options.name,
      resourceType: options.resourceType,
      resourceId: options.resourceId,
      permission: Permission.VIEWER,
      expiresAt: options.expiresAt,
      password: options.password,
    },
    { userId: options.createdBy },
  );
  return { id, path: spaceUrl(space.slug, `/s/${id}`) };
}

export async function validateShareLink(
  spaceId: string,
  linkId: string,
): Promise<ValidatedShareLink | null> {
  const row = await invoke(spaceId, "access.validateShareLink", {
    linkId,
  });

  if (!row) return null;
  if (!row.userId) throw new Error(`Validated share link ${linkId} has no id`);

  return { ...row, userId: row.userId };
}

export async function findShareLink(
  authDb: Database,
  spaceSlug: string,
  linkId: string,
): Promise<{ link: ValidatedShareLink; spaceId: string } | null> {
  const space = await getIndexedSpaceBySlug(authDb, spaceSlug);
  if (!space) return null;

  const result = await validateShareLink(space.spaceId, linkId);
  return result ? { link: result, spaceId: space.spaceId } : null;
}

export function shareLinkProof(link: CredentialRow): string | null {
  if (!link.secret || !link.userId) return null;

  const key = config().AUTH_SECRET?.trim();
  if (!key) return null;

  return createHmac("sha256", key)
    .update(`share-link:${link.userId}:${link.secret}`)
    .digest("hex");
}

export function verifyShareLinkProof(link: CredentialRow, proof: string | null): boolean {
  if (!link.secret) return true;

  const expected = shareLinkProof(link);
  if (!expected || !proof || proof.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(proof), Buffer.from(expected));
}

export async function listShareLinks(
  spaceId: string,
  resource?: { resourceId: string; resourceTypes: ResourceType[] },
): Promise<ShareLinkSummary[]> {
  return invoke(spaceId, "access.shareLinks", {
    resourceId: resource?.resourceId,
    resourceTypes: resource?.resourceTypes,
  });
}
