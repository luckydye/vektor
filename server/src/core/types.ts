import type { ChatImage, ChatImageAttachment } from "@vektorapp/agent";
import type { CategoryDocumentSort } from "#documents/categorySort.ts";
import type { DocumentProperties } from "#documents/properties.ts";
import type { ExtensionManifest } from "#extensions/manifest.ts";
import type { RunnerDescription } from "#runners/contract.ts";

export interface StoredDocumentContent {
  documentId: string;
  content: string;
  contentKey: string | null;
}

export interface DocumentMeta {
  id: string;
  slug: string;
  type?: string | null;
  currentRev: number;
  publishedRev: number | null;
  changeSeq: number;
  properties: DocumentProperties;
  propertyTypes?: Record<string, string | null>;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string;
  parentId: string | null;
  readonly: boolean;
  archived: boolean;
  mentionCount?: number;
  locked?: boolean;
  fileUrl?: string;
  fileSize?: number;
}

export interface DocumentWithProperties extends DocumentMeta {
  content?: string;
}

export interface DocumentListing {
  documents: DocumentMeta[];
  total: number;
  nextCursor: string | null;
}

export type DocumentWriteResult = { ok: true; changeSeq: number } | { ok: false };

export type DocumentWriteOutcome =
  | { ok: true; document: DocumentWithProperties }
  | { ok: false; reason: "missing" | "conflict" };

export interface DocumentParentChange {
  documentId: string;
  previousParentId: string | null;
  parentId: string | null;
  changeSeq: number;
}

export type PropertyInit =
  | string
  | string[]
  | number
  | boolean
  | { value: unknown; type?: string | null };

export interface PropertyPatchResult {
  slug: string | null;
  conflict: boolean;
  changeSeq: number | null;
}

export interface BreadcrumbItem {
  id: string;
  slug: string;
  title: string;
  categorySlug?: string;
}

export interface Revision {
  id: string;
  documentId: string;
  rev: number;
  slug: string;
  checksum: string;
  parentRev: number | null;
  message: string | null;
  createdAt: Date;
  createdBy: string;
}

export interface CreateRevisionOptions {
  message?: string;
  parentRev?: number | null;
  kind?: "save" | "checkpoint" | "restore";
  /** Required for canvases, which only their live working set can snapshot. */
  canvasBaseKey?: string;
}

export interface CategoryInput {
  name: string;
  slug: string;
  description?: string;
  color?: string;
  icon?: string;
  documentSort?: CategoryDocumentSort;
  documentLimit?: number;
}

