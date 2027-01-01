import { acpHttpClient } from "@vektorapp/agent/acp";
import {
  CanvasCatchUpRefused,
  type CanvasJoined,
  type CanvasOutbox,
  type CanvasTransport,
  drainCanvasTransport,
} from "@vektorapp/canvas";
import { applyUpdate, encodeStateAsUpdate, encodeStateVector, Doc as YDoc } from "yjs";
import type { Attribution } from "#acl/apps.ts";
import type { PublicUserAppearance } from "#cosmetics/types.ts";
import type { CategoryDocumentSort } from "#documents/categorySort.ts";
import type { DocumentProperties } from "#documents/properties.ts";
import type { AppBundle } from "#extensions/app/bundle.ts";
import type { AppPermission } from "#extensions/app/permissions.ts";
import {
  type CanvasFlushedPayload,
  type CanvasReloadPayload,
  decodeBase64,
  decodeCanvasOps,
  encodeCanvasOps,
  type PresenceJoinPayload,
  type PresenceLeaveMessage,
  type PresenceMessage,
  type PresenceSnapshotMessage,
  type PresenceUpdateMessage,
  type PresenceUpdatePayload,
  type PresenceUser,
  type RealtimeAccessChangedMessage,
  type RealtimeErrorPayload,
  type RealtimeEventMessage,
  type RealtimeTopic,
  realtimeTopics,
  type SyncCursor,
  WS_CLOSE_FORBIDDEN,
  WS_CLOSE_UNAUTHORIZED,
  WS_PING,
  WS_PONG,
  WsMsgType,
  wsDecode,
  wsDecodeDocumentFrame,
  wsDecodeJson,
  wsDecodeYjsUpdate,
  wsEncode,
  wsEncodeDocumentFrame,
  wsEncodeYjsUpdate,
  type YjsJoinPayload,
  type YjsPersistedPayload,
  type YjsRoomGenerationPayload,
} from "#realtime/protocol.ts";
import type { RunnerDescription } from "#runners/contract.ts";
import type { NodeSummary } from "#runners/nodes/protocol.ts";
import type { SeriesPoint } from "#series/format.ts";
import type { SeriesPredicate } from "#series/predicates.ts";
import type { SeriesQuery, SeriesQueryResult } from "#series/query.ts";
import { DocumentCache } from "./DocumentCache.ts";
import { type CachedList, ListCache } from "./ListCache.ts";
import type { ObjectOperation } from "./ObjectDb.ts";
import { Outbox, type OutboxEntry, type OutboxOwner } from "./Outbox.ts";
import { setConnectionState, setPendingEdits, setRejectedEdits } from "./syncStatus.ts";
import { type TextSnapshot, type TextTracker, trackText } from "./textOutbox.ts";

export type RunnerSummary = {
  id: string;
  name: string;
  url: string;
  description: RunnerDescription;
  createdBy: string;
  createdAt: string;
};

export interface User {
  id: string;
  name: string;
  email: string;
  image?: string | null;
  appearance?: PublicUserAppearance;
}

export interface CurrentUser extends User {
  canCreateSpace: boolean;
  adminGroups: string[];
  isAdmin: boolean;
}

export interface InstanceUser {
  id: string;
  name: string;
  email: string;
  image?: string | null;
  groups: string[];
  createdAt: Date | string;
}

export interface Space {
  id: string;
  name: string;
  slug: string;
  createdBy: string;
  preferences: Record<string, string>;
  userPreferences?: Record<string, string>;
  createdAt: Date | string;
  updatedAt: Date | string;
  userRole?: string;
  memberCount?: number;
  adminAccess?: boolean;
}

export interface SpaceMember {
  userId?: string;
  groupId?: string;
  role: string;
  joinedAt: Date | string;
  user?: User;
}

export interface Document {
  id: string;
  slug: string;
  type?: string | null;
  content: string;
  currentRev: number;
  publishedRev: number | null;
  changeSeq?: number;
  readonly?: boolean;
  archived?: boolean;
  parentId?: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  createdBy: string;
  updatedBy: string;
  fileUrl?: string;
  fileSize?: number;
}

export interface DocumentWithProperties extends Document {
  properties: DocumentProperties;
  propertyTypes?: Record<string, string | null>;
  mentionCount?: number;
  headerImageAspectRatio?: number | null;
  locked?: boolean;
}

interface DocumentContributor {
  userId: string;
  name: string;
  image?: string | null;
}

export interface Revision {
  id: string;
  documentId: string;
  rev: number;
  slug: string;
  checksum: string;
  parentRev: number | null;
  message: string | null;
  createdAt: Date | string;
  createdBy: string;
}

export type RevisionWithContent = Partial<Revision> &
  Pick<Revision, "rev"> & { content: string };

export interface RevisionMetadata {
  id: string;
  documentId: string;
  rev: number;
  slug: string;
  checksum: string;
  parentRev: number | null;
  message: string | null;
  createdAt: Date | string;
  createdBy: string;
}

export interface Category {
  id: string;
  name: string;
  slug: string;
  description?: string;
  color?: string;
  icon?: string;
  documentSort?: CategoryDocumentSort;
  documentLimit?: number;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface CategoriesListResponse {
  categories: Category[];
  hasHiddenCategories: boolean;
}

export interface Connection {
  id: string;
  label: string;
  url?: string;
  icon?: string;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface WorkflowSchedule {
  id: string;
  documentId: string;
  cronExpression: string;
  timezone: string | null;
  inputs: Record<string, unknown>;
  enabled: boolean;
  nextRunAt: Date | string | null;
  lastRunAt: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  createdBy: string;
}

type WorkflowRunState = "pending" | "running" | "completed" | "failed" | "cancelled";

export interface WorkflowArtifact {
  key: string;
  url: string;
}

export interface WorkflowRunStatus {
  runId?: string;
  documentId?: string;
  status: WorkflowRunState;
  createdAt?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  sourceExtensionId?: string | null;
  runtimeInputs?: Record<string, unknown>;
  error: string | null;
  resultArtifact: WorkflowArtifact | null;
}

interface SeriesInfo {
  id: string;
  name: string;
  kind: "gps" | "log" | "metric";
  documentId: string | null;
  windowSeconds: number;
  retentionDays: number | null;
  compactAfterSegments: number;
  pointCount: number;
  byteCount: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export interface ExtensionRouteMenuItem {
  title: string;
  icon?: string;
}

export type DeprecatedPageExtensionPlacement = "page";

export interface ExtensionRoute {
  path: string;
  title?: string;
  description?: string;
  menuItem?: ExtensionRouteMenuItem;
  placements?: Array<
    | "standalone"
    | "inline"
    | "document"
    | "database"
    | "workflow"
    | "panel"
    | "home"
    | DeprecatedPageExtensionPlacement
  >;
}

interface ExtensionJobField {
  type: string;
  required?: boolean;
}

interface ExtensionJobInfo {
  id: string;
  name: string;
  inputs?: Record<string, ExtensionJobField>;
  outputs?: Record<string, ExtensionJobField>;
}

export type ExtensionSource = "upload" | "marketplace" | "system";

export interface ExtensionUiComponent {
  tag: string;
  route: string;
  description?: string;
  props?: Record<string, string>;
}

export interface ExtensionInfo {
  id: string;
  name: string;
  version: string;
  description?: string;
  enabled: boolean;
  source: ExtensionSource;
  sourceRef: string | null;
  sourcePublisher: string | null;
  entries: {
    frontend?: string;
    view?: string;
    app?: string;
  };
  permissions?: AppPermission[];
  routes?: ExtensionRoute[];
  uiComponents?: ExtensionUiComponent[];
  jobs?: ExtensionJobInfo[];
  createdAt: Date | string;
  updatedAt: Date | string;
  createdBy: string;
}

export interface ExtensionDraftInfo {
  id: string;
  name: string;
  version: string;
  description?: string;
  updatedAt: string;
  createdBy: string;
}

export type ExtensionDraftBundle = AppBundle & { canApply: boolean };

export interface ExtensionVersionInfo {
  id: number;
  version: string;
  source: ExtensionSource;
  replacedAt: string;
}

interface StoreCapabilities {
  views: boolean;
  jobs: boolean;
  integrations: boolean;
}

export interface StoreExtension {
  id: string;
  name: string;
  description?: string;
  version: string;
  publisher: string;
  categories: string[];
  keywords: string[];
  icon?: string;
  homepage?: string;
  repository?: string;
  license?: string;
  capabilities: StoreCapabilities;
  size: number;
  sha256: string;
  publishedAt: string;
}

interface StoreExtensionVersion {
  version: string;
  size: number;
  sha256: string;
  publishedAt: string;
  manifest: {
    routes: Array<{ path: string; title?: string; description?: string }>;
    jobs: Array<{ id: string; name?: string }>;
    integrations: Array<{ id: string; label?: string; description?: string }>;
  };
}

interface StoreExtensionDetail extends StoreExtension {
  latest: string;
  about: string | null;
  screenshots: string[];
  versions: StoreExtensionVersion[];
}

export interface StoreCatalogue {
  enabled: boolean;
  registry: string | null;
  generatedAt?: string;
  extensions: StoreExtension[];
}

export interface ExtensionManifestError {
  id: string;
  error: string;
}

export interface AccessToken {
  id: string;
  name: string;
  expiresAt: Date | string | null;
  lastUsedAt: Date | string | null;
  createdAt: Date | string;
  createdBy: string;
  revokedAt: Date | string | null;
  resources?: Array<{
    resourceType: string;
    resourceId: string;
    permission: string;
  }>;
}

export interface PersonalAccessToken extends AccessToken {
  spaceId: string;
  spaceName: string;
}

export interface ShareLink {
  id: string;
  name: string | null;
  resourceType: string;
  resourceId: string;
  hasPassword: boolean;
  expiresAt: Date | string | null;
  lastUsedAt: Date | string | null;
  createdAt: Date | string;
  createdBy: string | null;
  revokedAt: Date | string | null;
  resource?: {
    title: string;
    slug: string;
    archived: boolean;
  } | null;
}

export interface PermissionEntry {
  type: "role" | "feature";
  permission: {
    resourceType?: PermissionResourceType;
    resourceId?: string;
    userId?: string;
    groupId?: string;
    permission: string;
    createdAt?: string | Date;
    updatedAt?: string | Date;
    kind?: string | null;
  };
}

/** An open offer of a role on a space, as its owners see it. */
export interface SpaceInvitation {
  id: string;
  email: string;
  permission: string;
  createdAt: string;
}

/** The same offer, as the person invited sees it. */
export interface ReceivedInvitation {
  id: string;
  role: string;
  invitedBy: string | null;
  space: { id: string; name: string; slug: string; color?: string; logoSvg?: string };
}

export interface DocumentAccessGrant {
  resourceType: PermissionResourceType;
  resourceId: string;
  inherited: boolean;
  resourceLabel?: string;
  permission: string;
  createdAt?: string | Date;
}

export interface DocumentAccessEntry {
  userId?: string;
  groupId?: string;
  permission: string;
  via: DocumentAccessGrant;
  grants: DocumentAccessGrant[];
}

type PermissionResourceType =
  | "space"
  | "document"
  | "document_tree"
  | "category"
  | "extension"
  | "feature";

export interface SpaceSecret {
  name: string;
  description: string | null;
  createdBy: string;
  createdAt: Date | string;
  updatedAt: Date | string;
  lastUsedAt: Date | string | null;
}

export interface QuotaLimit {
  key: string;
  title: string;
  description: string;
  scope: string;
  unit: string;
  period: string | null;
  used: number;
  limit: number | null;
  override: number | null;
  maxLimit: number | null;
  source: string;
  editable: boolean;
  periodStart: string | null;
}

export interface SpaceLimits {
  quotas: QuotaLimit[];
}

export type OAuthIntegrationProvider = string;

interface IntegrationProxyResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
}

export interface OAuthIntegrationConnection {
  provider: OAuthIntegrationProvider;
  label: string;
  description: string | null;
  extensionId: string;
  configured: boolean;
  missingConfig: string[];
  connected: boolean;
  externalAccountId: string | null;
  externalUsername: string | null;
  instanceUrl: string | null;
  pastesRedirect: boolean;
  manageUrl: string | null;
  aiModelsPath: string | null;
  aiModel: string | null;
  scopes: string[];
  accessTokenExpiresAt: Date | string | null;
  createdAt: Date | string | null;
  updatedAt: Date | string | null;
  lastUsedAt: Date | string | null;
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
}

export interface GitTreeEntry {
  name: string;
  path: string;
  type: "blob" | "tree";
  size: number | null;
}

interface GitCommit {
  oid: string;
  shortOid: string;
  subject: string;
  author: string;
  authoredAt: string;
  parents: string[];
}

export interface AuditLog {
  id: string;
  docId: string;
  revisionId?: number | null;
  userId?: string | null;
  event: AuditEvent;
  details?: AuditDetails | null;
  attribution?: Attribution | null;
  credential?: { name: string | null; createdBy: string | null } | null;
  createdAt: Date | string;
  userName?: string | null;
}

export interface PropertyInfo {
  name: string;
  type: string | null;
}

export type DocumentPropertyPatchValue =
  | string
  | string[]
  | number
  | boolean
  | null
  | { value: string | string[] | number | boolean | null; type?: string | null };

export interface PropertyFilter {
  key: string;
  value: string | null;
}

export interface SearchResult {
  id: string;
  slug: string;
  type?: string | null;
  content: string;
  properties: DocumentProperties;
  createdAt: string;
  updatedAt: string;
  userId: string;
  parentId: string | null;
  rank: number;
  snippet: string;
  fileUrl?: string;
  fileSize?: number;
}

export type CrossSpaceSearchResult = SearchResult & {
  spaceId: string;
  spaceName: string;
  spaceSlug: string;
};

export interface Comment {
  id: string;
  resourceType: string | null;
  resourceId: string | null;
  content: string;
  reference: string | null;
  parentId: string | null;
  type: string;
  createdAt: Date | string;
  createdBy: string;
  updatedAt: Date | string;
  createdByUser?: {
    id: string;
    name: string | null;
    image: string | null;
  } | null;
  replying?: boolean;
}

export interface ChatDocumentRef {
  id: string;
  title?: string;
  slug?: string;
  properties?: Record<string, string | null>;
}

export interface AIChatMessage {
  role:
    | "user"
    | "assistant"
    | "system"
    | "tool"
    | "status"
    | "thinking"
    | "screen"
    | "proposal"
    | "approval"
    | "connect"
    | "task";
  /** What a subagent works on in a thread; with its outcome, on the message that reports it. */
  task?: {
    threadId: string;
    title: string;
    outcome?: "finished" | "failed" | "stopped";
  };
  /** Set on a message that a bot wrote to a bot. */
  fromBot?: boolean;
  /** @deprecated Only on messages from before runner agents became subagents. */
  agent?: string;
  /** Whose account the bot asked to be connected. */
  connect?: { provider: string; label: string; userId: string };
  approval?: {
    id: string;
    action: string;
    details: string;
    expiresAt: number;
    outcome?: {
      decision: "approved" | "denied" | "timed_out" | "cancelled";
      by: string | null;
    };
  };
  proposal?: {
    callId: string;
    rolePrompt: string;
    previous?: string | null;
    applied?: { by: string | null; at: number };
  };
  content: string;
  timestamp: number;
  seq?: number;
  authorId?: string | null;
  eventFields?: Array<{ label: string; value: string }>;
  quiet?: boolean;
  screen?: { spaceId: string; sessionId: string; runner: string };
  documents?: ChatDocumentRef[];
  toolName?: string;
  toolCallId?: string;
  toolPhase?: "call" | "result";
  isError?: boolean;
  stopped?: boolean;
  attachments?: Array<{
    key: string;
    url: string;
    name: string;
    type: string;
    size: number;
    isImage: boolean;
  }>;
}

export type ChatSessionSource = "chat" | "job";

export interface ChatSession {
  id: string;
  title: string;
  spaceId: string;
  source: ChatSessionSource;
  visibility: "space" | "private";
  access: "viewer" | "editor";
  rolePrompt: string | null;
  avatar: string | null;
  managedBy: string | null;
  archived: boolean;
  createdBy: string;
  parentSessionId: string | null;
  threadRootSeq: number | null;
  createdAt: number;
  updatedAt: number;
  running: boolean;
  queued?: string[];
  threadCount?: number;
  messageCount?: number;
  unreadCount?: number;
  lastMessageSeq?: number | null;
  lastMessageAt?: number | null;
  lastMessagePreview?: string | null;
  lastMessageAuthorId?: string | null;
}

export interface ChatMessageRow {
  seq: number;
  sessionId: string;
  role: "user" | "assistant" | "tool";
  authorId: string | null;
  content: string;
  visible: boolean;
  metadata: {
    tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
    tool_call_id?: string;
    toolName?: string;
    documents?: ChatDocumentRef[];
    thinking?: string | null;
    attachments?: AIChatMessage["attachments"];
    isError?: boolean;
    stopped?: true;
    documentId?: string;
    timeZone?: string;
    event?: { source: string; sentBy: string; data?: unknown };
    fromBot?: string;
    quiet?: boolean;
    roleApplied?: { callId: string };
    agent?: string;
  };
  createdAt: number;
}

type NewChatSession =
  | {
      visibility: "space" | "private";
      title: string;
      avatar?: string;
      rolePrompt?: string;
      access?: "viewer" | "editor";
    }
  | {
      visibility?: "space" | "private";
      parentSessionId: string;
      threadRootSeq: number;
    };

const REALTIME_IDLE_GRACE_MS = 2_000;

const REALTIME_PING_INTERVAL_MS = 25_000;
const REALTIME_PONG_TIMEOUT_MS = 10_000;

const RECONNECT_SETTLED_MS = 5_000;

interface RealtimeSubscription {
  topics: Set<RealtimeTopic>;
  callback: (event: RealtimeEventMessage) => void;
}

interface YjsRoomEntry {
  ydoc: YDoc;
  generation?: string;
  pendingUpdates: Uint8Array[];
  awaitingSyncRequest: boolean;
  joinedSocket: WebSocket | null;
  onReset?: () => void;
  onSynced?: () => void;
  onError?: (error: Error) => void;
  tracker: TextTracker | null;
  owner: Promise<OutboxOwner> | null;
  /** Latest state vector the server reported as persisted. */
  persisted: Uint8Array | null;
  /** YjsJoined arrived; the next update carries the room state. */
  joinPending: boolean;
  /** Edits handed over from a reset, restored after the first sync. */
  restoring: TextSnapshot[] | "running" | "done";
  /** Set for background drains, which leave once everything is persisted. */
  onSettled: (() => void) | null;
}

interface TextHandoff {
  owner: Promise<OutboxOwner>;
  snapshots: TextSnapshot[];
}

type CanvasRoomHandle = ReturnType<CanvasTransport["join"]>;

interface CanvasRoomHandlers {
  joined(payload: CanvasJoined): void;
  ops(opId: string, records: Uint8Array[], source: "user" | "ai"): void;
  flushed(payload: CanvasFlushedPayload): void;
  reload(payload: CanvasReloadPayload): void;
  error(error: Error): void;
}

interface RealtimeConnection {
  spaceId: string;
  socket: WebSocket;
  ready: Promise<void>;
  topicRefCounts: Map<RealtimeTopic, number>;
  subscriptions: Set<RealtimeSubscription>;
  presenceSubscriptions: Set<PresenceSubscription<unknown>>;
  yjsRooms: Map<string, Set<YjsRoomEntry>>;
  canvasRooms: Map<string, Set<CanvasRoomHandlers>>;
  presenceJoinPayloads: Map<string, PresenceJoinPayload<unknown>>;
  closed: boolean;
  syncCursor: SyncCursor | null;
  reconnectAttempts: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  pingTimer: ReturnType<typeof setInterval> | null;
  pongTimer: ReturnType<typeof setTimeout> | null;
}

export type RealtimeAccessChange = Omit<RealtimeAccessChangedMessage, "type"> & {
  spaceId: string;
};

interface PresenceSubscription<TState = unknown> {
  room: string;
  callback: (event: PresenceMessage<TState>) => void;
}

function uploadAbortError(): Error {
  const error = new Error("Upload cancelled");
  error.name = "AbortError";
  return error;
}

export function isUploadAborted(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export class ApiClient {
  baseUrl: string;
  accessToken?: string;
  socketHost?: string;
  realtimeConnections = new Map<string, RealtimeConnection>();
  private readonly realtimeAccessListeners = new Set<
    (change: RealtimeAccessChange) => void
  >();
  private readonly documentCache = new DocumentCache();
  private readonly listCache = new ListCache();
  readonly outbox = new Outbox();
  readonly textHandoffs = new Map<string, TextHandoff[]>();
  private readonly extensionListRequests = new Map<
    string,
    Promise<{ extensions: ExtensionInfo[]; errors: ExtensionManifestError[] }>
  >();

  constructor(options: {
    baseUrl?: string;
    accessToken?: string;
    socketHost?: string;
  }) {
    this.baseUrl = options.baseUrl ?? "";
    this.accessToken = options.accessToken;
    this.socketHost = options?.socketHost;

    if (typeof window !== "undefined") {
      window.addEventListener("online", () => this.reconnectRealtimeNow());
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") this.reconnectRealtimeNow();
      });
    }
  }

