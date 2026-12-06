import {
  type AclFailure,
  AuthenticationRequiredError,
  CredentialRejectedError,
  InvalidAclRequestError,
  PermissionDeniedError,
  ResourceUnavailableError,
  ShareLinkPasswordRequiredError,
} from "#acl/errors.ts";
import {
  type AccessIdentity,
  principalOf,
  type ResolvedIdentity,
  resolveIdentity,
  toIdentity,
} from "#acl/identity.ts";
import {
  type AclViewer,
  allPermissions,
  Feature,
  isPermission,
  meetsPermissionLevel,
  Permission,
  PUBLIC_GROUP,
  ResourceType,
} from "#acl/permissions.ts";
import {
  hasAnyResourceScopedAccess,
  hasFeature,
  hasPermission,
  listAccessibleResources,
} from "#acl/store.ts";
import { invoke } from "#core/client.ts";
import { isActiveSpace } from "#db/auth/spaceIndex.ts";
import { initializeDatabases } from "#db/client/db.ts";
import { openSpaceStore } from "#db/client/store.ts";
import type { ValidateTokenResult } from "#db/space/accessTokens.ts";
import { hasCredentialGrant, validateAccessToken } from "#db/space/accessTokens.ts";
import {
  type ChatSessionSource,
  getChatSession,
  type StoredChatSession,
} from "#db/space/chatSessions.ts";
import { getDocument, getDocumentAuthState } from "#db/space/documents.ts";
import {
  findShareLink,
  shareLinkProof,
  validateShareLink,
  verifyShareLinkProof,
} from "#db/space/shareLinks.ts";
import { createJobToken, parseJobToken } from "#jobs/jobToken.ts";
import type { Platform } from "#platform/platform.ts";

export { isAccessDenied } from "#acl/errors.ts";

export interface CallerCredentials {
  jobToken?: string | null;
  authorization?: string | null;
  user?: NonNullable<App.Locals["user"]> | null;
  cookie?: string | null;
}

export interface AclTarget {
  type: ResourceType;
  id: string;
  anyGrantInSpace?: boolean;
}

async function spaceExists(platform: Platform, spaceId: string): Promise<boolean> {
  await initializeDatabases(platform);
  return await isActiveSpace(platform, spaceId);
}

export async function requireSpace(platform: Platform, spaceId: string): Promise<void> {
  if (!(await spaceExists(platform, spaceId))) {
    throw new ResourceUnavailableError("Space");
  }
}

export type AccessDecision = "ok" | "no-space" | "no-document" | "denied";

export async function decideAccess(
  platform: Platform,
  spaceId: string,
  target: AclTarget,
  identity: ResolvedIdentity,
  requiredRole: Permission,
): Promise<{ decision: AccessDecision; requiredRole: Permission }> {
  if (!(await spaceExists(platform, spaceId))) {
    return { decision: "no-space", requiredRole };
  }

  let effectiveRole = requiredRole;
  if (target.type === ResourceType.DOCUMENT) {
    const document = await requiredRoleForDocument(
      platform,
      spaceId,
      target.id,
      requiredRole,
    );
    if (!document.exists) {
      return { decision: "no-document", requiredRole };
    }
    effectiveRole = document.requiredRole;
  }

  const principal = principalOf(identity);
  const groups = identity.groups;
  let granted = await hasPermission(
    platform,
    spaceId,
    target.type,
    target.id,
    principal,
    effectiveRole,
    groups,
  );
  if (!granted && target.anyGrantInSpace && effectiveRole === requiredRole) {
    granted = await hasAnyResourceScopedAccess(platform, spaceId, principal, groups);
  }
  if (!granted) {
    granted = identity.isInstanceAdmin;
  }
  return { decision: granted ? "ok" : "denied", requiredRole: effectiveRole };
}

