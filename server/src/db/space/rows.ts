export interface AclEntry {
  resourceType: string;
  resourceId: string;
  userId: string | null;
  groupId: string | null;
  permission: string;
  createdAt: Date;
  updatedAt: Date;
  name: string | null;
  secret: string | null;
  kind: string | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdBy: string | null;
  revokedAt: Date | null;
}

export type AccessToken = AclEntry & { secret: string; createdBy: string };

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

export interface ChatSessionRow {
  id: string;
  title: string;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  shellSnapshot: string | null;
  source: "chat" | "job";
  node: string | null;
  visibility: "space" | "private";
  access: "viewer" | "editor";
  rolePrompt: string | null;
  avatar: string | null;
  memory: string;
  memoryThroughSeq: number;
  repliedThroughSeq: number;
  parentSessionId: string | null;
  threadRootSeq: number | null;
  nodeAgent: string | null;
  managedBy: string | null;
  archived: boolean;
}

export interface ChatMessageRow {
  seq: number;
  sessionId: string;
  role: "user" | "assistant" | "tool";
  authorId: string | null;
  content: string;
  visible: boolean;
  metadata: string;
  reverted: boolean;
  pending: boolean;
  createdAt: Date;
}

export interface FileRow {
  path: string;
  documentId: string | null;
  originalName: string | null;
  mimeType: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  url: string | null;
  updatedAt: Date | null;
  extractedText: string | null;
}

export interface PropertyRow {
  id: string;
  documentId: string;
  key: string;
  value: string;
  type: string | null;
  createdAt: Date;
  updatedAt: Date;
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
