import {
  type AnySQLiteColumn,
  blob,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const spaceMetadata = sqliteTable("space_metadata", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  changeSeq: integer("change_seq").notNull().default(0),
});

export const preference = sqliteTable("preference", {
  id: text("id").primaryKey(),
  key: text("key").notNull(),
  value: text("value").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  userId: text("user_id"),
});

export const comment = sqliteTable("comment", {
  id: text("id").primaryKey(),
  parentId: text("parent_id"),
  type: text("type").notNull(),
  archived: integer("archived", { mode: "boolean" }).default(false).notNull(),
  content: text("content"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  createdBy: text("created_by").notNull(),
  resourceType: text("resource_type"),
  resourceId: text("resource_id"),
  reference: text("reference"),
});

export const extension = sqliteTable("extension", {
  id: text("id").primaryKey(),
  package: blob("snapshot", { mode: "buffer" }).notNull(),
  enabled: integer("enabled", { mode: "boolean" }).default(true).notNull(),
  source: text("source").notNull().default("upload"),
  sourceRef: text("source_ref"),
  sourcePublisher: text("source_publisher"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  createdBy: text("created_by").notNull(),
});

export const document = sqliteTable("document", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull(),
  type: text("type"),
  archived: integer("archived", { mode: "boolean" }).default(false).notNull(),
  readonly: integer("readonly", { mode: "boolean" }).default(false).notNull(),
  parentId: text("parent_id").references((): AnySQLiteColumn => document.id, {
    onDelete: "set null",
  }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  createdBy: text("created_by").notNull(),
  currentRev: integer("current_rev").default(0).notNull(),
  publishedRev: integer("published_rev"),
  changeSeq: integer("change_seq").notNull().default(0),
  contentKey: text("content_key"),
  searchEmbeddingModel: text("search_embedding_model"),
  searchUpdatedAt: integer("search_updated_at", { mode: "timestamp" }),
  content: text("content").notNull(),
  searchText: text("search_text"),
  searchEmbedding: text("search_embedding"),
});

export const revision = sqliteTable(
  "revision",
  {
    id: text("id").primaryKey(),
    documentId: text("document_id")
      .notNull()
      .references(() => document.id, { onDelete: "cascade" }),
    rev: integer("rev").notNull(),
    slug: text("slug").notNull(),
    snapshot: blob("snapshot", { mode: "buffer" }).notNull(),
    checksum: text("checksum").notNull(),
    parentRev: integer("parent_rev"),
    message: text("message"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    createdBy: text("created_by").notNull(),
  },
  (t) => [uniqueIndex("revision_document_id_rev_unique").on(t.documentId, t.rev)],
);

export const property = sqliteTable(
  "property",
  {
    id: text("id").primaryKey(),
    documentId: text("document_id")
      .notNull()
      .references(() => document.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    value: text("value").notNull(),
    type: text("type"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("property_document_id_key_unique").on(t.documentId, t.key),
    index("property_key_value_idx").on(t.key, t.value),
    index("property_key_type_idx").on(t.key, t.type),
  ],
);

export const category = sqliteTable("category", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  description: text("description"),
  color: text("color"),
  icon: text("icon"),
  documentSort: text("document_sort"),
  documentLimit: integer("document_limit"),
  order: integer("order").default(0).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const acl = sqliteTable(
  "acl",
  {
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    userId: text("user_id"),
    groupId: text("group_id"),
    permission: text("permission").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),

    name: text("name"),
    secret: text("secret").unique(),
    kind: text("kind"),
    expiresAt: integer("expires_at", { mode: "timestamp" }),
    lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
    createdBy: text("created_by"),
    revokedAt: integer("revoked_at", { mode: "timestamp" }),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.resourceType, table.resourceId, table.userId, table.groupId],
    }),
  }),
);

export type AclEntry = typeof acl.$inferSelect;
export type AclInsert = typeof acl.$inferInsert;

export type AccessToken = AclEntry & { secret: string; createdBy: string };

export const spaceSecret = sqliteTable(
  "space_secret",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description"),
    ciphertext: text("ciphertext").notNull(),
    iv: text("iv").notNull(),
    authTag: text("auth_tag").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
  },
  (table) => ({
    secretNameUnique: uniqueIndex("space_secret_name_unique").on(table.name),
  }),
);

