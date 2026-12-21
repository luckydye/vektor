type AnyArgs = Record<string, unknown>;

interface MethodSpec<A extends AnyArgs = AnyArgs, R = unknown> {
  args: A;
  result: R;
}

/**
 * Compile-time registry of all Rust core dispatch methods
 * (`server/native/core/src/dispatch/*.rs`).
 */
export interface CoreMethodMap {
  // access
  "access.createShareLink": MethodSpec;
  "access.createToken": MethodSpec;
  "access.deleteToken": MethodSpec<{ id: string }, boolean>;
  "access.document": MethodSpec;
  "access.getShareLink": MethodSpec;
  "access.getToken": MethodSpec;
  "access.grant": MethodSpec;
  "access.grantTokenAccess": MethodSpec;
  "access.hasCredentialGrant": MethodSpec;
  "access.list": MethodSpec;
  "access.listTokenResources": MethodSpec;
  "access.markShareLinkUsed": MethodSpec;
  "access.revoke": MethodSpec;
  "access.revokeShareLink": MethodSpec;
  "access.revokeToken": MethodSpec;
  "access.shareLinks": MethodSpec;
  "access.tokens": MethodSpec;
  "access.tokensCreatedBy": MethodSpec;
  "access.touchToken": MethodSpec;
  "access.validateShareLink": MethodSpec;
  "access.validateToken": MethodSpec;

  // acl
  "acl.categoryIdsForDocumentIds": MethodSpec;
  "acl.denyFeature": MethodSpec;
  "acl.documentAncestorIds": MethodSpec;
  "acl.documentDescendantIds": MethodSpec;
  "acl.documentIdsForCategoryRoots": MethodSpec;
  "acl.documentParentMap": MethodSpec;
  "acl.findResourceScopedGrant": MethodSpec;
  "acl.getResourceScopedGrantees": MethodSpec;
  "acl.grant": MethodSpec;
  "acl.grantFeature": MethodSpec;
  "acl.listAllRolePermissions": MethodSpec;
  "acl.listFeaturePermissions": MethodSpec;
  "acl.listGrantLevels": MethodSpec;
  "acl.listLiveFeatureGrants": MethodSpec;
  "acl.listLiveGrants": MethodSpec;
  "acl.listLiveGrantsOn": MethodSpec;
  "acl.listUserPermissions": MethodSpec;
  "acl.revoke": MethodSpec;
  "acl.revokeAllUserGrants": MethodSpec;
  "acl.revokeFeature": MethodSpec;
  "acl.spaceGrantees": MethodSpec;
  "acl.tokenIssuerId": MethodSpec;

  // ai
  "ai.reserveTokens": MethodSpec;
  "ai.settleTokens": MethodSpec;
  "ai.setWeeklyTokenLimit": MethodSpec;
  "ai.usage": MethodSpec;

  // audit
  "audit.contributorIds": MethodSpec;
  "audit.create": MethodSpec;
  "audit.document": MethodSpec;
  "audit.list": MethodSpec;

  // canvas
  "canvas.baseKey": MethodSpec<{ documentId: string }, string>;
  "canvas.commitBaseKey": MethodSpec;
  "canvas.garbage": MethodSpec<{ documentId: string }, number>;
  "canvas.migrate": MethodSpec<Record<string, never>, null>;
  "canvas.readSnapshot": MethodSpec<{ documentId: string }, unknown>;
  "canvas.storeContent": MethodSpec;

  // categories
  "categories.create": MethodSpec;
  "categories.delete": MethodSpec<{ id: string }, boolean>;
  "categories.get": MethodSpec;
  "categories.getBySlug": MethodSpec;
  "categories.list": MethodSpec;
  "categories.reorder": MethodSpec<{ categoryIds: string[] }, boolean>;
  "categories.update": MethodSpec;

