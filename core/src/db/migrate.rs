//! Schema version handling.
//!
//! The TS server owns migrations until cutover, so there is exactly one owner of
//! the schema. Rust therefore:
//! * on a **fresh** database creates the final schema (`schema::SPACE_SCHEMA`) and
//!   stamps every known migration, so a standalone harness can start empty;
//! * on an **existing** database only verifies `schema_migration`'s highest id is
//!   exactly [`LATEST_SPACE_MIGRATION`], refusing older (run the TS server/CLI
//!   first) and newer (this build is stale) databases.

use super::conn::Db;
use crate::{params, schema, Error, Result};
use crate::time;

/// The highest id in `spaceMigrations` (`db/client/migrations.ts`). Keep in sync.
pub const LATEST_SPACE_MIGRATION: i64 = 30;

/// `(id, name)` of every space migration, in order. Ids 1..=22 were squashed
/// into the 23 baseline: a database from before the squash still lists them,
/// a fresh one starts at 23.
pub const SPACE_MIGRATIONS: &[(i64, &str)] = &[
    (23, "baseline"),
    (24, "chat sessions"),
    (25, "managed bots"),
    (26, "chat rounds"),
    (27, "hot read indexes"),
    (28, "event triggers"),
    (29, "archived bots"),
    (30, "property value index"),
];

/// Highest applied migration, or `None` when the database was never migrated.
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

/// Create the final space schema on a fresh database, or verify an existing one.
pub async fn ensure_space_schema(db: &Db) -> Result<()> {
    match applied_version(db).await? {
        Some(LATEST_SPACE_MIGRATION) => Ok(()),
        Some(v) if v < LATEST_SPACE_MIGRATION => Err(Error::Schema(format!(
            "space database is at migration {v}, this build needs {LATEST_SPACE_MIGRATION}; \
             open it with the TypeScript server first"
        ))),
        Some(v) => Err(Error::Schema(format!(
            "space database is at migration {v}, newer than this build's {LATEST_SPACE_MIGRATION}"
        ))),
        None => {
            db.execute("PRAGMA foreign_keys = OFF", params![]).await?;
            for statement in schema::SPACE_SCHEMA {
                db.execute(statement, params![]).await?;
            }
            db.execute(
                "CREATE TABLE IF NOT EXISTS schema_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)",
                params![],
            )
            .await?;
            for (id, name) in SPACE_MIGRATIONS {
                db.execute(
                    "INSERT OR REPLACE INTO schema_migration (id, name, applied_at) VALUES (?, ?, ?)",
                    params![*id, *name, time::now_ms()],
                )
                .await?;
            }
            db.execute("PRAGMA foreign_keys = ON", params![]).await?;
            Ok(())
        }
    }
}

