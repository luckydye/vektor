import { resolveIdentity } from "#acl/identity.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { hasPermission } from "#acl/store.ts";
import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { Platform } from "#platform/platform.ts";
import type { AccessToken } from "./rows.ts";
import { listUserSpaces } from "./spaces.ts";

export const MAX_ACCESS_TOKEN_EXPIRY_DAYS = 3650;

interface CreateAccessTokenOptions {
  name: string;
  resourceType: ResourceType;
  resourceId: string;
  permission: string;
  expiresAt?: Date;
  createdBy: string;
}

interface TokenResource {
  resourceType: string;
  resourceId: string;
  userId: string | null;
  permission: string;
  createdAt: Date;
  updatedAt: Date;
}

interface AccessTokenSummary {
  id: string;
  name: string | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  createdBy: string | null;
  revokedAt: Date | null;
}

export interface PersonalAccessToken extends AccessTokenSummary {
  spaceId: string;
  spaceName: string;
  resources: TokenResource[];
}

export interface ValidateTokenResult {
  token: AccessToken;
  tokenId: string;
}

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

type CoreAccessTokenSummary = {
  id: string;
  name: string | null;
  expiresAt: number | null;
  lastUsedAt: number | null;
  createdAt: number;
  createdBy: string | null;
  revokedAt: number | null;
};

type CoreTokenResource = {
  resourceType: string;
  resourceId: string;
  userId: string | null;
  permission: string;
  createdAt: number;
  updatedAt: number;
};

const fromSeconds = (value: number): Date => new Date(value * 1000);
const fromOptionalSeconds = (value: number | null): Date | null =>
  value === null ? null : fromSeconds(value);

function toSummary(row: CoreAccessTokenSummary): AccessTokenSummary {
  return {
    ...row,
    expiresAt: fromOptionalSeconds(row.expiresAt),
    lastUsedAt: fromOptionalSeconds(row.lastUsedAt),
    createdAt: fromSeconds(row.createdAt),
    revokedAt: fromOptionalSeconds(row.revokedAt),
  };
}

function toTokenResource(row: CoreTokenResource): TokenResource {
  return {
    ...row,
    createdAt: fromSeconds(row.createdAt),
    updatedAt: fromSeconds(row.updatedAt),
  };
}

function toAccessToken(row: CoreAclRow): AccessToken {
  if (row.secret === null || row.createdBy === null) {
    throw new Error("Validated access token is missing its credential");
  }
  return {
    ...row,
    secret: row.secret,
    createdBy: row.createdBy,
    createdAt: fromSeconds(row.createdAt),
    updatedAt: fromSeconds(row.updatedAt),
    expiresAt: fromOptionalSeconds(row.expiresAt),
    lastUsedAt: fromOptionalSeconds(row.lastUsedAt),
    revokedAt: fromOptionalSeconds(row.revokedAt),
  };
}

export async function createAccessToken(
  s: SpaceStore,
  options: CreateAccessTokenOptions,
): Promise<{ id: string; token: string }> {
  return invoke<{ id: string; token: string }>(
    s,
    "access.createToken",
    {
      name: options.name,
      resourceType: options.resourceType,
      resourceId: options.resourceId,
      permission: options.permission,
      expiresAt: options.expiresAt,
    },
    { userId: options.createdBy },
  );
}

export async function listTokenResources(
  s: SpaceStore,
  tokenId: string,
  resourceType?: ResourceType,
): Promise<TokenResource[]> {
  const rows = await invoke<CoreTokenResource[]>(s, "access.listTokenResources", {
    tokenId,
    resourceType,
  });
  return rows.map(toTokenResource);
}

export interface ValidatedTokenIdentity {
  tokenId: string;
  createdBy: string;
}

