use std::future::Future;
use std::time::Duration;

use crate::{Error, Result};

pub const SERIES_WRITE_DEADLINE_MS: i64 = 30_000;
pub const SERIES_SETTLE_MS: i64 = 60_000;
pub const SERIES_READ_DEADLINE_MS: i64 = 60_000;
pub const SERIES_SUPERSEDED_GRACE_MS: i64 = 300_000;
pub const SERIES_CLAIM_TTL_MS: i64 = 90_000;

const _: () = assert!(
    SERIES_CLAIM_TTL_MS > SERIES_WRITE_DEADLINE_MS,
    "SERIES_CLAIM_TTL_MS must exceed SERIES_WRITE_DEADLINE_MS"
);
const _: () = assert!(
    SERIES_SETTLE_MS > SERIES_WRITE_DEADLINE_MS,
    "SERIES_SETTLE_MS must exceed SERIES_WRITE_DEADLINE_MS"
);
const _: () = assert!(
    SERIES_SUPERSEDED_GRACE_MS > SERIES_WRITE_DEADLINE_MS + SERIES_READ_DEADLINE_MS,
    "SERIES_SUPERSEDED_GRACE_MS must exceed the write and read deadlines"
);

#[derive(Debug, Clone)]
pub struct SeriesLimits {
    pub window_seconds: i64,
    pub max_batch: usize,
    pub compact_after_segments: i64,
    pub max_future_ms: i64,
    pub cache_bytes: usize,
    pub max_scan_points: i64,
    pub max_buckets: i64,
    pub max_groups: usize,
    pub max_column_values: usize,
}

impl Default for SeriesLimits {
    fn default() -> Self {
        Self {
            window_seconds: 3600,
            max_batch: 1000,
            compact_after_segments: 20,
            max_future_ms: 300_000,
            // A Durable Object shares 128 MB with everything else in its isolate.
            cache_bytes: if cfg!(target_arch = "wasm32") { 8 } else { 64 } * 1024 * 1024,
            max_scan_points: 5_000_000,
            max_buckets: 10_000,
            max_groups: 1000,
            max_column_values: 256,
        }
    }
}

impl SeriesLimits {
    pub const SETTINGS: [&'static str; 9] = [
        "VEKTOR_SERIES_WINDOW_SECONDS",
        "VEKTOR_SERIES_MAX_BATCH",
        "VEKTOR_SERIES_COMPACT_AFTER_SEGMENTS",
        "VEKTOR_SERIES_MAX_FUTURE_SECONDS",
        "VEKTOR_SERIES_CACHE_BYTES",
        "VEKTOR_SERIES_MAX_SCAN_POINTS",
        "VEKTOR_SERIES_MAX_BUCKETS",
        "VEKTOR_SERIES_MAX_GROUPS",
        "VEKTOR_SERIES_MAX_COLUMN_VALUES",
    ];

    /// The defaults with every named setting applied; blank settings count as unset.
    pub fn from_settings<'a>(
        settings: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) -> Result<Self> {
        let mut limits = Self::default();
        for (name, raw) in settings {
            if raw.trim().is_empty() {
                continue;
            }
            let value = raw
                .trim()
                .parse::<i64>()
                .ok()
                .filter(|value| (1..=crate::wire::MAX_SAFE_INTEGER).contains(value))
                .ok_or_else(|| {
                    Error::invalid(format!("{name} must be a positive integer, got \"{raw}\""))
                })?;
            match name {
                "VEKTOR_SERIES_WINDOW_SECONDS" => limits.window_seconds = value,
                "VEKTOR_SERIES_MAX_BATCH" => limits.max_batch = value as usize,
                "VEKTOR_SERIES_COMPACT_AFTER_SEGMENTS" => limits.compact_after_segments = value,
                "VEKTOR_SERIES_MAX_FUTURE_SECONDS" => {
                    limits.max_future_ms = value.saturating_mul(1000)
                }
                "VEKTOR_SERIES_CACHE_BYTES" => limits.cache_bytes = value as usize,
                "VEKTOR_SERIES_MAX_SCAN_POINTS" => limits.max_scan_points = value,
                "VEKTOR_SERIES_MAX_BUCKETS" => limits.max_buckets = value,
                "VEKTOR_SERIES_MAX_GROUPS" => limits.max_groups = value as usize,
                "VEKTOR_SERIES_MAX_COLUMN_VALUES" => limits.max_column_values = value as usize,
                other => return Err(Error::invalid(format!("unknown series setting {other}"))),
            }
        }
        Ok(limits)
    }
}

#[derive(Debug, Clone)]
pub struct SeriesInputError {
    pub message: String,
    pub status: u16,
}

impl SeriesInputError {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), status: 400 }
    }

    pub fn with_status(message: impl Into<String>, status: u16) -> Self {
        Self { message: message.into(), status }
    }
}

impl From<SeriesInputError> for Error {
    fn from(error: SeriesInputError) -> Self {
        match error.status {
            404 => Error::NotFound(error.message),
            409 => Error::Conflict(error.message),
            _ => Error::Invalid(error.message),
        }
    }
}

pub fn input_error(message: impl Into<String>) -> Error {
    SeriesInputError::new(message).into()
}

pub fn input_error_status(message: impl Into<String>, status: u16) -> Error {
    SeriesInputError::with_status(message, status).into()
}

pub async fn with_deadline<T, F>(work: F, ms: i64, what: &str) -> Result<T>
where
    F: Future<Output = Result<T>>,
{
    #[cfg(target_arch = "wasm32")]
    use crate::wasm::timeout;
    #[cfg(not(target_arch = "wasm32"))]
    use tokio::time::timeout;
    match timeout(Duration::from_millis(ms.max(0) as u64), work).await {
        Ok(outcome) => outcome,
        Err(_) => Err(Error::other(format!("{} exceeded {} ms", what, ms))),
    }
}
