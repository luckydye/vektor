//! Runs jobs and workflows written in JavaScript. The host supplies the script, the functions it
//! may call beyond the built-in ones, and somewhere to keep the outcome.

mod bytes;
#[cfg(feature = "engine")]
mod engine;
pub mod functions;
pub mod prelude;
#[cfg(feature = "engine")]
mod remote;
#[cfg(feature = "engine")]
mod runtime;
#[cfg(feature = "local")]
mod scratch;
#[cfg(feature = "vm")]
pub mod vm;
#[cfg(feature = "engine")]
mod workflow;

use async_trait::async_trait;
use serde_json::{Map, Value};

pub use bytes::wrap as wrap_bytes;
#[cfg(feature = "engine")]
pub use engine::{Control, Engine, EngineOptions, Job, Placement, Stats, DEFAULT_TIMEOUT};
#[cfg(feature = "engine")]
pub use remote::{RemoteTask, Runner};
#[cfg(feature = "engine")]
pub use workflow::{Jobs, Outcome, Workflow};

/// A message for the script or for whoever started it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(pub String);

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }

    #[cfg(feature = "engine")]
    pub(crate) fn cancelled() -> Self {
        Self::new("cancelled")
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::new(error.to_string())
    }
}

/// The side of a run that belongs to the host.
#[async_trait]
pub trait Host: Send + Sync {
    /// Answers a function the engine does not provide itself, `fetch` included.
    async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value>;

    fn log(&self, line: &str);

    /// Sees a job's outputs before they are handed on, e.g. to store its binary ones.
    async fn publish(&self, outputs: Map<String, Value>) -> Result<Map<String, Value>> {
        Ok(outputs)
    }
}
