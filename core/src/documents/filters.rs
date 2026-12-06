//! What a filter-only search asks of the `document` table, as SQL conditions over
//! a document aliased `d`: type, parent, `_date` windows, the readable set and
//! property filters. Port of `server/src/db/space/filterConditions.ts`.
//!
//! Conditions are `(sql, params)` pairs with `?` placeholders (drizzle's `SQL`
//! objects in the TS); AND them in a `WHERE`, in order. Date windows are in epoch
//! milliseconds as `f64` so `-inf` / `inf` can stand for "unbounded". The
//! calendar-day arithmetic is UTC (the TS uses the server's local zone).

use std::collections::HashSet;

use crate::documents::sql::{non_archived_column_condition, DOCUMENT_TYPE_SQL, STORED_ARRAY_SQL};
use crate::search::documents::PropertyValueFilter;
use crate::db::{IntoValue, Params};
use crate::documents::properties::canonical_property_key;
use crate::time::{iso_day, parse_iso_ms, DAY_MS};
use crate::params;

/// The span of `updated_at` a `_date` filter value stands for, in epoch milliseconds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DateWindow {
    pub from: f64,
    pub before: f64,
}

/// A condition and the parameters its placeholders take.
pub use crate::db::Condition as SqlCondition;


/// `value` is a `_date` filter value (`today`, `week`, `month`, `older`, or a
/// `start/end` range of dates); `now_ms` is the current instant.
pub fn date_filter_window(value: Option<&str>, now_ms: i64) -> Option<DateWindow> {
    let today_start = (now_ms - now_ms.rem_euclid(DAY_MS)) as f64;
    let week_start = (now_ms - 7 * DAY_MS) as f64;
    let month_start = (now_ms - 30 * DAY_MS) as f64;

    if let Some(value) = value {
        if value.contains('/') {
            let mut parts = value.split('/');
            let start_text = parts.next().unwrap_or("");
            let end_text = parts.next().unwrap_or("");
            let start = if start_text.is_empty() { None } else { parse_iso_ms(start_text) };
            // `end.setDate(end.getDate() + 1)`: the end day is inclusive.
            let end = if end_text.is_empty() {
                None
            } else {
                parse_iso_ms(end_text).map(|time| time + DAY_MS)
            };
            return Some(DateWindow {
                from: start.map(|time| time as f64).unwrap_or(f64::NEG_INFINITY),
                before: end.map(|time| time as f64).unwrap_or(f64::INFINITY),
            });
        }
    }
    match value {
        Some("today") => Some(DateWindow { from: today_start, before: f64::INFINITY }),
        Some("week") => Some(DateWindow { from: week_start, before: today_start }),
        Some("month") => Some(DateWindow { from: month_start, before: week_start }),
        Some("older") => Some(DateWindow { from: f64::NEG_INFINITY, before: month_start }),
        _ => None,
    }
}

/// `time` is in epoch milliseconds.
pub fn in_date_windows(time: f64, windows: &[DateWindow]) -> bool {
    windows.iter().all(|window| time >= window.from && time < window.before)
}

/// Case-insensitive matching in SQL is ASCII-only, so only an ASCII value is matched there.
pub fn is_sql_comparable(filter: &PropertyValueFilter) -> bool {
    match &filter.value {
        None => true,
        Some(value) => value.is_ascii(),
    }
}

/// Stored property keys compare by `canonical_property_key`, which this mirrors
/// (and which `property_key_canonical_value_idx` indexes, with `lower(value)`).
pub(crate) const PROPERTY_KEY_SQL: &str =
    "CASE WHEN substr(trim(p.key), 1, 1) = '_' THEN trim(p.key) ELSE lower(trim(p.key)) END";

/// The covering document index a page reads when property filters pick the
/// documents: each matching id is looked up there, never in the table.
const DOCUMENT_ID_INDEX: &str = "document_id_archived_updated_idx";

/// The documents carrying a property under `key` (any value), as a `SELECT` of
/// `document_id`, looked up by an index on the canonical key.
fn has_property_ids(key: &str) -> SqlCondition {
    (
        format!("SELECT p.document_id FROM property p WHERE {PROPERTY_KEY_SQL} = ?"),
        params![canonical_property_key(key)],
    )
}

