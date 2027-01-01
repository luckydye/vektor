use super::conn::Db;
use crate::{params, schema, Error, Result};
use crate::time;

pub const LATEST_SPACE_MIGRATION: i64 = 38;

pub const SPACE_MIGRATIONS: &[(i64, &str)] = &[
    (23, "baseline"),
    (24, "chat sessions"),
    (25, "managed bots"),
    (26, "chat rounds"),
    (27, "hot read indexes"),
    (28, "event triggers"),
    (29, "archived bots"),
    (30, "property value index"),
    (31, "ordered document indexes"),
    (32, "chat read state"),
    (33, "shell snapshots in object storage"),
    (34, "background text extraction"),
    (35, "extension versions and drafts"),
    (36, "file reference id"),
    (37, "subagents on runners"),
    (38, "quota ledger"),
];

struct Pending {
    id: i64,
    name: &'static str,
    columns: &'static [(&'static str, &'static str)],
    statements: &'static [&'static str],
}

const AFTER_CHAT_SESSIONS: &[Pending] = &[
    Pending {
        id: 25,
        name: "managed bots",
        columns: &[("chat_session", "managed_by TEXT")],
        statements: &[
            "CREATE INDEX IF NOT EXISTS chat_session_managed_by_idx ON chat_session (managed_by)",
        ],
    },
    Pending {
        id: 26,
        name: "chat rounds",
        columns: &[
            ("chat_message", "reverted INTEGER NOT NULL DEFAULT 0"),
            ("chat_message", "pending INTEGER NOT NULL DEFAULT 0"),
        ],
        statements: &[],
    },
    Pending {
        id: 27,
        name: "hot read indexes",
        columns: &[],
        statements: &[
            "CREATE INDEX IF NOT EXISTS document_live_parent_updated_idx ON document (parent_id, updated_at DESC, id) WHERE CAST(archived AS INTEGER) = 0",
            "CREATE INDEX IF NOT EXISTS property_key_canonical_idx ON property (CASE WHEN substr(trim(key), 1, 1) = '_' THEN trim(key) ELSE lower(trim(key)) END)",
        ],
    },
    Pending {
        id: 28,
        name: "event triggers",
        columns: &[
            ("workflow_schedule", "topic TEXT"),
            ("workflow_schedule", "event_match TEXT"),
            ("workflow_schedule", "quiet INTEGER NOT NULL DEFAULT 0"),
        ],
        statements: &[],
    },
    Pending {
        id: 29,
        name: "archived bots",
        columns: &[("chat_session", "archived INTEGER NOT NULL DEFAULT 0")],
        statements: &[],
    },
    Pending {
        id: 30,
        name: "property value index",
        columns: &[],
        statements: &[
            "CREATE INDEX IF NOT EXISTS property_key_canonical_value_idx ON property ((CASE WHEN substr(trim(key), 1, 1) = '_' THEN trim(key) ELSE lower(trim(key)) END), lower(value), document_id)",
            "CREATE INDEX IF NOT EXISTS document_id_archived_updated_idx ON document (id, archived, updated_at)",
        ],
    },
    Pending {
        id: 31,
        name: "ordered document indexes",
        columns: &[],
        statements: &[
            "DROP INDEX IF EXISTS document_live_updated_idx",
            "CREATE INDEX IF NOT EXISTS document_live_updated_idx ON document (updated_at DESC, id DESC) WHERE CAST(archived AS INTEGER) = 0",
            "DROP INDEX IF EXISTS document_live_type_updated_idx",
            "CREATE INDEX IF NOT EXISTS document_live_type_updated_idx ON document ((lower(coalesce(nullif(type, ''), 'document'))), updated_at DESC, id DESC) WHERE CAST(archived AS INTEGER) = 0",
            "DROP INDEX IF EXISTS document_live_parent_updated_idx",
            "CREATE INDEX IF NOT EXISTS document_live_parent_updated_idx ON document (parent_id, updated_at DESC, id DESC) WHERE CAST(archived AS INTEGER) = 0",
            "DROP INDEX IF EXISTS document_updated_at_idx",
            "CREATE INDEX IF NOT EXISTS document_updated_at_idx ON document (updated_at DESC, id DESC)",
        ],
    },
    Pending {
        id: 32,
        name: "chat read state",
        columns: &[],
        statements: &[
            "CREATE TABLE IF NOT EXISTS chat_read_state (\"user_id\" TEXT NOT NULL, \"session_id\" TEXT NOT NULL, \"last_read_seq\" INTEGER NOT NULL DEFAULT 0, \"updated_at\" INTEGER NOT NULL, PRIMARY KEY (\"user_id\", \"session_id\"))",
            "CREATE INDEX IF NOT EXISTS chat_read_state_session_idx ON chat_read_state (session_id)",
            "INSERT OR IGNORE INTO chat_read_state (user_id, session_id, last_read_seq, updated_at) SELECT grantees.user_id, cs.id, COALESCE((SELECT MAX(m.seq) FROM chat_message m WHERE m.session_id = cs.id AND m.reverted = 0 AND m.pending = 0 AND m.visible = 1), 0), CAST(strftime('%s', 'now') AS INTEGER) FROM chat_session cs CROSS JOIN (SELECT DISTINCT user_id FROM acl WHERE resource_type = 'space' AND user_id IS NOT NULL AND revoked_at IS NULL AND coalesce(kind, '') NOT IN ('bot', 'token', 'link')) grantees WHERE cs.visibility = 'space' AND cs.parent_session_id IS NULL",
        ],
    },
    Pending {
        id: 33,
        name: "shell snapshots in object storage",
        columns: &[],
        statements: &[],
    },
    Pending {
        id: 34,
        name: "background text extraction",
        columns: &[("file", "text_due INTEGER")],
        statements: &[
            "CREATE INDEX IF NOT EXISTS file_text_due_idx ON file (text_due) WHERE text_due IS NOT NULL",
        ],
    },
    Pending {
        id: 35,
        name: "extension versions and drafts",
        columns: &[],
        statements: &[
            "CREATE TABLE IF NOT EXISTS extension_version (\"id\" INTEGER PRIMARY KEY AUTOINCREMENT, \"extension_id\" TEXT NOT NULL, \"snapshot\" BLOB NOT NULL, \"source\" TEXT NOT NULL, \"source_ref\" TEXT, \"source_publisher\" TEXT, \"replaced_at\" INTEGER NOT NULL)",
            "CREATE INDEX IF NOT EXISTS extension_version_extension_idx ON extension_version (extension_id, id)",
            "CREATE TABLE IF NOT EXISTS extension_draft (\"extension_id\" TEXT PRIMARY KEY NOT NULL, \"snapshot\" BLOB NOT NULL, \"updated_at\" INTEGER NOT NULL, \"created_by\" TEXT NOT NULL)",
        ],
    },
    Pending {
        id: 36,
        name: "file reference id",
        columns: &[],
        statements: &[
            "CREATE INDEX IF NOT EXISTS file_text_due_idx ON file (text_due) WHERE text_due IS NOT NULL",
            "CREATE INDEX IF NOT EXISTS file_reference_id_idx ON file (reference_id)",
        ],
    },
    Pending {
        id: 37,
        name: "subagents on runners",
        columns: &[("chat_session", "runner TEXT")],
        statements: &[],
    },
    Pending {
        id: 38,
        name: "quota ledger",
        columns: &[],
        statements: &[
            "CREATE TABLE IF NOT EXISTS usage_event (\"id\" INTEGER PRIMARY KEY AUTOINCREMENT, \"quota_key\" TEXT NOT NULL, \"amount\" INTEGER NOT NULL, \"period_start\" TEXT NOT NULL, \"source\" TEXT NOT NULL, \"reservation_id\" TEXT, \"created_at\" INTEGER NOT NULL)",
            "CREATE TABLE IF NOT EXISTS quota_reservation (\"id\" TEXT PRIMARY KEY NOT NULL, \"quota_key\" TEXT NOT NULL, \"amount\" INTEGER NOT NULL, \"period_start\" TEXT NOT NULL, \"created_at\" INTEGER NOT NULL, \"expires_at\" INTEGER NOT NULL)",
            "CREATE INDEX IF NOT EXISTS usage_event_quota_period_idx ON usage_event (quota_key, period_start)",
            "CREATE INDEX IF NOT EXISTS quota_reservation_quota_period_idx ON quota_reservation (quota_key, period_start, expires_at)",
        ],
    },
];