export interface Category extends CategoryInput {
  id: string;
  order: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface Comment {
  id: string;
  parentId: string | null;
  type: string;
  archived: boolean;
  content: string | null;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string;
  resourceType: string | null;
  resourceId: string | null;
  reference: string | null;
}

export type AuditEvent =
  | "view"
  | "comment"
  | "save"
  | "publish"
  | "unpublish"
  | "restore"
  | "archive"
  | "delete"
  | "acl_grant"
  | "acl_revoke"
  | "create"
  | "lock"
  | "unlock"
  | "property_update"
  | "property_delete";

export interface AuditDetails {
  ip?: string;
  userAgent?: string;
  referrer?: string;
  message?: string;
  previousValue?: string;
  newValue?: string;
  permission?: string;
  propertyKey?: string;
  propertyType?: string;
  commentId?: string;
  parentId?: string | null;
  reference?: string | null;
  targetUserId?: string;
  targetGroupId?: string;
  targetName?: string;
  resourceType?: string;
  resourceId?: string;
  parentRev?: number | null;
}

export interface AuditLog {
  id: number;
  docId: string;
  revisionId: number | null;
  userId: string | null;
  event: string;
  details: string | null;
  attribution: string | null;
  createdAt: Date;
}

export interface EmailNotificationInit {
  kind:
    | "document_published"
    | "document_mention"
    | "comment_created"
    | "comment_mention"
    | "job_notification";
  sourceId: string;
  documentId: string;
  publishedRevision?: number | null;
  previousPublishedRevision?: number | null;
  actorId: string;
}

export interface EmailNotificationOutbox {
  id: string;
  kind: string;
  sourceId: string;
  documentId: string;
  publishedRevision: number | null;
  previousPublishedRevision: number | null;
  actorId: string;
  recipientUserId: string;
  status: string;
  attempts: number;
  availableAt: Date;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
  sentAt: Date | null;
}

export interface WorkflowSchedule {
  id: string;
  documentId: string | null;
  prompt: string | null;
  sessionId: string | null;
  cronExpression: string | null;
  sourceDocumentId: string | null;
  propertyKey: string | null;
  topic: string | null;
  eventMatch: string | null;
  quiet: boolean;
  timezone: string | null;
  inputs: string | null;
  enabled: boolean;
  nextRunAt: Date | null;
  lastRunAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string;
}

export type DocumentSchedule = WorkflowSchedule & {
  documentId: string;
  cronExpression: string;
};

export type AgentSchedule = WorkflowSchedule & { prompt: string };

export type EventTrigger = AgentSchedule & { topic: string; sessionId: string };

export type RunStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export interface StoredRun {
  status: RunStatus;
  spaceId: string;
  documentId: string;
  initiatedByUserId: string | null;
  sourceExtensionId: string | null;
  runtimeInputs: Record<string, unknown>;
  resultArtifactPath: string | null;
  error: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
}

export interface SpaceRunner {
  id: string;
  name: string;
  url: string;
  description: RunnerDescription;
  createdBy: string;
  createdAt: Date;
}

export interface SpaceSecret {
  name: string;
  description: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  lastUsedAt: Date | null;
}

export interface OAuthIntegrationConnection {
  id: string;
  provider: string;
  userId: string;
  externalAccountId: string;
  externalUsername: string | null;
  instanceUrl: string | null;
  clientId: string | null;
  aiModel: string | null;
  scope: string | null;
  accessTokenExpiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  lastUsedAt: Date | null;
}

export interface OAuthIntegrationCredential extends OAuthIntegrationConnection {
  accessToken: string;
  refreshToken: string | null;
}

export interface OAuthIntegrationTokenSet {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
  scope: string | null;
}

export interface SeriesRow {
  id: string;
  name: string;
  kind: string;
  documentId: string | null;
  windowSeconds: number;
  retentionDays: number | null;
  compactAfterSegments: number;
  compactingAt: number | null;
  oldestWindow: number | null;
  pointCount: number;
  byteCount: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string;
}

export interface FileIndexEntry {
  referenceId: string | null;
  originalName: string | null;
  mimeType: string | null;
}

export interface FileRow {
  path: string;
  referenceId: string | null;
  originalName: string | null;
  mimeType: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  url: string | null;
  updatedAt: number | null;
  extractedText: string | null;
}

export interface PendingFileText {
  path: string;
  originalName: string;
  mimeType: string | null;
}

export interface QuotaUsage {
  key: string;
  used: number;
  limit: number | null;
  periodStart: string | null;
}

export interface StoredSpace {
  id: string;
  name: string;
  slug: string;
  createdBy: string;
  preferences: Record<string, string>;
  createdAt: Date;
  updatedAt: Date;
}

export interface AclGrantee {
  userId?: string;
  groupId?: string;
  targetName?: string;
}

export interface AclEntry {
  resourceType: string;
  resourceId: string;
  userId?: string;
  groupId?: string;
  permission: string;
  createdAt: Date;
  updatedAt: Date;
  kind?: string | null;
}

export interface AclRow {
  resourceType: string;
  resourceId: string;
  userId: string | null;
  groupId: string | null;
  permission: string;
  createdAt: Date;
  updatedAt: Date;
  name: string | null;
  kind: string | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdBy: string | null;
  revokedAt: Date | null;
}

/** A credential's row with its hashed secret, which only validation returns. */
export type CredentialRow = AclRow & { secret?: string };

export interface DocumentAccessGrant {
  resourceType: string;
  resourceId: string;
  inherited: boolean;
  resourceLabel?: string;
  permission: string;
  createdAt: Date;
}

export interface TokenResource {
  resourceType: string;
  resourceId: string;
  userId: string | null;
  permission: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface AccessTokenSummary {
  id: string;
  name: string | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  createdBy: string | null;
  revokedAt: Date | null;
}

export interface ShareLinkSummary extends AccessTokenSummary {
  resourceType: string;
  resourceId: string;
  hasPassword: boolean;
}

export type ChatSessionSource = "chat" | "job";
export type ChatVisibility = "space" | "private";
export type ChatAccess = "viewer" | "editor";

export interface NewChatSession {
  title: string;
  source: ChatSessionSource;
  visibility: ChatVisibility;
  access: ChatAccess;
  rolePrompt: string | null;
  avatar: string | null;
  managedBy: string | null;
  parentSessionId: string | null;
  threadRootSeq: number | null;
  /** Key of the runner whose agent answers its messages; the server's own agent does without one. */
  runner?: string | null;
}

/** Chat timestamps stay epoch milliseconds, unlike every other row's. */
export interface StoredChatSession extends NewChatSession {
  id: string;
  spaceId: string;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  memory: string;
  memoryThroughSeq: number;
  repliedThroughSeq: number;
  archived: boolean;
  runner: string | null;
}

export type ChatSessionSummary = Omit<
  StoredChatSession,
  "memory" | "memoryThroughSeq" | "repliedThroughSeq"
>;

export type ChatChannelListing = StoredChatSession & {
  threadCount: number;
  unreadCount: number;
  lastMessageSeq: number | null;
  lastMessageAt: number | null;
  lastMessagePreview: string | null;
  lastMessageAuthorId: string | null;
};

export type SubagentOutcome = "finished" | "failed" | "stopped";

export interface ChatAttachment {
  key: string;
  url: string;
  name: string;
  type: string;
  size: number;
  isImage: boolean;
}

export interface ChatDocumentChange {
  id: string;
  title?: string;
  slug?: string;
  properties?: Record<string, string | null>;
}

interface ChatMessageMetadata {
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  thinking?: string | null;
  images?: ChatImage[];
  imageAttachments?: ChatImageAttachment[];
  toolName?: string;
  documents?: ChatDocumentChange[];
  attachments?: ChatAttachment[];
  isError?: boolean;
  stopped?: true;
  documentId?: string;
  timeZone?: string;
  idAliases?: Record<string, string>;
  event?: { source: string; sentBy: string; data?: unknown };
  fromBot?: string;
  /** The person whose request a bot passed on, so that the answer may use their accounts. */
  onBehalfOf?: string;
  quiet?: boolean;
  roleApplied?: { callId: string };
  interrupted?: true;
  restart?: true;
  /** @deprecated Only on rows from before runner agents became subagents. */
  agent?: string;
}

export interface StoredChatMessage {
  seq: number;
  sessionId: string;
  role: "user" | "assistant" | "tool";
  authorId: string | null;
  content: string;
  visible: boolean;
  metadata: ChatMessageMetadata;
  createdAt: number;
}

export interface NewChatMessage {
  role: StoredChatMessage["role"];
  authorId?: string | null;
  content: string;
  visible?: boolean;
  metadata?: ChatMessageMetadata;
  pending?: boolean;
}

export type SearchResult = DocumentMeta & {
  rank: number;
  snippet: string;
};

interface PropertyValueFilter {
  key: string;
  value: string | null;
}

interface PropertyRangeFilter {
  key: string;
  from?: string;
  before?: string;
}

export type PropertyFilter = PropertyValueFilter | PropertyRangeFilter;

export type ExtensionSource = "upload" | "marketplace" | "system";

export interface Extension {
  id: string;
  manifest: ExtensionManifest;
  enabled: boolean;
  source: ExtensionSource;
  sourceRef: string | null;
  sourcePublisher: string | null;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string;
}

/** A package an update replaced; `restoreVersion` installs it again. */
export interface ExtensionVersion {
  id: number;
  manifest: ExtensionManifest;
  source: ExtensionSource;
  replacedAt: Date;
}

/** A package waiting for review. Nothing runs from it but its preview. */
export interface ExtensionDraft {
  id: string;
  manifest: ExtensionManifest;
  updatedAt: Date;
  createdBy: string;
}

export interface ExtensionManifestLoadError {
  id: string;
  error: string;
}