/// `matchesFilters`' property rule in SQL, as a `SELECT` of the matching
/// `document_id`s. A stored value is plain text or a JSON array of strings; an
/// array matches when any element does, and a value that merely starts with `[`
/// is plain text.
///
/// Two branches, so both use `property_key_canonical_value_idx`: plain text
/// looks up (key, value) directly, and arrays, which start with `[`, take the
/// key's `[`..`\` range of the index. Only array values are opened with
/// `json_each`, instead of testing every row that carries the key. A value
/// that does not start with `[` cannot equal an array, so its branch needs no
/// array test and reads the index alone.
fn property_value_ids(filter: &PropertyValueFilter) -> SqlCondition {
    let key = canonical_property_key(&filter.key);
    match &filter.value {
        None => (
            format!(
                "SELECT p.document_id FROM property p WHERE {PROPERTY_KEY_SQL} = ? AND p.value != '' AND p.value != '[]'"
            ),
            params![key],
        ),
        Some(value) => {
            let expected = value.to_lowercase();
            let not_array =
                if expected.starts_with('[') { format!(" AND NOT {STORED_ARRAY_SQL}") } else { String::new() };
            (
                format!(
                    "SELECT document_id FROM (\n    SELECT p.document_id FROM property p\n    WHERE {PROPERTY_KEY_SQL} = ? AND lower(p.value) = ?{not_array}\n    UNION ALL\n    SELECT p.document_id FROM property p\n    WHERE {PROPERTY_KEY_SQL} = ? AND lower(p.value) >= '[' AND lower(p.value) < '\\'\n      AND {STORED_ARRAY_SQL}\n      AND EXISTS (SELECT 1 FROM json_each(p.value) WHERE lower(CAST(value AS TEXT)) = ?)\n  )"
                ),
                params![&key, &expected, &key, &expected],
            )
        }
    }
}

/// Every property filter and required key as one `d.id IN (… INTERSECT …)`:
/// the id sets meet in the index before any document is read. `None` without
/// such filters.
fn property_ids_condition(filters: &DocumentFilters) -> Option<SqlCondition> {
    let sets: Vec<SqlCondition> = filters
        .property_filters
        .iter()
        .map(property_value_ids)
        .chain(filters.required_keys.iter().map(|key| has_property_ids(key)))
        .collect();
    if sets.is_empty() {
        return None;
    }
    let mut sql: Vec<String> = Vec::new();
    let mut values: Params = Vec::new();
    for (set, params) in sets {
        sql.push(set);
        values.extend(params);
    }
    Some((format!("d.id IN (\n  {}\n)", sql.join("\n  INTERSECT\n  ")), values))
}

/// The `FROM` of a filtered page over [`document_filter_conditions`]. When
/// property filters pick the documents and no parent narrows them first, each
/// match is looked up in a covering index; the planner, without statistics,
/// would read the table row of every match instead.
pub fn document_from_sql(filters: &DocumentFilters) -> String {
    let by_property = !filters.property_filters.is_empty() || !filters.required_keys.is_empty();
    if by_property && filters.parent_id.is_none() {
        format!("document d INDEXED BY {DOCUMENT_ID_INDEX}")
    } else {
        "document d".to_owned()
    }
}

/// A range filter on a property: bounds in epoch milliseconds, `-inf` / `inf` for open ends.
#[derive(Debug, Clone, PartialEq)]
pub struct PropertyRange {
    pub key: String,
    pub from: f64,
    pub before: f64,
}

#[derive(Debug, Clone, Default)]
pub struct DocumentFilters {
    /// The caller's readable documents, or `None` for an unrestricted view.
    pub readable: Option<HashSet<String>>,
    pub parent_id: Option<String>,
    pub type_filters: Vec<PropertyValueFilter>,
    /// Property filters SQL can decide (see [`is_sql_comparable`]).
    pub property_filters: Vec<PropertyValueFilter>,
    /// Range filters, whose exact bounds stay in memory but whose day span SQL
    /// can narrow to. Dates are stored as text that starts with a calendar day,
    /// so a day or two of padding around the bounds is a safe superset.
    pub property_ranges: Vec<PropertyRange>,
    /// Keys a filter needs present, for filters settled in memory afterwards.
    pub required_keys: Vec<String>,
    pub date_windows: Vec<DateWindow>,
}

/// The stored day an epoch-ms instant falls on, moved by `days`.
fn stored_day_of(time: f64, days: i64) -> String {
    iso_day(time as i64 + days * DAY_MS)
}