export const spaceRunner = sqliteTable(
  "runner",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    url: text("url").notNull(),
    description: text("description").notNull(),
    ciphertext: text("ciphertext").notNull(),
    iv: text("iv").notNull(),
    authTag: text("auth_tag").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [uniqueIndex("runner_name_unique").on(table.name)],
);

export const oauthIntegration = sqliteTable(
  "oauth_integration",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    userId: text("user_id").notNull(),
    externalAccountId: text("external_account_id").notNull(),
    externalUsername: text("external_username"),
    instanceUrl: text("instance_url"),
    clientId: text("client_id"),
    aiModel: text("ai_model"),
    scope: text("scope"),
    accessTokenCiphertext: text("access_token_ciphertext").notNull(),
    accessTokenIv: text("access_token_iv").notNull(),
    accessTokenAuthTag: text("access_token_auth_tag").notNull(),
    refreshTokenCiphertext: text("refresh_token_ciphertext"),
    refreshTokenIv: text("refresh_token_iv"),
    refreshTokenAuthTag: text("refresh_token_auth_tag"),
    accessTokenExpiresAt: integer("access_token_expires_at", {
      mode: "timestamp",
    }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
  },
  (table) => ({
    providerUserUnique: uniqueIndex("oauth_integration_provider_user_unique").on(
      table.provider,
      table.userId,
    ),
  }),
);

export const oauthIntegrationState = sqliteTable(
  "oauth_integration_state",
  {
    id: text("id").primaryKey(),
    state: text("state").notNull(),
    provider: text("provider").notNull(),
    userId: text("user_id").notNull(),
    codeVerifier: text("code_verifier").notNull(),
    redirectTo: text("redirect_to"),
    instanceUrl: text("instance_url"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    stateUnique: uniqueIndex("oauth_integration_state_unique").on(table.state),
  }),
);