const CHAT_SESSION_DROPPED_COLUMNS: &[&str] =
    &["messages", "conversation_history", "last_message_role"];

const CHAT_SESSION_V24_COLUMNS: &[&str] = &[
    "source TEXT NOT NULL DEFAULT 'chat'",
    "visibility TEXT NOT NULL DEFAULT 'private'",
    "access TEXT NOT NULL DEFAULT 'editor'",
    "role_prompt TEXT",
    "avatar TEXT",
    "memory TEXT NOT NULL DEFAULT ''",
    "memory_through_seq INTEGER NOT NULL DEFAULT 0",
    "replied_through_seq INTEGER NOT NULL DEFAULT 0",
    "parent_session_id TEXT",
    "thread_root_seq INTEGER",
];

const CHAT_MESSAGE_TABLE: &str = r#"CREATE TABLE IF NOT EXISTS chat_message (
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
)"#;

async fn table_exists(db: &Db, table: &str) -> Result<bool> {
    Ok(db
        .query_opt(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
            params![table],
            |r| r.string(0),
        )
        .await?
        .is_some())
}

async fn column_exists(db: &Db, table: &str, column: &str) -> Result<bool> {
    let names = db
        .query_all(&format!("PRAGMA table_info({table})"), params![], |r| r.string(1))
        .await?;
    Ok(names.iter().any(|name| name == column))
}

