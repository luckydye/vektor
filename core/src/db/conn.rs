//! A database handle: libsql connections, local file or remote.
//!
//! A space has one write connection and a small pool of read connections, each
//! opened once with its pragmas and keeping its prepared statements
//! ([`Source`]). Transactions take the write connection for their duration;
//! writes outside one take it per statement; reads outside one take a reader.
//!
//! One write connection also makes foreign commits cheap to see: `PRAGMA
//! data_version` on a connection moves only when *another* connection commits,
//! and every commit of this process happens on the write connection. So the
//! writer asks once before each write, with nothing to account for.

use std::collections::HashMap;
use std::ops::Deref;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use libsql::{Builder, Connection, Statement};

use super::value::{Params, Row, Value};
use super::watch::is_write;
use crate::{Error, Result};

/// How long a write waits for the write connection, as SQLite's
/// `busy_timeout` waits for the file lock.
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);
/// Read connections kept open while idle.
const IDLE_READERS: usize = 4;
/// Prepared statements kept per connection. SQL that embeds values (a
/// placeholder list of varying length) is prepared each time once this fills.
const CACHED_STATEMENTS: usize = 256;

type OnForeign = Box<dyn Fn() + Send + Sync>;

/// One open connection and its prepared statements.
struct Conn {
    conn: Connection,
    statements: Mutex<HashMap<String, Statement>>,
}

impl Conn {
    /// A new connection with the pragmas every connection needs. Local files
    /// additionally get WAL, as `applySpaceDbPragmas` does in TS.
    async fn open(database: &libsql::Database, local: bool) -> Result<Arc<Self>> {
        let conn = Arc::new(Self { conn: database.connect()?, statements: Mutex::default() });
        if local {
            // `journal_mode` returns a row, so it goes through query.
            conn.query_opt("PRAGMA journal_mode = WAL", crate::params![], |_| Ok(())).await?;
            conn.query_opt("PRAGMA busy_timeout = 5000", crate::params![], |_| Ok(())).await?;
            conn.execute_batch("PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 1000;").await?;
        }
        conn.execute_batch("PRAGMA foreign_keys = ON;").await?;
        Ok(conn)
    }

    /// The cached statement for `sql`, taken out while in use (so a concurrent
    /// use of the same SQL prepares its own), or a newly prepared one.
    async fn statement(&self, sql: &str) -> Result<Statement> {
        if let Some(statement) = self.statements.lock().expect("statements poisoned").remove(sql) {
            return Ok(statement);
        }
        Ok(self.conn.prepare(sql).await?)
    }

    /// Reset `statement` and keep it for the next use of `sql`.
    fn keep(&self, sql: &str, statement: Statement) {
        statement.reset();
        let mut statements = self.statements.lock().expect("statements poisoned");
        if statements.len() < CACHED_STATEMENTS {
            statements.insert(sql.to_owned(), statement);
        }
    }

    async fn execute(&self, sql: &str, params: Params) -> Result<u64> {
        let statement = self.statement(sql).await?;
        let changed = statement.execute(params).await?;
        self.keep(sql, statement);
        Ok(changed as u64)
    }

    async fn execute_batch(&self, sql: &str) -> Result<()> {
        self.conn.execute_batch(sql).await?;
        Ok(())
    }

    async fn query_all<T>(&self, sql: &str, params: Params, mut f: impl FnMut(&Row) -> Result<T>) -> Result<Vec<T>> {
        let statement = self.statement(sql).await?;
        let out = {
            let mut rows = statement.query(params).await?;
            let mut out = Vec::new();
            while let Some(row) = rows.next().await? {
                out.push(f(&Row(row))?);
            }
            out
        };
        self.keep(sql, statement);
        Ok(out)
    }

    async fn query_opt<T>(&self, sql: &str, params: Params, mut f: impl FnMut(&Row) -> Result<T>) -> Result<Option<T>> {
        let statement = self.statement(sql).await?;
        let out = {
            let mut rows = statement.query(params).await?;
            match rows.next().await? {
                Some(row) => Some(f(&Row(row))?),
                None => None,
            }
        };
        self.keep(sql, statement);
        Ok(out)
    }

    async fn data_version(&self) -> Result<i64> {
        Ok(self.query_opt("PRAGMA data_version", crate::params![], |r| r.i64(0)).await?.unwrap_or(0))
    }
}