  // chat
  "chat.append": MethodSpec;
  "chat.channels": MethodSpec;
  "chat.countChannelsCreatedBy": MethodSpec;
  "chat.countConsecutiveBotMessages": MethodSpec;
  "chat.countManagedBots": MethodSpec;
  "chat.create": MethodSpec;
  "chat.delete": MethodSpec;
  "chat.get": MethodSpec;
  "chat.isArchived": MethodSpec;
  "chat.lastUserSeq": MethodSpec;
  "chat.listAfter": MethodSpec;
  "chat.listForToolCall": MethodSpec;
  "chat.markRead": MethodSpec;
  "chat.message": MethodSpec;
  "chat.messages": MethodSpec;
  "chat.restoreInterrupted": MethodSpec;
  "chat.revert": MethodSpec;
  "chat.settlePending": MethodSpec;
  "chat.threads": MethodSpec;
  "chat.updateChannel": MethodSpec;
  "chat.updateState": MethodSpec;

  // comments
  "comments.archive": MethodSpec;
  "comments.archiveMany": MethodSpec;
  "comments.create": MethodSpec;
  "comments.get": MethodSpec;
  "comments.list": MethodSpec;
  "comments.threadParticipants": MethodSpec;
  "comments.updateReferences": MethodSpec;

  // documents
  "documents.allByCategories": MethodSpec;
  "documents.archive": MethodSpec;
  "documents.authState": MethodSpec;
  "documents.breadcrumbs": MethodSpec;
  "documents.children": MethodSpec;
  "documents.content": MethodSpec;
  "documents.create": MethodSpec;
  "documents.delete": MethodSpec;
  "documents.deleteRow": MethodSpec;
  "documents.deleteSpilledContent": MethodSpec;
  "documents.findByProperty": MethodSpec;
  "documents.generateUniqueSlug": MethodSpec;
  "documents.get": MethodSpec;
  "documents.getByIds": MethodSpec;
  "documents.getBySlug": MethodSpec;
  "documents.isReadonly": MethodSpec;
  "documents.list": MethodSpec;
  "documents.listArchived": MethodSpec;
  "documents.listPinned": MethodSpec;
  "documents.nextChangeSeq": MethodSpec;
  "documents.patchProperties": MethodSpec;
  "documents.properties": MethodSpec;
  "documents.restore": MethodSpec;
  "documents.setParent": MethodSpec;
  "documents.storeContent": MethodSpec;
  "documents.touch": MethodSpec;
  "documents.touchMany": MethodSpec;
  "documents.update": MethodSpec;

  // email
  "email.claimDue": MethodSpec;
  "email.deleteDocumentPreferences": MethodSpec;
  "email.insertNotifications": MethodSpec;
  "email.isMuted": MethodSpec;
  "email.markSent": MethodSpec;
  "email.markSkipped": MethodSpec;
  "email.mutedUserIds": MethodSpec;
  "email.nextAt": MethodSpec;
  "email.outboxForDocument": MethodSpec;
  "email.retry": MethodSpec;
  "email.setMuted": MethodSpec;

  // extensions
  "extensions.create": MethodSpec;
  "extensions.delete": MethodSpec;
  "extensions.findForRoute": MethodSpec;
  "extensions.get": MethodSpec;
  "extensions.list": MethodSpec;
  "extensions.listWithErrors": MethodSpec;
  "extensions.package": MethodSpec;
  "extensions.setEnabled": MethodSpec;
  "extensions.update": MethodSpec;

  // files
  "files.delete": MethodSpec;
  "files.get": MethodSpec;
  "files.getMany": MethodSpec;
  "files.imageDimensions": MethodSpec;
  "files.set": MethodSpec;

  // oauth
  "oauth.consumeState": MethodSpec;
  "oauth.createState": MethodSpec;
  "oauth.credential": MethodSpec;
  "oauth.delete": MethodSpec;
  "oauth.get": MethodSpec;
  "oauth.getByExternalAccount": MethodSpec;
  "oauth.list": MethodSpec;
  "oauth.setAiModel": MethodSpec;
  "oauth.updateTokens": MethodSpec;
  "oauth.upsert": MethodSpec;