  setCacheScope(scope: string | null | undefined): void {
    this.documentCache.setScope(scope);
    this.listCache.setScope(scope);
    this.outbox.setScope(scope);
  }

  /**
   * A named list cache, scoped to the signed-in user. Endpoints write it when
   * they fetch; hooks read it as `initialData` so the UI paints the previous
   * result before the refresh lands.
   */
  cachedList<T>(name: string): CachedList<T> {
    return this.listCache.list<T>(name);
  }

  private cachedSpaceResource<T>(
    name: (spaceId: string) => string,
    load: (spaceId: string) => Promise<T>,
  ): {
    get: (spaceId: string) => Promise<T>;
    getCached: (spaceId: string) => Promise<T | undefined>;
    subscribeCached: (
      spaceId: string,
      callback: (value: T | undefined) => void,
    ) => () => void;
  } {
    return {
      get: async (spaceId) => {
        const value = await load(spaceId);
        await this.cachedList<T>(name(spaceId)).write(value);
        return value;
      },
      getCached: async (spaceId) => this.cachedList<T>(name(spaceId)).read(),
      subscribeCached: (spaceId, callback) =>
        this.cachedList<T>(name(spaceId)).subscribe(callback),
    };
  }

  private pinnedDocumentsList(spaceId: string): CachedList<DocumentWithProperties[]> {
    return this.cachedList<DocumentWithProperties[]>(`pinned-documents:${spaceId}`);
  }

  private documentsList(spaceId: string): CachedList<DocumentWithProperties[]> {
    return this.cachedList<DocumentWithProperties[]>(`documents:${spaceId}`);
  }

  private spacesList(): CachedList<Space[]> {
    return this.cachedList<Space[]>("spaces");
  }

  private commentsList(spaceId: string, documentId: string): CachedList<Comment[]> {
    return this.cachedList<Comment[]>(`comments:${spaceId}:${documentId}`);
  }

  private categoryDocumentsList(
    spaceId: string,
    categorySlugs: string[],
  ): CachedList<Record<string, DocumentWithProperties[]>> {
    const slugs = [...new Set(categorySlugs)].sort().join(",");
    return this.cachedList<Record<string, DocumentWithProperties[]>>(
      `category-documents:${spaceId}:${slugs}`,
    );
  }

  /**
   * Applies `update` to the pinned and category-document snapshots of a space.
   * Listings that do not contain the document come back unchanged, so the
   * cache only rewrites what actually moved.
   */
  private async updateCachedDocumentLists(
    spaceId: string,
    update: (documents: DocumentWithProperties[]) => DocumentWithProperties[],
  ): Promise<void> {
    await Promise.all([
      this.pinnedDocumentsList(spaceId).update(update),
      this.listCache.updateSpace<Record<string, DocumentWithProperties[]>>(
        spaceId,
        "category-documents",
        (documentsByCategory) => {
          let changed = false;
          const next: Record<string, DocumentWithProperties[]> = {};
          for (const [slug, documents] of Object.entries(documentsByCategory)) {
            const updated = update(documents);
            changed ||= updated !== documents;
            next[slug] = updated;
          }
          return changed ? next : documentsByCategory;
        },
      ),
    ]);
  }

  private async replaceCachedDocument(
    spaceId: string,
    document: DocumentWithProperties,
    options: { append?: boolean } = {},
  ): Promise<void> {
    // Lists hold metadata; the body stays in the object store.
    const listed: DocumentWithProperties = { ...document, content: "" };
    const replace = (documents: DocumentWithProperties[]) =>
      documents.some((item) => item.id === listed.id)
        ? documents.map((item) => (item.id === listed.id ? listed : item))
        : documents;

    await Promise.all([
      this.documentsList(spaceId).update((documents) => {
        if (documents.some((item) => item.id === listed.id)) {
          return documents.map((item) => (item.id === listed.id ? listed : item));
        }
        return options.append && !listed.archived ? [...documents, listed] : documents;
      }),
      this.updateCachedDocumentLists(spaceId, replace),
    ]);
  }

  private async removeCachedDocument(spaceId: string, documentId: string): Promise<void> {
    const remove = (documents: DocumentWithProperties[]) =>
      documents.some((document) => document.id === documentId)
        ? documents.filter((document) => document.id !== documentId)
        : documents;

    await Promise.all([
      this.documentsList(spaceId).update(remove),
      this.updateCachedDocumentLists(spaceId, remove),
    ]);
  }

  private extensionsList(
    spaceId: string,
  ): CachedList<{ extensions: ExtensionInfo[]; errors: ExtensionManifestError[] }> {
    return this.cachedList<{
      extensions: ExtensionInfo[];
      errors: ExtensionManifestError[];
    }>(`extensions:${spaceId}`);
  }

  private async upsertCachedExtension(
    spaceId: string,
    extension: ExtensionInfo,
  ): Promise<void> {
    const list = this.extensionsList(spaceId);
    const cached = await list.read();
    if (!cached) return;
    const exists = cached.extensions.some((item) => item.id === extension.id);
    await list.write({
      ...cached,
      extensions: exists
        ? cached.extensions.map((item) => (item.id === extension.id ? extension : item))
        : [...cached.extensions, extension],
    });
  }

  private async removeCachedExtension(
    spaceId: string,
    extensionId: string,
  ): Promise<void> {
    const list = this.extensionsList(spaceId);
    const cached = await list.read();
    if (!cached) return;
    await list.write({
      ...cached,
      extensions: cached.extensions.filter((item) => item.id !== extensionId),
    });
  }

  private categoriesList(spaceId: string): CachedList<CategoriesListResponse> {
    return this.cachedList<CategoriesListResponse>(`categories:${spaceId}`);
  }