/// A connection held for one statement or transaction.
enum Lease<'a> {
    /// A transaction's connection, or one opened on its own.
    Own(&'a Arc<Conn>),
    /// A pooled reader, back in the pool when dropped.
    Reader(Reader<'a>),
    /// The write connection, free again when dropped.
    Writer(WriterGuard<'a>),
}

impl Deref for Lease<'_> {
    type Target = Conn;
    fn deref(&self) -> &Conn {
        match self {
            Lease::Own(conn) => conn,
            Lease::Reader(reader) => reader.conn.as_ref().expect("reader present"),
            Lease::Writer(writer) => writer.conn(),
        }
    }
}

struct Reader<'a> {
    source: &'a Source,
    conn: Option<Arc<Conn>>,
}

impl Drop for Reader<'_> {
    fn drop(&mut self) {
        let Some(conn) = self.conn.take() else { return };
        let mut idle = self.source.readers.lock().expect("readers poisoned");
        if idle.len() < IDLE_READERS {
            idle.push(conn);
        }
    }
}

#[derive(Default)]
struct Writer {
    conn: Option<Arc<Conn>>,
    /// `data_version` on the write connection at the last look.
    version: i64,
}

/// The space's write connection, held exclusively.
pub(crate) struct WriterGuard<'a>(tokio::sync::MutexGuard<'a, Writer>);

impl WriterGuard<'_> {
    fn conn(&self) -> &Arc<Conn> {
        self.0.conn.as_ref().expect("writer connected")
    }

    /// A handle on the write connection for a transaction; valid while the
    /// guard is held.
    pub(crate) fn db(&self) -> Db {
        Db(Target::Own(self.conn().clone()))
    }
}

/// A queryable connection, or the transaction-scoped view of one. Cheap to clone.
///
/// This is what repositories receive as `s.db` / `&Db`. All SQL goes through
/// these methods so the driver shape lives in one file. A store's `Db` borrows
/// a connection per statement (the writer for writes, a reader otherwise); a
/// transaction's `Db` is the write connection itself.
#[derive(Clone)]
pub struct Db(Target);

#[derive(Clone)]
enum Target {
    Own(Arc<Conn>),
    Pool(Arc<Source>),
}

impl Db {
    pub(crate) fn pool(source: Arc<Source>) -> Self {
        Self(Target::Pool(source))
    }

    async fn lease(&self, write: bool) -> Result<Lease<'_>> {
        match &self.0 {
            Target::Own(conn) => Ok(Lease::Own(conn)),
            Target::Pool(source) if write => Ok(Lease::Writer(source.writer().await?)),
            Target::Pool(source) => Ok(Lease::Reader(source.reader().await?)),
        }
    }

    /// Run a statement for its effect; returns rows affected.
    pub async fn execute(&self, sql: &str, params: Params) -> Result<u64> {
        self.lease(is_write(sql)).await?.execute(sql, params).await
    }

    /// Run several `;`-separated statements without parameters (DDL, pragmas).
    pub async fn execute_batch(&self, sql: &str) -> Result<()> {
        self.lease(true).await?.execute_batch(sql).await
    }

    /// Every row, mapped through `f` by column index (see [`Row`]).
    pub async fn query_all<T>(&self, sql: &str, params: Params, f: impl FnMut(&Row) -> Result<T>) -> Result<Vec<T>> {
        self.lease(is_write(sql)).await?.query_all(sql, params, f).await
    }

    /// [`Db::query_all`] over a long id list: `sql` has one `{ids}` where the
    /// ids go, as `IN ({ids})`. They bind as one JSON array, so the statement
    /// text stays the same and is prepared once.
    pub async fn query_all_in<T>(&self, sql: &str, ids: &[String], f: impl FnMut(&Row) -> Result<T>) -> Result<Vec<T>> {
        let statement = sql.replace("{ids}", "SELECT value FROM json_each(?)");
        let json = serde_json::to_string(ids)?;
        self.query_all(&statement, vec![Value::Text(json)], f).await
    }

    /// The first row, or `None`. Like the TS `one()`: no implicit `LIMIT 1`.
    pub async fn query_opt<T>(&self, sql: &str, params: Params, f: impl FnMut(&Row) -> Result<T>) -> Result<Option<T>> {
        self.lease(is_write(sql)).await?.query_opt(sql, params, f).await
    }

    /// The first row; `Error::NotFound` when there is none.
    pub async fn query_one<T>(&self, sql: &str, params: Params, f: impl FnMut(&Row) -> Result<T>) -> Result<T> {
        self.query_opt(sql, params, f)
            .await?
            .ok_or_else(|| crate::Error::NotFound(sql.chars().take(60).collect()))
    }

    /// A single integer, e.g. `SELECT COUNT(*) ...` or `max(id)`; `None` for NULL / no row.
    pub async fn query_scalar_i64(&self, sql: &str, params: Params) -> Result<Option<i64>> {
        Ok(self.query_opt(sql, params, |r| r.opt_i64(0)).await?.flatten())
    }
}