async function denialFailure(
  platform: Platform,
  spaceId: string,
  decided: { decision: AccessDecision; requiredRole: Permission },
  target: AclTarget,
  identity: ResolvedIdentity,
): Promise<AclFailure> {
  if (decided.decision === "no-space") {
    return new ResourceUnavailableError("Space");
  }
  if (decided.decision === "no-document") {
    return new ResourceUnavailableError("Document");
  }

  if (!identity.userId) {
    const resource =
      target.type === ResourceType.DOCUMENT_TREE
        ? "Document"
        : `${target.type.charAt(0).toUpperCase()}${target.type.slice(1)}`;
    return new ResourceUnavailableError(resource);
  }
  if (
    await hasCredentialGrant(await openSpaceStore(platform, spaceId), identity.userId)
  ) {
    return new PermissionDeniedError(
      `This credential does not have ${decided.requiredRole} permission for this ${target.type}`,
    );
  }
  return new PermissionDeniedError();
}

export async function verifyAccess(
  platform: Platform,
  spaceId: string,
  target: AclTarget,
  who: AccessIdentity,
  requiredRole: Permission,
): Promise<void> {
  const identity = await toIdentity(platform, who);
  const decided = await decideAccess(platform, spaceId, target, identity, requiredRole);
  if (decided.decision === "ok") return;
  throw await denialFailure(platform, spaceId, decided, target, identity);
}

export async function canAccess(
  platform: Platform,
  spaceId: string,
  target: AclTarget,
  who: AccessIdentity,
  requiredRole: Permission,
): Promise<boolean> {
  return (
    (
      await decideAccess(
        platform,
        spaceId,
        target,
        await toIdentity(platform, who),
        requiredRole,
      )
    ).decision === "ok"
  );
}

export async function authenticateJobTokenOrSpaceRole(
  platform: Platform,
  credentials: CallerCredentials,
  spaceId: string,
  requiredRole: Permission,
  resource?: { type: ResourceType; id: string },
): Promise<
  | { type: "job"; userId: string | null }
  | { type: "user"; user: NonNullable<App.Locals["user"]> }
> {
  const target = resource ?? { type: ResourceType.SPACE, id: spaceId };

  const jobToken = credentials.jobToken;
  if (jobToken) {
    const parsed = parseJobToken(jobToken, spaceId);
    if (!parsed) {
      throw new CredentialRejectedError("Invalid job token");
    }
    if (parsed.userId) {
      await verifyAccess(platform, spaceId, target, parsed.userId, requiredRole);
    }
    return { type: "job", userId: parsed.userId };
  }

  const tokenResult = await authenticateWithToken(platform, credentials, spaceId);
  if (tokenResult) {
    await verifyAccess(
      platform,
      spaceId,
      { type: target.type, id: target.id },
      tokenResult.tokenId,
      requiredRole,
    );
    return { type: "job", userId: tokenResult.tokenId };
  }

  const user = credentials.user;
  if (!user) throw new AuthenticationRequiredError();
  await verifyAccess(platform, spaceId, target, user.id, requiredRole);
  return { type: "user", user };
}

export async function authenticateChatCaller(
  platform: Platform,
  credentials: CallerCredentials,
  spaceId: string,
): Promise<{ userId: string; jobToken: string; source: ChatSessionSource }> {
  const auth = await authenticateJobTokenOrSpaceRole(
    platform,
    credentials,
    spaceId,
    Permission.VIEWER,
  );
  const userId = auth.type === "user" ? auth.user.id : auth.userId;
  if (!userId) throw new PermissionDeniedError("Chat sessions need a user");
  if (credentials.jobToken) {
    return { userId, jobToken: credentials.jobToken, source: "job" };
  }
  return {
    userId,
    jobToken: createJobToken(spaceId, userId, { app: "agent" }),
    source: "chat",
  };
}

export function chatRoleNeeded(
  channel: StoredChatSession,
  need: "read" | "post" | "edit",
): Permission {
  if (need === "read") return Permission.VIEWER;
  if (need === "edit") return Permission.EDITOR;
  return channel.access === "viewer" ? Permission.VIEWER : Permission.EDITOR;
}

