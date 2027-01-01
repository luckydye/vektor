use std::io;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("refusing to write outside the space: {0}")]
    OutsideSpace(String),
    #[error(transparent)]
    Io(#[from] io::Error),
    #[cfg(not(target_arch = "wasm32"))]
    #[error("database: {0}")]
    Db(#[from] libsql::Error),
    #[cfg(target_arch = "wasm32")]
    #[error("database: {0}")]
    Db(String),
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("readonly: {0}")]
    Readonly(String),
    #[error("invalid: {0}")]
    Invalid(String),
    #[error("schema: {0}")]
    Schema(String),
    #[error("quota exceeded: {message}")]
    QuotaExceeded {
        key: String,
        limit: i64,
        used: i64,
        message: String,
    },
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