/// Where a space's connections come from: the libsql `Database`, its write
/// connection and its idle readers.
pub struct Source {
    database: libsql::Database,
    local: bool,
    writer: tokio::sync::Mutex<Writer>,
    readers: Mutex<Vec<Arc<Conn>>>,
    on_foreign: OnceLock<OnForeign>,
}

impl Source {
    fn new(database: libsql::Database, local: bool) -> Arc<Self> {
        Arc::new(Self {
            database,
            local,
            writer: tokio::sync::Mutex::default(),
            readers: Mutex::default(),
            on_foreign: OnceLock::new(),
        })
    }

    /// A local SQLite file, created if missing.
    pub async fn open_local(path: impl AsRef<Path>) -> Result<Arc<Self>> {
        if let Some(parent) = path.as_ref().parent() {
            std::fs::create_dir_all(parent)?;
        }
        Ok(Self::new(Builder::new_local(path.as_ref()).build().await?, true))
    }

    /// A remote libSQL / Turso database.
    pub async fn open_remote(url: &str, auth_token: &str) -> Result<Arc<Self>> {
        Ok(Self::new(Builder::new_remote(url.to_owned(), auth_token.to_owned()).build().await?, false))
    }

    pub fn is_local(&self) -> bool {
        self.local
    }

    /// A connection of its own, outside the pool (tests, tools).
    pub async fn connect(&self) -> Result<Db> {
        Ok(Db(Target::Own(Conn::open(&self.database, self.local).await?)))
    }

    /// What to do when another process committed to the file. The first
    /// store of the space sets it; later calls change nothing.
    pub(crate) fn on_foreign(&self, on_foreign: OnForeign) {
        let _ = self.on_foreign.set(on_foreign);
    }

    /// The write connection, exclusively: opened on first use, out of any
    /// transaction a cancelled caller left open, and checked for foreign commits.
    pub(crate) async fn writer(&self) -> Result<WriterGuard<'_>> {
        let mut writer = tokio::time::timeout(BUSY_TIMEOUT, self.writer.lock())
            .await
            .map_err(|_| Error::Other("database is busy: the write connection stayed taken".into()))?;
        match &writer.conn {
            Some(conn) if !conn.conn.is_autocommit() => {
                conn.execute("ROLLBACK", crate::params![]).await?;
            }
            Some(_) => {}
            None => {
                let conn = Conn::open(&self.database, self.local).await?;
                writer.version = if self.local { conn.data_version().await? } else { 0 };
                writer.conn = Some(conn);
                return Ok(WriterGuard(writer));
            }
        }
        self.detect_foreign(&mut writer).await?;
        Ok(WriterGuard(writer))
    }

    /// Whether another process committed since the last look; fires the
    /// callback when it did.
    async fn detect_foreign(&self, writer: &mut Writer) -> Result<bool> {
        let Some(conn) = writer.conn.as_ref().filter(|_| self.local) else { return Ok(false) };
        let version = conn.data_version().await?;
        if version == writer.version {
            return Ok(false);
        }
        writer.version = version;
        if let Some(on_foreign) = self.on_foreign.get() {
            on_foreign();
        }
        Ok(true)
    }

    /// The idle-time check: whether another process committed since the last
    /// look. `false` while this process holds the write connection: nothing
    /// else can commit then, and the holder looked when it took it.
    pub(crate) async fn check_foreign(&self) -> Result<bool> {
        if !self.local {
            return Ok(false);
        }
        let Ok(mut writer) = self.writer.try_lock() else { return Ok(false) };
        if writer.conn.is_none() {
            drop(writer);
            self.writer().await?;
            return Ok(false);
        }
        self.detect_foreign(&mut writer).await
    }

    async fn reader(&self) -> Result<Reader<'_>> {
        let idle = self.readers.lock().expect("readers poisoned").pop();
        let conn = match idle {
            Some(conn) => conn,
            None => Conn::open(&self.database, self.local).await?,
        };
        Ok(Reader { source: self, conn: Some(conn) })
    }
}