async fn add_column(db: &Db, table: &str, definition: &str) -> Result<()> {
    let column = definition.split_whitespace().next().expect("column definition has a name");
    if column_exists(db, table, column).await? {
        return Ok(());
    }
    db.execute(&format!("ALTER TABLE {table} ADD COLUMN {definition}"), params![]).await?;
    Ok(())
}

async fn drop_column(db: &Db, table: &str, column: &str) -> Result<()> {
    if column_exists(db, table, column).await? {
        db.execute(&format!("ALTER TABLE {table} DROP COLUMN {column}"), params![]).await?;
    }
    Ok(())
}

async fn stamp(db: &Db, id: i64, name: &str) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO schema_migration (id, name, applied_at) VALUES (?, ?, ?)",
        params![id, name, time::now_ms()],
    )
    .await?;
    Ok(())
}

async fn migrate_chat_sessions(db: &Db) -> Result<()> {
    if table_exists(db, "ai_chat_session").await? {
        if table_exists(db, "chat_session").await? {
            let rows = db
                .query_scalar_i64("SELECT count(*) FROM chat_session", params![])
                .await?
                .unwrap_or(0);
            if rows > 0 {
                return Err(Error::Conflict(
                    "both ai_chat_session and a non-empty chat_session exist".to_owned(),
                ));
            }
            db.execute("DROP TABLE chat_session", params![]).await?;
        }
        db.execute("ALTER TABLE ai_chat_session RENAME TO chat_session", params![]).await?;
    }

    db.execute("DELETE FROM chat_session", params![]).await?;

    for column in CHAT_SESSION_DROPPED_COLUMNS {
        drop_column(db, "chat_session", column).await?;
    }
    for definition in CHAT_SESSION_V24_COLUMNS {
        add_column(db, "chat_session", definition).await?;
    }
    add_column(db, "workflow_schedule", "session_id TEXT").await?;

    db.execute(CHAT_MESSAGE_TABLE, params![]).await?;
    db.execute(
        "CREATE INDEX IF NOT EXISTS chat_message_session_seq_idx ON chat_message (session_id, seq)",
        params![],
    )
    .await?;
    db.execute(
        "CREATE INDEX IF NOT EXISTS chat_session_parent_idx ON chat_session (parent_session_id)",
        params![],
    )
    .await?;
    Ok(())
}

