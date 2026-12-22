import { resolveIdentity } from "#acl/identity.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { hasPermission } from "#acl/store.ts";
import { invoke } from "#core/client.ts";
import type { AccessTokenSummary, CredentialRow, TokenResource } from "#core/types.ts";
import type { Platform } from "#platform/platform.ts";

export const MAX_ACCESS_TOKEN_EXPIRY_DAYS = 3650;

interface CreateAccessTokenOptions {
  name: string;
  resourceType: ResourceType;
  resourceId: string;
  permission: string;
  expiresAt?: Date;
  createdBy: string;
}

export interface PersonalAccessToken extends AccessTokenSummary {
  spaceId: string;
  spaceName: string;
  resources: TokenResource[];
}

export interface ValidateTokenResult {
  token: CredentialRow & { createdBy: string };
  tokenId: string;
}

export async function createAccessToken(
  platform: Platform,
  spaceId: string,
  options: CreateAccessTokenOptions,
): Promise<{ id: string; token: string }> {
  return invoke(
    spaceId,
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
  platform: Platform,
  spaceId: string,
  tokenId: string,
  resourceType?: ResourceType,
): Promise<TokenResource[]> {
  return invoke(spaceId, "access.listTokenResources", {
    tokenId,
    resourceType,
  });
}

export async function validateAccessToken(
  platform: Platform,
  spaceId: string,
  token: string,
): Promise<ValidateTokenResult | null> {
  const result = await invoke(spaceId, "access.validateToken", { token });
  if (!result) return null;
  const { createdBy } = result.token;
  if (!createdBy) throw new Error("Validated access token has no issuer");

  const creatorStillBelongsToSpace = await hasPermission(
    platform,
    spaceId,
    ResourceType.SPACE,
    spaceId,
    createdBy,
    Permission.VIEWER,
    (await resolveIdentity(platform, createdBy)).groups,
  );
  if (!creatorStillBelongsToSpace) {
    await revokeAccessToken(platform, spaceId, result.tokenId);
    return null;
  }

  await invoke(spaceId, "access.touchToken", { tokenId: result.tokenId });

  return { token: { ...result.token, createdBy }, tokenId: result.tokenId };
}

export async function revokeAccessToken(
  platform: Platform,
  spaceId: string,
  tokenId: string,
  actorUserId?: string,
): Promise<boolean> {
  return invoke(
    spaceId,
    "access.revokeToken",
    { tokenId },
    actorUserId ? { userId: actorUserId } : undefined,
  );
}

export async function listAccessTokens(
  platform: Platform,
  spaceId: string,
): Promise<AccessTokenSummary[]> {
  return invoke(spaceId, "access.tokens");
}

export async function getAccessToken(
  platform: Platform,
  spaceId: string,
  tokenId: string,
): Promise<AccessTokenSummary | null> {
  return invoke(spaceId, "access.getToken", {
    tokenId,
  });
}

export async function hasCredentialGrant(
  platform: Platform,
  spaceId: string,
  principalId: string,
): Promise<boolean> {
  return invoke(spaceId, "access.hasCredentialGrant", { principalId });
}

async function listAccessTokensCreatedBy(
  platform: Platform,
  spaceId: string,
  userId: string,
): Promise<AccessTokenSummary[]> {
  return invoke(spaceId, "access.tokensCreatedBy", {
    userId,
  });
}

export async function listPersonalAccessTokens(
  platform: Platform,
  userId: string,
  spaces: ReadonlyArray<{ id: string; name: string }>,
): Promise<PersonalAccessToken[]> {
  const tokens: PersonalAccessToken[] = [];

  for (const space of spaces) {
    for (const token of await listAccessTokensCreatedBy(platform, space.id, userId)) {
      tokens.push({
        ...token,
        spaceId: space.id,
        spaceName: space.name,
        resources: await listTokenResources(platform, space.id, token.id),
      });
    }
  }

  return tokens.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

export async function isPersonalToken(
  platform: Platform,
  spaceId: string,
  userId: string,
  tokenId: string,
): Promise<boolean> {
  return (await getAccessToken(platform, spaceId, tokenId))?.createdBy === userId;
}

export async function deleteAccessToken(
  platform: Platform,
  spaceId: string,
  tokenId: string,
  actorUserId?: string,
): Promise<boolean> {
  return invoke(
    spaceId,
    "access.deleteToken",
    { tokenId },
    actorUserId ? { userId: actorUserId } : undefined,
  );
}