export async function requireChatSession(
  platform: Platform,
  credentials: CallerCredentials,
  spaceId: string,
  sessionId: string,
  need: "read" | "post" | "edit",
): Promise<{
  session: StoredChatSession;
  channel: StoredChatSession;
  userId: string;
  jobToken: string;
}> {
  const caller = await authenticateChatCaller(platform, credentials, spaceId);
  const store = await openSpaceStore(platform, spaceId);
  const session = await getChatSession(store, sessionId);
  if (!session) throw new ResourceUnavailableError("Chat session");
  if (session.visibility === "private") {
    if (session.createdBy !== caller.userId) {
      throw new ResourceUnavailableError("Chat session");
    }
    return { session, channel: session, ...caller };
  }
  const channel = session.parentSessionId
    ? await getChatSession(store, session.parentSessionId)
    : session;
  if (!channel) throw new ResourceUnavailableError("Chat session");
  await verifyAccess(
    platform,
    spaceId,
    { type: ResourceType.SPACE, id: spaceId },
    caller.userId,
    chatRoleNeeded(channel, need),
  );
  return { session, channel, ...caller };
}

export async function authenticateDocumentAccess(
  platform: Platform,
  credentials: CallerCredentials,
  spaceId: string,
  documentId: string,
  requiredRole: Permission,
  options: Pick<AclTarget, "anyGrantInSpace"> & { shareLinks?: boolean } = {},
): Promise<{ aclUserId: string | null }> {
  await requireSpace(platform, spaceId);

  const { shareLinks, ...targetOptions } = options;
  const target: AclTarget = {
    type: ResourceType.DOCUMENT,
    id: documentId,
    ...targetOptions,
  };

  const jobToken = credentials.jobToken;
  if (jobToken) {
    const parsed = parseJobToken(jobToken, spaceId);
    if (!parsed) throw new CredentialRejectedError();
    if (parsed.userId) {
      await verifyAccess(platform, spaceId, target, parsed.userId, requiredRole);
    }
    return { aclUserId: parsed.userId };
  }

  const auth = await tryAuthenticateRequest(platform, credentials, spaceId);
  if (auth?.type === "token") {
    await verifyAccess(platform, spaceId, target, auth.token.tokenId, requiredRole);
    return { aclUserId: auth.token.tokenId };
  }
  if (
    auth?.type === "user" &&
    (await canAccess(platform, spaceId, target, auth.user.id, requiredRole))
  ) {
    return { aclUserId: auth.user.id };
  }

  if (shareLinks) {
    for (const principal of await shareLinkPrincipals(platform, credentials, spaceId)) {
      if (await canAccess(platform, spaceId, target, principal, requiredRole)) {
        return { aclUserId: principal };
      }
    }
  }

  if (auth?.type === "user") {
    await verifyAccess(platform, spaceId, target, auth.user.id, requiredRole);
  }

  await verifyAccess(platform, spaceId, target, null, requiredRole);
  return { aclUserId: "" };
}

export interface SpaceAccess {
  user?: NonNullable<App.Locals["user"]>;
  aclUserId: string | null;
  aclGroups?: string[];
  isPublic: boolean;
  resourceScope?: string[] | null;
  scopeType?: ResourceType;
}

export function spaceAccessToViewer(access: SpaceAccess): AclViewer | null {
  if (access.aclUserId === null) return null;
  const scopedToDocuments =
    !access.scopeType || access.scopeType === ResourceType.DOCUMENT;
  return {
    userId: access.aclUserId,
    userGroups: access.aclGroups,
    documentScope: scopedToDocuments ? access.resourceScope : [],
  };
}

export interface SpaceAccessOptions {
  allowResourceGrants?: boolean;
  scopeType?: ResourceType;
}

function scopeType(options: SpaceAccessOptions | undefined): ResourceType {
  return options?.scopeType ?? ResourceType.DOCUMENT;
}

