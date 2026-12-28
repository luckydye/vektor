import type { CanvasSnapshot } from "@vektorapp/canvas/server";
import type { DocumentPropertyPatch, SpaceProperty } from "#documents/properties.ts";
import type { WorkflowResumeState } from "#jobs/workflowStepCache.ts";
import type { RunnerDescription } from "#runners/contract.ts";
import type { SeriesPoint } from "#series/format.ts";
import type { SeriesQueryResult } from "#series/query.ts";
import type {
  AccessTokenSummary,
  AclEntry,
  AclGrantee,
  AclRow,
  AgentSchedule,
  AiUsage,
  AuditDetails,
  AuditEvent,
  AuditLog,
  BreadcrumbItem,
  Category,
  CategoryInput,
  ChatAccess,
  ChatChannelListing,
  ChatVisibility,
  Comment,
  CreateRevisionOptions,
  CredentialRow,
  DocumentAccessGrant,
  DocumentListing,
  DocumentMeta,
  DocumentParentChange,
  DocumentSchedule,
  DocumentWithProperties,
  DocumentWriteOutcome,
  DocumentWriteResult,
  EmailNotificationInit,
  EmailNotificationOutbox,
  EventTrigger,
  Extension,
  ExtensionDraft,
  ExtensionManifestLoadError,
  ExtensionVersion,
  FileIndexEntry,
  FileRow,
  NewChatMessage,
  NewChatSession,
  OAuthIntegrationConnection,
  OAuthIntegrationCredential,
  OAuthIntegrationTokenSet,
  PendingFileText,
  PropertyFilter,
  PropertyInit,
  PropertyPatchResult,
  Revision,
  RunStatus,
  SearchResult,
  SeriesRow,
  ShareLinkSummary,
  SpaceRunner,
  SpaceSecret,
  StoredChatMessage,
  StoredChatSession,
  StoredDocumentContent,
  StoredRun,
  StoredSpace,
  TokenResource,
  WorkflowSchedule,
} from "./types.ts";

/** A result as it crosses the addon boundary: dates are epochs and buffers are base64. */
type Raw<T> = T extends Date
  ? number
  : T extends Buffer
    ? string
    : T extends object
      ? { [K in keyof T]: Raw<T[K]> }
      : T;

type DateKey<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends Date ? K : never;
}[keyof T];