async fn migrate_file_reference_id(db: &Db) -> Result<()> {
    if !table_exists(db, "file").await? || !column_exists(db, "file", "document_id").await? {
        return Ok(());
    }
    db.execute(
        r#"CREATE TABLE "file_new" (
  "path" TEXT PRIMARY KEY NOT NULL,
  "reference_id" TEXT,
  "original_name" TEXT,
  "mime_type" TEXT,
  "size" INTEGER,
  "width" INTEGER,
  "height" INTEGER,
  "url" TEXT,
  "updated_at" INTEGER,
  "extracted_text" TEXT,
  "text_due" INTEGER
)"#,
        params![],
    )
    .await?;
    db.execute(
        "INSERT INTO file_new (path, reference_id, original_name, mime_type, size, width, height, url, updated_at, extracted_text, text_due) \
         SELECT path, document_id, original_name, mime_type, size, width, height, url, updated_at, extracted_text, text_due FROM file",
        params![],
    )
    .await?;
    db.execute("DROP TABLE file", params![]).await?;
    db.execute("ALTER TABLE file_new RENAME TO file", params![]).await?;
    Ok(())
}

async fn migrate_quota_ledger(db: &Db) -> Result<()> {
    if !table_exists(db, "ai_weekly_usage").await? {
        return Ok(());
    }
    db.execute(
        "INSERT INTO usage_event (quota_key, amount, period_start, source, reservation_id, created_at) \
         SELECT 'space.ai.weekly_tokens', tokens, week_start, 'migration:ai_weekly_usage', NULL, ? FROM ai_weekly_usage WHERE tokens != 0",
        params![time::now_ms()],
    )
    .await?;
    db.execute("DROP TABLE ai_weekly_usage", params![]).await?;
    Ok(())
}

async fn apply_pending(db: &Db, from: i64) -> Result<()> {
    let mut current = from;
    if current < 24 {
        migrate_chat_sessions(db).await?;
        stamp(db, 24, "chat sessions").await?;
        current = 24;
    }

    for migration in AFTER_CHAT_SESSIONS.iter().filter(|m| m.id > current) {
        if migration.id == 33 {
            drop_column(db, "chat_session", "shell_snapshot").await?;
        }
        if migration.id == 36 {
            migrate_file_reference_id(db).await?;
        }
        if migration.id == 37 {
            drop_column(db, "chat_session", "node").await?;
            drop_column(db, "chat_session", "node_agent").await?;
        }
        for (table, definition) in migration.columns {
            add_column(db, table, definition).await?;
        }
        for statement in migration.statements {
            db.execute(statement, params![]).await?;
        }
        if migration.id == 38 {
            migrate_quota_ledger(db).await?;
        }
        stamp(db, migration.id, migration.name).await?;
    }
    Ok(())
}

async fn migrate_space(db: &Db, from: i64) -> Result<()> {
    db.execute_batch("PRAGMA foreign_keys = OFF").await?;
    let result = apply_pending(db, from).await;
    db.execute_batch("PRAGMA foreign_keys = ON").await?;
    result
}

async fn create_space_schema(db: &Db) -> Result<()> {
    db.execute_batch("PRAGMA foreign_keys = OFF").await?;
    for statement in schema::SPACE_SCHEMA {
        db.execute(statement, params![]).await?;
    }
    db.execute(
        "CREATE TABLE IF NOT EXISTS schema_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)",
        params![],
    )
    .await?;
    for (id, name) in SPACE_MIGRATIONS {
        stamp(db, *id, *name).await?;
    }
    db.execute_batch("PRAGMA foreign_keys = ON").await?;
    Ok(())
}

pub async fn applied_version(db: &Db) -> Result<Option<i64>> {
    let table = db
        .query_opt(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migration'",
            params![],
            |r| r.string(0),
        )
        .await?;
    if table.is_none() {
        return Ok(None);
    }
    Ok(Some(db.query_scalar_i64("SELECT max(id) FROM schema_migration", params![]).await?.unwrap_or(0)))
}

pub async fn ensure_space_schema(db: &Db) -> Result<()> {
    match applied_version(db).await? {
        Some(LATEST_SPACE_MIGRATION) => Ok(()),
        Some(v) if v > LATEST_SPACE_MIGRATION => Err(Error::Schema(format!(
            "space database is at migration {v}, newer than this build's {LATEST_SPACE_MIGRATION}"
        ))),
        Some(v) if v < 23 => Err(Error::Schema(format!(
            "space database is at migration {v}, older than this build's baseline (23)"
        ))),
        Some(v) => migrate_space(db, v).await,
        None => create_space_schema(db).await,
    }
}
