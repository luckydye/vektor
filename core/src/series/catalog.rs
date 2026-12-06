//! The `series` and `series_dirty_window` tables: what a series is, its
//! compaction claim, and which windows need maintenance. Never what it contains.
//! Port of `server/src/series/catalog.ts`.
//!
//! `record_append` wakes the space after commit (`SpaceChange::Wake`), so the
//! host runs maintenance.


use regex::Regex;
use serde::Serialize;

use crate::blob::delete_prefix;
use crate::db::{Row, SpaceStore};
use crate::params;
use crate::series::limits::{input_error, input_error_status, series_limits, SERIES_CLAIM_TTL_MS};
use crate::Result;

pub const SERIES_KINDS: [&str; 3] = ["gps", "log", "metric"];

/// A row of `series`. `created_at` / `updated_at` are `timestamp_ms` columns.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesRow {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub document_id: Option<String>,
    pub window_seconds: i64,
    pub retention_days: Option<i64>,
    pub compact_after_segments: i64,
    /// The compaction claim, in ms.
    pub compacting_at: Option<i64>,
    pub oldest_window: Option<i64>,
    pub point_count: i64,
    pub byte_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub created_by: String,
}

impl SeriesRow {
    pub const COLUMNS: &'static str = "id, name, kind, document_id, window_seconds, retention_days, compact_after_segments, compacting_at, oldest_window, point_count, byte_count, created_at, updated_at, created_by";

    /// `COLUMNS` qualified with a table alias.
    pub fn columns_for(alias: &str) -> String {
        Self::COLUMNS
            .split(", ")
            .map(|column| format!("{}.{}", alias, column))
            .collect::<Vec<String>>()
            .join(", ")
    }

    /// Reads the columns starting at `offset`.
    pub fn from_row_at(r: &Row, offset: usize) -> Result<Self> {
        Ok(Self {
            id: r.string(offset)?,
            name: r.string(offset + 1)?,
            kind: r.string(offset + 2)?,
            document_id: r.opt_string(offset + 3)?,
            window_seconds: r.i64(offset + 4)?,
            retention_days: r.opt_i64(offset + 5)?,
            compact_after_segments: r.i64(offset + 6)?,
            compacting_at: r.opt_i64(offset + 7)?,
            oldest_window: r.opt_i64(offset + 8)?,
            point_count: r.i64(offset + 9)?,
            byte_count: r.i64(offset + 10)?,
            created_at: r.i64(offset + 11)?,
            updated_at: r.i64(offset + 12)?,
            created_by: r.string(offset + 13)?,
        })
    }

    pub fn from_row(r: &Row) -> Result<Self> {
        Self::from_row_at(r, 0)
    }
}

#[derive(Debug, Clone)]
pub struct SeriesDeclaration {
    pub name: String,
    pub kind: String,
    pub document_id: Option<String>,
    pub window_seconds: Option<i64>,
    pub retention_days: Option<i64>,
    pub compact_after_segments: Option<i64>,
    pub created_by: String,
}

/// `undefined` leaves a field alone; `Some(None)` sets `retention_days` to null.
#[derive(Debug, Clone, Default)]
pub struct SeriesPatch {
    pub retention_days: Option<Option<i64>>,
    pub compact_after_segments: Option<i64>,
}

fn name_re() -> &'static Regex {
    crate::static_regex!(r"^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$")
}

pub fn series_prefix(id: &str) -> String {
    format!("series/{}/", id)
}

fn assert_positive_int(value: i64, what: &str) -> Result<()> {
    if value <= 0 || value > crate::wire::MAX_SAFE_INTEGER {
        return Err(input_error(format!("{} must be a positive integer", what)));
    }
    Ok(())
}

fn assert_patch(retention_days: Option<Option<i64>>, compact_after_segments: Option<i64>) -> Result<()> {
    if let Some(Some(days)) = retention_days {
        assert_positive_int(days, "retentionDays")?;
    }
    if let Some(segments) = compact_after_segments {
        assert_positive_int(segments, "compactAfterSegments")?;
    }
    Ok(())
}

pub(crate) async fn get_series(store: &SpaceStore, name: &str) -> Result<Option<SeriesRow>> {
    store
        .db
        .query_opt(
            &format!("SELECT {} FROM series WHERE name = ?", SeriesRow::COLUMNS),
            params![name],
            SeriesRow::from_row,
        )
        .await
}

/// The series named `name`; a name with no row is refused (404).
pub async fn require_series(store: &SpaceStore, name: &str) -> Result<SeriesRow> {
    match get_series(store, name).await? {
        Some(row) => Ok(row),
        None => Err(input_error_status(format!("Series \"{}\" is not declared", name), 404)),
    }
}

pub(crate) async fn list_series(store: &SpaceStore) -> Result<Vec<SeriesRow>> {
    store
        .db
        .query_all(
            &format!("SELECT {} FROM series ORDER BY name", SeriesRow::COLUMNS),
            params![],
            SeriesRow::from_row,
        )
        .await
}