export const auditLog = sqliteTable("audit_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  docId: text("doc_id").notNull(),
  revisionId: integer("revision_id"),
  userId: text("user_id"),
  event: text("event").notNull(),
  details: text("details"),
  attribution: text("attribution"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export type AuditLog = typeof auditLog.$inferSelect;
export type AuditLogInsert = typeof auditLog.$inferInsert;

export const emailNotificationOutbox = sqliteTable(
  "email_notification_outbox",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    sourceId: text("source_id").notNull(),
    documentId: text("document_id")
      .notNull()
      .references(() => document.id, { onDelete: "cascade" }),
    publishedRevision: integer("published_revision"),
    previousPublishedRevision: integer("previous_published_revision"),
    actorId: text("actor_id").notNull(),
    recipientUserId: text("recipient_user_id").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    availableAt: integer("available_at", { mode: "timestamp" }).notNull(),
    lastError: text("last_error"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    sentAt: integer("sent_at", { mode: "timestamp" }),
  },
  (table) => [
    uniqueIndex("email_notification_outbox_event_recipient_unique").on(
      table.kind,
      table.sourceId,
      table.recipientUserId,
    ),
  ],
);

export type EmailNotificationOutbox = typeof emailNotificationOutbox.$inferSelect;

export const workflowSchedule = sqliteTable(
  "workflow_schedule",
  {
    id: text("id").primaryKey(),
    documentId: text("document_id").references(() => document.id, {
      onDelete: "cascade",
    }),
    prompt: text("prompt"),
    sessionId: text("session_id"),
    cronExpression: text("cron_expression"),
    sourceDocumentId: text("source_document_id").references(() => document.id, {
      onDelete: "cascade",
    }),
    propertyKey: text("property_key"),
    topic: text("topic"),
    eventMatch: text("event_match"),
    quiet: integer("quiet", { mode: "boolean" }).notNull().default(false),
    timezone: text("timezone"),
    inputs: text("inputs"),
    enabled: integer("enabled", { mode: "boolean" }).default(true).notNull(),
    nextRunAt: integer("next_run_at", { mode: "timestamp" }),
    lastRunAt: integer("last_run_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    createdBy: text("created_by").notNull(),
  },
  (t) => [
    uniqueIndex("workflow_schedule_source_property_unique").on(
      t.sourceDocumentId,
      t.propertyKey,
    ),
    index("workflow_schedule_next_run_at_idx").on(t.enabled, t.nextRunAt),
  ],
);

export type WorkflowSchedule = typeof workflowSchedule.$inferSelect;
export type WorkflowScheduleInsert = typeof workflowSchedule.$inferInsert;

export const chatSession = sqliteTable("chat_session", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  shellSnapshot: text("shell_snapshot"),
  source: text("source", { enum: ["chat", "job"] })
    .notNull()
    .default("chat"),
  node: text("node"),
  visibility: text("visibility", { enum: ["space", "private"] })
    .notNull()
    .default("private"),
  access: text("access", { enum: ["viewer", "editor"] })
    .notNull()
    .default("editor"),
  rolePrompt: text("role_prompt"),
  avatar: text("avatar"),
  memory: text("memory").notNull().default(""),
  memoryThroughSeq: integer("memory_through_seq").notNull().default(0),
  repliedThroughSeq: integer("replied_through_seq").notNull().default(0),
  parentSessionId: text("parent_session_id"),
  threadRootSeq: integer("thread_root_seq"),
  nodeAgent: text("node_agent"),
  managedBy: text("managed_by"),
  archived: integer("archived", { mode: "boolean" }).default(false).notNull(),
});

export type ChatSessionRow = typeof chatSession.$inferSelect;

export const chatMessage = sqliteTable(
  "chat_message",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    sessionId: text("session_id").notNull(),
    role: text("role", { enum: ["user", "assistant", "tool"] }).notNull(),
    authorId: text("author_id"),
    content: text("content").notNull(),
    visible: integer("visible", { mode: "boolean" }).notNull().default(true),
    metadata: text("metadata").notNull().default("{}"),
    reverted: integer("reverted", { mode: "boolean" }).notNull().default(false),
    pending: integer("pending", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [index("chat_message_session_seq_idx").on(t.sessionId, t.seq)],
);

export type ChatMessageRow = typeof chatMessage.$inferSelect;

export const aiWeeklyUsage = sqliteTable("ai_weekly_usage", {
  weekStart: text("week_start").primaryKey(),
  tokens: integer("tokens").notNull().default(0),
});

export const file = sqliteTable("file", {
  path: text("path").primaryKey(),
  documentId: text("document_id").references((): AnySQLiteColumn => document.id, {
    onDelete: "cascade",
  }),
  originalName: text("original_name"),
  mimeType: text("mime_type"),
  size: integer("size"),
  width: integer("width"),
  height: integer("height"),
  url: text("url"),
  updatedAt: integer("updated_at", { mode: "timestamp" }),
  extractedText: text("extracted_text"),
});

export const series = sqliteTable(
  "series",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    documentId: text("document_id").references(() => document.id, {
      onDelete: "cascade",
    }),
    windowSeconds: integer("window_seconds").notNull(),
    retentionDays: integer("retention_days"),
    compactAfterSegments: integer("compact_after_segments").notNull(),
    compactingAt: integer("compacting_at"),
    oldestWindow: integer("oldest_window"),
    pointCount: integer("point_count").notNull().default(0),
    byteCount: integer("byte_count").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    createdBy: text("created_by").notNull(),
  },
  (t) => [uniqueIndex("series_name_unique").on(t.name)],
);

export type SeriesRow = typeof series.$inferSelect;

export const seriesDirtyWindow = sqliteTable(
  "series_dirty_window",
  {
    seriesId: text("series_id")
      .notNull()
      .references(() => series.id, { onDelete: "cascade" }),
    window: integer("window").notNull(),
    segments: integer("segments").notNull().default(0),
    collectAt: integer("collect_at"),
  },
  (t) => [primaryKey({ columns: [t.seriesId, t.window] })],
);
