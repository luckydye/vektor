/**
 * Access tokens. A token is an `acl` row that carries a credential: same table,
 * same resolution, plus the columns needed to authenticate it. So a token is
 * scoped to exactly one resource — two scopes means two tokens — and deleting it
 * takes its grant with it rather than leaving one behind.
 *
 * What the row grants is a ceiling, not authority: resolution caps it at what
 * `createdBy` can still do (see `capRowsToIssuer`).
 */

import { resolveIdentity } from "#acl/identity.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { hasPermission } from "#acl/store.ts";
import { invoke } from "#core/client.ts";
import { openSpaceStore, type SpaceStore } from "#db/client/store.ts";
import type { AccessToken } from "#db/schema/space.ts";
import type { Platform } from "#platform/platform.ts";
import { listUserSpaces } from "./spaces.ts";

/** Ten years: long enough for any standing credential, short enough to expire. */
export const MAX_ACCESS_TOKEN_EXPIRY_DAYS = 3650;

export interface CreateAccessTokenOptions {
  name: string;
  resourceType: ResourceType;
  resourceId: string;
  permission: string;
  expiresAt?: Date;
  createdBy: string;
}

/** What a token is scoped to, as the API reports it. */
export interface TokenResource {
  resourceType: string;
  resourceId: string;
  userId: string | null;
  permission: string;
  createdAt: Date;
  updatedAt: Date;
}

/** Token metadata as the API reports it, without the secret. */
export interface AccessTokenSummary {
  id: string;
  name: string | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  createdBy: string | null;
  revokedAt: Date | null;
}

/** A token as its issuer sees it: which space it opens, and what it grants there. */
export interface PersonalAccessToken extends AccessTokenSummary {
  spaceId: string;
  spaceName: string;
  resources: TokenResource[];
}

export interface ValidateTokenResult {
  token: AccessToken;
  tokenId: string;
}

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

/**
 * Mint a token scoped to one resource. The secret is returned once and only its
 * hash is stored.
 *
 * @example
 * ```ts
 * const { token, id } = await createAccessToken(store, {
 *   name: "CI/CD Pipeline",
 *   resourceType: ResourceType.DOCUMENT,
 *   resourceId: "doc456",
 *   permission: "editor",
 *   createdBy: "user789",
 * });
 * ```
 */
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

/**
 * Re-scope a token, or change what it grants.
 *
 * @example
 * ```ts
 * await grantTokenAccess(store, "token_abc123", ResourceType.DOCUMENT, "doc456", "editor");
 * ```
 */
export async function grantTokenAccess(
  s: SpaceStore,
  tokenId: string,
  resourceType: ResourceType,
  resourceId: string,
  permission: string,
  actorUserId?: string,
): Promise<boolean> {
  return invoke<boolean>(
    s,
    "access.grantTokenAccess",
    { tokenId, resourceType, resourceId, permission },
    actorUserId ? { userId: actorUserId } : undefined,
  );
}

/**
 * The resource a token is scoped to, at the level it was granted. That level is
 * a ceiling, so this can read higher than the token's effective authority.
 */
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

/**
 * Validate an access token and return its details
 * Returns null if token is invalid, revoked, or expired
 *
 * @example
 * ```ts
 * const result = await validateAccessToken(store, "at_abc123...");
 * ```
 */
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

  // Access tokens are delegations made by a space member, not independent
  // service accounts. If the creator no longer belongs to the space, revoke
  // the credential permanently so re-adding the user cannot revive a secret
  // that remained on an offboarded user's machine.
  const creatorStillBelongsToSpace = await hasPermission(
    s.platform,
    s.spaceId,
    ResourceType.SPACE,
    s.spaceId,
    result.token.createdBy,
    Permission.VIEWER,
    (await resolveIdentity(s.platform, result.token.createdBy)).groups,
  );
  if (!creatorStillBelongsToSpace) {
    await revokeAccessToken(s, result.tokenId);
    return null;
  }

  await invoke(s, "access.touchToken", { tokenId: result.tokenId });

  return { token: toAccessToken(result.token), tokenId: result.tokenId };
}

/**
 * Revoke an access token (soft delete)
 * The row and its grant stay; the secret stops authenticating.
 *
 * @example
 * ```ts
 * await revokeAccessToken(store, "token_abc123");
 * ```
 */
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

/**
 * List all access tokens for a space
 * Returns tokens without the actual token value (only metadata)
 */
export async function listAccessTokens(s: SpaceStore): Promise<AccessTokenSummary[]> {
  const rows = await invoke<CoreAccessTokenSummary[]>(s, "access.tokens");
  return rows.map(toSummary);
}

/**
 * Get a single access token by ID
 * Returns token metadata without the actual token value
 */
export async function getAccessToken(
  s: SpaceStore,
  tokenId: string,
): Promise<AccessTokenSummary | null> {
  const row = await invoke<CoreAccessTokenSummary | null>(s, "access.getToken", {
    tokenId,
  });
  return row ? toSummary(row) : null;
}

/**
 * Whether a credential holds a grant under this id. Any kind of credential, and
 * revoked ones included: the question is what the principal is, not what it may
 * currently do — asked to tell a caller apart, never to decide access.
 */
export async function hasCredentialGrant(
  s: SpaceStore,
  principalId: string,
): Promise<boolean> {
  return invoke<boolean>(s, "access.hasCredentialGrant", { principalId });
}

/**
 * The tokens this user minted in this space. Tokens issued by anyone else stay
 * out: this is the issuer's own listing, not the space's.
 */
export async function listAccessTokensCreatedBy(
  s: SpaceStore,
  userId: string,
): Promise<AccessTokenSummary[]> {
  const rows = await invoke<CoreAccessTokenSummary[]>(s, "access.tokensCreatedBy", {
    userId,
  });
  return rows.map(toSummary);
}

/**
 * Every token this user issued, across the spaces they still belong to. A token
 * in a space they have left is left out — it no longer authenticates anyway,
 * since resolution caps it at what its issuer can still do.
 */
export async function listPersonalAccessTokens(
  platform: Platform,
  userId: string,
): Promise<PersonalAccessToken[]> {
  const tokens: PersonalAccessToken[] = [];

  for (const space of await listUserSpaces(platform, userId)) {
    const store = await openSpaceStore(platform, space.id);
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

/**
 * Whether this space holds a token this user issued. False for someone else's
 * token too: the caller may only reach its own.
 */
export async function isPersonalToken(
  s: SpaceStore,
  userId: string,
  tokenId: string,
): Promise<boolean> {
  return (await getAccessToken(s, tokenId))?.createdBy === userId;
}

/**
 * Delete an access token permanently. The row is the token, so its grant goes
 * with it — there is nothing left to reference it.
 *
 * @example
 * ```ts
 * await deleteAccessToken(store, "token_abc123");
 * ```
 */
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