/// Declare a series, or return the existing one when it matches (`created`
/// false). A redeclaration that changes what the stored layout depends on is a
/// conflict (409).
pub(crate) async fn declare_series(
    store: &SpaceStore,
    declaration: &SeriesDeclaration,
) -> Result<(SeriesRow, bool)> {
    if !name_re().is_match(&declaration.name) {
        return Err(input_error(
            "Series names are 1-128 letters, digits, ':', '.', '_' or '-', starting alphanumeric",
        ));
    }
    if !SERIES_KINDS.contains(&declaration.kind.as_str()) {
        return Err(input_error(format!("kind must be one of {}", SERIES_KINDS.join(", "))));
    }
    let limits = series_limits()?;
    let window_seconds = declaration.window_seconds.unwrap_or(limits.window_seconds);
    assert_positive_int(window_seconds, "windowSeconds")?;
    assert_patch(declaration.retention_days.map(Some), declaration.compact_after_segments)?;

    let now = store.now_ms();
    let inserted = store
        .db
        .query_opt(
            &format!(
                "INSERT INTO series (id, name, kind, document_id, window_seconds, retention_days, compact_after_segments, created_at, updated_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING {}",
                SeriesRow::COLUMNS
            ),
            params![
                uuid::Uuid::new_v4().to_string(),
                declaration.name.as_str(),
                declaration.kind.as_str(),
                declaration.document_id.clone(),
                window_seconds,
                declaration.retention_days,
                declaration.compact_after_segments.unwrap_or(limits.compact_after_segments),
                now,
                now,
                declaration.created_by.as_str()
            ],
            SeriesRow::from_row,
        )
        .await?;
    if let Some(row) = inserted {
        return Ok((row, true));
    }

    let existing = require_series(store, &declaration.name).await?;
    let same = existing.kind == declaration.kind
        && existing.document_id == declaration.document_id
        && (declaration.window_seconds.is_none()
            || Some(existing.window_seconds) == declaration.window_seconds);
    if !same {
        return Err(input_error_status(
            format!(
                "Series \"{}\" exists with a different kind, document or window",
                declaration.name
            ),
            409,
        ));
    }
    Ok((existing, false))
}

pub(crate) async fn patch_series(store: &SpaceStore, name: &str, patch: &SeriesPatch) -> Result<SeriesRow> {
    assert_patch(patch.retention_days, patch.compact_after_segments)?;
    let mut sets: Vec<&str> = Vec::new();
    let mut values = params![];
    if let Some(retention) = patch.retention_days {
        sets.push("retention_days = ?");
        values.extend(params![retention]);
    }
    if let Some(segments) = patch.compact_after_segments {
        sets.push("compact_after_segments = ?");
        values.extend(params![segments]);
    }
    sets.push("updated_at = ?");
    values.extend(params![store.now_ms(), name]);
    let row = store
        .db
        .query_opt(
            &format!(
                "UPDATE series SET {} WHERE name = ? RETURNING {}",
                sets.join(", "),
                SeriesRow::COLUMNS
            ),
            values,
            SeriesRow::from_row,
        )
        .await?;
    match row {
        Some(row) => Ok(row),
        None => Err(input_error_status(format!("Series \"{}\" is not declared", name), 404)),
    }
}

/// Delete every object under each series' prefix. Their rows must already be gone.
pub async fn delete_series_objects(store: &SpaceStore, ids: &[String]) -> Result<()> {
    for id in ids {
        delete_prefix(store.blobs.as_ref(), &store.space_id, &series_prefix(id)).await?;
    }
    Ok(())
}

/// Remove the row, then its objects: nothing deletes objects because a row is missing.
pub(crate) async fn delete_series(store: &SpaceStore, name: &str) -> Result<bool> {
    let id = store
        .db
        .query_opt("DELETE FROM series WHERE name = ? RETURNING id", params![name], |r| r.string(0))
        .await?;
    match id {
        None => Ok(false),
        Some(id) => {
            delete_series_objects(store, &[id]).await?;
            Ok(true)
        }
    }
}

pub async fn series_ids_for_document(store: &SpaceStore, document_id: &str) -> Result<Vec<String>> {
    store
        .db
        .query_all("SELECT id FROM series WHERE document_id = ?", params![document_id], |r| {
            r.string(0)
        })
        .await
}

/// After a document's row is gone: its cascaded series' objects. Failures are logged.
pub async fn delete_document_series_objects(store: &SpaceStore, ids: &[String]) {
    if let Err(error) = delete_series_objects(store, ids).await {
        eprintln!("Failed to delete series objects (space {}): {}", store.space_id, error);
    }
}

/// Account for segments that landed: they mark their windows dirty and move the
/// cosmetic totals. Called only after the objects are durable.
pub async fn record_append(
    store: &SpaceStore,
    series_id: &str,
    windows: &[i64],
    points: i64,
    bytes: i64,
) -> Result<()> {
    let oldest = match windows.iter().min() {
        Some(oldest) => *oldest,
        None => return Ok(()),
    };
    for window in windows {
        store
            .db
            .execute(
                "INSERT INTO series_dirty_window (series_id, \"window\", segments) VALUES (?, ?, 1) ON CONFLICT (series_id, \"window\") DO UPDATE SET segments = segments + 1",
                params![series_id, *window],
            )
            .await?;
    }
    store
        .db
        .execute(
            "UPDATE series SET point_count = point_count + ?, byte_count = byte_count + ?, oldest_window = MIN(COALESCE(oldest_window, ?), ?) WHERE id = ?",
            params![points, bytes, oldest, oldest, series_id],
        )
        .await?;
    store.wake_after_commit();
    Ok(())
}