async function spaceRoleOrResourceScope(
  platform: Platform,
  spaceId: string,
  identity: ResolvedIdentity,
  requiredRole: Permission,
  options: SpaceAccessOptions | undefined,
): Promise<string[] | null> {
  try {
    await verifyAccess(
      platform,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      identity,
      requiredRole,
    );
    return null;
  } catch (error) {
    if (!options?.allowResourceGrants) throw error;
    if (!(error instanceof PermissionDeniedError)) {
      throw error;
    }

    const scopedIds = await listAccessibleResources(
      platform,
      spaceId,
      identity,
      scopeType(options),
      requiredRole,
    );
    if (!scopedIds || scopedIds.length === 0) throw error;
    return scopedIds;
  }
}

export async function authenticateSpaceAccess(
  platform: Platform,
  credentials: CallerCredentials,
  spaceId: string,
  requiredRole: Permission,
  options?: SpaceAccessOptions,
): Promise<SpaceAccess> {
  const jobToken = credentials.jobToken;
  if (jobToken) {
    const parsed = parseJobToken(jobToken, spaceId);
    if (!parsed) {
      throw new CredentialRejectedError("Invalid job token");
    }
    const { userId } = parsed;
    if (userId) {
      const identity = await resolveIdentity(platform, userId);
      const resourceScope = await spaceRoleOrResourceScope(
        platform,
        spaceId,
        identity,
        requiredRole,
        options,
      );
      return {
        aclUserId: userId,
        aclGroups: identity.groups,
        isPublic: false,
        resourceScope,
        scopeType: scopeType(options),
      };
    }
    return { aclUserId: null, isPublic: false };
  }

  const auth = await tryAuthenticateRequest(platform, credentials, spaceId);
  if (auth?.type === "user") {
    const identity = await resolveIdentity(platform, auth.user.id);
    const resourceScope = await spaceRoleOrResourceScope(
      platform,
      spaceId,
      identity,
      requiredRole,
      options,
    );
    return {
      user: auth.user,
      aclUserId: auth.user.id,
      aclGroups: identity.groups,
      isPublic: false,
      resourceScope,
      scopeType: scopeType(options),
    };
  }
  if (auth?.type === "token") {
    const identity = await resolveIdentity(platform, auth.token.tokenId);
    const resourceScope = await spaceRoleOrResourceScope(
      platform,
      spaceId,
      identity,
      requiredRole,
      options,
    );
    return {
      aclUserId: auth.token.tokenId,
      aclGroups: identity.groups,
      isPublic: false,
      resourceScope,
      scopeType: scopeType(options),
    };
  }

  const anonymous = await resolveIdentity(platform, null);
  const { decision } = await decideAccess(
    platform,
    spaceId,
    { type: ResourceType.SPACE, id: spaceId },
    anonymous,
    requiredRole,
  );
  if (decision === "no-space") {
    throw new ResourceUnavailableError("Space");
  }
  if (decision !== "ok") {
    const resourceScope = options?.allowResourceGrants
      ? await listAccessibleResources(
          platform,
          spaceId,
          anonymous,
          scopeType(options),
          requiredRole,
        )
      : null;
    if (!resourceScope || resourceScope.length === 0) {
      throw new ResourceUnavailableError("Space");
    }
    return {
      aclUserId: "",
      aclGroups: [PUBLIC_GROUP],
      isPublic: true,
      resourceScope,
      scopeType: scopeType(options),
    };
  }
  return {
    aclUserId: "",
    aclGroups: [PUBLIC_GROUP],
    isPublic: true,
  };
}

async function requiredRoleForDocument(
  platform: Platform,
  spaceId: string,
  documentId: string,
  requiredRole: Permission,
): Promise<{ exists: boolean; requiredRole: Permission }> {
  const state = await getDocumentAuthState(
    await openSpaceStore(platform, spaceId),
    documentId,
  );
  if (!state?.archived) {
    return { exists: state != null, requiredRole };
  }
  return {
    exists: true,
    requiredRole: meetsPermissionLevel(requiredRole, Permission.EDITOR)
      ? requiredRole
      : Permission.EDITOR,
  };
}

