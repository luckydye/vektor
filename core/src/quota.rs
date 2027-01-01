use std::collections::HashMap;

use serde::Serialize;

use crate::db::SpaceStore;
use crate::{params, Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum QuotaKey {
    SpaceAiWeeklyTokens,
    SpaceStorageBytes,
    SpaceDocumentsCount,
    SpaceRevisionsCount,
    SpaceExtensionsCount,
    SpaceSeriesBytes,
}

impl QuotaKey {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SpaceAiWeeklyTokens => "space.ai.weekly_tokens",
            Self::SpaceStorageBytes => "space.storage.bytes",
            Self::SpaceDocumentsCount => "space.documents.count",
            Self::SpaceRevisionsCount => "space.revisions.count",
            Self::SpaceExtensionsCount => "space.extensions.count",
            Self::SpaceSeriesBytes => "space.series.bytes",
        }
    }

    pub fn parse(raw: &str) -> Result<Self> {
        match raw {
            "space.ai.weekly_tokens" => Ok(Self::SpaceAiWeeklyTokens),
            "space.storage.bytes" => Ok(Self::SpaceStorageBytes),
            "space.documents.count" => Ok(Self::SpaceDocumentsCount),
            "space.revisions.count" => Ok(Self::SpaceRevisionsCount),
            "space.extensions.count" => Ok(Self::SpaceExtensionsCount),
            "space.series.bytes" => Ok(Self::SpaceSeriesBytes),
            other => Err(Error::invalid(format!("unknown quota: {other}"))),
        }
    }
}

impl std::fmt::Display for QuotaKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl Serialize for QuotaKey {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> serde::Deserialize<'de> for QuotaKey {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::parse(&raw).map_err(serde::de::Error::custom)
    }
}

pub const AI_WEEKLY_RESERVE_HEADROOM: i64 = 4096;
const RESERVATION_TTL_MS: i64 = 60 * 60 * 1000;

/// The limits a caller resolved for this space. Keys that are absent are not enforced by the core;
/// a present key with no value is unlimited.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct QuotaLimits {
    limits: HashMap<QuotaKey, Option<i64>>,
}

impl QuotaLimits {
    pub fn from_json(raw: &str) -> Result<Self> {
        let limits: HashMap<QuotaKey, Option<i64>> = serde_json::from_str(raw)
            .map_err(|error| Error::invalid(format!("invalid quota limits: {error}")))?;
        for (key, limit) in &limits {
            if limit.is_some_and(|value| value < 1) {
                return Err(Error::invalid(format!(
                    "limit for quota {key} must be a positive integer or null"
                )));
            }
        }
        Ok(Self { limits })
    }