/// Take the single-writer compaction claim, returning its stamp, or `None` when held.
pub async fn claim_compaction(store: &SpaceStore, series_id: &str) -> Result<Option<i64>> {
    let now = store.now_ms();
    let claimed = store
        .db
        .query_opt(
            "UPDATE series SET compacting_at = ? WHERE id = ? AND (compacting_at IS NULL OR compacting_at <= ?) RETURNING id",
            params![now, series_id, now - SERIES_CLAIM_TTL_MS],
            |r| r.string(0),
        )
        .await?;
    Ok(claimed.map(|_| now))
}

pub async fn release_compaction(store: &SpaceStore, series_id: &str, claimed_at: i64) -> Result<()> {
    store
        .db
        .execute(
            "UPDATE series SET compacting_at = NULL WHERE id = ? AND compacting_at = ?",
            params![series_id, claimed_at],
        )
        .await?;
    Ok(())
}

#[derive(Debug, Clone)]
pub struct DirtyWindow {
    pub series: SeriesRow,
    pub window: i64,
    pub segments: i64,
    pub collect_at: Option<i64>,
}

pub async fn list_dirty_windows(store: &SpaceStore) -> Result<Vec<DirtyWindow>> {
    store
        .db
        .query_all(
            &format!(
                "SELECT {}, w.\"window\", w.segments, w.collect_at FROM series_dirty_window w INNER JOIN series s ON s.id = w.series_id ORDER BY w.series_id, w.\"window\"",
                SeriesRow::columns_for("s")
            ),
            params![],
            |r| {
                Ok(DirtyWindow {
                    series: SeriesRow::from_row_at(r, 0)?,
                    window: r.i64(14)?,
                    segments: r.i64(15)?,
                    collect_at: r.opt_i64(16)?,
                })
            },
        )
        .await
}

pub async fn dirty_segment_count(store: &SpaceStore, series_id: &str, window: i64) -> Result<i64> {
    let segments = store
        .db
        .query_scalar_i64(
            "SELECT segments FROM series_dirty_window WHERE series_id = ? AND \"window\" = ?",
            params![series_id, window],
        )
        .await?;
    Ok(segments.unwrap_or(0))
}

/// Subtract the segments a compaction read before listing, set when collection
/// is due (`None` keeps it, `Some(None)` clears it), and drop the row once
/// neither is pending.
pub async fn settle_dirty_window(
    store: &SpaceStore,
    series_id: &str,
    window: i64,
    absorbed: i64,
    collect_at: Option<Option<i64>>,
) -> Result<()> {
    match collect_at {
        Some(collect) => {
            store
                .db
                .execute(
                    "UPDATE series_dirty_window SET segments = segments - ?, collect_at = ? WHERE series_id = ? AND \"window\" = ?",
                    params![absorbed, collect, series_id, window],
                )
                .await?;
        }
        None => {
            store
                .db
                .execute(
                    "UPDATE series_dirty_window SET segments = segments - ? WHERE series_id = ? AND \"window\" = ?",
                    params![absorbed, series_id, window],
                )
                .await?;
        }
    }
    store
        .db
        .execute(
            "DELETE FROM series_dirty_window WHERE series_id = ? AND \"window\" = ? AND segments <= 0 AND collect_at IS NULL",
            params![series_id, window],
        )
        .await?;
    Ok(())
}

pub async fn forget_dirty_windows(store: &SpaceStore, series_id: &str, before_window: i64) -> Result<()> {
    store
        .db
        .execute(
            "DELETE FROM series_dirty_window WHERE series_id = ? AND \"window\" < ?",
            params![series_id, before_window],
        )
        .await?;
    Ok(())
}

/// Move where pruning starts, never backwards.
pub async fn advance_oldest_window(store: &SpaceStore, series_id: &str, window: i64) -> Result<()> {
    store
        .db
        .execute(
            "UPDATE series SET oldest_window = ? WHERE id = ? AND oldest_window < ?",
            params![window, series_id, window],
        )
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefixes_columns() {
        let columns = SeriesRow::columns_for("s");
        assert!(columns.starts_with("s.id, s.name, "));
        assert_eq!(columns.split(", ").count(), 14);
    }

    #[test]
    fn validates_names_and_numbers() {
        assert!(name_re().is_match("cpu:load.1"));
        assert!(!name_re().is_match("-bad"));
        assert!(!name_re().is_match(""));
        assert!(assert_positive_int(0, "x").is_err());
        assert!(assert_positive_int(5, "x").is_ok());
        assert_eq!(series_prefix("abc"), "series/abc/");
    }
}

