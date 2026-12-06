//! Point filters, shared by stored reads, queries and the live event bus so a
//! subscription and a query with the same `where` select the same points.
//! Port of `server/src/series/predicates.ts`.

use std::cmp::Ordering;

use serde_json::Value;

use crate::series::format::{
    bloom_may_contain, point_value, ColumnStats, ObjectHeader, SeriesPoint,
};
use crate::series::limits::input_error;
use crate::Result;
use crate::wire;

#[derive(Debug, Clone, PartialEq)]
pub enum Scalar {
    Num(f64),
    Str(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompareOp {
    Eq,
    Ne,
    Lt,
    Lte,
    Gt,
    Gte,
}

#[derive(Debug, Clone, PartialEq)]
pub enum SeriesPredicate {
    Compare { column: String, op: CompareOp, value: Scalar },
    In { column: String, value: Vec<Scalar> },
    Contains { column: String, value: String },
    Exists { column: String },
}

impl SeriesPredicate {
    pub fn column(&self) -> &str {
        match self {
            SeriesPredicate::Compare { column, .. }
            | SeriesPredicate::In { column, .. }
            | SeriesPredicate::Contains { column, .. }
            | SeriesPredicate::Exists { column } => column,
        }
    }
}

/// Why an object could be skipped without reading its body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PruneReason {
    Range,
    Missing,
    Stats,
    Values,
    Bloom,
}

impl PruneReason {
    pub fn as_str(self) -> &'static str {
        match self {
            PruneReason::Range => "range",
            PruneReason::Missing => "missing",
            PruneReason::Stats => "stats",
            PruneReason::Values => "values",
            PruneReason::Bloom => "bloom",
        }
    }
}

const MAX_PREDICATES: usize = 32;

fn scalar_of(value: &Value) -> Option<Scalar> {
    match value {
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite()).map(Scalar::Num),
        Value::String(s) => Some(Scalar::Str(s.clone())),
        _ => None,
    }
}

fn compare_op(name: &str) -> Option<CompareOp> {
    match name {
        "eq" => Some(CompareOp::Eq),
        "ne" => Some(CompareOp::Ne),
        "lt" => Some(CompareOp::Lt),
        "lte" => Some(CompareOp::Lte),
        "gt" => Some(CompareOp::Gt),
        "gte" => Some(CompareOp::Gte),
        _ => None,
    }
}

/// Validate the `where` array of a request body; `None` is an absent field.
pub fn parse_predicates(input: Option<&Value>) -> Result<Vec<SeriesPredicate>> {
    let input = match input {
        None => return Ok(Vec::new()),
        Some(input) => input,
    };
    let items = match input {
        Value::Array(items) if items.len() <= MAX_PREDICATES => items,
        _ => {
            return Err(input_error(format!(
                "where must be an array of at most {}",
                MAX_PREDICATES
            )))
        }
    };
    let mut out = Vec::with_capacity(items.len());
    for raw in items {
        let column = match raw.get("column") {
            Some(Value::String(c)) if !c.is_empty() => c.clone(),
            _ => return Err(input_error("Each predicate needs a column")),
        };
        let op = raw.get("op").and_then(|v| v.as_str()).unwrap_or("");
        let value = raw.get("value");
        if let (Some(cmp), Some(scalar)) = (compare_op(op), value.and_then(scalar_of)) {
            out.push(SeriesPredicate::Compare { column, op: cmp, value: scalar });
            continue;
        }
        if op == "in" {
            if let Some(Value::Array(values)) = value {
                let scalars: Vec<Scalar> = values.iter().filter_map(scalar_of).collect();
                if scalars.len() == values.len() {
                    out.push(SeriesPredicate::In { column, value: scalars });
                    continue;
                }
            }
        }
        if op == "contains" {
            if let Some(Value::String(text)) = value {
                out.push(SeriesPredicate::Contains { column, value: text.clone() });
                continue;
            }
        }
        if op == "exists" {
            out.push(SeriesPredicate::Exists { column });
            continue;
        }
        return Err(input_error(format!("Invalid predicate on \"{}\"", column)));
    }
    Ok(out)
}

fn ord_matches(op: CompareOp, ordering: Ordering) -> bool {
    match op {
        CompareOp::Eq => ordering == Ordering::Equal,
        CompareOp::Ne => ordering != Ordering::Equal,
        CompareOp::Lt => ordering == Ordering::Less,
        CompareOp::Lte => ordering != Ordering::Greater,
        CompareOp::Gt => ordering == Ordering::Greater,
        CompareOp::Gte => ordering != Ordering::Less,
    }
}