    pub fn limit(&self, key: QuotaKey) -> Option<i64> {
        self.limits.get(&key).copied().flatten()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaUsage {
    pub key: QuotaKey,
    pub used: i64,
    pub limit: Option<i64>,
    pub period_start: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuotaReservation {
    pub id: String,
    pub quota_key: QuotaKey,
    pub amount: i64,
    pub period_start: String,
    pub expires_at: i64,
}

pub fn week_start(now_secs: i64) -> String {
    let days = now_secs.div_euclid(86_400);
    let dow = (days + 4).rem_euclid(7);
    let monday = days - (dow + 6) % 7;
    let (y, m, d) = crate::time::civil_from_days(monday);
    format!("{y:04}-{m:02}-{d:02}")
}

fn group_thousands(n: i64) -> String {
    let digits = n.abs().to_string();
    let mut out = String::new();
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    if n < 0 {
        format!("-{out}")
    } else {
        out
    }
}

fn limit_message(key: QuotaKey, limit: i64, used: i64) -> String {
    let used = group_thousands(used);
    let limit = group_thousands(limit);
    match key {
        QuotaKey::SpaceAiWeeklyTokens => {
            format!("Weekly AI token limit reached ({used} / {limit} estimated tokens).")
        }
        QuotaKey::SpaceStorageBytes => {
            format!("Space storage limit reached ({used} / {limit} bytes).")
        }
        QuotaKey::SpaceDocumentsCount => {
            format!("Document limit reached ({used} / {limit} documents).")
        }
        QuotaKey::SpaceRevisionsCount => {
            format!("Revision limit reached ({used} / {limit} revisions).")
        }
        QuotaKey::SpaceExtensionsCount => {
            format!("Extension limit reached ({used} / {limit} extensions).")
        }
        QuotaKey::SpaceSeriesBytes => {
            format!("Series storage limit reached ({used} / {limit} bytes).")
        }
    }
}

fn exceeded(key: QuotaKey, limit: i64, used: i64) -> Error {
    Error::QuotaExceeded {
        key: key.as_str().to_owned(),
        limit,
        used,
        message: limit_message(key, limit, used),
    }
}

fn derived_query(key: QuotaKey) -> Option<&'static str> {
    match key {
        QuotaKey::SpaceStorageBytes => Some("SELECT COALESCE(SUM(COALESCE(size, 0)), 0) FROM file"),
        QuotaKey::SpaceDocumentsCount => Some("SELECT COUNT(*) FROM document"),
        QuotaKey::SpaceRevisionsCount => Some("SELECT COUNT(*) FROM revision"),
        QuotaKey::SpaceExtensionsCount => Some("SELECT COUNT(*) FROM extension"),
        QuotaKey::SpaceSeriesBytes => Some("SELECT COALESCE(SUM(byte_count), 0) FROM series"),
        QuotaKey::SpaceAiWeeklyTokens => None,
    }
}

async fn ledger_used(store: &SpaceStore, key: QuotaKey, period_start: &str) -> Result<i64> {
    let events = store
        .db
        .query_scalar_i64(
            "SELECT COALESCE(SUM(amount), 0) FROM usage_event WHERE quota_key = ? AND period_start = ?",
            params![key.as_str(), period_start],
        )
        .await?
        .unwrap_or(0);
    let reserved = store
        .db
        .query_scalar_i64(
            "SELECT COALESCE(SUM(amount), 0) FROM quota_reservation WHERE quota_key = ? AND period_start = ? AND expires_at > ?",
            params![key.as_str(), period_start, store.now_ms()],
        )
        .await?
        .unwrap_or(0);
    Ok(events + reserved)
}

async fn derived_used(store: &SpaceStore, key: QuotaKey) -> Result<i64> {
    let sql = derived_query(key)
        .ok_or_else(|| Error::invalid(format!("quota has no derived usage: {key}")))?;
    Ok(store.db.query_scalar_i64(sql, params![]).await?.unwrap_or(0))
}

pub(crate) async fn usage(store: &SpaceStore, key: QuotaKey) -> Result<QuotaUsage> {
    let limit = store.quota_limit(key);
    if key == QuotaKey::SpaceAiWeeklyTokens {
        let period = week_start(store.now_secs());
        let used = ledger_used(store, key, &period).await?;
        return Ok(QuotaUsage { key, used, limit, period_start: Some(period) });
    }
    let used = derived_used(store, key).await?;
    Ok(QuotaUsage { key, used, limit, period_start: None })
}

async fn check_growth(store: &SpaceStore, key: QuotaKey, growth: i64) -> Result<()> {
    let Some(limit) = store.quota_limit(key) else {
        return Ok(());
    };
    let used = derived_used(store, key).await?;
    if used.saturating_add(growth.max(0)) > limit {
        return Err(exceeded(key, limit, used));
    }
    Ok(())
}

pub(crate) async fn check_document_create(store: &SpaceStore) -> Result<()> {
    check_growth(store, QuotaKey::SpaceDocumentsCount, 1).await
}

pub(crate) async fn check_revision_create(store: &SpaceStore) -> Result<()> {
    check_growth(store, QuotaKey::SpaceRevisionsCount, 1).await
}

pub(crate) async fn check_extension_create(store: &SpaceStore) -> Result<()> {
    check_growth(store, QuotaKey::SpaceExtensionsCount, 1).await
}

pub(crate) async fn check_series_append(store: &SpaceStore, bytes: i64) -> Result<()> {
    check_growth(store, QuotaKey::SpaceSeriesBytes, bytes).await
}

pub(crate) fn storage_exceeded(limit: i64, used: i64) -> Error {
    exceeded(QuotaKey::SpaceStorageBytes, limit, used)
}

pub(crate) async fn check_storage_upload_budget(store: &SpaceStore) -> Result<Option<(i64, i64)>> {
    let Some(limit) = store.quota_limit(QuotaKey::SpaceStorageBytes) else {
        return Ok(None);
    };
    let used = derived_used(store, QuotaKey::SpaceStorageBytes).await?;
    if used >= limit {
        return Err(storage_exceeded(limit, used));
    }
    Ok(Some((limit, used)))
}

pub(crate) async fn check_storage_upload(store: &SpaceStore, path: &str, size: i64) -> Result<()> {
    let Some(limit) = store.quota_limit(QuotaKey::SpaceStorageBytes) else {
        return Ok(());
    };
    let current = derived_used(store, QuotaKey::SpaceStorageBytes).await?;
    let previous = store
        .db
        .query_scalar_i64("SELECT COALESCE(SUM(COALESCE(size, 0)), 0) FROM file WHERE path = ?", params![path])
        .await?
        .unwrap_or(0);
    let next = current - previous + size.max(0);
    if next > limit {
        return Err(exceeded(QuotaKey::SpaceStorageBytes, limit, current));
    }
    Ok(())
}

pub(crate) async fn reserve(
    store: &SpaceStore,
    key: QuotaKey,
    amount: i64,
) -> Result<QuotaReservation> {
    if key != QuotaKey::SpaceAiWeeklyTokens {
        return Err(Error::invalid(format!("quota cannot be reserved: {key}")));
    }
    let input = amount.max(1);
    let period = week_start(store.now_secs());
    let now_ms = store.now_ms();
    let expires_at = now_ms + RESERVATION_TTL_MS;
    let reservation = store
        .tx(move |tx| async move {
            tx.db
                .execute("DELETE FROM quota_reservation WHERE expires_at <= ?", params![now_ms])
                .await?;
            let limit = tx.quota_limit(QuotaKey::SpaceAiWeeklyTokens);
            let used = ledger_used(&tx, QuotaKey::SpaceAiWeeklyTokens, &period).await?;
            let reserved = match limit {
                None => input + AI_WEEKLY_RESERVE_HEADROOM,
                Some(limit) => {
                    let remaining = limit - used;
                    if input >= remaining {
                        return Err(exceeded(QuotaKey::SpaceAiWeeklyTokens, limit, used));
                    }
                    input + AI_WEEKLY_RESERVE_HEADROOM.min(remaining - input)
                }
            };
            let id = uuid::Uuid::new_v4().to_string();
            tx.db
                .execute(
                    "INSERT INTO quota_reservation (id, quota_key, amount, period_start, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
                    params![&id, QuotaKey::SpaceAiWeeklyTokens.as_str(), reserved, &period, now_ms, expires_at],
                )
                .await?;
            Ok(QuotaReservation {
                id,
                quota_key: QuotaKey::SpaceAiWeeklyTokens,
                amount: reserved,
                period_start: period,
                expires_at,
            })
        })
        .await?;
    Ok(reservation)
}

/// Replaces a reservation with what was used (or with its estimate when `actual` is absent).
pub(crate) async fn settle(
    store: &SpaceStore,
    reservation_id: &str,
    actual: Option<i64>,
) -> Result<()> {
    let id = reservation_id.to_owned();
    store
        .tx(move |tx| async move {
            let deleted: Vec<(String, i64, String)> = tx
                .db
                .query_all(
                    "DELETE FROM quota_reservation WHERE id = ? RETURNING quota_key, amount, period_start",
                    params![&id],
                    |row| Ok((row.string(0)?, row.i64(1)?, row.string(2)?)),
                )
                .await?;
            let Some((key, reserved, period)) = deleted.into_iter().next() else {
                return Err(Error::NotFound(format!("Quota reservation {id}")));
            };
            let amount = actual.unwrap_or(reserved).max(0);
            if amount != 0 {
                tx.db
                    .execute(
                        "INSERT INTO usage_event (quota_key, amount, period_start, source, reservation_id, created_at) VALUES (?, ?, ?, 'settlement', ?, ?)",
                        params![&key, amount, &period, &id, tx.now_ms()],
                    )
                    .await?;
            }
            Ok(())
        })
        .await
}
