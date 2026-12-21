import { resolveIdentity } from "#acl/identity.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { hasPermission } from "#acl/store.ts";
import { invoke } from "#core/client.ts";
import type { AccessTokenSummary, CredentialRow, TokenResource } from "#core/types.ts";
import type { SpaceStore } from "#db/client/store.ts";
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
  s: SpaceStore,
  options: CreateAccessTokenOptions,
): Promise<{ id: string; token: string }> {
  return invoke(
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
  return invoke(s, "access.listTokenResources", {
    tokenId,
    resourceType,
  });
}

export async function validateAccessToken(
  s: SpaceStore,
  token: string,
): Promise<ValidateTokenResult | null> {
  const result = await invoke(s, "access.validateToken", { token });
  if (!result) return null;
  const { createdBy } = result.token;
  if (!createdBy) throw new Error("Validated access token has no issuer");

  const creatorStillBelongsToSpace = await hasPermission(
    s.platform,
    s.spaceId,
    ResourceType.SPACE,
    s.spaceId,
    createdBy,
    Permission.VIEWER,
    (await resolveIdentity(s.platform, createdBy)).groups,
  );
  if (!creatorStillBelongsToSpace) {
    await revokeAccessToken(s, result.tokenId);
    return null;
  }

  await invoke(s, "access.touchToken", { tokenId: result.tokenId });

  return { token: { ...result.token, createdBy }, tokenId: result.tokenId };
}

export async function revokeAccessToken(
  s: SpaceStore,
  tokenId: string,
  actorUserId?: string,
): Promise<boolean> {
  return invoke(
    s,
    "access.revokeToken",
    { tokenId },
    actorUserId ? { userId: actorUserId } : undefined,
  );
}

export async function listAccessTokens(s: SpaceStore): Promise<AccessTokenSummary[]> {
  return invoke(s, "access.tokens");
}

export async function getAccessToken(
  s: SpaceStore,
  tokenId: string,
): Promise<AccessTokenSummary | null> {
  return invoke(s, "access.getToken", {
    tokenId,
  });
}

export async function hasCredentialGrant(
  s: SpaceStore,
  principalId: string,
): Promise<boolean> {
  return invoke(s, "access.hasCredentialGrant", { principalId });
}

async function listAccessTokensCreatedBy(
  s: SpaceStore,
  userId: string,
): Promise<AccessTokenSummary[]> {
  return invoke(s, "access.tokensCreatedBy", {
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
  return invoke(
    s,
    "access.deleteToken",
    { tokenId },
    actorUserId ? { userId: actorUserId } : undefined,
  );
}
