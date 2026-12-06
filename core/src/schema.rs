//! Final-state DDL of a space database.
//!
//! `SPACE_SCHEMA` is what a fresh TS space database ends up with after
//! migrations 23..=29 (`db/client/migrations.ts`): the baseline creates every
//! table as `generateCreateTableSQL` (`db/client/schemaUtils.ts`) renders it from
//! `db/schema/space.ts`, so later add-column migrations are no-ops on it;
//! `chat_message` comes from migration 24's own DDL. Checked against
//! `sqlite_master` of a database TS created at migration 29.
//!
//! A database migrated from before the squash (ids 1..=22 then 23..=29) has the
//! same tables and indexes, except: `workflow_schedule`'s columns added by 24 and
//! 28 come last, and it keeps the `acl_secret_unique` index (the fresh table has
//! `secret` UNIQUE inline instead). Queries name their columns, so neither matters.

pub const SPACE_SCHEMA: &[&str] = &[
    r#"CREATE TABLE IF NOT EXISTS space_metadata (
  "id" TEXT PRIMARY KEY NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "created_by" TEXT NOT NULL,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "change_seq" INTEGER NOT NULL DEFAULT 0
)"#,
    r#"CREATE TABLE IF NOT EXISTS document (
  "id" TEXT PRIMARY KEY NOT NULL,
  "slug" TEXT NOT NULL,
  "type" TEXT,
  "archived" INTEGER NOT NULL DEFAULT 0,
  "readonly" INTEGER NOT NULL DEFAULT 0,
  "parent_id" TEXT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "created_by" TEXT NOT NULL,
  "current_rev" INTEGER NOT NULL DEFAULT 0,
  "published_rev" INTEGER,
  "change_seq" INTEGER NOT NULL DEFAULT 0,
  "content_key" TEXT,
  "search_embedding_model" TEXT,
  "search_updated_at" INTEGER,
  "content" TEXT NOT NULL,
  "search_text" TEXT,
  "search_embedding" TEXT,
  FOREIGN KEY ("parent_id") REFERENCES "document"("id") ON DELETE SET NULL
)"#,
    r#"CREATE TABLE IF NOT EXISTS revision (
  "id" TEXT PRIMARY KEY NOT NULL,
  "document_id" TEXT NOT NULL,
  "rev" INTEGER NOT NULL,
  "slug" TEXT NOT NULL,
  "snapshot" BLOB NOT NULL,
  "checksum" TEXT NOT NULL,
  "parent_rev" INTEGER,
  "message" TEXT,
  "created_at" INTEGER NOT NULL,
  "created_by" TEXT NOT NULL,
  FOREIGN KEY ("document_id") REFERENCES "document"("id") ON DELETE CASCADE
)"#,
    r#"CREATE TABLE IF NOT EXISTS property (
  "id" TEXT PRIMARY KEY NOT NULL,
  "document_id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "type" TEXT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  FOREIGN KEY ("document_id") REFERENCES "document"("id") ON DELETE CASCADE
)"#,
    r#"CREATE TABLE IF NOT EXISTS category (
  "id" TEXT PRIMARY KEY NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "description" TEXT,
  "color" TEXT,
  "icon" TEXT,
  "document_sort" TEXT,
  "document_limit" INTEGER,
  "order" INTEGER NOT NULL DEFAULT 0,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL
)"#,
    r#"CREATE TABLE IF NOT EXISTS preference (
  "id" TEXT PRIMARY KEY NOT NULL,
  "key" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "user_id" TEXT
)"#,
    r#"CREATE TABLE IF NOT EXISTS extension (
  "id" TEXT PRIMARY KEY NOT NULL,
  "snapshot" BLOB NOT NULL,
  "enabled" INTEGER NOT NULL DEFAULT 1,
  "source" TEXT NOT NULL DEFAULT 'upload',
  "source_ref" TEXT,
  "source_publisher" TEXT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "created_by" TEXT NOT NULL
)"#,
    r#"CREATE TABLE IF NOT EXISTS comment (
  "id" TEXT PRIMARY KEY NOT NULL,
  "parent_id" TEXT,
  "type" TEXT NOT NULL,
  "archived" INTEGER NOT NULL DEFAULT 0,
  "content" TEXT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "created_by" TEXT NOT NULL,
  "resource_type" TEXT,
  "resource_id" TEXT,
  "reference" TEXT
)"#,
    r#"CREATE TABLE IF NOT EXISTS acl (
  "resource_type" TEXT NOT NULL,
  "resource_id" TEXT NOT NULL,
  "user_id" TEXT,
  "group_id" TEXT,
  "permission" TEXT NOT NULL,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "name" TEXT,
  "secret" TEXT UNIQUE,
  "kind" TEXT,
  "expires_at" INTEGER,
  "last_used_at" INTEGER,
  "created_by" TEXT,
  "revoked_at" INTEGER,
  PRIMARY KEY (resource_type, resource_id, user_id, group_id)
)"#,
    r#"CREATE TABLE IF NOT EXISTS audit_log (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  "doc_id" TEXT NOT NULL,
  "revision_id" INTEGER,
  "user_id" TEXT,
  "event" TEXT NOT NULL,
  "details" TEXT,
  "attribution" TEXT,
  "created_at" INTEGER NOT NULL
)"#,
    r#"CREATE TABLE IF NOT EXISTS email_notification_outbox (
  "id" TEXT PRIMARY KEY NOT NULL,
  "kind" TEXT NOT NULL,
  "source_id" TEXT NOT NULL,
  "document_id" TEXT NOT NULL,
  "published_revision" INTEGER,
  "previous_published_revision" INTEGER,
  "actor_id" TEXT NOT NULL,
  "recipient_user_id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "available_at" INTEGER NOT NULL,
  "last_error" TEXT,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "sent_at" INTEGER,
  FOREIGN KEY ("document_id") REFERENCES "document"("id") ON DELETE CASCADE
)"#,
    r#"CREATE TABLE IF NOT EXISTS chat_session (
  "id" TEXT PRIMARY KEY NOT NULL,
  "title" TEXT NOT NULL,
  "created_by" TEXT NOT NULL,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "shell_snapshot" TEXT,
  "source" TEXT NOT NULL DEFAULT 'chat',
  "node" TEXT,
  "visibility" TEXT NOT NULL DEFAULT 'private',
  "access" TEXT NOT NULL DEFAULT 'editor',
  "role_prompt" TEXT,
  "avatar" TEXT,
  "memory" TEXT NOT NULL DEFAULT '',
  "memory_through_seq" INTEGER NOT NULL DEFAULT 0,
  "replied_through_seq" INTEGER NOT NULL DEFAULT 0,
  "parent_session_id" TEXT,
  "thread_root_seq" INTEGER,
  "node_agent" TEXT,
  "managed_by" TEXT,
  "archived" INTEGER NOT NULL DEFAULT 0
)"#,
    // Created by migration 24 rather than the baseline; 26 appends the last two columns.
    r#"CREATE TABLE IF NOT EXISTS chat_message (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  author_id TEXT,
  content TEXT NOT NULL,
  visible INTEGER NOT NULL DEFAULT 1,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  "reverted" INTEGER NOT NULL DEFAULT 0,
  "pending" INTEGER NOT NULL DEFAULT 0
)"#,
    r#"CREATE TABLE IF NOT EXISTS ai_weekly_usage (
  "week_start" TEXT PRIMARY KEY NOT NULL,
  "tokens" INTEGER NOT NULL DEFAULT 0
)"#,
    r#"CREATE TABLE IF NOT EXISTS workflow_schedule (
  "id" TEXT PRIMARY KEY NOT NULL,
  "document_id" TEXT,
  "prompt" TEXT,
  "session_id" TEXT,
  "cron_expression" TEXT,
  "source_document_id" TEXT,
  "property_key" TEXT,
  "topic" TEXT,
  "event_match" TEXT,
  "quiet" INTEGER NOT NULL DEFAULT 0,
  "timezone" TEXT,
  "inputs" TEXT,
  "enabled" INTEGER NOT NULL DEFAULT 1,
  "next_run_at" INTEGER,
  "last_run_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "created_by" TEXT NOT NULL,
  FOREIGN KEY ("document_id") REFERENCES "document"("id") ON DELETE CASCADE,
  FOREIGN KEY ("source_document_id") REFERENCES "document"("id") ON DELETE CASCADE
)"#,
    r#"CREATE TABLE IF NOT EXISTS space_secret (
  "id" TEXT PRIMARY KEY NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "ciphertext" TEXT NOT NULL,
  "iv" TEXT NOT NULL,
  "auth_tag" TEXT NOT NULL,
  "created_by" TEXT NOT NULL,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "last_used_at" INTEGER
)"#,
    r#"CREATE TABLE IF NOT EXISTS oauth_integration (
  "id" TEXT PRIMARY KEY NOT NULL,
  "provider" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "external_account_id" TEXT NOT NULL,
  "external_username" TEXT,
  "instance_url" TEXT,
  "client_id" TEXT,
  "ai_model" TEXT,
  "scope" TEXT,
  "access_token_ciphertext" TEXT NOT NULL,
  "access_token_iv" TEXT NOT NULL,
  "access_token_auth_tag" TEXT NOT NULL,
  "refresh_token_ciphertext" TEXT,
  "refresh_token_iv" TEXT,
  "refresh_token_auth_tag" TEXT,
  "access_token_expires_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "last_used_at" INTEGER
)"#,
    r#"CREATE TABLE IF NOT EXISTS oauth_integration_state (
  "id" TEXT PRIMARY KEY NOT NULL,
  "state" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "code_verifier" TEXT NOT NULL,
  "redirect_to" TEXT,
  "instance_url" TEXT,
  "created_at" INTEGER NOT NULL,
  "expires_at" INTEGER NOT NULL
)"#,
    r#"CREATE TABLE IF NOT EXISTS file (
  "path" TEXT PRIMARY KEY NOT NULL,
  "document_id" TEXT,
  "original_name" TEXT,
  "mime_type" TEXT,
  "size" INTEGER,
  "width" INTEGER,
  "height" INTEGER,
  "url" TEXT,
  "updated_at" INTEGER,
  "extracted_text" TEXT,
  FOREIGN KEY ("document_id") REFERENCES "document"("id") ON DELETE CASCADE
)"#,
    r#"CREATE TABLE IF NOT EXISTS series (
  "id" TEXT PRIMARY KEY NOT NULL,
  "name" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "document_id" TEXT,
  "window_seconds" INTEGER NOT NULL,
  "retention_days" INTEGER,
  "compact_after_segments" INTEGER NOT NULL,
  "compacting_at" INTEGER,
  "oldest_window" INTEGER,
  "point_count" INTEGER NOT NULL DEFAULT 0,
  "byte_count" INTEGER NOT NULL DEFAULT 0,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "created_by" TEXT NOT NULL,
  FOREIGN KEY ("document_id") REFERENCES "document"("id") ON DELETE CASCADE
)"#,
    r#"CREATE TABLE IF NOT EXISTS series_dirty_window (
  "series_id" TEXT NOT NULL,
  "window" INTEGER NOT NULL,
  "segments" INTEGER NOT NULL DEFAULT 0,
  "collect_at" INTEGER,
  FOREIGN KEY ("series_id") REFERENCES "series"("id") ON DELETE CASCADE,
  PRIMARY KEY (series_id, window)
)"#,
    r#"CREATE TABLE IF NOT EXISTS runner (
  "id" TEXT PRIMARY KEY NOT NULL,
  "name" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "ciphertext" TEXT NOT NULL,
  "iv" TEXT NOT NULL,
  "auth_tag" TEXT NOT NULL,
  "created_by" TEXT NOT NULL,
  "created_at" INTEGER NOT NULL
)"#,
    // --- indexes: the baseline's (migration 23), then migrations 24 and 25 ---
    "CREATE INDEX IF NOT EXISTS document_updated_at_idx ON document (updated_at DESC)",
    "CREATE INDEX IF NOT EXISTS document_parent_id_idx ON document (parent_id)",
    "CREATE INDEX IF NOT EXISTS document_slug_idx ON document (slug)",
    // Filtered pages look up each match here instead of in the table.
    "CREATE INDEX IF NOT EXISTS document_id_archived_updated_idx ON document (id, archived, updated_at)",
    "CREATE INDEX IF NOT EXISTS document_workflow_run_parent_created_idx ON document (parent_id, created_at DESC) WHERE type = 'workflow-run'",
    "CREATE INDEX IF NOT EXISTS document_live_updated_idx ON document (updated_at DESC, id) WHERE CAST(archived AS INTEGER) = 0",
    "CREATE INDEX IF NOT EXISTS document_live_type_updated_idx ON document ((lower(coalesce(nullif(type, ''), 'document'))), updated_at DESC, id) WHERE CAST(archived AS INTEGER) = 0",
    "CREATE INDEX IF NOT EXISTS document_live_parent_updated_idx ON document (parent_id, updated_at DESC, id) WHERE CAST(archived AS INTEGER) = 0",
    "CREATE UNIQUE INDEX IF NOT EXISTS revision_document_id_rev_unique ON revision (document_id, rev)",
    "CREATE UNIQUE INDEX IF NOT EXISTS property_document_id_key_unique ON property (document_id, key)",
    "CREATE INDEX IF NOT EXISTS property_key_value_idx ON property (key, value)",
    "CREATE INDEX IF NOT EXISTS property_key_type_idx ON property (key, type)",
    // Must mirror `canonical_property_key`.
    "CREATE INDEX IF NOT EXISTS property_key_canonical_idx ON property (CASE WHEN substr(trim(key), 1, 1) = '_' THEN trim(key) ELSE lower(trim(key)) END)",
    "CREATE INDEX IF NOT EXISTS property_key_canonical_value_idx ON property ((CASE WHEN substr(trim(key), 1, 1) = '_' THEN trim(key) ELSE lower(trim(key)) END), lower(value), document_id)",
    "CREATE INDEX IF NOT EXISTS audit_log_doc_id_created_at_idx ON audit_log (doc_id, created_at DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS audit_log_created_at_idx ON audit_log (created_at DESC, id DESC)",
    "CREATE UNIQUE INDEX IF NOT EXISTS email_notification_outbox_event_recipient_unique ON email_notification_outbox (kind, source_id, recipient_user_id)",
    "CREATE INDEX IF NOT EXISTS email_notification_outbox_due_idx ON email_notification_outbox (status, available_at)",
    "CREATE UNIQUE INDEX IF NOT EXISTS workflow_schedule_source_property_unique ON workflow_schedule (source_document_id, property_key)",
    "CREATE INDEX IF NOT EXISTS workflow_schedule_next_run_at_idx ON workflow_schedule (enabled, next_run_at)",
    "CREATE UNIQUE INDEX IF NOT EXISTS space_secret_name_unique ON space_secret (name)",
    "CREATE UNIQUE INDEX IF NOT EXISTS runner_name_unique ON runner (name)",
    "CREATE UNIQUE INDEX IF NOT EXISTS oauth_integration_provider_user_unique ON oauth_integration (provider, user_id)",
    "CREATE UNIQUE INDEX IF NOT EXISTS oauth_integration_state_unique ON oauth_integration_state (state)",
    "CREATE UNIQUE INDEX IF NOT EXISTS series_name_unique ON series (name)",
    "CREATE INDEX IF NOT EXISTS series_document_id_idx ON series (document_id)",
    "CREATE INDEX IF NOT EXISTS chat_message_session_seq_idx ON chat_message (session_id, seq)",
    "CREATE INDEX IF NOT EXISTS chat_session_parent_idx ON chat_session (parent_session_id)",
    "CREATE INDEX IF NOT EXISTS chat_session_managed_by_idx ON chat_session (managed_by)",
];


#[cfg(test)]
mod tests {
    use super::SPACE_SCHEMA;

    #[test]
    fn schema_has_no_dropped_tables() {
        for statement in SPACE_SCHEMA {
            assert!(!statement.contains("job_run"));
            assert!(!statement.contains("transform_tombstone"));
            assert!(!statement.contains("property_trigger"));
            assert!(!statement.contains("ai_chat_session"));
        }
    }
}