fn compare_num(actual: f64, op: CompareOp, expected: f64) -> bool {
    match op {
        CompareOp::Eq => actual == expected,
        CompareOp::Ne => actual != expected,
        CompareOp::Lt => actual < expected,
        CompareOp::Lte => actual <= expected,
        CompareOp::Gt => actual > expected,
        CompareOp::Gte => actual >= expected,
    }
}

fn compare_str(actual: &str, op: CompareOp, expected: &str) -> bool {
    ord_matches(op, wire::cmp_utf16(actual, expected))
}

fn compare(actual: Option<&Value>, op: CompareOp, expected: &Scalar) -> bool {
    let actual = match actual {
        None | Some(Value::Null) => return false,
        Some(a) => a,
    };
    match (actual, expected) {
        (Value::Number(n), Scalar::Num(e)) => match n.as_f64() {
            Some(a) => compare_num(a, op, *e),
            None => op == CompareOp::Ne,
        },
        (Value::String(a), Scalar::Str(e)) => compare_str(a, op, e),
        // Different types are never equal, and only `ne` holds.
        _ => op == CompareOp::Ne,
    }
}

pub fn matches_predicate(point: &SeriesPoint, predicate: &SeriesPredicate) -> bool {
    let actual = point_value(point, predicate.column());
    match predicate {
        SeriesPredicate::Exists { .. } => actual.is_some(),
        SeriesPredicate::Contains { value, .. } => match &actual {
            Some(Value::String(s)) => s.contains(value.as_str()),
            _ => false,
        },
        SeriesPredicate::In { value, .. } => {
            value.iter().any(|v| compare(actual.as_ref(), CompareOp::Eq, v))
        }
        SeriesPredicate::Compare { op, value, .. } => compare(actual.as_ref(), *op, value),
    }
}

pub fn matches_all(point: &SeriesPoint, predicates: &[SeriesPredicate]) -> bool {
    predicates.iter().all(|p| matches_predicate(point, p))
}

/// Operator of a predicate as the stats check sees it: `In` reads as `Eq`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum StatsOp {
    Cmp(CompareOp),
    Contains,
}