  // preferences
  "preferences.get": MethodSpec;
  "preferences.profile": MethodSpec;
  "preferences.set": MethodSpec;
  "preferences.setProfile": MethodSpec;
  "preferences.setUser": MethodSpec;
  "preferences.user": MethodSpec;

  // properties
  "properties.insertUnique": MethodSpec;
  "properties.listValues": MethodSpec;
  "properties.renameColumn": MethodSpec;
  "properties.triggerKeys": MethodSpec;

  // revisions
  "revisions.canvasBaseKey": MethodSpec;
  "revisions.create": MethodSpec;
  "revisions.deleteSnapshots": MethodSpec;
  "revisions.get": MethodSpec;
  "revisions.getContent": MethodSpec;
  "revisions.getMetadata": MethodSpec;
  "revisions.latestCreatedAt": MethodSpec;
  "revisions.list": MethodSpec;
  "revisions.restore": MethodSpec;

  // runners
  "runners.create": MethodSpec;
  "runners.delete": MethodSpec<{ id: string }, boolean>;
  "runners.list": MethodSpec;
  "runners.listWithSecrets": MethodSpec;
  "runners.setDescription": MethodSpec;

  // runs
  "runs.cancel": MethodSpec;
  "runs.create": MethodSpec;
  "runs.drainLogs": MethodSpec;
  "runs.ensureRecovered": MethodSpec;
  "runs.error": MethodSpec;
  "runs.finalize": MethodSpec;
  "runs.flushLogs": MethodSpec;
  "runs.get": MethodSpec;
  "runs.latestForDoc": MethodSpec;
  "runs.list": MethodSpec;
  "runs.log": MethodSpec;
  "runs.start": MethodSpec;
  "runs.status": MethodSpec;
  "runs.writeResult": MethodSpec;

  // schedules
  "schedules.claimDue": MethodSpec;
  "schedules.create": MethodSpec;
  "schedules.createAgent": MethodSpec;
  "schedules.createEventTrigger": MethodSpec;
  "schedules.delete": MethodSpec;
  "schedules.deleteAgent": MethodSpec;
  "schedules.get": MethodSpec;
  "schedules.list": MethodSpec;
  "schedules.listAgent": MethodSpec;
  "schedules.listEventTriggers": MethodSpec;
  "schedules.nextAt": MethodSpec;
  "schedules.renameProperty": MethodSpec;
  "schedules.syncProperty": MethodSpec;
  "schedules.update": MethodSpec;

  // search
  "search.query": MethodSpec;
  "search.readDocumentIndexSource": MethodSpec;
  "search.readDocumentType": MethodSpec;
  "search.readIndexableDocumentIds": MethodSpec;
  "search.readStaleIndexDocumentIds": MethodSpec;
  "search.rebuild": MethodSpec<Record<string, never>, null>;
  "search.refreshStaleDocumentIndexes": MethodSpec<Record<string, never>, null>;
  "search.updateDocumentEmbedding": MethodSpec<{ id: string }, null>;
  "search.writeDocumentIndex": MethodSpec;

  // secrets
  "secrets.delete": MethodSpec;
  "secrets.get": MethodSpec;
  "secrets.has": MethodSpec;
  "secrets.list": MethodSpec;
  "secrets.set": MethodSpec;
  "secrets.value": MethodSpec;

  // series
  "series.append": MethodSpec;
  "series.declare": MethodSpec;
  "series.delete": MethodSpec<{ name: string }, boolean>;
  "series.get": MethodSpec;
  "series.ingest": MethodSpec;
  "series.list": MethodSpec;
  "series.maintain": MethodSpec<Record<string, never>, null>;
  "series.nextMaintenanceAt": MethodSpec<Record<string, never>, number | null>;
  "series.patch": MethodSpec;
  "series.query": MethodSpec;
  "series.readPoints": MethodSpec;
  "series.recordAppend": MethodSpec;
  "series.require": MethodSpec;

  // spaces
  "spaces.read": MethodSpec;
  "spaces.update": MethodSpec;
}

export type CoreMethodName = keyof CoreMethodMap;