/// A range filter's day span, as a superset of what the in-memory rule accepts.
/// An array value is left for the in-memory rule: its days are inside JSON, not
/// at the front of the stored text.
fn property_range_condition(key: &str, from: f64, before: f64) -> Option<SqlCondition> {
    let mut bounds: Vec<&str> = Vec::new();
    let mut values: Params = params![canonical_property_key(key)];
    if from != f64::NEG_INFINITY {
        bounds.push("substr(trim(p.value), 1, 10) >= ?");
        values.push(stored_day_of(from, -1).into_value());
    }
    if before != f64::INFINITY {
        bounds.push("substr(trim(p.value), 1, 10) <= ?");
        values.push(stored_day_of(before, 1).into_value());
    }
    if bounds.is_empty() {
        return None;
    }
    // The document index, not the canonical-key one: this is a correlated lookup
    // for one candidate's properties, and a planner without statistics would
    // otherwise scan every property carrying the key per candidate.
    Some((
        format!(
            "EXISTS (\n    SELECT 1 FROM property p INDEXED BY property_document_id_key_unique\n    WHERE p.document_id = d.id AND {PROPERTY_KEY_SQL} = ?\n      AND ({STORED_ARRAY_SQL} OR ({}))\n  )",
            bounds.join(" AND ")
        ),
        values,
    ))
}

/// Every condition a live document must meet; AND them in a `WHERE`.
pub fn document_filter_conditions(filters: &DocumentFilters) -> Vec<SqlCondition> {
    let mut conditions: Vec<SqlCondition> =
        vec![(non_archived_column_condition("d.archived"), params![])];
    for filter in &filters.type_filters {
        if let Some(value) = &filter.value {
            conditions.push((
                format!("{DOCUMENT_TYPE_SQL} = ?"),
                params![value.to_lowercase()],
            ));
        }
    }
    if let Some(parent_id) = &filters.parent_id {
        conditions.push(("d.parent_id = ?".to_owned(), params![parent_id]));
    }
    for window in &filters.date_windows {
        if window.from != f64::NEG_INFINITY {
            conditions.push((
                "CAST(d.updated_at AS REAL) >= ?".to_owned(),
                params![window.from / 1000.0],
            ));
        }
        if window.before != f64::INFINITY {
            conditions.push((
                "CAST(d.updated_at AS REAL) < ?".to_owned(),
                params![window.before / 1000.0],
            ));
        }
    }
    if let Some(readable) = &filters.readable {
        let ids: Vec<&String> = readable.iter().collect();
        let json = serde_json::to_string(&ids).unwrap_or_else(|_| "[]".to_owned());
        conditions.push((
            "d.id IN (SELECT value FROM json_each(?))".to_owned(),
            params![json],
        ));
    }
    conditions.extend(property_ids_condition(filters));
    for range in &filters.property_ranges {
        if let Some(condition) = property_range_condition(&range.key, range.from, range.before) {
            conditions.push(condition);
        }
    }
    conditions
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOON: i64 = 1_700_000_000_000;

    #[test]
    fn named_windows_tile_the_past() {
        let today = date_filter_window(Some("today"), NOON).unwrap();
        let week = date_filter_window(Some("week"), NOON).unwrap();
        let month = date_filter_window(Some("month"), NOON).unwrap();
        let older = date_filter_window(Some("older"), NOON).unwrap();
        assert_eq!(week.before, today.from);
        assert_eq!(month.before, week.from);
        assert_eq!(older.before, month.from);
        assert_eq!(date_filter_window(Some("bogus"), NOON), None);
        assert_eq!(date_filter_window(None, NOON), None);
    }

    #[test]
    fn ranges_are_inclusive_of_the_end_day() {
        let window = date_filter_window(Some("1970-01-02/1970-01-03"), NOON).unwrap();
        assert_eq!(window.from, 86_400_000.0);
        assert_eq!(window.before, 3.0 * 86_400_000.0);
        let open = date_filter_window(Some("/1970-01-01"), NOON).unwrap();
        assert_eq!(open.from, f64::NEG_INFINITY);
        assert_eq!(open.before, 86_400_000.0);
        assert!(in_date_windows(100.0, &[open]));
    }

    #[test]
    fn conditions_carry_their_parameters() {
        let filters = DocumentFilters {
            parent_id: Some("p".into()),
            required_keys: vec!["Status".into()],
            date_windows: vec![DateWindow { from: 1000.0, before: f64::INFINITY }],
            ..Default::default()
        };
        let conditions = document_filter_conditions(&filters);
        assert_eq!(conditions.len(), 4);
        for (sql, params) in &conditions {
            assert_eq!(sql.matches('?').count(), params.len(), "{sql}");
        }
    }
}