/// Whether some non-null value summarised by `stats` could satisfy `predicate`.
fn stats_may_match(stats: &ColumnStats, predicate: &SeriesPredicate) -> Option<PruneReason> {
    let (candidates, op): (Vec<Scalar>, StatsOp) = match predicate {
        SeriesPredicate::Exists { .. } => return None,
        SeriesPredicate::In { value, .. } => (value.clone(), StatsOp::Cmp(CompareOp::Eq)),
        SeriesPredicate::Contains { value, .. } => {
            (vec![Scalar::Str(value.clone())], StatsOp::Contains)
        }
        SeriesPredicate::Compare { op, value, .. } => {
            (vec![value.clone()], StatsOp::Cmp(*op))
        }
    };

    match stats {
        ColumnStats::Number { min, max, .. } => {
            let cmp = match op {
                StatsOp::Contains => return Some(PruneReason::Stats),
                StatsOp::Cmp(CompareOp::Ne) => return None,
                StatsOp::Cmp(cmp) => cmp,
            };
            let fits = candidates.iter().any(|candidate| match candidate {
                Scalar::Num(value) => match cmp {
                    CompareOp::Eq => *min <= *value && *value <= *max,
                    CompareOp::Lt => *min < *value,
                    CompareOp::Lte => *min <= *value,
                    CompareOp::Gt => *max > *value,
                    _ => *max >= *value,
                },
                Scalar::Str(_) => false,
            });
            if fits {
                None
            } else {
                Some(PruneReason::Stats)
            }
        }
        ColumnStats::String { values, bloom, .. } => {
            if op == StatsOp::Cmp(CompareOp::Ne) {
                return None;
            }
            let strings: Vec<&String> = candidates
                .iter()
                .filter_map(|c| match c {
                    Scalar::Str(s) => Some(s),
                    Scalar::Num(_) => None,
                })
                .collect();
            if let Some(values) = values {
                let fits = strings.iter().any(|expected| {
                    values.iter().any(|actual| match op {
                        StatsOp::Contains => actual.contains(expected.as_str()),
                        StatsOp::Cmp(cmp) => compare_str(actual, cmp, expected),
                    })
                });
                return if fits { None } else { Some(PruneReason::Values) };
            }
            if op == StatsOp::Cmp(CompareOp::Eq) {
                if let Some(bloom) = bloom {
                    return if strings.iter().any(|v| bloom_may_contain(bloom, v)) {
                        None
                    } else {
                        Some(PruneReason::Bloom)
                    };
                }
            }
            if strings.is_empty() && op != StatsOp::Contains {
                Some(PruneReason::Stats)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Why no point in the object can match, or `None` when some might.
pub fn prune_reason(
    header: &ObjectHeader,
    from: i64,
    to: i64,
    predicates: &[SeriesPredicate],
) -> Option<PruneReason> {
    if header.to < from || header.from >= to {
        return Some(PruneReason::Range);
    }
    for predicate in predicates {
        let stats: Option<ColumnStats> = if predicate.column() == "ts" {
            Some(ColumnStats::Number {
                nulls: 0,
                min: header.from as f64,
                max: header.to as f64,
            })
        } else {
            header.column(predicate.column())
        };
        let stats = match stats {
            Some(stats) if stats.nulls() != header.count as i64 => stats,
            _ => return Some(PruneReason::Missing),
        };
        if let Some(reason) = stats_may_match(&stats, predicate) {
            return Some(reason);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Map};

    fn point(ts: i64, fields: Value) -> SeriesPoint {
        let fields: Map<String, Value> = fields.as_object().cloned().unwrap_or_default();
        SeriesPoint { ts, point_type: "t".into(), fields }
    }

    fn cmp(column: &str, op: CompareOp, value: Scalar) -> SeriesPredicate {
        SeriesPredicate::Compare { column: column.into(), op, value }
    }

    #[test]
    fn matches_points() {
        let p = point(10, json!({"v": 5, "s": "hello", "b": true}));
        assert!(matches_predicate(&p, &cmp("v", CompareOp::Gt, Scalar::Num(4.0))));
        assert!(!matches_predicate(&p, &cmp("v", CompareOp::Lt, Scalar::Num(4.0))));
        // Different types: only `ne` holds; missing never matches.
        assert!(matches_predicate(&p, &cmp("v", CompareOp::Ne, Scalar::Str("x".into()))));
        assert!(!matches_predicate(&p, &cmp("v", CompareOp::Eq, Scalar::Str("5".into()))));
        assert!(!matches_predicate(&p, &cmp("zz", CompareOp::Ne, Scalar::Num(1.0))));
        assert!(matches_predicate(&p, &cmp("type", CompareOp::Eq, Scalar::Str("t".into()))));
        assert!(matches_predicate(&p, &cmp("ts", CompareOp::Gte, Scalar::Num(10.0))));
        assert!(matches_predicate(
            &p,
            &SeriesPredicate::Contains { column: "s".into(), value: "ell".into() }
        ));
        assert!(matches_predicate(
            &p,
            &SeriesPredicate::In { column: "s".into(), value: vec![Scalar::Str("hello".into())] }
        ));
        assert!(matches_predicate(&p, &SeriesPredicate::Exists { column: "b".into() }));
        assert!(!matches_predicate(&p, &SeriesPredicate::Exists { column: "nope".into() }));
        assert!(matches_all(&p, &[]));
    }

    #[test]
    fn parses_predicates() {
        let ok = parse_predicates(Some(&json!([
            {"column": "v", "op": "gte", "value": 3},
            {"column": "s", "op": "in", "value": ["a", 1]},
            {"column": "s", "op": "contains", "value": "x"},
            {"column": "s", "op": "exists"}
        ])))
        .unwrap();
        assert_eq!(ok.len(), 4);
        assert!(parse_predicates(None).unwrap().is_empty());
        assert!(parse_predicates(Some(&json!({}))).is_err());
        assert!(parse_predicates(Some(&json!([{"column": "", "op": "eq", "value": 1}]))).is_err());
        assert!(parse_predicates(Some(&json!([{"column": "a", "op": "eq", "value": true}]))).is_err());
    }

    #[test]
    fn prunes_by_stats() {
        let number = ColumnStats::Number { nulls: 0, min: 1.0, max: 10.0 };
        assert_eq!(stats_may_match(&number, &cmp("v", CompareOp::Gt, Scalar::Num(10.0))), Some(PruneReason::Stats));
        assert_eq!(stats_may_match(&number, &cmp("v", CompareOp::Gt, Scalar::Num(9.0))), None);
        assert_eq!(stats_may_match(&number, &cmp("v", CompareOp::Eq, Scalar::Num(11.0))), Some(PruneReason::Stats));
        assert_eq!(stats_may_match(&number, &cmp("v", CompareOp::Ne, Scalar::Num(5.0))), None);
        let string = ColumnStats::String {
            nulls: 0,
            values: Some(vec!["a".into(), "b".into()]),
            bloom: None,
        };
        assert_eq!(stats_may_match(&string, &cmp("s", CompareOp::Eq, Scalar::Str("c".into()))), Some(PruneReason::Values));
        assert_eq!(stats_may_match(&string, &cmp("s", CompareOp::Eq, Scalar::Str("a".into()))), None);
    }
}
