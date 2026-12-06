//! A database handle: libsql connections, local file or remote.

use std::path::Path;
use std::sync::Arc;

use libsql::{Builder, Connection};

use super::value::{Params, Row, Value};
use crate::Result;

/// Ceiling on the ids one `IN (...)` binds, under SQLite's variable limit.
pub const IN_CHUNK: usize = 500;

/// A queryable connection, or the transaction-scoped view of one. Cheap to clone.
///
/// This is what repositories receive as `s.db` / `&Db`. All SQL goes through
/// these methods so the driver shape lives in one file.
#[derive(Clone)]
pub struct Db {
    conn: Connection,
}

impl Db {
    pub(crate) fn new(conn: Connection) -> Self {
        Self { conn }
    }

    /// Run a statement for its effect; returns rows affected.
    pub async fn execute(&self, sql: &str, params: Params) -> Result<u64> {
        Ok(self.conn.execute(sql, params).await?)
    }

    /// Run several `;`-separated statements without parameters (DDL, pragmas).
    pub async fn execute_batch(&self, sql: &str) -> Result<()> {
        self.conn.execute_batch(sql).await?;
        Ok(())
    }

    /// Every row, mapped through `f` by column index (see [`Row`]).
    pub async fn query_all<T>(
        &self,
        sql: &str,
        params: Params,
        mut f: impl FnMut(&Row) -> Result<T>,
    ) -> Result<Vec<T>> {
        let mut rows = self.conn.query(sql, params).await?;
        let mut out = Vec::new();
        while let Some(row) = rows.next().await? {
            out.push(f(&Row(row))?);
        }
        Ok(out)
    }

    /// [`Db::query_all`] over a long id list: `sql` has one `{ids}` where the
    /// placeholders go, and runs once per [`IN_CHUNK`] ids, results concatenated.
    pub async fn query_all_in<T>(
        &self,
        sql: &str,
        ids: &[String],
        mut f: impl FnMut(&Row) -> Result<T>,
    ) -> Result<Vec<T>> {
        let mut out = Vec::new();
        for chunk in ids.chunks(IN_CHUNK) {
            let statement = sql.replace("{ids}", &super::placeholders(chunk.len()));
            let values: Params = chunk.iter().map(|id| Value::Text(id.clone())).collect();
            out.extend(self.query_all(&statement, values, &mut f).await?);
        }
        Ok(out)
    }

    /// The first row, or `None`. Like the TS `one()`: no implicit `LIMIT 1`.
    pub async fn query_opt<T>(
        &self,
        sql: &str,
        params: Params,
        mut f: impl FnMut(&Row) -> Result<T>,
    ) -> Result<Option<T>> {
        let mut rows = self.conn.query(sql, params).await?;
        match rows.next().await? {
            Some(row) => Ok(Some(f(&Row(row))?)),
            None => Ok(None),
        }
    }

    /// The first row; `Error::NotFound` when there is none.
    pub async fn query_one<T>(
        &self,
        sql: &str,
        params: Params,
        f: impl FnMut(&Row) -> Result<T>,
    ) -> Result<T> {
        self.query_opt(sql, params, f)
            .await?
            .ok_or_else(|| crate::Error::NotFound(sql.chars().take(60).collect()))
    }

    /// A single integer, e.g. `SELECT COUNT(*) ...` or `max(id)`; `None` for NULL / no row.
    pub async fn query_scalar_i64(&self, sql: &str, params: Params) -> Result<Option<i64>> {
        Ok(self.query_opt(sql, params, |r| r.opt_i64(0)).await?.flatten())
    }

    pub fn last_insert_rowid(&self) -> i64 {
        self.conn.last_insert_rowid()
    }
}

/// Where connections come from. Owns the libsql `Database`; each transaction
/// takes its own connection so concurrent work never interleaves on one.
pub struct Source {
    database: libsql::Database,
    local: bool,
}

impl Source {
    /// A local SQLite file, created if missing.
    pub async fn open_local(path: impl AsRef<Path>) -> Result<Arc<Self>> {
        if let Some(parent) = path.as_ref().parent() {
            std::fs::create_dir_all(parent)?;
        }
        let database = Builder::new_local(path.as_ref()).build().await?;
        Ok(Arc::new(Self { database, local: true }))
    }

    /// A remote libSQL / Turso database.
    pub async fn open_remote(url: &str, auth_token: &str) -> Result<Arc<Self>> {
        let database = Builder::new_remote(url.to_owned(), auth_token.to_owned()).build().await?;
        Ok(Arc::new(Self { database, local: false }))
    }

    pub fn is_local(&self) -> bool {
        self.local
    }

    /// A new connection with the pragmas every connection needs. Local files
    /// additionally get WAL, as `applySpaceDbPragmas` does in TS.
    pub async fn connect(&self) -> Result<Db> {
        let db = Db::new(self.database.connect()?);
        if self.local {
            // `journal_mode` returns a row, so it goes through query.
            db.query_opt("PRAGMA journal_mode = WAL", crate::params![], |_| Ok(())).await?;
            db.query_opt("PRAGMA busy_timeout = 5000", crate::params![], |_| Ok(())).await?;
            db.execute_batch("PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 1000;")
                .await?;
        }
        db.execute_batch("PRAGMA foreign_keys = ON;").await?;
        Ok(db)
    }
}