async function creatorStillBelongsToSpace(
  s: SpaceStore,
  createdBy: string,
): Promise<boolean> {
  return await hasPermission(
    s.platform,
    s.spaceId,
    ResourceType.SPACE,
    s.spaceId,
    createdBy,
    Permission.VIEWER,
    (await resolveIdentity(s.platform, createdBy)).groups,
  );
}

export async function validateAccessTokenById(
  s: SpaceStore,
  tokenId: string,
): Promise<ValidatedTokenIdentity | null> {
  const summary = await getAccessToken(s, tokenId);
  if (!summary?.createdBy || summary.revokedAt !== null) return null;
  if (summary.expiresAt !== null && summary.expiresAt.getTime() < Date.now()) {
    return null;
  }

  if (!(await creatorStillBelongsToSpace(s, summary.createdBy))) {
    await revokeAccessToken(s, tokenId);
    return null;
  }

  await invoke(s, "access.touchToken", { tokenId });
  return { tokenId, createdBy: summary.createdBy };
}

export async function validateAccessToken(
  s: SpaceStore,
  token: string,
): Promise<ValidateTokenResult | null> {
  const result = await invoke<{ token: CoreAclRow; tokenId: string } | null>(
    s,
    "access.validateToken",
    { token },
  );
  if (!result) return null;
  if (!result.token.createdBy) {
    throw new Error("Validated access token has no issuer");
  }

  if (!(await creatorStillBelongsToSpace(s, result.token.createdBy))) {
    await revokeAccessToken(s, result.tokenId);
    return null;
  }

  await invoke(s, "access.touchToken", { tokenId: result.tokenId });

  return { token: toAccessToken(result.token), tokenId: result.tokenId };
}

export async function revokeAccessToken(
  s: SpaceStore,
  tokenId: string,
  actorUserId?: string,
): Promise<boolean> {
  return invoke<boolean>(
    s,
    "access.revokeToken",
    { tokenId },
    actorUserId ? { userId: actorUserId } : undefined,
  );
}

export async function listAccessTokens(s: SpaceStore): Promise<AccessTokenSummary[]> {
  const rows = await invoke<CoreAccessTokenSummary[]>(s, "access.tokens");
  return rows.map(toSummary);
}

export async function getAccessToken(
  s: SpaceStore,
  tokenId: string,
): Promise<AccessTokenSummary | null> {
  const row = await invoke<CoreAccessTokenSummary | null>(s, "access.getToken", {
    tokenId,
  });
  return row ? toSummary(row) : null;
}

export async function hasCredentialGrant(
  s: SpaceStore,
  principalId: string,
): Promise<boolean> {
  return invoke<boolean>(s, "access.hasCredentialGrant", { principalId });
}

async function listAccessTokensCreatedBy(
  s: SpaceStore,
  userId: string,
): Promise<AccessTokenSummary[]> {
  const rows = await invoke<CoreAccessTokenSummary[]>(s, "access.tokensCreatedBy", {
    userId,
  });
  return rows.map(toSummary);
}

export async function listPersonalAccessTokens(
  platform: Platform,
  userId: string,
): Promise<PersonalAccessToken[]> {
  const tokens: PersonalAccessToken[] = [];

  for (const space of await listUserSpaces(platform, userId)) {
    const store = { platform, spaceId: space.id };
    for (const token of await listAccessTokensCreatedBy(store, userId)) {
      tokens.push({
        ...token,
        spaceId: space.id,
        spaceName: space.name,
        resources: await listTokenResources(store, token.id),
      });
    }
  }

  return tokens.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

export async function isPersonalToken(
  s: SpaceStore,
  userId: string,
  tokenId: string,
): Promise<boolean> {
  return (await getAccessToken(s, tokenId))?.createdBy === userId;
}

export async function deleteAccessToken(
  s: SpaceStore,
  tokenId: string,
  actorUserId?: string,
): Promise<boolean> {
  return invoke<boolean>(
    s,
    "access.deleteToken",
    { tokenId },
    actorUserId ? { userId: actorUserId } : undefined,
  );
}
