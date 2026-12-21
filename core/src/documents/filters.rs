use std::collections::HashSet;

use crate::documents::sql::{non_archived_column_condition, DOCUMENT_TYPE_SQL, STORED_ARRAY_SQL};
use crate::db::{IntoValue, Params};
use crate::documents::properties::canonical_property_key;
use crate::time::{iso_day, parse_iso_ms, DAY_MS};
use crate::params;

#[derive(Debug, Clone, PartialEq)]
pub struct PropertyValueFilter {
    pub key: String,
    pub value: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DateWindow {
    pub from: f64,
    pub before: f64,
}

pub use crate::db::Condition as SqlCondition;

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

pub fn in_date_windows(time: f64, windows: &[DateWindow]) -> bool {
    windows.iter().all(|window| time >= window.from && time < window.before)
}

pub fn is_sql_comparable(filter: &PropertyValueFilter) -> bool {
    match &filter.value {
        None => true,
        Some(value) => value.is_ascii(),
    }
}

pub(crate) const PROPERTY_KEY_SQL: &str =
    "CASE WHEN substr(trim(p.key), 1, 1) = '_' THEN trim(p.key) ELSE lower(trim(p.key)) END";

const DOCUMENT_ID_INDEX: &str = "document_id_archived_updated_idx";

fn has_property_ids(key: &str) -> SqlCondition {
    (
        format!("SELECT p.document_id FROM property p WHERE {PROPERTY_KEY_SQL} = ?"),
        params![canonical_property_key(key)],
    )
}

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

pub fn document_from_sql(filters: &DocumentFilters) -> String {
    let by_property = !filters.property_filters.is_empty() || !filters.required_keys.is_empty();
    if by_property && filters.parent_id.is_none() {
        format!("document d INDEXED BY {DOCUMENT_ID_INDEX}")
    } else {
        "document d".to_owned()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct PropertyRange {
    pub key: String,
    pub from: f64,
    pub before: f64,
}

#[derive(Debug, Clone, Default)]
pub struct DocumentFilters {
    pub readable: Option<HashSet<String>>,
    pub parent_id: Option<String>,
    pub type_filters: Vec<PropertyValueFilter>,
    pub property_filters: Vec<PropertyValueFilter>,
    pub property_ranges: Vec<PropertyRange>,
    pub required_keys: Vec<String>,
    pub date_windows: Vec<DateWindow>,
}

fn stored_day_of(time: f64, days: i64) -> String {
    iso_day(time as i64 + days * DAY_MS)
}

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
    Some((
        format!(
            "EXISTS (\n    SELECT 1 FROM property p INDEXED BY property_document_id_key_unique\n    WHERE p.document_id = d.id AND {PROPERTY_KEY_SQL} = ?\n      AND ({STORED_ARRAY_SQL} OR ({}))\n  )",
            bounds.join(" AND ")
        ),
        values,
    ))
}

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