  private buildUrl(
    base: string,
    path: string,
    query?: Record<string, string | number | boolean | undefined | null>,
  ): string {
    let finalUrl = `${base}${path}`;
    if (!query) return finalUrl;

    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) {
        searchParams.append(key, String(value));
      }
    }
    const queryString = searchParams.toString();
    if (queryString) {
      finalUrl = `${base}${path}${path.includes("?") ? "&" : "?"}${queryString}`;
    }
    return finalUrl;
  }

  private commentsPath(spaceId: string, documentId: string): string {
    return `/api/v1/spaces/${spaceId}/comments?documentId=${encodeURIComponent(documentId)}`;
  }

  private categorySlugsQuery(categorySlugs: string[]): string {
    return [...new Set(categorySlugs)].sort().join(",");
  }

  private async withOptimisticCache<TResult>(
    optimistic: () => Promise<(ObjectOperation | null) | Array<ObjectOperation | null>>,
    request: () => Promise<TResult>,
    reconcile?: (result: TResult) => Promise<void>,
  ): Promise<TResult> {
    const pending = await optimistic();
    const operations = Array.isArray(pending) ? pending : [pending];

    try {
      const result = await request();
      await reconcile?.(result);
      return result;
    } catch (error) {
      await Promise.all(
        operations.map((operation) => this.documentCache.rollback(operation)),
      );
      throw error;
    }
  }

  async apiFetch<T>(
    base: string,
    path: string,
    options?: {
      query?: Record<string, string | number | boolean | undefined | null>;
    } & RequestInit,
  ): Promise<T> {
    const { query, ...fetchOptions } = options || {};
    const finalUrl = this.buildUrl(base, path, query);

    const response = await fetch(finalUrl, {
      ...fetchOptions,
      headers: {
        ...fetchOptions.headers,
        ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}),
      },
    });

    if (!response.ok) {
      const responseBody = await response.text();
      let message: string | undefined;
      try {
        const body = JSON.parse(responseBody) as { error?: unknown };
        if (typeof body.error === "string") {
          message = body.error;
        }
      } catch {}
      throw new Error(message ?? responseBody);
    }

    const responseText = await response.text();
    return (responseText ? JSON.parse(responseText) : undefined) as T;
  }

  async apiGet<T>(
    base: string,
    path: string,
    query?: Record<string, string | number | boolean | undefined | null>,
  ): Promise<T> {
    return this.apiFetch<T>(base, path, { method: "GET", query });
  }

  async apiPost<T>(
    base: string,
    path: string,
    body?: unknown,
    options?: {
      query?: Record<string, string | number | boolean | undefined | null>;
    } & RequestInit,
  ): Promise<T> {
    return this.apiFetch<T>(base, path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...options?.headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      ...options,
    });
  }

  async apiPut<T, TBody = unknown>(
    base: string,
    path: string,
    body?: TBody,
    options?: {
      query?: Record<string, string | number | boolean | undefined | null>;
    } & RequestInit,
  ): Promise<T> {
    return this.apiFetch<T>(base, path, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        ...options?.headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      ...options,
    });
  }

  async apiPatch<T, TBody = unknown>(
    base: string,
    path: string,
    body?: TBody,
    options?: {
      query?: Record<string, string | number | boolean | undefined | null>;
    } & RequestInit,
  ): Promise<T> {
    return this.apiFetch<T>(base, path, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        ...options?.headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      ...options,
    });
  }

  async apiDelete(
    base: string,
    path: string,
    options?: {
      query?: Record<string, string | number | boolean | undefined | null>;
    } & RequestInit,
  ): Promise<void> {
    await this.apiFetch<void>(base, path, {
      method: "DELETE",
      ...options,
    });
  }

  users = {
    get: async (spaceId: string) => {
      return await this.apiGet<User[]>(
        this.baseUrl,
        `/api/v1/users?spaceId=${encodeURIComponent(spaceId)}`,
      );
    },
    getById: async (id: string) => {
      return await this.apiGet<User>(
        this.baseUrl,
        `/api/v1/users?id=${encodeURIComponent(id)}`,
      );
    },
    me: async () => {
      return await this.apiGet<CurrentUser>(this.baseUrl, "/api/v1/users/me");
    },
    updateMe: async (body: { name?: string; image?: null }) => {
      return await this.apiPatch<CurrentUser>(this.baseUrl, "/api/v1/users/me", body);
    },
    uploadAvatar: async (file: File) => {
      const formData = new FormData();
      formData.append("file", file);
      return await this.apiFetch<CurrentUser>(this.baseUrl, "/api/v1/users/me/avatar", {
        method: "PUT",
        body: formData,
      });
    },
    deleteAvatar: async () => {
      return await this.apiFetch<CurrentUser>(this.baseUrl, "/api/v1/users/me/avatar", {
        method: "DELETE",
      });
    },
    all: async (query?: { limit?: number; cursor?: string }) => {
      return await this.apiGet<{
        users: InstanceUser[];
        limit: number;
        nextCursor: string | null;
      }>(this.baseUrl, "/api/v1/users", query);
    },
    inviteSuggestions: async (query?: string) => {
      const suffix = query ? `?q=${encodeURIComponent(query)}` : "";
      return await this.apiGet<User[]>(
        this.baseUrl,
        `/api/v1/users/suggestions${suffix}`,
      );
    },
  };

  spaces = {
    get: async () => {
      const spaces = await this.apiGet<Space[]>(this.baseUrl, "/api/v1/spaces");
      await this.spacesList().write(spaces);
      return spaces;
    },

    getCached: async () => {
      return await this.spacesList().read();
    },

    subscribeCached: (callback: (spaces: Space[] | undefined) => void) => {
      return this.spacesList().subscribe(callback);
    },

    /** Why a new space cannot have a slug; null if it can. */
    slugProblem: async (slug: string) => {
      const { problem } = await this.apiGet<{ problem: string | null }>(
        this.baseUrl,
        `/api/v1/space-slugs/${encodeURIComponent(slug)}`,
      );
      return problem;
    },

    post: async (body: {
      name: string;
      slug: string;
      preferences?: Record<string, string>;
    }) => {
      const response = await this.apiPost<{ space: Space }>(
        this.baseUrl,
        "/api/v1/spaces",
        body,
      );
      const cached = await this.spacesList().read();
      if (cached) {
        await this.spacesList().write([
          ...cached.filter((space) => space.id !== response.space.id),
          response.space,
        ]);
      }
      return response.space;
    },
  };

  space = {
    get: async (spaceId: string) => {
      return await this.apiGet<Space>(this.baseUrl, `/api/v1/spaces/${spaceId}`);
    },

    getNotificationPreference: async (spaceId: string, documentId?: string) => {
      const path = documentId
        ? `/api/v1/spaces/${spaceId}/notification-preference?documentId=${encodeURIComponent(documentId)}`
        : `/api/v1/spaces/${spaceId}/notification-preference`;
      return await this.apiGet<{ muted: boolean }>(this.baseUrl, path);
    },

    setNotificationMuted: async (
      spaceId: string,
      muted: boolean,
      documentId?: string,
    ) => {
      return await this.apiPatch<{ muted: boolean }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/notification-preference`,
        { muted, documentId },
      );
    },

    patch: async (
      spaceId: string,
      body: { name?: string; slug?: string; preferences?: Record<string, string> },
    ) => {
      const cached = await this.spacesList().read();
      if (cached) {
        await this.spacesList().write(
          cached.map((space) =>
            space.id === spaceId
              ? {
                  ...space,
                  ...body,
                  preferences: { ...space.preferences, ...body.preferences },
                }
              : space,
          ),
        );
      }
      try {
        const space = await this.apiPatch<Space>(
          this.baseUrl,
          `/api/v1/spaces/${spaceId}`,
          body,
        );
        const current = await this.spacesList().read();
        if (current) {
          await this.spacesList().write(
            current.map((item) => (item.id === spaceId ? space : item)),
          );
        }
        return space;
      } catch (error) {
        if (cached) await this.spacesList().write(cached);
        throw error;
      }
    },

    delete: async (spaceId: string) => {
      await this.apiDelete(this.baseUrl, `/api/v1/spaces/${spaceId}`);
      await this.removeSpaceFromCaches(spaceId);
    },

    leave: async (spaceId: string) => {
      await this.apiPost(this.baseUrl, `/api/v1/spaces/${spaceId}/leave`);
      await this.removeSpaceFromCaches(spaceId);
    },
  };

  private async removeSpaceFromCaches(spaceId: string): Promise<void> {
    const cached = await this.spacesList().read();
    if (cached) {
      await this.spacesList().write(cached.filter((space) => space.id !== spaceId));
    }
    await Promise.all([
      this.listCache.clearSpace(spaceId),
      this.documentCache.clearSpaceData(spaceId),
    ]);
  }

  spaceMembers = {
    get: async (spaceId: string) => {
      return await this.apiGet<SpaceMember[]>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/members`,
      );
    },
  };

  invitations = {
    list: async (spaceId: string) => {
      return await this.apiGet<{
        invitations: SpaceInvitation[];
        /** Whether this server can invite at all; without mail it cannot. */
        available: boolean;
      }>(this.baseUrl, `/api/v1/spaces/${spaceId}/invitations`);
    },

    create: async (spaceId: string, body: { email: string; role: string }) => {
      return await this.apiPost<{
        invitation: SpaceInvitation;
        emailStatus: "sent" | "failed";
      }>(this.baseUrl, `/api/v1/spaces/${spaceId}/invitations`, body);
    },

    received: async (id: string | null) => {
      const suffix = id ? `?id=${encodeURIComponent(id)}` : "";
      const { invitations } = await this.apiGet<{ invitations: ReceivedInvitation[] }>(
        this.baseUrl,
        `/api/v1/users/me/invitations${suffix}`,
      );
      return invitations;
    },

    accept: async (spaceId: string, id: string) => {
      await this.apiPost(this.baseUrl, `/api/v1/spaces/${spaceId}/invitations/${id}`);
    },

    /** Declines or withdraws it, depending on who asks. */
    remove: async (spaceId: string, id: string) => {
      await this.apiDelete(this.baseUrl, `/api/v1/spaces/${spaceId}/invitations/${id}`);
    },
  };

  permissions = {
    getMe: async (spaceId: string) => {
      return await this.apiGet<{
        role: string | null;
        features: Record<string, boolean>;
        groups: string[];
      }>(this.baseUrl, `/api/v1/spaces/${spaceId}/permissions/me`);
    },

    list: async (
      spaceId: string,
      type?: "role" | "feature" | "all",
      options?: {
        resourceType?: PermissionResourceType;
        resourceId?: string;
        allResources?: boolean;
      },
    ) => {
      const query = new URLSearchParams();
      if (type && type !== "all") query.set("type", type);
      if (options?.resourceType) query.set("resourceType", options.resourceType);
      if (options?.resourceId) query.set("resourceId", options.resourceId);
      if (options?.allResources) query.set("allResources", "true");
      const queryString = query.toString();
      const url = `/api/v1/spaces/${spaceId}/permissions${queryString ? `?${queryString}` : ""}`;
      return await this.apiGet<{ permissions: PermissionEntry[] }>(this.baseUrl, url);
    },

    grant: async (
      spaceId: string,
      body: {
        type: "role" | "feature";
        roleOrFeature: string;
        userId?: string;
        email?: string;
        groupId?: string;
        resourceType?: PermissionResourceType;
        resourceId?: string;
      },
    ) => {
      return await this.apiPost(this.baseUrl, `/api/v1/spaces/${spaceId}/permissions`, {
        ...body,
        action: "grant",
      });
    },

    deny: async (
      spaceId: string,
      body: {
        roleOrFeature: string;
        userId?: string;
        groupId?: string;
      },
    ) => {
      return await this.apiPost(this.baseUrl, `/api/v1/spaces/${spaceId}/permissions`, {
        type: "feature",
        ...body,
        action: "deny",
      });
    },

    revoke: async (
      spaceId: string,
      body: {
        type: "role" | "feature";
        roleOrFeature: string;
        userId?: string;
        groupId?: string;
        resourceType?: PermissionResourceType;
        resourceId?: string;
      },
    ) => {
      return await this.apiPost(this.baseUrl, `/api/v1/spaces/${spaceId}/permissions`, {
        ...body,
        action: "revoke",
      });
    },
  };

  categories = {
    get: async (spaceId: string) => {
      const response = await this.apiGet<CategoriesListResponse>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/categories`,
      );
      await this.categoriesList(spaceId).write(response);
      return response;
    },

    getCached: (spaceId: string) => {
      return this.categoriesList(spaceId).read();
    },

    subscribeCached: (
      spaceId: string,
      callback: (response: CategoriesListResponse | undefined) => void,
    ) => {
      return this.categoriesList(spaceId).subscribe(callback);
    },

    post: async (
      spaceId: string,
      body: {
        name: string;
        slug: string;
        description?: string;
        color?: string;
        icon?: string;
        documentSort?: CategoryDocumentSort;
        documentLimit?: number;
      },
    ) => {
      const response = await this.apiPost<{ category: Category }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/categories`,
        body,
      );
      const cached = await this.categoriesList(spaceId).read();
      if (cached) {
        await this.categoriesList(spaceId).write({
          ...cached,
          categories: [
            ...cached.categories.filter((item) => item.id !== response.category.id),
            response.category,
          ],
        });
      }
      return response.category;
    },

    reorder: async (spaceId: string, categoryIds: string[]) => {
      const cached = await this.categoriesList(spaceId).read();
      if (cached) {
        const byId = new Map(
          cached.categories.map((category) => [category.id, category]),
        );
        const categories = categoryIds.flatMap((id, order) => {
          const category = byId.get(id);
          return category ? [{ ...category, order }] : [];
        });
        const known = new Set(categories.map((category) => category.id));
        await this.categoriesList(spaceId).write({
          ...cached,
          categories: [
            ...categories,
            ...cached.categories.filter((category) => !known.has(category.id)),
          ],
        });
      }
      try {
        const response = await this.apiPut<{ success: boolean }>(
          this.baseUrl,
          `/api/v1/spaces/${spaceId}/categories`,
          { categoryIds },
        );
        return response.success;
      } catch (error) {
        if (cached) await this.categoriesList(spaceId).write(cached);
        throw error;
      }
    },
  };

  category = {
    get: async (spaceId: string, id: string) => {
      const response = await this.apiGet<{ category: Category }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/categories/${id}`,
      );
      return response.category;
    },

    put: async (
      spaceId: string,
      id: string,
      body: {
        name?: string;
        slug?: string;
        description?: string;
        color?: string;
        icon?: string;
        documentSort?: CategoryDocumentSort;
        documentLimit?: number;
      },
    ) => {
      const cached = await this.categoriesList(spaceId).read();
      if (cached) {
        await this.categoriesList(spaceId).write({
          ...cached,
          categories: cached.categories.map((category) =>
            category.id === id ? { ...category, ...body } : category,
          ),
        });
      }
      try {
        const response = await this.apiPut<{ category: Category }>(
          this.baseUrl,
          `/api/v1/spaces/${spaceId}/categories/${id}`,
          body,
        );
        const current = await this.categoriesList(spaceId).read();
        if (current) {
          await this.categoriesList(spaceId).write({
            ...current,
            categories: current.categories.map((category) =>
              category.id === id ? response.category : category,
            ),
          });
        }
        return response.category;
      } catch (error) {
        if (cached) await this.categoriesList(spaceId).write(cached);
        throw error;
      }
    },

    delete: async (spaceId: string, id: string) => {
      const cached = await this.categoriesList(spaceId).read();
      if (cached) {
        await this.categoriesList(spaceId).write({
          ...cached,
          categories: cached.categories.filter((category) => category.id !== id),
        });
      }
      try {
        await this.apiDelete(this.baseUrl, `/api/v1/spaces/${spaceId}/categories/${id}`);
      } catch (error) {
        if (cached) await this.categoriesList(spaceId).write(cached);
        throw error;
      }
    },
  };

  documents = {
    get: async (
      spaceId: string,
      query?: {
        limit?: number;
        cursor?: string;
        type?: string;
        parentId?: string;
        includeFiles?: boolean;
      } & Record<string, string | number | boolean | undefined>,
    ) => {
      const response = await this.apiGet<{
        documents: DocumentWithProperties[];
        total: number;
        limit: number;
        nextCursor: string | null;
      }>(this.baseUrl, `/api/v1/spaces/${spaceId}/documents`, query);

      const isSpaceListing =
        Object.keys(query ?? {}).every((key) => key === "limit") &&
        response.nextCursor === null;

      if (isSpaceListing) {
        await this.documentsList(spaceId).write(response.documents);
      }
      return response;
    },

    getCached: (spaceId: string) => {
      return this.documentsList(spaceId).read();
    },

    subscribeCached: (
      spaceId: string,
      callback: (documents: DocumentWithProperties[] | undefined) => void,
    ) => {
      return this.documentsList(spaceId).subscribe(callback);
    },

    archived: async (spaceId: string, query?: { limit?: number; cursor?: string }) => {
      const response = await this.apiGet<{
        documents: DocumentWithProperties[];
        limit: number;
        nextCursor: string | null;
      }>(this.baseUrl, `/api/v1/spaces/${spaceId}/documents`, {
        ...query,
        archived: true,
      });
      return response;
    },

    getPinned: async (spaceId: string) => {
      const response = await this.apiGet<{ documents: DocumentWithProperties[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/documents`,
        { pinned: true },
      );
      await this.pinnedDocumentsList(spaceId).write(response.documents);
      return response.documents;
    },

    getPinnedCached: (spaceId: string) => this.pinnedDocumentsList(spaceId).read(),

    subscribePinnedCached: (
      spaceId: string,
      callback: (documents: DocumentWithProperties[] | undefined) => void,
    ) => this.pinnedDocumentsList(spaceId).subscribe(callback),

    getByCategories: async (spaceId: string, categorySlugs: string[]) => {
      const response = await this.apiGet<{
        documentsByCategory: Record<string, DocumentWithProperties[]>;
        categorySlugs: string[];
      }>(this.baseUrl, `/api/v1/spaces/${spaceId}/documents`, {
        categorySlugs: this.categorySlugsQuery(categorySlugs),
        grouped: true,
      });
      await this.categoryDocumentsList(spaceId, categorySlugs).write(
        response.documentsByCategory,
      );
      return response.documentsByCategory;
    },

    getByCategoriesCached: (spaceId: string, categorySlugs: string[]) => {
      return this.categoryDocumentsList(spaceId, categorySlugs).read();
    },

    subscribeByCategoriesCached: (
      spaceId: string,
      categorySlugs: string[],
      callback: (
        documentsByCategory: Record<string, DocumentWithProperties[]> | undefined,
      ) => void,
    ) => {
      return this.categoryDocumentsList(spaceId, categorySlugs).subscribe(callback);
    },

    post: async (
      spaceId: string,
      body: {
        slug?: string;
        type?: string;
        content: string;
        readonly?: boolean;
        parentId?: string | null;
        categoryId?: string | null;
        properties?: Record<string, unknown>;
      },
    ) => {
      const response = await this.apiPost<{ document: DocumentWithProperties }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/documents`,
        body,
      );
      await this.documentCache.writeDocument(spaceId, response.document);
      await this.replaceCachedDocument(spaceId, response.document, { append: true });
      return response.document;
    },
  };

  document = {
    get: async (
      spaceId: string,
      documentId: string,
      query?: { rev?: number; draft?: boolean; live?: boolean; canvasContent?: boolean },
    ) => {
      if (query?.rev) {
        const response = await this.apiGet<{ revision: RevisionWithContent }>(
          this.baseUrl,
          `/api/v1/spaces/${spaceId}/documents/${documentId}`,
          query,
        );
        return response.revision as unknown as DocumentWithProperties;
      }
      const response = await this.apiGet<{ document: DocumentWithProperties }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/documents/${documentId}`,
        query,
      );
      await this.documentCache.writeDocument(spaceId, response.document);
      return response.document;
    },

    getCached: async (spaceId: string, documentIdOrSlug: string) => {
      return await this.documentCache.readDocument(spaceId, documentIdOrSlug);
    },

    subscribeCached: (
      spaceId: string,
      documentIdOrSlug: string,
      callback: (document: DocumentWithProperties | undefined) => void,
    ) => {
      return this.documentCache.subscribeDocument(spaceId, documentIdOrSlug, callback);
    },

    put: async (
      spaceId: string,
      documentId: string,
      content: string,
      options?: { publish?: boolean; format?: "html" | "serialized" },
    ) => {
      const detailPath = `/api/v1/spaces/${spaceId}/documents/${documentId}`;
      const requestPath = options?.publish ? `${detailPath}?publish=true` : detailPath;
      const response = await this.withOptimisticCache(
        () =>
          this.documentCache.patchDocument(spaceId, documentId, {
            document: (current) => ({
              content,
              ...(options?.publish ? { publishedRev: current.publishedRev ?? 0 } : {}),
            }),
          }),
        async () => {
          const response = await fetch(`${this.baseUrl}${requestPath}`, {
            method: "PUT",
            headers: {
              "Content-Type":
                options?.format === "serialized" ? "application/json" : "text/html",
              ...(this.accessToken
                ? { Authorization: `Bearer ${this.accessToken}` }
                : {}),
            },
            body:
              options?.format === "serialized" ? JSON.stringify({ content }) : content,
          });

          if (!response.ok) {
            const error = await response.text();
            throw new Error(`API request failed: ${response.status} ${error}`);
          }

          return (await response.json()) as {
            document: Omit<DocumentWithProperties, "content">;
          };
        },
        async (response) => {
          await this.documentCache.writeDocument(spaceId, {
            ...response.document,
            content,
          });
        },
      );
      return { ...response.document, content };
    },

    patch: async (
      spaceId: string,
      documentId: string,
      body: {
        properties?: Record<string, DocumentPropertyPatchValue>;
        parentId?: string | null;
        publishedRev?: number | null;
        readonly?: boolean;
      },
    ) => {
      const properties: Record<string, string | string[] | null> = {};
      for (const [key, patch] of Object.entries(body.properties ?? {})) {
        if (patch === null) {
          properties[key] = null;
          continue;
        }
        const value =
          typeof patch === "object" && !Array.isArray(patch) && "value" in patch
            ? patch.value
            : patch;
        properties[key] =
          typeof value === "string" || Array.isArray(value) ? value : String(value);
      }

      return await this.withOptimisticCache(
        () =>
          this.documentCache.patchDocument(spaceId, documentId, {
            document: {
              ...(body.parentId !== undefined ? { parentId: body.parentId } : {}),
              ...(body.publishedRev !== undefined
                ? { publishedRev: body.publishedRev }
                : {}),
              ...(body.readonly !== undefined ? { readonly: body.readonly } : {}),
            },
            properties,
          }),
        () =>
          this.apiPatch<{ success?: boolean; slug?: string }>(
            this.baseUrl,
            `/api/v1/spaces/${spaceId}/documents/${documentId}`,
            body,
          ),
        async () => {
          const document = await this.document
            .get(spaceId, documentId)
            .catch(() => undefined);
          if (document) {
            await this.replaceCachedDocument(spaceId, document, { append: true });
          }
        },
      );
    },

    putCode: async (
      spaceId: string,
      documentId: string,
      content: string,
    ): Promise<void> => {
      await this.withOptimisticCache(
        () =>
          this.documentCache.patchDocument(spaceId, documentId, {
            document: { content },
          }),
        () =>
          this.apiPut<unknown>(
            this.baseUrl,
            `/api/v1/spaces/${spaceId}/documents/${documentId}`,
            { content },
          ),
        async () => {
          await this.document.get(spaceId, documentId).catch(() => undefined);
        },
      );
    },

    renameColumn: async (
      spaceId: string,
      databaseId: string,
      from: string,
      to: string,
    ) => {
      return await this.apiPost<{ schema: string | null }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/documents/${databaseId}/columns/rename`,
        { from, to },
      );
    },

    archive: async (spaceId: string, documentId: string) => {
      await this.withOptimisticCache(
        () => this.documentCache.archiveDocumentOptimistic(spaceId, documentId),
        () =>
          this.apiDelete(
            this.baseUrl,
            `/api/v1/spaces/${spaceId}/documents/${documentId}`,
          ),
        async () => {
          await this.documentCache.archiveDocument(spaceId, documentId);
          await this.removeCachedDocument(spaceId, documentId);
        },
      );
    },

    delete: async (spaceId: string, documentId: string) => {
      await this.withOptimisticCache(
        () => this.documentCache.removeDocumentOptimistic(spaceId, documentId),
        () =>
          this.apiDelete(
            this.baseUrl,
            `/api/v1/spaces/${spaceId}/documents/${documentId}?permanent=true`,
          ),
        async () => {
          await this.documentCache.removeDocument(spaceId, documentId);
          await this.removeCachedDocument(spaceId, documentId);
          await this.commentsList(spaceId, documentId).clear();
        },
      );
    },

    restore: async (spaceId: string, documentId: string) => {
      const response = await this.apiPut<{ success: boolean }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/documents/${documentId}`,
        { restore: true },
      );
      const document = await this.document
        .get(spaceId, documentId)
        .catch(() => undefined);
      if (document) {
        await this.replaceCachedDocument(spaceId, document, { append: true });
      }
      return response;
    },

    post: async (
      spaceId: string,
      documentId: string,
      body: { html: string; message?: string },
    ) => {
      const response = await this.apiPost<{ revision: Revision }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/documents/${documentId}`,
        body,
      );
      return response.revision;
    },
  };

  documentHistory = {
    get: async (spaceId: string, documentId: string) => {
      const response = await this.apiGet<{ revisions: RevisionMetadata[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/documents/${documentId}/revisions`,
      );
      return response.revisions;
    },
  };

  documentAccess = {
    get: async (spaceId: string, documentId: string) => {
      const response = await this.apiGet<{ access: DocumentAccessEntry[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/documents/${documentId}/access`,
      );
      return response.access;
    },
  };

  documentContributors = {
    get: async (spaceId: string, documentId: string) => {
      const response = await this.apiGet<{ contributors: DocumentContributor[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/documents/${documentId}/contributors`,
      );
      return response.contributors;
    },
  };

  documentBreadcrumbs = {
    get: async (spaceId: string, documentId: string) => {
      const response = await this.apiGet<{
        breadcrumbs: Array<{
          id: string;
          slug: string;
          title: string;
          categorySlug?: string;
        }>;
      }>(this.baseUrl, `/api/v1/spaces/${spaceId}/documents/${documentId}/breadcrumbs`);
      return response.breadcrumbs;
    },
  };

  documentPublish = {
    post: async (spaceId: string, documentId: string, rev: number) => {
      await this.apiPost(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/documents/${documentId}/revisions?rev=${rev}`,
        {},
      );
    },
  };

  search = {
    get: async (
      spaceId: string,
      query: {
        q?: string;
        parentId?: string;
        limit?: number;
        cursor?: string;
        filters?: string;
      },
    ) => {
      const response = await this.apiGet<{
        results: SearchResult[];
        nextCursor: string | null;
        query: string;
        limit: number;
        filters?: PropertyFilter[];
      }>(this.baseUrl, `/api/v1/spaces/${spaceId}/search`, query);
      return response;
    },

    otherSpaces: async (query: {
      q: string;
      excludeSpaceId?: string;
      filters?: string;
    }) => {
      const response = await this.apiGet<{
        results: CrossSpaceSearchResult[];
        query: string;
      }>(this.baseUrl, "/api/v1/search", query);
      return response.results;
    },

    rebuild: async (spaceId: string) => {
      await this.apiPost(this.baseUrl, `/api/v1/spaces/${spaceId}/search/rebuild`, {});
    },
  };

  properties = {
    get: async (spaceId: string, options: { parentId?: string } = {}) => {
      const response = await this.apiGet<{ properties: PropertyInfo[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/properties`,
        options,
      );
      return response.properties;
    },

    values: (
      spaceId: string,
      key: string,
      options: { prefix?: string; limit?: number; minDocuments?: number } = {},
    ) =>
      this.apiGet<{ values: string[]; hasMore: boolean }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/properties/values`,
        { key, ...options },
      ),
  };

  series = {
    list: (spaceId: string) =>
      this.apiGet<{ series: SeriesInfo[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/series`,
      ),

    get: (spaceId: string, name: string) =>
      this.apiGet<{ series: SeriesInfo; latestPoint: SeriesPoint | null }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/series/${encodeURIComponent(name)}`,
      ),

    points: (
      spaceId: string,
      name: string,
      query: {
        from: number;
        to: number;
        where?: SeriesPredicate[];
        filter?: string;
        limit?: number;
        cursor?: string;
        order?: "asc" | "desc";
      },
    ) =>
      this.apiGet<{ points: SeriesPoint[]; limit: number; nextCursor: string | null }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/series/${encodeURIComponent(name)}/points`,
        { ...query, where: query.where ? JSON.stringify(query.where) : undefined },
      ),

    query: (spaceId: string, name: string, query: SeriesQuery & { filter?: string }) =>
      this.apiPost<SeriesQueryResult>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/series/${encodeURIComponent(name)}/query`,
        query,
      ),
  };

  auditLogs = {
    get: async (
      spaceId: string,
      query?: { documentId?: string; limit?: number; cursor?: string },
    ) => {
      return this.apiGet<{
        auditLogs: AuditLog[];
        limit: number;
        nextCursor: string | null;
      }>(this.baseUrl, `/api/v1/spaces/${spaceId}/audit-logs`, query);
    },
  };

  git = {
    overview: (spaceId: string, documentId: string) =>
      this.apiGet<{
        empty: boolean;
        branch: string;
        branches: string[];
        head: GitCommit | null;
      }>(this.baseUrl, `/api/v1/spaces/${spaceId}/documents/${documentId}/git`, {
        view: "overview",
      }),

    tree: (spaceId: string, documentId: string, rev: string, path: string) =>
      this.apiGet<{ entries: GitTreeEntry[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/documents/${documentId}/git`,
        { view: "tree", rev, path },
      ),

    blob: (spaceId: string, documentId: string, rev: string, path: string) =>
      this.apiGet<{
        text: string | null;
        size: number;
        lfs: { oid: string; available: boolean } | null;
      }>(this.baseUrl, `/api/v1/spaces/${spaceId}/documents/${documentId}/git`, {
        view: "blob",
        rev,
        path,
      }),

    preview: (spaceId: string, documentId: string, rev: string) =>
      this.apiGet<{ commit: string; url: string }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/documents/${documentId}/git`,
        { view: "preview", rev },
      ),

    log: (spaceId: string, documentId: string, rev: string, limit = 30) =>
      this.apiGet<{ commits: GitCommit[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/documents/${documentId}/git`,
        { view: "log", rev, limit },
      ),
  };

  uploads = {
    get: async (spaceId: string, options?: { referenceId?: string }) => {
      const query = new URLSearchParams();
      if (options?.referenceId) {
        query.set("referenceId", options.referenceId);
      }
      const suffix = query.size > 0 ? `?${query}` : "";
      const result = await this.apiGet<{
        files: {
          key: string;
          url: string;
          size: number;
          updatedAt: string;
          referenceId?: string | null;
          originalName?: string | null;
          mimeType?: string | null;
        }[];
      }>(this.baseUrl, `/api/v1/spaces/${spaceId}/uploads${suffix}`);
      return result.files;
    },

    post: async (
      spaceId: string,
      file: File | Blob,
      filename?: string,
      referenceId?: string,
      options?: { onProgress?: (progress: number) => void; signal?: AbortSignal },
    ) => {
      const name = filename ?? (file instanceof File ? file.name : null);
      const query = new URLSearchParams();
      if (name) {
        query.set("filename", name);
      }
      if (referenceId) {
        query.set("referenceId", referenceId);
      }
      const path = `/api/v1/spaces/${spaceId}/uploads?${query}`;

      return await new Promise<{ url: string; [key: string]: unknown }>(
        (resolve, reject) => {
          const signal = options?.signal;
          if (signal?.aborted) {
            reject(uploadAbortError());
            return;
          }

          const xhr = new XMLHttpRequest();
          xhr.open("POST", path);

          if (signal) {
            const abort = () => xhr.abort();
            signal.addEventListener("abort", abort, { once: true });
            xhr.addEventListener("loadend", () =>
              signal.removeEventListener("abort", abort),
            );
            xhr.addEventListener("abort", () => reject(uploadAbortError()));
          }

          if (options?.onProgress) {
            xhr.upload.addEventListener("progress", (event) => {
              if (event.lengthComputable) {
                options.onProgress?.(event.loaded / event.total);
              }
            });
          }

          xhr.addEventListener("load", () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              try {
                resolve(JSON.parse(xhr.responseText));
              } catch (_err) {
                reject(new Error("Upload failed: invalid server response"));
              }
            } else {
              reject(new Error(`Upload failed: ${xhr.status} ${xhr.responseText}`));
            }
          });

          xhr.addEventListener("error", () => {
            reject(new Error("Upload failed: network error"));
          });

          xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
          xhr.send(file);
        },
      );
    },
  };

  upload = {
    get: async (spaceId: string, filename: string) => {
      const response = await this.apiGet<{ url: string }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/uploads/${filename}`,
      );
      return response.url;
    },

    delete: async (spaceId: string, filename: string) => {
      await this.apiDelete(this.baseUrl, `/api/v1/spaces/${spaceId}/uploads/${filename}`);
    },
  };

  accessTokens = {
    get: async (spaceId: string) => {
      return await this.apiGet<{ tokens: AccessToken[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/access-tokens`,
      );
    },

    getById: async (spaceId: string, tokenId: string) => {
      return await this.apiGet<{ token: AccessToken }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/access-tokens/${tokenId}`,
      );
    },

    create: async (
      spaceId: string,
      body: {
        name: string;
        resourceType?: string;
        resourceId?: string;
        permission: string;
        expiresInDays?: number;
      },
    ) => {
      return await this.apiPost<{
        id: string;
        token: string;
        resources: unknown[];
        message: string;
      }>(this.baseUrl, `/api/v1/spaces/${spaceId}/access-tokens`, body);
    },

    revoke: async (spaceId: string, tokenId: string) => {
      return await this.apiPatch<{ message: string }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/access-tokens/${tokenId}`,
        {},
      );
    },

    delete: async (spaceId: string, tokenId: string) => {
      await this.apiDelete(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/access-tokens/${tokenId}`,
      );
    },
  };

  personalAccessTokens = {
    get: async () => {
      return await this.apiGet<{ tokens: PersonalAccessToken[] }>(
        this.baseUrl,
        "/api/v1/access-tokens",
      );
    },

    create: async (body: {
      name: string;
      spaceId: string;
      expiresInDays?: number | null;
    }) => {
      return await this.apiPost<{
        id: string;
        token: string;
        spaceId: string;
        permission: string;
        message: string;
      }>(this.baseUrl, "/api/v1/access-tokens", body);
    },

    revoke: async (spaceId: string, tokenId: string) => {
      return await this.apiPatch<{ message: string }>(
        this.baseUrl,
        `/api/v1/access-tokens/${tokenId}?space=${encodeURIComponent(spaceId)}`,
        {},
      );
    },

    delete: async (spaceId: string, tokenId: string) => {
      await this.apiDelete(
        this.baseUrl,
        `/api/v1/access-tokens/${tokenId}?space=${encodeURIComponent(spaceId)}`,
      );
    },
  };

  shares = {
    get: async (spaceId: string, documentId?: string) => {
      return await this.apiGet<{ links: ShareLink[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/shares${documentId ? `?documentId=${encodeURIComponent(documentId)}` : ""}`,
      );
    },

    create: async (
      spaceId: string,
      body: {
        name: string;
        resourceType: string;
        resourceId: string;
        expiresInDays: number;
        password?: string;
      },
    ) => {
      return await this.apiPost<{ id: string; path: string }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/shares`,
        body,
      );
    },

    revoke: async (spaceId: string, linkId: string) => {
      await this.apiDelete(this.baseUrl, `/api/v1/spaces/${spaceId}/shares/${linkId}`);
    },
  };

  secrets = {
    get: async (spaceId: string) => {
      return await this.apiGet<{ secrets: SpaceSecret[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/secrets`,
      );
    },

    getByName: async (spaceId: string, name: string) => {
      return await this.apiGet<{ name: string; value: string }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/secrets/${encodeURIComponent(name)}`,
      );
    },

    create: async (
      spaceId: string,
      body: { name: string; value: string; description?: string | null },
    ) => {
      return await this.apiPost<{ secret: SpaceSecret }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/secrets`,
        body,
      );
    },

    update: async (
      spaceId: string,
      name: string,
      body: { value: string; description?: string | null },
    ) => {
      return await this.apiPut<{ secret: SpaceSecret }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/secrets/${encodeURIComponent(name)}`,
        body,
      );
    },

    delete: async (spaceId: string, name: string) => {
      await this.apiDelete(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/secrets/${encodeURIComponent(name)}`,
      );
    },
  };

  limits = {
    get: async (spaceId: string) => {
      return await this.apiGet<SpaceLimits>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/settings/limits`,
      );
    },
    put: async (spaceId: string, limits: Record<string, number | null>) => {
      return await this.apiPut<SpaceLimits>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/settings/limits`,
        { limits },
      );
    },
  };

  localAgents = {
    list: async () => {
      return await this.apiGet<{
        agents: Array<{
          id: "antigravity" | "claude" | "codex" | "opencode";
          name: string;
          command: string;
        }>;
      }>(this.baseUrl, "/api/v1/local-agents");
    },
  };

  integrations = {
    get: async (spaceId: string) => {
      return await this.apiGet<{ connections: OAuthIntegrationConnection[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/integrations`,
      );
    },

    getByProvider: async (spaceId: string, provider: OAuthIntegrationProvider) => {
      return await this.apiGet<{ connection: OAuthIntegrationConnection }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/integrations/${provider}`,
      );
    },

    connect: async (
      spaceId: string,
      provider: OAuthIntegrationProvider,
      body?: { redirectTo?: string },
    ) => {
      return await this.apiPost<{ authorizeUrl: string }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/integrations/${provider}/connect`,
        body ?? {},
      );
    },

    /** A page that leads to the provider, for opening in a tab of its own. */
    startUrl: (spaceId: string, provider: OAuthIntegrationProvider): string =>
      `${this.baseUrl}/api/v1/spaces/${spaceId}/integrations/${encodeURIComponent(provider)}/start`,

    pastedCallbackUrl: (
      spaceId: string,
      provider: OAuthIntegrationProvider,
      landedOn: string,
    ): string => {
      const { search } = new URL(landedOn.trim());
      if (!search) throw new Error("That address carries no sign-in result");
      return `${this.baseUrl}/api/v1/spaces/${spaceId}/integrations/${provider}/callback${search}`;
    },

    listAIModels: async (
      spaceId: string,
      connection: OAuthIntegrationConnection,
    ): Promise<string[]> => {
      if (!connection.aiModelsPath) {
        throw new Error(`${connection.label} does not provide AI models`);
      }
      const response = await this.integrations.request(spaceId, connection.provider, {
        path: connection.aiModelsPath,
      });
      if (!response.ok) {
        throw new Error(`${connection.label} ${response.status}: ${response.body}`);
      }
      const { models } = JSON.parse(response.body) as {
        models?: Array<{ slug: string }>;
      };
      if (!Array.isArray(models)) {
        throw new Error(
          `${connection.label} model list has no 'models' array: ${response.body.slice(0, 300)}`,
        );
      }
      return models.map((model) => model.slug);
    },

    setAIModel: async (
      spaceId: string,
      provider: OAuthIntegrationProvider,
      aiModel: string | null,
    ) => {
      return await this.apiPatch<{ connection: OAuthIntegrationConnection }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/integrations/${provider}`,
        { aiModel },
      );
    },

    disconnect: async (spaceId: string, provider: OAuthIntegrationProvider) => {
      await this.apiDelete(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/integrations/${provider}`,
      );
    },

    request: async (
      spaceId: string,
      provider: OAuthIntegrationProvider,
      request: {
        path: string;
        method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
        headers?: Record<string, string>;
        body?: string;
      },
    ): Promise<IntegrationProxyResponse> => {
      return await this.apiPost<IntegrationProxyResponse>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/integrations/${provider}/proxy`,
        request,
      );
    },
  };

  extensions = {
    get: async (
      spaceId: string,
    ): Promise<{ extensions: ExtensionInfo[]; errors: ExtensionManifestError[] }> => {
      const inFlight = this.extensionListRequests.get(spaceId);
      if (inFlight) return await inFlight;

      const request = (async () => {
        const response = await this.apiGet<{
          extensions: ExtensionInfo[];
          errors?: ExtensionManifestError[];
        }>(this.baseUrl, `/api/v1/spaces/${spaceId}/extensions`);

        const manifest = {
          extensions: response.extensions ?? [],
          errors: response.errors ?? [],
        };
        await this.extensionsList(spaceId).write(manifest);
        return manifest;
      })();
      this.extensionListRequests.set(spaceId, request);
      try {
        return await request;
      } finally {
        this.extensionListRequests.delete(spaceId);
      }
    },

    getCached: async (
      spaceId: string,
    ): Promise<
      { extensions: ExtensionInfo[]; errors: ExtensionManifestError[] } | undefined
    > => {
      return await this.extensionsList(spaceId).read();
    },

    subscribeCached: (
      spaceId: string,
      callback: (
        response:
          | { extensions: ExtensionInfo[]; errors: ExtensionManifestError[] }
          | undefined,
      ) => void,
    ) => {
      return this.extensionsList(spaceId).subscribe(callback);
    },

    getById: async (spaceId: string, extensionId: string): Promise<ExtensionInfo> => {
      return await this.apiGet<ExtensionInfo>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/extensions/${extensionId}`,
      );
    },

    update: async (
      spaceId: string,
      extensionId: string,
      body: { enabled: boolean },
    ): Promise<ExtensionInfo> => {
      const extension = await this.apiPatch<ExtensionInfo>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/extensions/${extensionId}`,
        body,
      );
      await this.upsertCachedExtension(spaceId, extension);
      return extension;
    },

    upload: async (spaceId: string, file: File | Blob): Promise<ExtensionInfo> => {
      const formData = new FormData();
      formData.append("file", file);

      const response = await fetch(`/api/v1/spaces/${spaceId}/extensions`, {
        method: "POST",
        body: formData,
      });

      if (!response.ok) {
        const error = await response.json().catch(() => ({ error: "Upload failed" }));
        throw new Error(error.error || `Upload failed: ${response.status}`);
      }

      const extension = (await response.json()) as ExtensionInfo;
      await this.upsertCachedExtension(spaceId, extension);
      return extension;
    },

    delete: async (spaceId: string, extensionId: string) => {
      await this.apiDelete(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/extensions/${extensionId}`,
      );
      await this.removeCachedExtension(spaceId, extensionId);
    },

    install: async (
      spaceId: string,
      extensionId: string,
      options: { version?: string } = {},
    ): Promise<ExtensionInfo> => {
      const extension = await this.apiPost<ExtensionInfo>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/extensions/install`,
        { extensionId, version: options.version },
      );
      await this.upsertCachedExtension(spaceId, extension);
      return extension;
    },

    app: async (spaceId: string, extensionId: string): Promise<AppBundle> =>
      await this.apiGet<AppBundle>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/extensions/${extensionId}/app`,
      ),

    versions: async (
      spaceId: string,
      extensionId: string,
    ): Promise<ExtensionVersionInfo[]> => {
      const { versions } = await this.apiGet<{ versions: ExtensionVersionInfo[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/extensions/${extensionId}/versions`,
      );
      return versions;
    },

    restoreVersion: async (
      spaceId: string,
      extensionId: string,
      versionId: number,
    ): Promise<ExtensionInfo> => {
      const extension = await this.apiPost<ExtensionInfo>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/extensions/${extensionId}/versions`,
        { versionId },
      );
      await this.upsertCachedExtension(spaceId, extension);
      return extension;
    },

    drafts: async (spaceId: string): Promise<ExtensionDraftInfo[]> => {
      const { drafts } = await this.apiGet<{ drafts: ExtensionDraftInfo[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/extension-drafts`,
      );
      return drafts;
    },

    draft: async (spaceId: string, extensionId: string): Promise<ExtensionDraftBundle> =>
      await this.apiGet<ExtensionDraftBundle>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/extension-drafts/${extensionId}`,
      ),

    applyDraft: async (
      spaceId: string,
      extensionId: string,
      digest: string,
    ): Promise<ExtensionInfo> => {
      const extension = await this.apiPost<ExtensionInfo>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/extension-drafts/${extensionId}`,
        { digest },
      );
      await this.upsertCachedExtension(spaceId, extension);
      return extension;
    },

    discardDraft: async (spaceId: string, extensionId: string) => {
      await this.apiDelete(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/extension-drafts/${extensionId}`,
      );
    },

    downloadPackage: async (spaceId: string, extensionId: string): Promise<Blob> => {
      const response = await fetch(
        `/api/v1/spaces/${spaceId}/extensions/${extensionId}/package`,
      );
      if (!response.ok) {
        const error = await response.json().catch(() => ({ error: "Download failed" }));
        throw new Error(error.error || `Download failed: ${response.status}`);
      }
      return await response.blob();
    },
  };

  store = {
    list: async (): Promise<StoreCatalogue> => {
      return await this.apiGet<StoreCatalogue>(
        this.baseUrl,
        `/api/v1/marketplace/extensions`,
      );
    },

    get: async (extensionId: string): Promise<StoreExtensionDetail> => {
      return await this.apiGet<StoreExtensionDetail>(
        this.baseUrl,
        `/api/v1/marketplace/extensions/${extensionId}`,
      );
    },
  };

  linkPreview = {
    get: async (
      url: string,
    ): Promise<{
      url: string;
      title: string | null;
      description: string | null;
      image: string | null;
      video: string | null;
      siteName: string | null;
      favicon: string | null;
      updatedAt: string | null;
      fetchedAt: number;
      vektorDocument?: {
        address: string;
        documentId: string;
        documentSlug: string;
        spaceId: string;
        spaceSlug: string;
        spaceName: string;
        type: string;
        content: string;
      };
    }> => {
      return await this.apiGet(this.baseUrl, `/api/v1/url-metadata`, { url });
    },
  };

  comments = {
    get: async (spaceId: string, documentId: string) => {
      const response = await this.apiGet<{ comments: Comment[] }>(
        this.baseUrl,
        this.commentsPath(spaceId, documentId),
      );
      await this.commentsList(spaceId, documentId).write(response.comments);
      return response.comments;
    },

    getCached: async (spaceId: string, documentId: string) => {
      return await this.commentsList(spaceId, documentId).read();
    },

    subscribeCached: (
      spaceId: string,
      documentId: string,
      callback: (comments: Comment[] | undefined) => void,
    ) => {
      return this.commentsList(spaceId, documentId).subscribe(callback);
    },

    post: async (
      spaceId: string,
      documentId: string,
      body: {
        content: string;
        parentId: string | null;
        reference: string | null;
        type: string;
      },
    ) => {
      const list = this.commentsList(spaceId, documentId);
      const previous = await list.read();
      const optimisticId =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? `optimistic-${crypto.randomUUID()}`
          : `optimistic-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const now = new Date().toISOString();
      const optimisticComment: Comment = {
        id: optimisticId,
        resourceType: "document",
        resourceId: documentId,
        content: body.content,
        reference: body.reference,
        parentId: body.parentId,
        type: body.type,
        createdAt: now,
        createdBy: "",
        updatedAt: now,
      };
      if (previous) await list.write([...previous, optimisticComment]);
      try {
        const response = await this.apiPost<{ comment: Comment }>(
          this.baseUrl,
          `/api/v1/spaces/${spaceId}/comments`,
          { ...body, documentId },
        );
        if (previous) {
          const current = (await list.read()) ?? [];
          await list.write(
            current.map((comment) =>
              comment.id === optimisticId ? response.comment : comment,
            ),
          );
        }
        return response.comment;
      } catch (error) {
        if (previous) await list.write(previous);
        throw error;
      }
    },

    patchCached: async (
      spaceId: string,
      documentId: string,
      commentIds: string[],
      reference: string,
    ) => {
      const list = this.commentsList(spaceId, documentId);
      const previous = await list.read();
      if (!previous) return false;
      const ids = new Set(commentIds);
      let changed = false;
      const next = previous.map((comment) => {
        if (!ids.has(comment.id) || comment.reference === reference) {
          return comment;
        }
        changed = true;
        return { ...comment, reference };
      });
      if (changed) {
        await list.write(next);
      }
      return true;
    },

    patch: async (
      spaceId: string,
      documentId: string,
      body: {
        commentIds: string[];
        reference: string;
      },
    ) => {
      const list = this.commentsList(spaceId, documentId);
      const previous = await list.read();
      if (previous) {
        const ids = new Set(body.commentIds);
        await list.write(
          previous.map((comment) =>
            ids.has(comment.id) ? { ...comment, reference: body.reference } : comment,
          ),
        );
      }
      try {
        await this.apiPatch<{ success: boolean }>(
          this.baseUrl,
          `/api/v1/spaces/${spaceId}/comments`,
          { ...body, documentId },
        );
      } catch (error) {
        if (previous) await list.write(previous);
        throw error;
      }
    },

    resolve: async (spaceId: string, documentId: string, commentIds: string[]) => {
      const list = this.commentsList(spaceId, documentId);
      const previous = await list.read();
      if (previous) {
        const ids = new Set(commentIds);
        await list.write(previous.filter((comment) => !ids.has(comment.id)));
      }
      try {
        await this.apiPatch<{ success: boolean }>(
          this.baseUrl,
          `/api/v1/spaces/${spaceId}/comments`,
          { commentIds, archived: true, documentId },
        );
        await this.comments.get(spaceId, documentId).catch(() => undefined);
      } catch (error) {
        if (previous) await list.write(previous);
        throw error;
      }
    },

    delete: async (spaceId: string, documentId: string, commentId: string) => {
      const list = this.commentsList(spaceId, documentId);
      const previous = await list.read();
      if (previous) {
        await list.write(previous.filter((comment) => comment.id !== commentId));
      }
      try {
        await this.apiFetch<void>(this.baseUrl, `/api/v1/spaces/${spaceId}/comments`, {
          method: "DELETE",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ commentId, documentId }),
        });
      } catch (error) {
        if (previous) await list.write(previous);
        throw error;
      }
    },

    stop: async (spaceId: string, documentId: string, selector: string) => {
      return await this.apiPost<{ stopped: boolean }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/documents/${encodeURIComponent(documentId)}/comments/stop`,
        { selector },
      );
    },
  };

  workflows = {
    startRun: async (
      spaceId: string,
      documentId: string,
      inputs?: Record<string, unknown>,
      options?: { sourceExtensionId?: string; node?: string },
    ): Promise<{ runId: string }> => {
      return await this.apiPost<{ runId: string }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/workflows/runs`,
        {
          documentId,
          inputs,
          sourceExtensionId: options?.sourceExtensionId,
          node: options?.node,
        },
      );
    },

    getLatestRun: async (
      spaceId: string,
      documentId: string,
    ): Promise<{ runId: string; status: string } | null> => {
      try {
        return await this.apiGet<{ runId: string; status: string }>(
          this.baseUrl,
          `/api/v1/spaces/${spaceId}/workflows/runs?documentId=${encodeURIComponent(documentId)}`,
        );
      } catch {
        return null;
      }
    },

    getRun: async (spaceId: string, runId: string): Promise<WorkflowRunStatus> => {
      return await this.apiGet<WorkflowRunStatus>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/workflows/runs/${runId}`,
      );
    },

    cancelRun: async (spaceId: string, runId: string): Promise<void> => {
      await this.apiPost<{ ok: true }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/workflows/runs/${runId}`,
      );
    },

    retryRun: async (spaceId: string, runId: string): Promise<{ runId: string }> => {
      return await this.apiPost<{ runId: string }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/workflows/runs`,
        { resumeFromRunId: runId },
      );
    },

    listRuns: async (
      spaceId: string,
      query?: {
        sourceExtensionId?: string;
        filterDocumentId?: string;
        limit?: number;
        cursor?: string;
      },
    ) => {
      const response = await this.apiGet<{
        runs: {
          runId: string;
          documentId: string;
          documentSlug: string | null;
          documentTitle: string;
          status: string;
          createdAt: string;
          startedAt: string | null;
          finishedAt: string | null;
          sourceExtensionId: string | null;
          runtimeInputs: Record<string, unknown>;
        }[];
        limit: number;
        nextCursor: string | null;
      }>(this.baseUrl, `/api/v1/spaces/${spaceId}/workflows/runs`, query);
      return response;
    },

    listSchedules: async (spaceId: string) => {
      return await this.apiGet<{ schedules: WorkflowSchedule[] }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/workflows/schedules`,
      );
    },

    createSchedule: async (
      spaceId: string,
      body: {
        documentId: string;
        cronExpression: string;
        timezone?: string;
        inputs?: Record<string, unknown>;
        enabled?: boolean;
      },
    ) => {
      return await this.apiPost<{ schedule: WorkflowSchedule }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/workflows/schedules`,
        body,
      );
    },

    updateSchedule: async (
      spaceId: string,
      scheduleId: string,
      body: {
        cronExpression?: string;
        timezone?: string | null;
        inputs?: Record<string, unknown> | null;
        enabled?: boolean;
      },
    ) => {
      return await this.apiPatch<{ schedule: WorkflowSchedule }>(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/workflows/schedules/${scheduleId}`,
        body,
      );
    },

    deleteSchedule: async (spaceId: string, scheduleId: string) => {
      await this.apiDelete(
        this.baseUrl,
        `/api/v1/spaces/${spaceId}/workflows/schedules/${scheduleId}`,
      );
    },
  };

  jobs = {
    run: async (
      spaceId: string,
      jobId: string,
      inputs: Record<string, unknown> = {},
      node?: string,
      extensionId?: string,
    ): Promise<{ outputs: Record<string, unknown>; logs: string[] }> => {
      return await this.apiPost(this.baseUrl, `/api/v1/spaces/${spaceId}/jobs/run`, {
        jobId,
        inputs,
        node,
        extensionId,
      });
    },

    runStream: (
      spaceId: string,
      jobId: string,
      inputs: Record<string, unknown> = {},
      signal?: AbortSignal,
      node?: string,
    ): Promise<Response> => {
      return fetch(`${this.baseUrl}/api/v1/spaces/${spaceId}/jobs/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ jobId, inputs, stream: true, node }),
        signal,
      });
    },
  };

  runners = {
    list: async (
      spaceId: string,
    ): Promise<{ runners: RunnerSummary[]; nodes: NodeSummary[] }> => {
      return await this.apiGet(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/runners`,
      );
    },

    create: async (
      spaceId: string,
      body: { name: string; url: string },
    ): Promise<{ runner: RunnerSummary; secret: string }> => {
      return await this.apiPost(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/runners`,
        body,
      );
    },

    available: async (spaceId: string): Promise<string[]> => {
      const { runners } = await this.apiGet<{ runners: string[] }>(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/available-runners?for=jobs`,
      );
      return runners;
    },

    describe: async (spaceId: string, runnerId: string): Promise<RunnerSummary> => {
      const { runner } = await this.apiPost<{ runner: RunnerSummary }>(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/runners/${encodeURIComponent(runnerId)}/describe`,
        {},
      );
      return runner;
    },

    delete: async (spaceId: string, runnerId: string): Promise<void> => {
      await this.apiDelete(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/runners/${encodeURIComponent(runnerId)}`,
      );
    },
  };

  private readonly chatChannelsCache = this.cachedSpaceResource<ChatSession[]>(
    (spaceId) => `chat-channels:${spaceId}`,
    async (spaceId) => {
      const { sessions } = await this.apiGet<{ sessions: ChatSession[] }>(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/chat/sessions`,
      );
      return sessions;
    },
  );

  chatSessions = {
    list: this.chatChannelsCache.get,

    getCached: this.chatChannelsCache.getCached,

    subscribeCached: this.chatChannelsCache.subscribeCached,

    threads: async (spaceId: string, channelId: string): Promise<ChatSession[]> => {
      const { sessions } = await this.apiGet<{ sessions: ChatSession[] }>(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/chat/sessions`,
        { parent: channelId },
      );
      return sessions;
    },

    get: async (spaceId: string, sessionId: string): Promise<ChatSession> => {
      const { session } = await this.apiGet<{ session: ChatSession }>(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/chat/sessions/${encodeURIComponent(sessionId)}`,
      );
      return session;
    },

    messages: async (
      spaceId: string,
      sessionId: string,
      page: { before?: number; limit?: number } = {},
    ): Promise<{ messages: ChatMessageRow[]; hasMore: boolean }> =>
      await this.apiGet(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/chat/sessions/${encodeURIComponent(sessionId)}/messages`,
        page,
      ),

    markRead: async (
      spaceId: string,
      sessionId: string,
      seq?: number,
    ): Promise<number> => {
      const { lastReadSeq } = await this.apiPost<{ lastReadSeq: number }>(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/chat/sessions/${encodeURIComponent(sessionId)}/read`,
        seq === undefined ? {} : { seq },
      );
      return lastReadSeq;
    },

    create: async (spaceId: string, params: NewChatSession): Promise<string> => {
      const { result } = await this.apiPost<{ result: { sessionId: string } }>(
        this.baseUrl,
        "/api/v1/chat/acp",
        {
          jsonrpc: "2.0",
          id: crypto.randomUUID(),
          method: "session/new",
          params,
        },
        { headers: { "Content-Type": "application/json", "X-Space-Id": spaceId } },
      );
      return result.sessionId;
    },

    update: async (
      spaceId: string,
      sessionId: string,
      patch: {
        title?: string;
        avatar?: string | null;
        rolePrompt?: string | null;
        visibility?: "space" | "private";
        access?: "viewer" | "editor";
        archived?: boolean;
      },
    ): Promise<void> => {
      await this.apiPatch(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/chat/sessions/${encodeURIComponent(sessionId)}`,
        patch,
      );
    },

    delete: async (spaceId: string, sessionId: string): Promise<void> => {
      await this.apiDelete(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/chat/sessions/${encodeURIComponent(sessionId)}`,
      );
    },

    decideApproval: async (
      spaceId: string,
      sessionId: string,
      id: string,
      approved: boolean,
    ): Promise<void> => {
      await this.apiPost(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/chat/sessions/${encodeURIComponent(sessionId)}/approvals`,
        { id, approved },
      );
    },

    applyRoleProposal: async (
      spaceId: string,
      sessionId: string,
      callId: string,
    ): Promise<void> => {
      await this.apiPost(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/chat/sessions/${encodeURIComponent(sessionId)}/role-proposals`,
        { callId },
      );
    },

    revert: async (
      spaceId: string,
      sessionId: string,
      seq: number,
    ): Promise<{
      content: string;
      attachments: NonNullable<AIChatMessage["attachments"]>;
    }> =>
      await this.apiPost(
        this.baseUrl,
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/chat/sessions/${encodeURIComponent(sessionId)}/revert`,
        { seq },
      ),

    /** Posts a message without following the answer, which the server finishes on its own. */
    post: async (
      spaceId: string,
      sessionId: string,
      text: string,
      additionalContext?: string,
    ): Promise<void> => {
      const controller = new AbortController();
      await acpHttpClient("/api/v1/chat/acp", { "X-Space-Id": spaceId }).stream(
        "session/prompt",
        {
          sessionId,
          prompt: [{ type: "text", text }],
          additionalContext,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
        controller.signal,
      );
      controller.abort();
    },

    cancel: async (spaceId: string, sessionId: string): Promise<void> => {
      await this.apiFetch<void>(this.baseUrl, "/api/v1/chat/acp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Space-Id": spaceId },
        credentials: "same-origin",
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId },
        }),
      });
    },
  };

  documentDiff = {
    get: async (
      spaceId: string,
      documentId: string,
      rev: string,
      format?: "html",
    ): Promise<string> => {
      const formatQuery = format ? `&format=${encodeURIComponent(format)}` : "";
      const response = await fetch(
        `${this.baseUrl}/api/v1/spaces/${encodeURIComponent(spaceId)}/documents/${encodeURIComponent(documentId)}/diff?rev=${encodeURIComponent(rev)}${formatQuery}`,
        { credentials: "same-origin" },
      );
      if (!response.ok)
        throw new Error(
          `API request failed: ${response.status} ${await response.text()}`,
        );
      return response.text();
    },
  };

  private getRealtimeConnection(spaceId: string): RealtimeConnection {
    const existingConnection = this.realtimeConnections.get(spaceId);
    if (existingConnection) {
      if (existingConnection.idleTimer !== null) {
        clearTimeout(existingConnection.idleTimer);
        existingConnection.idleTimer = null;
      }
      return existingConnection;
    }

    if (!this.socketHost) {
      throw new Error("provide a socketHost in options");
    }

    const connection: RealtimeConnection = {
      spaceId,
      socket: undefined as unknown as WebSocket,
      ready: Promise.resolve(),
      topicRefCounts: new Map(),
      subscriptions: new Set(),
      presenceSubscriptions: new Set(),
      yjsRooms: new Map(),
      canvasRooms: new Map(),
      presenceJoinPayloads: new Map(),
      closed: false,
      syncCursor: null,
      reconnectAttempts: 0,
      reconnectTimer: null,
      idleTimer: null,
      pingTimer: null,
      pongTimer: null,
    };

    this.openRealtimeSocket(connection);
    this.realtimeConnections.set(spaceId, connection);
    return connection;
  }

  private openRealtimeSocket(connection: RealtimeConnection): void {
    if (!this.socketHost) {
      throw new Error("provide a socketHost in options");
    }

    const protocol = window.location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(
      `${protocol}://${this.socketHost}/events/${connection.spaceId}`,
    );
    socket.binaryType = "arraybuffer";
    connection.socket = socket;
    connection.ready = new Promise<void>((resolve) => {
      socket.addEventListener("open", () => resolve(), { once: true });
    });

    socket.addEventListener("open", () => {
      if (connection.socket !== socket) return;
      setConnectionState(connection.spaceId, "online");
      setTimeout(() => {
        if (connection.socket === socket) connection.reconnectAttempts = 0;
      }, RECONNECT_SETTLED_MS);
      this.resyncRealtimeConnection(connection);
      this.startRealtimeHeartbeat(connection);
    });

    socket.addEventListener("message", (event) => {
      if (connection.socket !== socket) return;
      this.handleRealtimeMessage(connection, event);
    });

    const onClose = (event: Event) => {
      if (connection.socket !== socket) return;
      this.handleRealtimeClose(connection, (event as CloseEvent).code);
    };
    socket.addEventListener("close", onClose);
    socket.addEventListener("error", onClose);
  }

  private handleRealtimeMessage(
    connection: RealtimeConnection,
    event: MessageEvent,
  ): void {
    if (event.data === WS_PONG) {
      this.clearRealtimePongTimeout(connection);
      return;
    }
    if (!(event.data instanceof ArrayBuffer)) return;
    const { type, payload } = wsDecode(new Uint8Array(event.data));

    if (type === WsMsgType.Error) {
      const detail = wsDecodeJson<RealtimeErrorPayload>(payload);
      console.error("Realtime error frame", { spaceId: connection.spaceId, detail });
      if (detail.documentId) {
        const message = detail.message || "The server refused the changes";
        setRejectedEdits(connection.spaceId, detail.documentId, message);
        this.failYjsRoomJoins(connection, detail.documentId, message);
        for (const room of connection.canvasRooms.get(detail.documentId) ?? []) {
          room.error(new Error(message));
        }
      }
      return;
    }

    if (
      type === WsMsgType.CanvasJoined ||
      type === WsMsgType.CanvasOps ||
      type === WsMsgType.CanvasFlushed ||
      type === WsMsgType.CanvasReload
    ) {
      const frame = wsDecodeDocumentFrame(payload);
      const rooms = [...(connection.canvasRooms.get(frame.documentId) ?? [])];
      if (type === WsMsgType.CanvasOps) {
        const ops = decodeCanvasOps(frame.payload, false);
        for (const room of rooms) room.ops(ops.opId, ops.records, ops.source ?? "user");
        return;
      }
      const json = JSON.parse(new TextDecoder().decode(frame.payload));
      for (const room of rooms) {
        if (type === WsMsgType.CanvasJoined) room.joined(json as CanvasJoined);
        else if (type === WsMsgType.CanvasFlushed)
          room.flushed(json as CanvasFlushedPayload);
        else room.reload(json as CanvasReloadPayload);
      }
      return;
    }

    if (type === WsMsgType.AccessChanged) {
      const change = wsDecodeJson<Omit<RealtimeAccessChangedMessage, "type">>(payload);
      for (const listener of this.realtimeAccessListeners) {
        listener({ spaceId: connection.spaceId, ...change });
      }
      return;
    }

    if (type === WsMsgType.Event) {
      const msg = wsDecodeJson<Omit<RealtimeEventMessage, "type">>(payload);

      if (msg.epoch !== undefined && msg.seq !== undefined) {
        const held = connection.syncCursor;
        if (!held || held.epoch !== msg.epoch || msg.seq > held.seq) {
          connection.syncCursor = { epoch: msg.epoch, seq: msg.seq };
        }
      }

      if (msg.resync) {
        this.notifyRealtimeResync(connection);
        return;
      }

      for (const subscription of connection.subscriptions) {
        if (!msg.events.some(({ topic }) => subscription.topics.has(topic))) continue;
        subscription.callback({ type: "event", ...msg });
      }
      return;
    }

    if (type === WsMsgType.YjsJoined) {
      const joined = wsDecodeJson<YjsPersistedPayload>(payload);
      for (const entry of connection.yjsRooms.get(joined.documentId) ?? []) {
        entry.generation = joined.generation;
        entry.persisted = decodeBase64(joined.persisted);
        entry.joinPending = true;
      }
      return;
    }

    if (type === WsMsgType.YjsPersisted) {
      const persisted = wsDecodeJson<YjsPersistedPayload>(payload);
      for (const entry of connection.yjsRooms.get(persisted.documentId) ?? []) {
        entry.persisted = decodeBase64(persisted.persisted);
        entry.tracker?.stored(persisted.generation, entry.persisted);
        this.settleYjsEntry(entry);
      }
      return;
    }

    if (type === WsMsgType.YjsReset) {
      const reset = wsDecodeJson<YjsRoomGenerationPayload>(payload);
      for (const entry of connection.yjsRooms.get(reset.documentId) ?? []) {
        if (entry.onReset)
          this.handOffYjsEntry(connection.spaceId, reset.documentId, entry);
        else this.releaseYjsEntry(connection.spaceId, reset.documentId, entry);
        entry.pendingUpdates = [];
        entry.awaitingSyncRequest = false;
        entry.joinedSocket = null;
        const onReset = entry.onReset;
        entry.onSynced = undefined;
        entry.onError = undefined;
        entry.onReset = undefined;
        onReset?.();
      }
      return;
    }

    if (type === WsMsgType.YjsUpdate) {
      const { documentId, update } = wsDecodeYjsUpdate(payload);
      const ydocs = connection.yjsRooms.get(documentId);
      if (ydocs) {
        for (const entry of ydocs) {
          applyUpdate(entry.ydoc, update, "remote");
          entry.joinedSocket = connection.socket;
          if (!entry.awaitingSyncRequest && entry.generation) {
            const pending = entry.pendingUpdates;
            entry.pendingUpdates = [];
            for (const localUpdate of pending) {
              connection.socket.send(wsEncodeYjsUpdate(documentId, localUpdate));
            }
          }
          const onSynced = entry.onSynced;
          entry.onSynced = undefined;
          entry.onError = undefined;
          onSynced?.();
          if (entry.joinPending && entry.generation && entry.persisted) {
            entry.joinPending = false;
            entry.tracker?.joined(entry.generation, entry.persisted);
            this.restoreYjsEntry(entry);
          }
        }
      }
      return;
    }

    if (type === WsMsgType.YjsSyncRequest) {
      const { documentId, update: serverStateVector } = wsDecodeYjsUpdate(payload);
      const ydocs = connection.yjsRooms.get(documentId);
      for (const entry of ydocs ?? []) {
        const missing = encodeStateAsUpdate(entry.ydoc, serverStateVector);
        if (missing.length > 2) {
          this.sendRealtimeEphemeral(connection, wsEncodeYjsUpdate(documentId, missing));
        }
        entry.pendingUpdates = [];
        entry.awaitingSyncRequest = false;
      }
      return;
    }

    if (
      type === WsMsgType.PresenceSnapshot ||
      type === WsMsgType.PresenceUpdate ||
      type === WsMsgType.PresenceLeave
    ) {
      const msg =
        type === WsMsgType.PresenceSnapshot
          ? ({
              type: "presence-snapshot",
              ...wsDecodeJson<Omit<PresenceSnapshotMessage, "type">>(payload),
            } satisfies PresenceSnapshotMessage)
          : type === WsMsgType.PresenceUpdate
            ? ({
                type: "presence-update",
                ...wsDecodeJson<Omit<PresenceUpdateMessage, "type">>(payload),
              } satisfies PresenceUpdateMessage)
            : ({
                type: "presence-leave",
                ...wsDecodeJson<Omit<PresenceLeaveMessage, "type">>(payload),
              } satisfies PresenceLeaveMessage);

      for (const subscription of connection.presenceSubscriptions) {
        const targetRoom = msg.type === "presence-update" ? msg.presence.room : msg.room;
        if (targetRoom !== subscription.room) continue;
        subscription.callback(msg);
      }
    }
  }

  private notifyRealtimeResync(connection: RealtimeConnection): void {
    for (const subscription of connection.subscriptions) {
      const topics = [...subscription.topics];
      if (topics.length === 0) continue;
      subscription.callback({
        type: "event",
        resync: true,
        topics,
        events: topics.map((topic) => ({ topic })),
        timestamp: new Date().toISOString(),
      });
    }
  }

  private pingRealtimeConnection(connection: RealtimeConnection): void {
    if (connection.socket.readyState !== WebSocket.OPEN) return;
    if (connection.pongTimer !== null) return;

    connection.socket.send(WS_PING);
    connection.pongTimer = setTimeout(() => {
      connection.pongTimer = null;
      try {
        connection.socket.close();
      } catch {}
      this.handleRealtimeClose(connection);
    }, REALTIME_PONG_TIMEOUT_MS);
  }

  private startRealtimeHeartbeat(connection: RealtimeConnection): void {
    this.stopRealtimeHeartbeat(connection);
    connection.pingTimer = setInterval(
      () => this.pingRealtimeConnection(connection),
      REALTIME_PING_INTERVAL_MS,
    );
  }

  private clearRealtimePongTimeout(connection: RealtimeConnection): void {
    if (connection.pongTimer === null) return;
    clearTimeout(connection.pongTimer);
    connection.pongTimer = null;
  }

  private stopRealtimeHeartbeat(connection: RealtimeConnection): void {
    if (connection.pingTimer !== null) {
      clearInterval(connection.pingTimer);
      connection.pingTimer = null;
    }
    this.clearRealtimePongTimeout(connection);
  }

  private reconnectRealtimeNow(): void {
    for (const connection of this.realtimeConnections.values()) {
      if (connection.closed) continue;

      if (connection.socket.readyState === WebSocket.OPEN) {
        this.pingRealtimeConnection(connection);
        continue;
      }

      if (connection.reconnectTimer === null) continue;
      clearTimeout(connection.reconnectTimer);
      connection.reconnectTimer = null;
      connection.reconnectAttempts = 0;
      this.openRealtimeSocket(connection);
    }
  }

  private handleRealtimeClose(connection: RealtimeConnection, code?: number): void {
    this.stopRealtimeHeartbeat(connection);
    if (connection.closed) return;

    setConnectionState(
      connection.spaceId,
      code === WS_CLOSE_FORBIDDEN
        ? "forbidden"
        : code === WS_CLOSE_UNAUTHORIZED
          ? "signed-out"
          : "offline",
    );

    if (code === WS_CLOSE_FORBIDDEN) {
      this.teardownRealtimeConnection(connection);
      return;
    }

    if (
      connection.subscriptions.size === 0 &&
      connection.presenceSubscriptions.size === 0 &&
      connection.yjsRooms.size === 0 &&
      connection.canvasRooms.size === 0
    ) {
      this.teardownRealtimeConnection(connection);
      return;
    }

    this.scheduleRealtimeReconnect(connection);
  }

  private scheduleRealtimeReconnect(connection: RealtimeConnection): void {
    if (connection.closed || connection.reconnectTimer !== null) return;

    const attempt = connection.reconnectAttempts;
    const delay =
      Math.min(30_000, 1_000 * 2 ** attempt) + Math.floor(Math.random() * 1_000);
    connection.reconnectAttempts = attempt + 1;

    connection.reconnectTimer = setTimeout(() => {
      connection.reconnectTimer = null;
      if (connection.closed) return;
      this.openRealtimeSocket(connection);
    }, delay);
  }

  private resyncRealtimeConnection(connection: RealtimeConnection): void {
    const socket = connection.socket;
    if (socket.readyState !== WebSocket.OPEN) return;

    const topics = [...connection.topicRefCounts.keys()];
    if (topics.length > 0) {
      socket.send(this.subscribeFrame(connection, topics));
    }

    for (const [documentId, entries] of connection.yjsRooms) {
      const payload = this.yjsJoinPayload(documentId, entries);
      for (const entry of entries) {
        entry.joinedSocket = null;
        entry.awaitingSyncRequest = payload.stateVector !== undefined;
      }
      socket.send(wsEncode(WsMsgType.YjsJoin, payload));
    }

    for (const documentId of connection.canvasRooms.keys()) {
      socket.send(
        wsEncodeDocumentFrame(WsMsgType.CanvasJoin, documentId, new Uint8Array(0)),
      );
    }

    for (const payload of connection.presenceJoinPayloads.values()) {
      socket.send(wsEncode(WsMsgType.PresenceJoin, payload));
    }
  }

  private teardownRealtimeConnection(connection: RealtimeConnection): void {
    connection.closed = true;
    this.stopRealtimeHeartbeat(connection);
    if (connection.reconnectTimer !== null) {
      clearTimeout(connection.reconnectTimer);
      connection.reconnectTimer = null;
    }
    if (connection.idleTimer !== null) {
      clearTimeout(connection.idleTimer);
      connection.idleTimer = null;
    }
    if (this.realtimeConnections.get(connection.spaceId) === connection) {
      this.realtimeConnections.delete(connection.spaceId);
    }
    try {
      connection.socket.close();
    } catch {}
  }

  private isRealtimeConnectionIdle(connection: RealtimeConnection): boolean {
    return (
      connection.subscriptions.size === 0 &&
      connection.presenceSubscriptions.size === 0 &&
      connection.yjsRooms.size === 0 &&
      connection.canvasRooms.size === 0
    );
  }

  private maybeCloseRealtimeConnection(connection: RealtimeConnection): void {
    if (!this.isRealtimeConnectionIdle(connection)) return;
    if (connection.idleTimer !== null) return;

    connection.idleTimer = setTimeout(() => {
      connection.idleTimer = null;
      if (!this.isRealtimeConnectionIdle(connection)) return;
      this.teardownRealtimeConnection(connection);
    }, REALTIME_IDLE_GRACE_MS);
  }

  private sendRealtimeState(
    connection: RealtimeConnection,
    data: Uint8Array<ArrayBuffer>,
  ): void {
    if (connection.socket.readyState === WebSocket.OPEN) {
      connection.socket.send(data);
    }
  }

  private sendRealtimeEphemeral(
    connection: RealtimeConnection,
    data: Uint8Array<ArrayBuffer>,
  ): void {
    if (connection.socket.readyState === WebSocket.OPEN) {
      connection.socket.send(data);
      return;
    }
    void connection.ready.then(() => {
      if (connection.socket.readyState === WebSocket.OPEN) {
        connection.socket.send(data);
      }
    });
  }

  private subscribeFrame(
    connection: RealtimeConnection,
    topics: RealtimeTopic[],
  ): Uint8Array<ArrayBuffer> {
    return wsEncode(WsMsgType.Subscribe, {
      topics,
      ...(connection.syncCursor ? { cursor: connection.syncCursor } : {}),
    });
  }

  private sendRealtimeMessage(
    connection: RealtimeConnection,
    type: typeof WsMsgType.Subscribe | typeof WsMsgType.Unsubscribe,
    topics: RealtimeTopic[],
  ) {
    if (topics.length === 0) return;
    this.sendRealtimeState(
      connection,
      type === WsMsgType.Subscribe
        ? this.subscribeFrame(connection, topics)
        : wsEncode(type, { topics }),
    );
  }

  subscribeToTopics(
    spaceId: string,
    topics: RealtimeTopic[],
    callback: (event: RealtimeEventMessage) => void,
  ): () => void {
    const normalizedTopics = [...new Set(topics.filter(Boolean))];
    const connection = this.getRealtimeConnection(spaceId);
    const subscription: RealtimeSubscription = {
      topics: new Set(normalizedTopics),
      callback,
    };

    connection.subscriptions.add(subscription);

    const subscribeTopics: RealtimeTopic[] = [];
    for (const topic of normalizedTopics) {
      const nextCount = (connection.topicRefCounts.get(topic) ?? 0) + 1;
      connection.topicRefCounts.set(topic, nextCount);
      if (nextCount === 1) {
        subscribeTopics.push(topic);
      }
    }
    this.sendRealtimeMessage(connection, WsMsgType.Subscribe, subscribeTopics);

    return () => {
      connection.subscriptions.delete(subscription);

      const unsubscribeTopics: RealtimeTopic[] = [];
      for (const topic of normalizedTopics) {
        const currentCount = connection.topicRefCounts.get(topic);
        if (!currentCount) {
          continue;
        }

        if (currentCount === 1) {
          connection.topicRefCounts.delete(topic);
          unsubscribeTopics.push(topic);
          continue;
        }

        connection.topicRefCounts.set(topic, currentCount - 1);
      }

      this.sendRealtimeMessage(connection, WsMsgType.Unsubscribe, unsubscribeTopics);

      this.maybeCloseRealtimeConnection(connection);
    };
  }

  private yjsJoinPayload(
    documentId: string,
    entries: Iterable<YjsRoomEntry>,
  ): YjsJoinPayload {
    const first = entries[Symbol.iterator]().next();
    if (first.done) return { documentId };
    const vector = encodeStateVector(first.value.ydoc);
    const generation = first.value.generation;
    if (vector.length <= 1) {
      return { documentId, ...(generation ? { generation } : {}) };
    }
    let binary = "";
    for (const byte of vector) binary += String.fromCharCode(byte);
    return {
      documentId,
      ...(generation ? { generation } : {}),
      stateVector: btoa(binary),
    };
  }

  private failYjsRoomJoins(
    connection: RealtimeConnection,
    documentId: string,
    message: string | undefined,
  ): void {
    const entries = connection.yjsRooms.get(documentId);
    if (!entries) return;
    for (const entry of entries) {
      const onError = entry.onError;
      entry.onSynced = undefined;
      entry.onError = undefined;
      onError?.(new Error(message || "The server refused the document"));
    }
  }

  isRealtimeConnected(spaceId: string): boolean {
    const connection = this.realtimeConnections.get(spaceId);
    if (!connection || connection.closed) return false;
    return connection.socket?.readyState === WebSocket.OPEN;
  }

  subscribeToRealtimeAccessChanges(
    listener: (change: RealtimeAccessChange) => void,
  ): () => void {
    this.realtimeAccessListeners.add(listener);
    return () => this.realtimeAccessListeners.delete(listener);
  }

  subscribeToDocument(
    spaceId: string,
    documentId: string,
    callback: (event: RealtimeEventMessage) => void,
  ): () => void {
    return this.subscribeToTopics(
      spaceId,
      [realtimeTopics.document(documentId)],
      callback,
    );
  }

  subscribeToDocumentTree(
    spaceId: string,
    callback: (event: RealtimeEventMessage) => void,
  ): () => void {
    return this.subscribeToTopics(spaceId, [realtimeTopics.documentTree], callback);
  }

  subscribeToWorkflowRuns(
    spaceId: string,
    callback: (event: RealtimeEventMessage) => void,
  ): () => void {
    return this.subscribeToTopics(spaceId, [realtimeTopics.workflowRuns], callback);
  }

  restoreYjsEntry(entry: YjsRoomEntry): void {
    const tracker = entry.tracker;
    const snapshots = entry.restoring;
    if (!tracker || !Array.isArray(snapshots)) return;
    entry.restoring = "running";
    void tracker
      .restore(snapshots)
      .then(() => tracker.adopt())
      .then(() => {
        entry.restoring = "done";
        this.settleYjsEntry(entry);
      })
      .catch((error: unknown) => {
        console.error("Could not restore unsaved document changes", error);
      });
  }

  settleYjsEntry(entry: YjsRoomEntry): void {
    if (entry.onSettled && entry.restoring === "done" && !entry.tracker?.pending()) {
      entry.onSettled();
    }
  }

  /** A reset needs a fresh Y.Doc; its unsaved edits move to the next join. */
  handOffYjsEntry(spaceId: string, documentId: string, entry: YjsRoomEntry): void {
    const { tracker, owner } = entry;
    if (!tracker || !owner) return;
    const snapshot = tracker.snapshot();
    const key = `${spaceId}:${documentId}`;
    this.textHandoffs.set(key, [
      ...(this.textHandoffs.get(key) ?? []),
      {
        owner,
        snapshots: [
          ...(Array.isArray(entry.restoring) ? entry.restoring : []),
          ...(snapshot ? [snapshot] : []),
        ],
      },
    ]);
    entry.tracker = null;
    entry.owner = null;
    void tracker.dispose(false);
  }

  joinYjsRoom(
    spaceId: string,
    documentId: string,
    ydoc: YDoc,
    onSynced?: () => void,
    onError?: (error: Error) => void,
    onReset?: () => void,
    onSettled?: () => void,
  ): () => void {
    if (!(ydoc instanceof YDoc)) {
      console.warn("Ignoring Yjs room join without a Y.Doc", { documentId, spaceId });
      return () => {};
    }

    const connection = this.getRealtimeConnection(spaceId);

    const handoffs = this.textHandoffs.get(`${spaceId}:${documentId}`);
    const handoff = handoffs?.shift();
    if (handoffs?.length === 0) this.textHandoffs.delete(`${spaceId}:${documentId}`);
    const owner = this.outbox.ready ? (handoff?.owner ?? this.outbox.claim()) : null;

    let ydocs = connection.yjsRooms.get(documentId);
    const entry: YjsRoomEntry = {
      ydoc,
      pendingUpdates: [],
      awaitingSyncRequest: false,
      joinedSocket: null,
      onSynced,
      onError,
      onReset,
      owner,
      tracker: owner
        ? trackText({ outbox: this.outbox, spaceId, documentId, ydoc, owner })
        : null,
      persisted: null,
      joinPending: false,
      restoring: handoff?.snapshots ?? [],
      onSettled: onSettled ?? null,
    };
    if (!ydocs) {
      ydocs = new Set();
      connection.yjsRooms.set(documentId, ydocs);
      ydocs.add(entry);
      const payload = this.yjsJoinPayload(documentId, ydocs);
      entry.awaitingSyncRequest = payload.stateVector !== undefined;
      this.sendRealtimeState(connection, wsEncode(WsMsgType.YjsJoin, payload));
    } else {
      const source = ydocs.values().next().value;
      if (source) {
        applyUpdate(ydoc, encodeStateAsUpdate(source.ydoc), "remote");
        entry.generation = source.generation;
        entry.joinedSocket = source.joinedSocket;
        entry.awaitingSyncRequest = source.awaitingSyncRequest;
        queueMicrotask(() => {
          entry.onSynced = undefined;
          entry.onError = undefined;
          entry.onReset = undefined;
          onSynced?.();
          if (entry.generation && source.persisted && !source.joinPending) {
            entry.persisted = source.persisted;
            entry.tracker?.joined(entry.generation, entry.persisted);
            this.restoreYjsEntry(entry);
          }
        });
      }
      ydocs.add(entry);
    }

    const handleUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === "remote") return;
      entry.tracker?.changed();
      const rooms = connection.yjsRooms.get(documentId);
      if (rooms) {
        for (const peer of rooms) {
          if (peer !== entry) {
            applyUpdate(peer.ydoc, update, "remote");
          }
        }
      }
      if (
        entry.generation &&
        entry.joinedSocket === connection.socket &&
        connection.socket.readyState === WebSocket.OPEN
      ) {
        connection.socket.send(wsEncodeYjsUpdate(documentId, update));
      } else {
        entry.pendingUpdates.push(update);
      }
    };

    ydoc.on("update", handleUpdate);

    return () => {
      ydoc.off("update", handleUpdate);
      const rooms = connection.yjsRooms.get(documentId);
      if (rooms) {
        rooms.delete(entry);
        if (rooms.size === 0) {
          connection.yjsRooms.delete(documentId);
        }
      }
      if (entry.onSettled) void entry.tracker?.dispose(true);
      else this.releaseYjsEntry(spaceId, documentId, entry);
      this.maybeCloseRealtimeConnection(connection);
    };
  }

  /** Stops tracking an entry; a background drain takes over its unsaved edits. */
  releaseYjsEntry(spaceId: string, documentId: string, entry: YjsRoomEntry): void {
    const tracker = entry.tracker;
    if (!tracker) return;
    entry.tracker = null;
    const unsaved = tracker.pending();
    void tracker.dispose(true).then(() => {
      if (unsaved) this.drainText(spaceId, documentId);
    });
  }

  /**
   * Syncs a document's stored, unsaved changes without showing it: joins
   * with a hidden Y.Doc that adopts them and leaves once they are persisted.
   */
  drainText(spaceId: string, documentId: string): void {
    const leave = this.joinYjsRoom(
      spaceId,
      documentId,
      new YDoc(),
      undefined,
      undefined,
      () => {
        leave();
        this.drainText(spaceId, documentId);
      },
      () => leave(),
    );
  }

  /** Same as drainText, for a canvas: a headless sync that leaves once drained. */
  drainCanvas(spaceId: string, documentId: string): void {
    drainCanvasTransport(this.canvasTransport(spaceId, documentId), (error) =>
      console.error("Could not sync unsaved canvas changes", error),
    );
  }

  /** Replays every document's unsaved changes stored by earlier tabs of this space. */
  async drainOutbox(spaceId: string): Promise<void> {
    if (!this.outbox.ready) return;
    for (const { documentId, kind } of await this.outbox.documents(spaceId)) {
      if (kind === "canvas") this.drainCanvas(spaceId, documentId);
      else this.drainText(spaceId, documentId);
    }
  }

  canvasTransport(spaceId: string, documentId: string): CanvasTransport {
    return {
      join: (handlers) => this.joinCanvasRoom(spaceId, documentId, handlers),
      load: (query) => this.loadCanvas(spaceId, documentId, query),
      outbox: () => (this.outbox.ready ? this.canvasOutbox(spaceId, documentId) : null),
    };
  }

  canvasOutbox(spaceId: string, documentId: string): CanvasOutbox {
    const outbox = this.outbox;
    const source = {};
    const owner = outbox.claim();
    const adopted: OutboxOwner[] = [];
    let live = 0;
    const count = (delta: number) => {
      live += delta;
      setPendingEdits(source, spaceId, documentId, live > 0);
    };
    return {
      put(opId, records) {
        count(1);
        const order = outbox.nextOrder();
        void owner.then((held) =>
          outbox.put({
            spaceId,
            documentId,
            owner: held.id,
            id: opId,
            kind: "canvas",
            order,
            records,
          }),
        );
      },
      remove(opId) {
        count(-1);
        void owner.then((held) =>
          outbox.remove({ spaceId, documentId, owner: held.id, id: opId }),
        );
      },
      async adopt() {
        const groups = await outbox.adopt(spaceId, documentId);
        adopted.push(...groups.map((group) => group.owner));
        const frames = groups
          .flatMap((group) => group.entries)
          .filter(
            (entry): entry is Extract<OutboxEntry, { kind: "canvas" }> =>
              entry.kind === "canvas",
          )
          .sort((a, b) => a.order - b.order);
        count(frames.length);
        return frames.map((entry) => ({
          opId: entry.id,
          records: entry.records,
          remove: () => {
            count(-1);
            void outbox.remove(entry);
          },
        }));
      },
      release() {
        setPendingEdits(source, spaceId, documentId, false);
        for (const held of adopted) held.release();
        void owner.then((held) => held.release());
      },
    };
  }

  joinCanvasRoom(
    spaceId: string,
    documentId: string,
    handlers: CanvasRoomHandlers,
  ): CanvasRoomHandle {
    const connection = this.getRealtimeConnection(spaceId);
    const rooms = connection.canvasRooms.get(documentId) ?? new Set();
    connection.canvasRooms.set(documentId, rooms);
    rooms.add(handlers);
    this.sendRealtimeState(
      connection,
      wsEncodeDocumentFrame(WsMsgType.CanvasJoin, documentId, new Uint8Array(0)),
    );
    return {
      send: (epoch, opId, records) => {
        if (connection.socket.readyState !== WebSocket.OPEN) return;
        connection.socket.send(
          wsEncodeDocumentFrame(
            WsMsgType.CanvasOps,
            documentId,
            encodeCanvasOps({ epoch, opId, records }),
          ),
        );
      },
      leave: () => {
        if (!rooms.delete(handlers) || rooms.size > 0) return;
        connection.canvasRooms.delete(documentId);
        this.sendRealtimeState(
          connection,
          wsEncodeDocumentFrame(WsMsgType.CanvasLeave, documentId, new Uint8Array(0)),
        );
        this.maybeCloseRealtimeConnection(connection);
      },
    };
  }

  async loadCanvas(
    spaceId: string,
    documentId: string,
    query: { views?: number[][]; ids?: string[]; since?: number; epoch?: string },
  ): Promise<ReadableStream<Uint8Array>> {
    const response = await fetch(
      `${this.baseUrl}/api/v1/spaces/${encodeURIComponent(spaceId)}/documents/${encodeURIComponent(documentId)}/canvas`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(query),
      },
    );
    if (response.status === 409) throw new CanvasCatchUpRefused(await response.text());
    if (!response.ok || !response.body) {
      throw new Error(`Canvas load failed: ${response.status} ${await response.text()}`);
    }
    return response.body;
  }

  joinPresenceRoom<TState>(
    spaceId: string,
    room: string,
    clientId: string,
    user: PresenceUser,
    callback: (event: PresenceMessage<TState>) => void,
    initialState?: TState,
  ): { update: (state: TState) => void; leave: () => void } {
    const connection = this.getRealtimeConnection(spaceId);
    const subscription: PresenceSubscription<TState> = {
      room,
      callback,
    };
    connection.presenceSubscriptions.add(subscription as PresenceSubscription<unknown>);

    const presenceKey = `${room}:${clientId}`;
    const joinPayload: PresenceJoinPayload<TState> = {
      room,
      clientId,
      user,
      state: initialState,
    };
    connection.presenceJoinPayloads.set(
      presenceKey,
      joinPayload as PresenceJoinPayload<unknown>,
    );
    this.sendRealtimeState(connection, wsEncode(WsMsgType.PresenceJoin, joinPayload));

    const update = (state: TState) => {
      const stored = connection.presenceJoinPayloads.get(presenceKey);
      if (stored) {
        stored.state = state;
      }
      const updatePayload: PresenceUpdatePayload<TState> = {
        room,
        clientId,
        state,
      };
      this.sendRealtimeEphemeral(
        connection,
        wsEncode(WsMsgType.PresenceUpdate, updatePayload),
      );
    };

    const leave = () => {
      connection.presenceSubscriptions.delete(
        subscription as PresenceSubscription<unknown>,
      );
      connection.presenceJoinPayloads.delete(presenceKey);
      this.sendRealtimeState(
        connection,
        wsEncode(WsMsgType.PresenceLeave, { room, clientId }),
      );

      this.maybeCloseRealtimeConnection(connection);
    };

    return { update, leave };
  }
}