export async function verifyFeatureAccess(
  platform: Platform,
  spaceId: string,
  feature: Feature,
  who: AccessIdentity,
  documentId?: string,
): Promise<void> {
  const hasAccess = await hasFeature(
    platform,
    spaceId,
    feature,
    await toIdentity(platform, who),
    documentId,
  );
  if (!hasAccess) {
    throw new PermissionDeniedError(
      `You don't have access to the ${feature.replace("_", " ")} feature`,
    );
  }
}

export interface RevisionAccess {
  metadata: boolean;
}

export async function verifyRevisionAccess(
  platform: Platform,
  spaceId: string,
  documentId: string,
  userId: string | null,
  revs?: readonly number[],
): Promise<RevisionAccess> {
  if (userId === null) return { metadata: true };

  const requested = revs ?? [];

  let publishedRev: number | null = null;
  if (requested.length > 0) {
    const document = await getDocument(
      await openSpaceStore(platform, spaceId),
      documentId,
    );
    if (!document) {
      throw new ResourceUnavailableError("Document");
    }
    publishedRev = document.publishedRev;
  }

  const history = await hasFeature(
    platform,
    spaceId,
    Feature.VIEW_HISTORY,
    await resolveIdentity(platform, userId),
    documentId,
  );

  const snapshotOnly =
    requested.length > 0 && requested.every((rev) => rev === publishedRev);
  if (snapshotOnly) {
    return { metadata: history };
  }

  if (!history) {
    throw new PermissionDeniedError("You don't have access to the view history feature");
  }

  return { metadata: true };
}

const TOKEN_GRANTABLE_RESOURCE_TYPES: ResourceType[] = [
  ResourceType.SPACE,
  ResourceType.DOCUMENT,
  ResourceType.CATEGORY,
  ResourceType.EXTENSION,
];

export function validateTokenGrant(
  resourceType: ResourceType,
  permission: string,
): Permission {
  if (!isPermission(permission)) {
    throw new InvalidAclRequestError(
      `Permission must be one of: ${allPermissions().join(", ")}`,
    );
  }
  if (!TOKEN_GRANTABLE_RESOURCE_TYPES.includes(resourceType)) {
    throw new InvalidAclRequestError(
      `Token access cannot be granted for resource type: ${resourceType}`,
    );
  }
  if (permission === Permission.OWNER && resourceType !== ResourceType.SPACE) {
    throw new InvalidAclRequestError("owner can only be granted on the space itself");
  }

  return permission;
}

export function extractAccessToken(credentials: CallerCredentials): string | null {
  const authHeader = credentials.authorization;
  if (!authHeader) {
    return null;
  }

  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7);
    return token.startsWith("at_") ? token : null;
  }

  return authHeader.startsWith("at_") ? authHeader : null;
}

export async function authenticateWithToken(
  platform: Platform,
  credentials: CallerCredentials,
  spaceId: string,
): Promise<ValidateTokenResult | null> {
  if (credentials.authorization == null) {
    return null;
  }

  const token = extractAccessToken(credentials);
  if (!token) {
    throw new CredentialRejectedError();
  }

  const result = await validateAccessToken(
    await openSpaceStore(platform, spaceId),
    token,
  );
  if (!result) {
    throw new CredentialRejectedError();
  }

  return result;
}

export const SHARE_COOKIE = "vektor.share_links";

const MAX_CARRIED_SHARE_LINKS = 5;

interface CarriedShareLink {
  id: string;
  proof: string | null;
}