interface CreateDocument {
  slug: string;
  content: string;
  properties?: Record<string, PropertyInit>;
  parentId?: string | null;
  type?: string | null;
  readonly?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

type NoArgs = Record<never, never>;

interface CoreMethod<A, R> {
  /** Carries the argument type only; it is never set. */
  args?: A;
  decode(raw: unknown): R;
}

/** Declares a method; a result holding dates or buffers must come with a decoder. */
function method<A, R>(
  ...[decode]: Raw<R> extends R ? [] : [decode: (raw: Raw<R>) => R]
): CoreMethod<A, R> {
  return { decode: (raw) => (decode ? decode(raw as Raw<R>) : (raw as R)) };
}

/** Decodes a row's epochs, `unit` milliseconds each; the type demands every date column. */
function dated<T extends object>(columns: Record<DateKey<T>, true>, unit = 1000) {
  const names = Object.keys(columns);
  return (raw: Raw<T>): T => {
    const row = { ...(raw as object) } as Record<string, unknown>;
    for (const name of names) {
      const epoch = row[name];
      if (typeof epoch === "number") row[name] = new Date(epoch * unit);
    }
    return row as T;
  };
}

const each =
  <I, O>(decode: (raw: I) => O) =>
  (rows: I[]): O[] =>
    rows.map(decode);

const optional =
  <I, O>(decode: (raw: I) => O) =>
  (raw: I | null): O | null =>
    raw === null ? null : decode(raw);

const seconds = (epoch: number) => new Date(epoch * 1000);
const milliseconds = (epoch: number) => new Date(epoch);

const createdUpdated = { createdAt: true, updatedAt: true } as const;
const credentialDates = {
  createdAt: true,
  expiresAt: true,
  lastUsedAt: true,
  revokedAt: true,
} as const;
const scheduleDates = { ...createdUpdated, nextRunAt: true, lastRunAt: true } as const;
const connectionDates = {
  ...createdUpdated,
  accessTokenExpiresAt: true,
  lastUsedAt: true,
} as const;

const aclEntry = dated<AclEntry>(createdUpdated);
const aclRow = dated<AclRow>({ ...credentialDates, updatedAt: true });
const credentialRow = dated<CredentialRow>({ ...credentialDates, updatedAt: true });
const accessGrant = dated<DocumentAccessGrant>({ createdAt: true });
const accessToken = dated<AccessTokenSummary>(credentialDates);
const shareLink = dated<ShareLinkSummary>(credentialDates);
const auditLog = dated<AuditLog>({ createdAt: true });
const category = dated<Category>(createdUpdated);
const comment = dated<Comment>(createdUpdated);
const connection = dated<OAuthIntegrationConnection>(connectionDates);
const documentMeta = dated<DocumentMeta>(createdUpdated);
const document = dated<DocumentWithProperties>(createdUpdated);
const documentSchedule = dated<DocumentSchedule>(scheduleDates);
const extension = dated<Extension>(createdUpdated);
const extensionDraft = dated<ExtensionDraft>({ updatedAt: true });
const extensionVersion = dated<ExtensionVersion>({ replacedAt: true });
const revision = dated<Revision>({ createdAt: true });
const run = dated<StoredRun>({ createdAt: true, startedAt: true, completedAt: true }, 1);
const secret = dated<SpaceSecret>({ ...createdUpdated, lastUsedAt: true });
const series = dated<SeriesRow>(createdUpdated);
const space = dated<StoredSpace>(createdUpdated);

const auditPage = (page: Raw<AuditPage>): AuditPage => ({
  logs: page.logs.map(auditLog),
  nextCursor: page.nextCursor,
});
const listing = (page: Raw<DocumentListing>): DocumentListing => ({
  ...page,
  documents: page.documents.map(documentMeta),
});

interface AuditPage {
  logs: AuditLog[];
  nextCursor: string | null;
}

interface Resource {
  resourceType: string;
  resourceId: string;
}

interface Grantees {
  userIds: string[];
  groupIds: string[];
}

interface Principal {
  userId: string;
  groups: string[];
}

interface GuardedWrite {
  id: string;
  expected?: number[];
}

interface Page {
  limit?: number;
  cursor?: string | null;
}

interface ExtensionPackage {
  id: string;
  package: string;
  source?: string;
  sourceRef?: string | null;
  sourcePublisher?: string | null;
}

interface AgentTriggerInput {
  prompt: string;
  sessionId?: string;
  runAt?: Date;
  cronExpression?: string;
  timezone?: string | null;
}

/** Every method the addon dispatches (`server/native/core/src/dispatch`), with its types. */
export const coreMethods = {
  "access.checkShareLinkPassword": method<
    { linkId: string; password?: string },
    boolean
  >(),
  "access.createShareLink": method<
    Resource & { name: string; permission: string; expiresAt: Date; password?: string },
    string
  >(),
  "access.createToken": method<
    Resource & { name: string; permission: string; expiresAt?: Date },
    { id: string; token: string }
  >(),
  "access.deleteToken": method<{ tokenId: string }, boolean>(),
  "access.document": method<
    { documentId: string },
    Array<{ userId?: string; groupId?: string; grants: DocumentAccessGrant[] }>
  >(each((entry) => ({ ...entry, grants: entry.grants.map(accessGrant) }))),
  "access.getShareLink": method<{ linkId: string }, ShareLinkSummary | null>(
    optional(shareLink),
  ),
  "access.getToken": method<{ tokenId: string }, AccessTokenSummary | null>(
    optional(accessToken),
  ),
  "access.hasCredentialGrant": method<{ principalId: string }, boolean>(),
  "access.list": method<Resource, AclEntry[]>(each(aclEntry)),
  "access.listTokenResources": method<
    { tokenId: string; resourceType?: string },
    TokenResource[]
  >(each(dated<TokenResource>(createdUpdated))),
  "access.markShareLinkUsed": method<{ linkId: string }, unknown>(),
  "access.revokeShareLink": method<{ linkId: string }, unknown>(),
  "access.revokeToken": method<{ tokenId: string }, boolean>(),
  "access.shareLinks": method<
    { resourceId?: string; resourceTypes?: string[] },
    ShareLinkSummary[]
  >(each(shareLink)),
  "access.tokens": method<NoArgs, AccessTokenSummary[]>(each(accessToken)),
  "access.tokensCreatedBy": method<{ userId: string }, AccessTokenSummary[]>(
    each(accessToken),
  ),
  "access.touchToken": method<{ tokenId: string }, unknown>(),
  "access.validateShareLink": method<{ linkId: string }, CredentialRow | null>(
    optional(credentialRow),
  ),
  "access.validateToken": method<
    { token: string },
    { token: CredentialRow; tokenId: string } | null
  >(optional((valid) => ({ ...valid, token: credentialRow(valid.token) }))),

  "acl.categoryIdsForDocumentIds": method<{ documentIds: string[] }, string[]>(),
  "acl.documentAncestorIds": method<{ documentId: string }, string[]>(),
  "acl.documentDescendantIds": method<{ rootIds: string[] }, string[]>(),
  "acl.documentIdsForCategoryRoots": method<{ categoryIds: string[] }, string[]>(),
  "acl.documentParentMap": method<NoArgs, Record<string, string | null>>(),
  /** @deprecated Only databases from before `space_role` hold any. */
  "acl.dropSpaceRoles": method<NoArgs, null>(),
  "acl.findResourceScopedGrant": method<Principal, Resource | null>(),
  "acl.getResourceScopedGrantees": method<NoArgs, Grantees>(),
  "acl.grant": method<Resource & AclGrantee & { permission: string }, AclEntry>(aclEntry),
  "acl.listAllRolePermissions": method<NoArgs, AclEntry[]>(each(aclEntry)),
  "acl.listFeaturePermissions": method<NoArgs, AclEntry[]>(each(aclEntry)),
  "acl.listGrantLevels": method<
    Principal & { resourceType: string },
    Array<{ resourceId: string; permission: string }>
  >(),
  "acl.listLiveFeatureGrants": method<
    Principal & { feature: string },
    { user: AclRow | null; group: AclRow | null }
  >(({ user, group }) => ({
    user: optional(aclRow)(user),
    group: optional(aclRow)(group),
  })),
  "acl.listLiveGrants": method<
    Principal & { resourceType: string; resourceIds: string[] },
    AclRow[]
  >(each(aclRow)),
  "acl.listLiveGrantsOn": method<Principal & Resource, AclRow[]>(each(aclRow)),
  "acl.listUserPermissions": method<Principal & { resourceType?: string }, AclEntry[]>(
    each(aclEntry),
  ),
  "acl.logSpaceRole": method<
    AclGrantee & { permission?: string; previousPermission?: string },
    null
  >(),
  "acl.revoke": method<Resource & AclGrantee, boolean>(),
  "acl.revokeAllUserGrants": method<{ userId: string; targetName?: string }, AclEntry[]>(
    each(aclEntry),
  ),
  "acl.tokenIssuerId": method<{ principalId: string }, string | null>(),

  "ai.reserveTokens": method<{ inputTokens: number }, { id: number }>(),
  "ai.settleTokens": method<{ id: number; actualTokens?: number }, null>(),
  "ai.setWeeklyTokenLimit": method<{ limit: number }, null>(),
  "ai.usage": method<NoArgs, AiUsage>(),

  "audit.contributorIds": method<{ documentId: string }, string[]>(),
  "audit.create": method<
    {
      docId: string;
      event: AuditEvent;
      revisionId?: number;
      details?: AuditDetails;
      /** Details stored word for word, which keeps explicit nulls. */
      detailsJson?: string;
      silent?: boolean;
    },
    AuditLog
  >(auditLog),
  "audit.document": method<Page & { documentId: string }, AuditPage>(auditPage),
  "audit.list": method<Page, AuditPage>(auditPage),

  "canvas.baseKey": method<{ documentId: string }, string>(),
  "canvas.commitBaseKey": method<
    { documentId: string; from: string; to: string },
    boolean
  >(),
  "canvas.garbage": method<{ documentId: string }, number>(),
  "canvas.migrate": method<NoArgs, null>(),
  "canvas.readSnapshot": method<{ documentId: string }, CanvasSnapshot>(),

  "categories.create": method<CategoryInput, Category>(category),
  "categories.delete": method<{ id: string }, boolean>(),
  "categories.get": method<{ id: string }, Category | null>(optional(category)),
  "categories.list": method<NoArgs, Category[]>(each(category)),
  "categories.reorder": method<{ categoryIds: string[] }, boolean>(),
  "categories.update": method<CategoryInput & { id: string }, Category | null>(
    optional(category),
  ),

  "chat.append": method<{ sessionId: string; messages: NewChatMessage[] }, number[]>(),
  "chat.channels": method<{ viewerId: string }, ChatChannelListing[]>(),
  "chat.countChannelsCreatedBy": method<{ createdBy: string }, number>(),
  "chat.countConsecutiveBotMessages": method<{ sessionId: string }, number>(),
  "chat.countManagedBots": method<{ parentId: string }, number>(),
  "chat.create": method<{ session: NewChatSession }, StoredChatSession>(),
  "chat.delete": method<{ sessionId: string }, string[]>(),
  "chat.get": method<{ sessionId: string }, StoredChatSession | null>(),
  "chat.isArchived": method<
    { archived: boolean; parentSessionId: string | null },
    boolean
  >(),
  "chat.lastUserSeq": method<{ sessionId: string }, number>(),
  "chat.listAfter": method<
    { sessionId: string; afterSeq: number },
    StoredChatMessage[]
  >(),
  "chat.listForToolCall": method<
    { sessionId: string; callId: string },
    StoredChatMessage[]
  >(),
  "chat.markRead": method<
    { sessionId: string; viewerId: string; throughSeq?: number },
    number
  >(),
  "chat.message": method<{ sessionId: string; seq: number }, StoredChatMessage | null>(),
  "chat.messages": method<
    { sessionId: string; beforeSeq?: number; limit: number },
    StoredChatMessage[]
  >(),
  "chat.restoreInterrupted": method<{ note: string }, string[]>(),
  "chat.revert": method<{ sessionId: string; seq: number }, unknown>(),
  "chat.saveShellSnapshot": method<{ sessionId: string; snapshot: string }, void>(),
  "chat.settlePending": method<{ sessionId: string }, unknown>(),
  "chat.shellSnapshot": method<{ sessionId: string }, Buffer | null>(
    optional((value: string) => Buffer.from(value, "base64")),
  ),
  "chat.threads": method<
    { parentSessionId: string },
    Array<StoredChatSession & { messageCount: number }>
  >(),
  "chat.updateChannel": method<
    {
      channelId: string;
      title?: string;
      rolePrompt?: string | null;
      avatar?: string | null;
      visibility?: ChatVisibility;
      access?: ChatAccess;
      archived?: boolean;
    },
    unknown
  >(),
  "chat.updateState": method<
    {
      sessionId: string;
      repliedThroughSeq?: number;
      memory?: string;
      memoryThroughSeq?: number;
    },
    unknown
  >(),

  "comments.archive": method<{ id: string }, null>(),
  "comments.archiveMany": method<{ ids: string[] }, null>(),
  "comments.create": method<
    Resource & {
      content: string;
      parentId?: string | null;
      type?: string;
      reference?: string;
    },
    Comment
  >(comment),
  "comments.get": method<{ id: string } & Partial<Resource>, Comment | null>(
    optional(comment),
  ),
  "comments.list": method<Resource, Comment[]>(each(comment)),
  "comments.threadParticipants": method<
    { documentId: string; reference: string | null; parentId: string | null },
    string[]
  >(),
  "comments.updateReferences": method<{ ids: string[]; reference: string }, null>(),

  "documents.allByCategories": method<
    { categorySlugs: string[]; readable?: string[]; userEmail?: string },
    Array<[string, DocumentMeta[]]>
  >(each(([slug, documents]) => [slug, documents.map(documentMeta)])),
  "documents.archive": method<GuardedWrite, DocumentWriteResult>(),
  "documents.authState": method<{ id: string }, boolean | null>(),
  "documents.breadcrumbs": method<{ id: string }, BreadcrumbItem[]>(),
  "documents.children": method<
    Page & {
      parentId: string;
      readable?: string[];
      sort?: string;
      descending?: boolean;
    },
    DocumentListing
  >(listing),
  "documents.content": method<{ id: string }, string | null>(),
  "documents.create": method<CreateDocument, DocumentWithProperties>(document),
  "documents.createUnique": method<
    CreateDocument & { uniqueKey: string },
    { ok: true; document: DocumentWithProperties } | { ok: false; holder: DocumentMeta }
  >((outcome) =>
    outcome.ok
      ? { ok: true, document: document(outcome.document) }
      : { ok: false, holder: documentMeta(outcome.holder) },
  ),
  "documents.delete": method<GuardedWrite, boolean>(),
  "documents.findByProperty": method<{ key: string; value: string }, DocumentMeta | null>(
    optional(documentMeta),
  ),
  "documents.get": method<{ id: string }, DocumentMeta | null>(optional(documentMeta)),
  "documents.getByIds": method<{ ids: string[] }, Record<string, DocumentMeta>>((rows) =>
    Object.fromEntries(Object.entries(rows).map(([id, row]) => [id, documentMeta(row)])),
  ),
  "documents.getBySlug": method<{ slug: string }, DocumentMeta | null>(
    optional(documentMeta),
  ),
  "documents.isReadonly": method<{ id: string }, boolean>(),
  "documents.list": method<
    Page & {
      documentType?: string;
      excludeType?: string;
      readable?: string[];
      countTotal?: boolean;
      includeFiles?: boolean;
    },
    DocumentListing
  >(listing),
  "documents.listArchived": method<
    Page & { parentId?: string; readable?: string[] },
    { documents: DocumentMeta[]; nextCursor: string | null }
  >((page) => ({ ...page, documents: page.documents.map(documentMeta) })),
  "documents.listPinned": method<{ readable?: string[] }, DocumentMeta[]>(
    each(documentMeta),
  ),
  "documents.patchProperties": method<
    GuardedWrite & { patch: DocumentPropertyPatch },
    PropertyPatchResult
  >(),
  "documents.properties": method<{ parentId?: string }, SpaceProperty[]>(),
  "documents.restore": method<GuardedWrite, DocumentWriteResult>(),
  "documents.setParent": method<
    GuardedWrite & { parentId: string | null },
    DocumentParentChange | null
  >(),
  "documents.setReadonly": method<
    GuardedWrite & { readonly: boolean },
    DocumentWriteResult
  >(),
  "documents.storeContent": method<
    { id: string; type?: string | null; content: string },
    StoredDocumentContent
  >(),
  "documents.touch": method<
    GuardedWrite & {
      slug?: string;
      type?: string | null;
      archived?: boolean;
      readonly?: boolean;
      parentId?: string | null;
      createdAt?: Date;
      updatedAt?: Date;
      currentRev?: number;
      publishedRev?: number | null;
      content?: StoredDocumentContent;
      guardType?: string;
    },
    DocumentWriteResult
  >(),
  "documents.update": method<
    GuardedWrite & { content: string; documentType?: string | null },
    DocumentWriteOutcome
  >((outcome) =>
    outcome.ok ? { ok: true, document: document(outcome.document) } : outcome,
  ),

  "email.claimDue": method<{ limit?: number }, EmailNotificationOutbox[]>(
    each(
      dated<EmailNotificationOutbox>({
        ...createdUpdated,
        availableAt: true,
        sentAt: true,
      }),
    ),
  ),
  "email.insertNotifications": method<
    { notification: EmailNotificationInit; recipientUserIds: string[] },
    number
  >(),
  "email.isMuted": method<{ userId: string; documentId?: string }, boolean>(),
  "email.markSent": method<{ id: string }, null>(),
  "email.markSkipped": method<{ id: string; reason: string }, null>(),
  "email.mutedUserIds": method<{ userIds: string[]; documentId?: string }, string[]>(),
  "email.nextAt": method<NoArgs, Date | null>(optional(seconds)),
  "email.retry": method<{ id: string; attempts: number; error: string }, null>(),
  "email.setMuted": method<
    { userId: string; muted: boolean; documentId?: string },
    null
  >(),

  "extensions.applyDraft": method<{ id: string; expected: string }, Extension | null>(
    optional(extension),
  ),
  "extensions.create": method<ExtensionPackage, Extension>(extension),
  "extensions.delete": method<{ id: string }, boolean>(),
  "extensions.discardDraft": method<{ id: string }, boolean>(),
  "extensions.draftPackage": method<{ id: string }, Buffer | null>(
    optional((encoded) => Buffer.from(encoded, "base64")),
  ),
  "extensions.drafts": method<NoArgs, ExtensionDraft[]>(each(extensionDraft)),
  "extensions.get": method<{ id: string; includeDisabled?: boolean }, Extension | null>(
    optional(extension),
  ),
  "extensions.listWithErrors": method<
    { includeDisabled?: boolean },
    { extensions: Extension[]; errors: ExtensionManifestLoadError[] }
  >((result) => ({ ...result, extensions: result.extensions.map(extension) })),
  "extensions.package": method<{ id: string }, Buffer | null>(
    optional((encoded) => Buffer.from(encoded, "base64")),
  ),
  "extensions.restoreVersion": method<
    { id: string; versionId: number },
    Extension | null
  >(optional(extension)),
  "extensions.saveDraft": method<{ id: string; package: string }, ExtensionDraft>(
    extensionDraft,
  ),
  "extensions.setEnabled": method<{ id: string; enabled: boolean }, Extension | null>(
    optional(extension),
  ),
  "extensions.update": method<ExtensionPackage, Extension | null>(optional(extension)),
  "extensions.versions": method<{ id: string }, ExtensionVersion[]>(
    each(extensionVersion),
  ),

  "files.claimText": method<NoArgs, PendingFileText | null>(),
  "files.delete": method<{ path: string }, boolean>(),
  "files.finishText": method<{ path: string; text: string | null }, null>(),
  "files.get": method<{ path: string }, FileIndexEntry | null>(),
  "files.getMany": method<{ paths: string[] }, Record<string, FileIndexEntry>>(),
  "files.listByReference": method<{ referenceId: string }, FileRow[]>(),
  "files.imageDimensions": method<
    { url?: string },
    { width: number; height: number } | null
  >(),
  "files.nextTextAt": method<NoArgs, Date | null>(optional(seconds)),

  "oauth.consumeState": method<
    { userId: string; provider: string; state: string },
    { codeVerifier: string; redirectTo: string | null; instanceUrl: string | null } | null
  >(),
  "oauth.createState": method<
    {
      userId: string;
      provider: string;
      state: string;
      codeVerifier: string;
      redirectTo?: string | null;
      instanceUrl?: string | null;
      ttlSecs?: number;
    },
    null
  >(),
  "oauth.credential": method<
    { userId: string; provider: string },
    OAuthIntegrationCredential | null
  >(optional(dated<OAuthIntegrationCredential>(connectionDates))),
  "oauth.delete": method<{ userId: string; provider: string }, boolean>(),
  "oauth.get": method<
    { userId: string; provider: string },
    OAuthIntegrationConnection | null
  >(optional(connection)),
  "oauth.getByExternalAccount": method<
    { provider: string; externalAccountId: string },
    OAuthIntegrationConnection | null
  >(optional(connection)),
  "oauth.list": method<{ userId: string }, OAuthIntegrationConnection[]>(
    each(connection),
  ),
  "oauth.setAiModel": method<
    { userId: string; provider: string; aiModel: string | null },
    null
  >(),
  "oauth.updateTokens": method<
    { integrationId: string; tokenSet: OAuthIntegrationTokenSet },
    null
  >(),
  "oauth.upsert": method<
    {
      userId: string;
      provider: string;
      externalAccountId: string;
      externalUsername: string | null;
      instanceUrl: string | null;
      clientId: string | null;
      tokenSet: OAuthIntegrationTokenSet;
    },
    OAuthIntegrationConnection
  >(connection),

  "preferences.get": method<{ key: string; userId?: string }, string | null>(),
  "preferences.profile": method<{ userId: string }, string | null>(),
  "preferences.set": method<{ key: string; userId?: string; value: string }, null>(),
  "preferences.setProfile": method<{ userId: string; profile: string }, null>(),
  "preferences.setUser": method<
    { userId: string; preferences: Record<string, string> },
    null
  >(),
  "preferences.user": method<{ userId: string }, Record<string, string>>(),

  "properties.insertUnique": method<
    { documentId: string; key: string; value: string },
    boolean
  >(),
  "properties.listValues": method<
    { key: string; prefix?: string; limit?: number; minDocuments?: number },
    { values: string[]; hasMore: boolean }
  >(),
  "properties.renameColumn": method<
    { databaseId: string; from: string; to: string },
    string | null
  >(),
  "properties.triggerKeys": method<{ documentId: string }, string[]>(),

  "revisions.canvasBaseKey": method<{ documentId: string; rev: number }, string | null>(),
  "revisions.create": method<
    { documentId: string; content: string; options?: CreateRevisionOptions },
    Revision
  >(revision),
  "revisions.getContent": method<{ documentId: string; rev: number }, string | null>(),
  "revisions.getMetadata": method<{ documentId: string; rev: number }, Revision | null>(
    optional(revision),
  ),
  "revisions.latestCreatedAt": method<{ documentId: string }, Date | null>(
    optional(seconds),
  ),
  "revisions.list": method<{ documentId: string }, Revision[]>(each(revision)),
  /** Records a restore and returns the content to write; a live canvas is restored in its room first. */
  "revisions.restore": method<
    { documentId: string; rev: number; message?: string },
    { revision: Revision; content: string } | null
  >(optional((restored) => ({ ...restored, revision: revision(restored.revision) }))),

  "runners.create": method<
    { name: string; url: string },
    SpaceRunner & { secret: string }
  >(dated<SpaceRunner & { secret: string }>({ createdAt: true })),
  "runners.delete": method<{ id: string }, boolean>(),
  "runners.list": method<NoArgs, SpaceRunner[]>(
    each(dated<SpaceRunner>({ createdAt: true })),
  ),
  "runners.listWithSecrets": method<NoArgs, Array<SpaceRunner & { secret: string }>>(
    each(dated<SpaceRunner & { secret: string }>({ createdAt: true })),
  ),
  "runners.setDescription": method<
    { id: string; description: RunnerDescription },
    null
  >(),

  "runs.cancel": method<{ runId: string }, null>(),
  "runs.create": method<
    {
      documentId: string;
      owner: string;
      sourceExtensionId: string | null;
      runtimeInputs: Record<string, unknown>;
    },
    string
  >(),
  "runs.drainLogs": method<{ runId: string }, null>(),
  "runs.ensureRecovered": method<NoArgs, null>(),
  "runs.error": method<{ runId: string; error: string }, null>(),
  "runs.finalize": method<{ runId: string }, null>(),
  "runs.get": method<{ runId: string }, StoredRun | null>(optional(run)),
  "runs.latestForDoc": method<{ documentId: string }, string | null>(),
  "runs.list": method<
    Page & { sourceExtensionId?: string | null; documentId?: string | null },
    { runs: Array<{ id: string; run: StoredRun }>; nextCursor: string | null }
  >((page) => ({
    ...page,
    runs: page.runs.map((entry) => ({ id: entry.id, run: run(entry.run) })),
  })),
  "runs.log": method<{ runId: string; message: string; level: "info" | "error" }, null>(),
  "runs.readResumeState": method<{ runId: string }, WorkflowResumeState | null>(),
  "runs.status": method<{ runId: string; status: RunStatus }, null>(),
  "runs.writeResumeState": method<{ runId: string; state: WorkflowResumeState }, null>(),
  "runs.writeResult": method<{ runId: string; output: Record<string, unknown> }, null>(),

  "schedules.claimDue": method<NoArgs, WorkflowSchedule[]>(
    each(dated<WorkflowSchedule>(scheduleDates)),
  ),
  "schedules.create": method<
    {
      documentId: string;
      cronExpression: string;
      timezone?: string | null;
      inputs?: Record<string, unknown> | null;
      enabled?: boolean;
    },
    DocumentSchedule
  >(documentSchedule),
  "schedules.createAgent": method<AgentTriggerInput, AgentSchedule>(
    dated<AgentSchedule>(scheduleDates),
  ),
  "schedules.createEventTrigger": method<
    { sessionId: string; topic: string; prompt: string; match?: unknown; quiet: boolean },
    EventTrigger
  >(dated<EventTrigger>(scheduleDates)),
  "schedules.delete": method<{ id: string }, unknown>(),
  "schedules.deleteAgent": method<{ id: string }, boolean>(),
  "schedules.get": method<{ id: string }, DocumentSchedule | null>(
    optional(documentSchedule),
  ),
  "schedules.list": method<NoArgs, DocumentSchedule[]>(each(documentSchedule)),
  "schedules.listAgent": method<{ createdBy: string }, AgentSchedule[]>(
    each(dated<AgentSchedule>(scheduleDates)),
  ),
  "schedules.listEventTriggers": method<NoArgs, EventTrigger[]>(
    each(dated<EventTrigger>(scheduleDates)),
  ),
  "schedules.nextAt": method<NoArgs, Date | null>(optional(seconds)),
  "schedules.update": method<
    {
      id: string;
      cronExpression?: string;
      timezone?: string | null;
      inputs?: Record<string, unknown> | null;
      enabled?: boolean;
    },
    DocumentSchedule | null
  >(optional(documentSchedule)),

  "search.query": method<
    Page & {
      docIds: string[] | null;
      query: string;
      filters?: PropertyFilter[];
      parentId?: string;
      strict?: boolean;
      includeDrafts?: boolean;
      queryEmbedding?: number[];
    },
    { results: SearchResult[]; nextCursor: string | null }
  >((page) => ({
    ...page,
    results: page.results.map(dated<SearchResult>(createdUpdated)),
  })),
  "search.rebuild": method<NoArgs, null>(),
  "search.refreshStaleDocumentIndexes": method<NoArgs, null>(),
  "search.updateDocumentEmbedding": method<{ id: string }, null>(),

  "secrets.delete": method<{ name: string }, boolean>(),
  "secrets.get": method<{ name: string }, SpaceSecret | null>(optional(secret)),
  "secrets.has": method<{ name: string }, boolean>(),
  "secrets.list": method<NoArgs, SpaceSecret[]>(each(secret)),
  "secrets.set": method<
    { name: string; value: string; description?: string | null },
    SpaceSecret
  >(secret),
  "secrets.value": method<{ name: string }, string | null>(),

  "series.declare": method<
    {
      name: string;
      kind: string;
      documentId: string | null;
      windowSeconds?: number;
      retentionDays?: number | null;
      compactAfterSegments?: number;
    },
    { series: SeriesRow; created: boolean }
  >((declared) => ({ ...declared, series: series(declared.series) })),
  "series.delete": method<{ name: string }, boolean>(),
  "series.get": method<{ name: string }, SeriesRow | null>(optional(series)),
  "series.ingest": method<
    { name: string; points: unknown[] },
    { latestTs: number; count: number }
  >(),
  "series.list": method<NoArgs, SeriesRow[]>(each(series)),
  "series.maintain": method<NoArgs, null>(),
  "series.nextMaintenanceAt": method<NoArgs, Date | null>(optional(milliseconds)),
  "series.patch": method<
    { name: string; retentionDays?: number | null; compactAfterSegments?: number },
    SeriesRow | null
  >(optional(series)),
  "series.query": method<
    { name: string; query: unknown; prune?: boolean },
    SeriesQueryResult
  >(),
  "series.readPoints": method<
    Page & {
      name: string;
      from?: number;
      to?: number;
      where?: unknown;
      filter?: string;
      order?: "asc" | "desc";
    },
    { points: SeriesPoint[]; nextCursor: string | null }
  >(),

  "spaces.read": method<NoArgs, StoredSpace | null>(optional(space)),
  "spaces.update": method<
    { name: string; slug: string; preferences?: Record<string, string> },
    StoredSpace | null
  >(optional(space)),
};

export type CoreMethodName = keyof typeof coreMethods;

export type CoreArgs<M extends CoreMethodName> = NonNullable<
  (typeof coreMethods)[M]["args"]
>;

export type CoreResult<M extends CoreMethodName> = ReturnType<
  (typeof coreMethods)[M]["decode"]
>;
