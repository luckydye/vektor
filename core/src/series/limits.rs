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

fn positive_int_setting(name: &str, default: i64) -> Result<i64> {
    let raw = match std::env::var(name) {
        Ok(raw) => raw,
        Err(_) => return Ok(default),
    };
    if raw.trim().is_empty() {
        return Ok(default);
    }
    match raw.trim().parse::<i64>() {
        Ok(value) if value > 0 && value <= crate::wire::MAX_SAFE_INTEGER => Ok(value),
        _ => Err(Error::invalid(format!("{} must be a positive integer, got \"{}\"", name, raw))),
    }
}

pub fn series_limits() -> Result<SeriesLimits> {
    Ok(SeriesLimits {
        window_seconds: positive_int_setting("VEKTOR_SERIES_WINDOW_SECONDS", 3600)?,
        max_batch: positive_int_setting("VEKTOR_SERIES_MAX_BATCH", 1000)? as usize,
        compact_after_segments: positive_int_setting("VEKTOR_SERIES_COMPACT_AFTER_SEGMENTS", 20)?,
        max_future_ms: positive_int_setting("VEKTOR_SERIES_MAX_FUTURE_SECONDS", 300)? * 1000,
        cache_bytes: positive_int_setting("VEKTOR_SERIES_CACHE_BYTES", 64 * 1024 * 1024)? as usize,
        max_scan_points: positive_int_setting("VEKTOR_SERIES_MAX_SCAN_POINTS", 5_000_000)?,
        max_buckets: positive_int_setting("VEKTOR_SERIES_MAX_BUCKETS", 10_000)?,
        max_groups: positive_int_setting("VEKTOR_SERIES_MAX_GROUPS", 1000)? as usize,
        max_column_values: positive_int_setting("VEKTOR_SERIES_MAX_COLUMN_VALUES", 256)? as usize,
    })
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
    match tokio::time::timeout(Duration::from_millis(ms.max(0) as u64), work).await {
        Ok(outcome) => outcome,
        Err(_) => Err(Error::other(format!("{} exceeded {} ms", what, ms))),
    }
}