function shareLinksFromCookie(cookie: string | null | undefined): CarriedShareLink[] {
  const value = cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SHARE_COOKIE}=`))
    ?.slice(SHARE_COOKIE.length + 1);
  if (!value) return [];

  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return [];
  }

  return decoded
    .split(",")
    .map((entry) => {
      const [id, proof] = entry.split("~");
      return { id, proof: proof ?? null };
    })
    .filter(({ id, proof }) => {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return false;
      return proof === null || /^[a-f0-9]{64}$/.test(proof);
    })
    .slice(0, MAX_CARRIED_SHARE_LINKS);
}

export function withShareLink(cookie: string | null | undefined, link: CarriedShareLink) {
  const carried = shareLinksFromCookie(cookie).filter((held) => held.id !== link.id);
  return [link, ...carried]
    .slice(0, MAX_CARRIED_SHARE_LINKS)
    .map((held) => (held.proof ? `${held.id}~${held.proof}` : held.id))
    .join(",");
}

async function shareLinkPrincipals(
  platform: Platform,
  credentials: CallerCredentials,
  spaceId: string,
): Promise<string[]> {
  const carried = shareLinksFromCookie(credentials.cookie);
  if (carried.length === 0) return [];

  const store = await openSpaceStore(platform, spaceId);
  const principals: string[] = [];
  for (const { id, proof } of carried) {
    const link = await validateShareLink(store, id);
    if (link && verifyShareLinkProof(link, proof)) principals.push(id);
  }
  return principals;
}

interface ShareLinkAccess {
  spaceId: string;
  aclUserId: string;
  resourceType: ResourceType;
  resourceId: string;
  carried: CarriedShareLink;
}

export async function authenticateShareLink(
  platform: Platform,
  spaceSlug: string,
  linkId: string,
  password: string | null,
): Promise<ShareLinkAccess> {
  const found = await findShareLink(platform, spaceSlug, linkId);
  if (!found) throw new ResourceUnavailableError("Share link");

  if (found.link.secret) {
    if (
      password === null ||
      !(await platform.passwordHasher.verify(password, found.link.secret))
    ) {
      throw new ShareLinkPasswordRequiredError(found.link.name);
    }
  }

  await invoke(
    await openSpaceStore(platform, found.spaceId),
    "access.markShareLinkUsed",
    {
      linkId: found.link.userId,
    },
  );

  return {
    spaceId: found.spaceId,
    aclUserId: found.link.userId,
    resourceType: found.link.resourceType as ResourceType,
    resourceId: found.link.resourceId,
    carried: { id: found.link.userId, proof: shareLinkProof(found.link) },
  };
}

export async function verifyTokenFeature(
  platform: Platform,
  tokenResult: ValidateTokenResult,
  spaceId: string,
  feature: Feature,
): Promise<void> {
  const hasIt = await hasFeature(
    platform,
    spaceId,
    feature,
    await resolveIdentity(platform, tokenResult.tokenId),
  );
  if (!hasIt) {
    throw new PermissionDeniedError(
      `Token does not have the ${feature} capability for this space`,
    );
  }
}

export async function authenticateRequest(
  platform: Platform,
  credentials: CallerCredentials,
  spaceId: string,
): Promise<
  | { type: "user"; user: NonNullable<App.Locals["user"]> }
  | { type: "token"; token: ValidateTokenResult }
> {
  const user = credentials.user;
  if (user) {
    return { type: "user", user };
  }

  const tokenResult = await authenticateWithToken(platform, credentials, spaceId);
  if (tokenResult) {
    return { type: "token", token: tokenResult };
  }

  throw new AuthenticationRequiredError();
}

export async function tryAuthenticateRequest(
  platform: Platform,
  credentials: CallerCredentials,
  spaceId: string,
): Promise<
  | { type: "user"; user: NonNullable<App.Locals["user"]> }
  | { type: "token"; token: ValidateTokenResult }
  | null
> {
  const user = credentials.user;
  if (user) {
    return { type: "user", user };
  }

  const tokenResult = await authenticateWithToken(platform, credentials, spaceId);
  if (tokenResult) {
    return { type: "token", token: tokenResult };
  }

  return null;
}
