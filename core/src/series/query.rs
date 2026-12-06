//! Stored queries: prune objects by their headers, refuse before reading bodies
//! when too much survives, then bucket. Every aggregate is mergeable, so rollup
//! objects can answer the same queries later. Port of `server/src/series/query.ts`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Instant;

use serde::Serialize;
use serde_json::Value;

use crate::db::SpaceStore;
use crate::series::catalog::require_series;
use crate::series::filter::parse_series_filter;
use crate::series::format::{
    compare_points, stored_point_value, ObjectHeader, SeriesValue, StoredPoint,
};
use crate::series::limits::{
    input_error, input_error_status, series_limits, with_deadline, SERIES_READ_DEADLINE_MS,
};
use crate::series::predicates::{
    matches_all, parse_predicates, prune_reason, SeriesPredicate,
};
use crate::series::store::{
    list_window, map_limited, read_header, read_object, resolve_window, windows_between,
};
use crate::Result;
use crate::wire;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AggregateFn {
    Count,
    Sum,
    Avg,
    Min,
    Max,
    First,
    Last,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeriesAggregate {
    pub function: AggregateFn,
    /// Unused (empty) for `count`.
    pub column: String,
}

#[derive(Debug, Clone)]
pub struct SeriesQuery {
    pub from: i64,
    pub to: i64,
    pub where_: Vec<SeriesPredicate>,
    /// Bucket width in ms; `None`, the whole range is one bucket.
    pub every: Option<i64>,
    pub group_by: Option<String>,
    pub select: Vec<SeriesAggregate>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesQueryRow {
    pub bucket: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<SeriesValue>,
    pub values: Vec<SeriesValue>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesQueryScan {
    pub objects: usize,
    pub pruned_objects: usize,
    pub points: i64,
    pub source: &'static str,
    pub pruned_by: BTreeMap<String, usize>,
    pub scanned_for: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesQueryResult {
    pub rows: Vec<SeriesQueryRow>,
    pub scanned: SeriesQueryScan,
}

const MAX_SELECT: usize = 32;

fn aggregate_fn(name: &str) -> Option<AggregateFn> {
    match name {
        "count" => Some(AggregateFn::Count),
        "sum" => Some(AggregateFn::Sum),
        "avg" => Some(AggregateFn::Avg),
        "min" => Some(AggregateFn::Min),
        "max" => Some(AggregateFn::Max),
        "first" => Some(AggregateFn::First),
        "last" => Some(AggregateFn::Last),
        _ => None,
    }
}

/// Validate a request body into a query.
pub fn parse_series_query(input: &Value) -> Result<SeriesQuery> {
    let (from, to) = match (wire::value_safe_integer(input.get("from")), wire::value_safe_integer(input.get("to"))) {
        (Some(from), Some(to)) if from < to => (from, to),
        _ => return Err(input_error("from and to must be integers (ms) with from < to")),
    };
    let every = match input.get("every") {
        None | Some(Value::Null) => None,
        other => match wire::value_safe_integer(other) {
            Some(every) if every > 0 => Some(every),
            _ => return Err(input_error("every must be a positive integer (ms)")),
        },
    };
    let group_by = match input.get("groupBy") {
        None | Some(Value::Null) => None,
        Some(group) => match group.get("column") {
            Some(Value::String(column)) if !column.is_empty() => Some(column.clone()),
            _ => return Err(input_error("groupBy needs a column")),
        },
    };
    let select_items = match input.get("select") {
        Some(Value::Array(items)) if !items.is_empty() && items.len() <= MAX_SELECT => items,
        _ => return Err(input_error(format!("select must name 1-{} aggregates", MAX_SELECT))),
    };
    let mut select: Vec<SeriesAggregate> = Vec::with_capacity(select_items.len());
    for entry in select_items {
        let name = entry.get("fn").and_then(|v| v.as_str());
        let function = match name.and_then(aggregate_fn) {
            Some(function) => function,
            None => {
                let shown = match entry.get("fn") {
                    Some(Value::String(s)) => s.clone(),
                    Some(Value::Null) | None => "undefined".to_string(),
                    Some(other) => other.to_string(),
                };
                return Err(input_error(format!("Unknown aggregate \"{}\"", shown)));
            }
        };
        if function == AggregateFn::Count {
            select.push(SeriesAggregate { function, column: String::new() });
            continue;
        }
        match entry.get("column") {
            Some(Value::String(column)) if !column.is_empty() => {
                select.push(SeriesAggregate { function, column: column.clone() })
            }
            _ => {
                return Err(input_error(format!("{} needs a column", name.unwrap_or(""))));
            }
        }
    }

    let mut where_ = parse_predicates(input.get("where"))?;
    match input.get("filter") {
        None | Some(Value::Null) => {}
        Some(Value::String(filter)) => where_.extend(parse_series_filter(filter)?),
        Some(_) => return Err(input_error("filter must be a string")),
    }

    Ok(SeriesQuery { from, to, where_, every, group_by, select })
}

/// Mergeable state of one aggregate in one bucket and group.
enum AggregateState {
    Count(i64),
    SumAvg { sum: f64, count: i64 },
    MinMax(Option<f64>),
    FirstLast { value: Value, at: Option<StoredPoint> },
}

fn initial_state(aggregate: &SeriesAggregate) -> AggregateState {
    match aggregate.function {
        AggregateFn::Count => AggregateState::Count(0),
        AggregateFn::Sum | AggregateFn::Avg => AggregateState::SumAvg { sum: 0.0, count: 0 },
        AggregateFn::Min | AggregateFn::Max => AggregateState::MinMax(None),
        AggregateFn::First | AggregateFn::Last => {
            AggregateState::FirstLast { value: Value::Null, at: None }
        }
    }
}

fn accumulate(state: &mut AggregateState, aggregate: &SeriesAggregate, point: &StoredPoint) {
    if let AggregateState::Count(count) = &mut *state {
        *count += 1;
        return;
    }
    let value = match stored_point_value(point, &aggregate.column) {
        None | Some(Value::Null) => return,
        Some(value) => value,
    };
    match state {
        AggregateState::FirstLast { value: current, at } => {
            let replace = match &*at {
                None => true,
                Some(previous) => {
                    let order = compare_points(point, previous);
                    if aggregate.function == AggregateFn::First {
                        order == std::cmp::Ordering::Less
                    } else {
                        order == std::cmp::Ordering::Greater
                    }
                }
            };
            if replace {
                *current = value;
                *at = Some(point.clone());
            }
        }
        AggregateState::SumAvg { sum, count } => {
            if let Some(number) = value.as_f64() {
                *sum += number;
                *count += 1;
            }
        }
        AggregateState::MinMax(current) => {
            if let Some(number) = value.as_f64() {
                *current = Some(match *current {
                    None => number,
                    Some(existing) => {
                        if aggregate.function == AggregateFn::Min {
                            existing.min(number)
                        } else {
                            existing.max(number)
                        }
                    }
                });
            }
        }
        AggregateState::Count(_) => {}
    }
}

fn finish(state: &AggregateState, aggregate: &SeriesAggregate) -> SeriesValue {
    match state {
        AggregateState::Count(count) => Value::from(*count),
        AggregateState::SumAvg { sum, count } => {
            if aggregate.function == AggregateFn::Avg {
                if *count == 0 {
                    Value::Null
                } else {
                    wire::number_value(*sum / *count as f64)
                }
            } else {
                wire::number_value(*sum)
            }
        }
        AggregateState::MinMax(value) => match value {
            Some(number) => wire::number_value(*number),
            None => Value::Null,
        },
        AggregateState::FirstLast { value, .. } => value.clone(),
    }
}

fn compare_groups(a: &Option<Value>, b: &Option<Value>) -> std::cmp::Ordering {
    let left = serde_json::to_string(&a.clone().unwrap_or(Value::Null)).unwrap_or_default();
    let right = serde_json::to_string(&b.clone().unwrap_or(Value::Null)).unwrap_or_default();
    wire::cmp_utf16(&left, &right)
}

struct Group {
    bucket: i64,
    group: Option<Value>,
    states: Vec<AggregateState>,
}

/// Answer `query` from the series' objects. `prune: false` reads every object
/// the range lists, which must produce the same rows.
pub(crate) async fn query_series(
    store: &SpaceStore,
    name: &str,
    query: &SeriesQuery,
    prune: bool,
) -> Result<SeriesQueryResult> {
    let started = Instant::now();
    let limits = series_limits()?;
    let every = query.every.unwrap_or(query.to - query.from);
    let buckets = (query.to - query.from + every - 1) / every;
    if buckets > limits.max_buckets {
        return Err(input_error_status(
            format!(
                "The query spans {} buckets; at most {} are allowed",
                buckets, limits.max_buckets
            ),
            422,
        ));
    }
    let row = require_series(store, name).await?;

    let run = async {
        let windows = windows_between(&row, query.from, query.to, store.now_ms())?;
        let per_window = map_limited(&windows, |window| {
            let window = *window;
            let row_id = row.id.clone();
            async move {
                let listed = list_window(store, &row_id, window, false).await?;
                Ok(resolve_window(store, listed).await?.keys)
            }
        })
        .await?;
        let keys: Vec<String> = per_window.into_iter().flatten().collect();
        let headers: Vec<(String, std::sync::Arc<ObjectHeader>)> =
            map_limited(&keys, |key| {
                let key = key.clone();
                async move {
                    let header = read_header(store, &key).await?;
                    Ok((key, header))
                }
            })
            .await?;

        let mut pruned_by: BTreeMap<String, usize> = BTreeMap::new();
        let mut surviving: Vec<&(String, std::sync::Arc<ObjectHeader>)> = Vec::new();
        for entry in &headers {
            if !prune {
                surviving.push(entry);
                continue;
            }
            match prune_reason(&entry.1, query.from, query.to, &query.where_) {
                Some(reason) => {
                    *pruned_by.entry(reason.as_str().to_string()).or_insert(0) += 1;
                }
                None => surviving.push(entry),
            }
        }
        let points: i64 = surviving.iter().map(|(_, header)| header.count as i64).sum();
        if points > limits.max_scan_points {
            return Err(input_error_status(
                format!(
                    "The query would scan {} points; at most {} are allowed",
                    points, limits.max_scan_points
                ),
                422,
            ));
        }

        let mut groups: HashMap<String, Group> = HashMap::new();
        let mut group_values: HashSet<String> = HashSet::new();
        for (key, _) in &surviving {
            let object = read_object(store, key).await?;
            for point in &object.points {
                if point.ts < query.from || point.ts >= query.to {
                    continue;
                }
                if !matches_all(&point.public(), &query.where_) {
                    continue;
                }
                let bucket = query.from + (point.ts - query.from) / every * every;
                let group: Option<Value> = query
                    .group_by
                    .as_ref()
                    .map(|column| stored_point_value(point, column).unwrap_or(Value::Null));
                let group_key = serde_json::to_string(&group.clone().unwrap_or(Value::Null))?;
                group_values.insert(group_key.clone());
                if group_values.len() > limits.max_groups {
                    return Err(input_error_status(
                        format!("The query has more than {} groups", limits.max_groups),
                        422,
                    ));
                }
                let id = format!("{}|{}", bucket, group_key);
                let entry = groups.entry(id).or_insert_with(|| Group {
                    bucket,
                    group: group.clone(),
                    states: query.select.iter().map(initial_state).collect(),
                });
                for (state, aggregate) in entry.states.iter_mut().zip(query.select.iter()) {
                    accumulate(state, aggregate, point);
                }
            }
        }

        let mut ordered: Vec<Group> = groups.into_values().collect();
        ordered.sort_by(|a, b| a.bucket.cmp(&b.bucket).then_with(|| compare_groups(&a.group, &b.group)));
        let rows: Vec<SeriesQueryRow> = ordered
            .into_iter()
            .map(|group| SeriesQueryRow {
                bucket: group.bucket,
                values: group
                    .states
                    .iter()
                    .zip(query.select.iter())
                    .map(|(state, aggregate)| finish(state, aggregate))
                    .collect(),
                group: group.group,
            })
            .collect();
        Ok(SeriesQueryResult {
            rows,
            scanned: SeriesQueryScan {
                objects: headers.len(),
                pruned_objects: headers.len() - surviving.len(),
                points,
                source: "raw",
                pruned_by,
                scanned_for: started.elapsed().as_millis() as i64,
            },
        })
    };
    with_deadline(run, SERIES_READ_DEADLINE_MS, "Series query").await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Map};

    fn point(ts: i64, src: &str, idx: i64, v: Value) -> StoredPoint {
        let mut fields = Map::new();
        fields.insert("v".into(), v);
        StoredPoint { ts, point_type: "t".into(), fields, src: src.into(), idx }
    }

    fn aggregate(function: AggregateFn) -> SeriesAggregate {
        SeriesAggregate { function, column: "v".into() }
    }

    fn run(function: AggregateFn, points: &[StoredPoint]) -> Value {
        let agg = aggregate(function);
        let mut state = initial_state(&agg);
        for p in points {
            accumulate(&mut state, &agg, p);
        }
        finish(&state, &agg)
    }

    #[test]
    fn aggregates() {
        let points = vec![
            point(2, "b", 0, json!(4)),
            point(1, "a", 0, json!(2)),
            point(3, "a", 1, json!("x")),
        ];
        assert_eq!(run(AggregateFn::Sum, &points), json!(6));
        assert_eq!(run(AggregateFn::Avg, &points), json!(3));
        assert_eq!(run(AggregateFn::Min, &points), json!(2));
        assert_eq!(run(AggregateFn::Max, &points), json!(4));
        assert_eq!(run(AggregateFn::First, &points), json!(2));
        assert_eq!(run(AggregateFn::Last, &points), json!("x"));
        assert_eq!(run(AggregateFn::Count, &points), json!(3));
        assert_eq!(run(AggregateFn::Avg, &[]), Value::Null);
        assert_eq!(run(AggregateFn::Max, &[]), Value::Null);
        assert_eq!(run(AggregateFn::Sum, &[]), json!(0));
    }

    #[test]
    fn parses_queries() {
        let query = parse_series_query(&json!({
            "from": 0, "to": 1000, "every": 100,
            "groupBy": {"column": "host"},
            "select": [{"fn": "count"}, {"fn": "avg", "column": "v"}],
            "where": [{"column": "v", "op": "gt", "value": 1}],
            "filter": "host:a"
        }))
        .unwrap();
        assert_eq!(query.every, Some(100));
        assert_eq!(query.group_by.as_deref(), Some("host"));
        assert_eq!(query.select.len(), 2);
        assert_eq!(query.where_.len(), 2);

        assert!(parse_series_query(&json!({"from": 5, "to": 5, "select": [{"fn": "count"}]})).is_err());
        assert!(parse_series_query(&json!({"from": 0, "to": 5, "select": []})).is_err());
        assert!(parse_series_query(&json!({"from": 0, "to": 5, "select": [{"fn": "sum"}]})).is_err());
        assert!(parse_series_query(&json!({"from": 0, "to": 5, "select": [{"fn": "nope"}]})).is_err());
        assert!(parse_series_query(&json!({"from": 0, "to": 5, "every": 0, "select": [{"fn": "count"}]})).is_err());
    }

    #[test]
    fn numbers_print_like_js() {
        assert_eq!(wire::number_value(3.0), json!(3));
        assert_eq!(wire::number_value(2.5), json!(2.5));
        assert_eq!(wire::number_value(f64::NAN), Value::Null);
    }
}
