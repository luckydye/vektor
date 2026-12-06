use std::io;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// A key or space id that would land outside the space's storage.
    #[error("refusing to write outside the space: {0}")]
    OutsideSpace(String),
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error("database: {0}")]
    Db(#[from] libsql::Error),
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    /// A row or resource the call needed does not exist.
    #[error("not found: {0}")]
    NotFound(String),
    /// A uniqueness or optimistic-concurrency conflict (slug taken, stale ETag...).
    #[error("conflict: {0}")]
    Conflict(String),
    /// Input the data layer refuses (bad cursor, unknown enum value, ...).
    #[error("invalid: {0}")]
    Invalid(String),
    /// The database's schema version is not the one this build understands.
    #[error("schema: {0}")]
    Schema(String),
    #[error("{0}")]
    Other(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn other(message: impl Into<String>) -> Self {
        Error::Other(message.into())
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Error::Invalid(message.into())
    }
}
