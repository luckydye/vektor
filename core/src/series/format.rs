//! The immutable series object: `{8-digit header length}{JSON header}{brotli
//! columnar body}`, so a short range read yields the header without the body.
//! Port of `server/src/series/format.ts`.
//!
//! Deviations: distinct string values are sorted by UTF-8 bytes (the TS sorts by
//! UTF-16 units; they differ only for astral vs. high-BMP characters), and
//! brotli output bytes need not equal node's (they decode identically).

use std::collections::BTreeSet;
use std::io::{Read, Write};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{Error, Result};

pub type SeriesValue = Value;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SeriesPoint {
    /// Event time, ms since the epoch.
    pub ts: i64,
    #[serde(rename = "type")]
    pub point_type: String,
    /// A null field and an absent one are the same thing.
    pub fields: Map<String, Value>,
}

/// A point with the position that orders it: event time, source segment, index.
#[derive(Debug, Clone)]
pub struct StoredPoint {
    pub ts: i64,
    pub point_type: String,
    pub fields: Map<String, Value>,
    pub src: String,
    pub idx: i64,
}

impl StoredPoint {
    pub fn public(&self) -> SeriesPoint {
        SeriesPoint {
            ts: self.ts,
            point_type: self.point_type.clone(),
            fields: self.fields.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ColumnStats {
    Number {
        nulls: i64,
        min: f64,
        max: f64,
    },
    String {
        nulls: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        values: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bloom: Option<String>,
    },
    Boolean {
        nulls: i64,
    },
    Mixed {
        nulls: i64,
    },
}

impl ColumnStats {
    pub fn nulls(&self) -> i64 {
        match self {
            ColumnStats::Number { nulls, .. }
            | ColumnStats::String { nulls, .. }
            | ColumnStats::Boolean { nulls }
            | ColumnStats::Mixed { nulls } => *nulls,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ObjectHeader {
    pub v: u8,
    pub series: String,
    pub name: String,
    pub window: i64,
    pub count: usize,
    pub from: i64,
    pub to: i64,
    pub columns: Map<String, Value>,
    /// Chunks only: every segment absorbed, cumulatively.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subsumes: Option<Vec<String>>,
    #[serde(default, rename = "compactedAt", skip_serializing_if = "Option::is_none")]
    pub compacted_at: Option<i64>,
}

impl ObjectHeader {
    /// The stats of one column, if the header has it.
    pub fn column(&self, name: &str) -> Option<ColumnStats> {
        self.columns.get(name).and_then(|v| serde_json::from_value(v.clone()).ok())
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct ObjectBody {
    t0: i64,
    dt: Vec<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    segments: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    src: Option<Vec<usize>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    idx: Option<Vec<i64>>,
    columns: Map<String, Value>,
}

#[derive(Debug, Clone)]
pub struct DecodedObject {
    pub header: ObjectHeader,
    pub points: Vec<StoredPoint>,
}

/// The reserved column holding each point's `type`.
pub const TYPE_COLUMN: &str = "type";
pub const HEADER_LENGTH_DIGITS: usize = 8;
/// Enough for any header without bloom filters; a larger one costs a second read.
pub const HEADER_PROBE_BYTES: usize = 16 * 1024;

const BLOOM_HASHES: u32 = 7;
const BLOOM_MAX_BYTES: usize = 8 * 1024;

pub fn compare_stored_points(a: (i64, &str, i64), b: (i64, &str, i64)) -> std::cmp::Ordering {
    a.0.cmp(&b.0).then_with(|| a.1.cmp(b.1)).then_with(|| a.2.cmp(&b.2))
}

pub fn compare_points(a: &StoredPoint, b: &StoredPoint) -> std::cmp::Ordering {
    compare_stored_points((a.ts, a.src.as_str(), a.idx), (b.ts, b.src.as_str(), b.idx))
}

/// A point's value in `column`, `type` included; `None` when it has none.
pub fn point_value(point: &SeriesPoint, column: &str) -> Option<Value> {
    value_of(&point.point_type, point.ts, &point.fields, column)
}

pub fn stored_point_value(point: &StoredPoint, column: &str) -> Option<Value> {
    value_of(&point.point_type, point.ts, &point.fields, column)
}

fn value_of(point_type: &str, ts: i64, fields: &Map<String, Value>, column: &str) -> Option<Value> {
    if column == TYPE_COLUMN {
        return Some(Value::String(point_type.to_string()));
    }
    if column == "ts" {
        return Some(Value::from(ts));
    }
    match fields.get(column) {
        None | Some(Value::Null) => None,
        Some(v) => Some(v.clone()),
    }
}

fn fnv1a(value: &str, seed: u32) -> u32 {
    let mut hash = seed;
    for unit in value.encode_utf16() {
        hash ^= unit as u32;
        hash = hash.wrapping_mul(16777619);
    }
    hash
}

fn bloom_positions(value: &str, bits: u32) -> Vec<u32> {
    let h1 = fnv1a(value, 2166136261);
    let h2 = fnv1a(value, 3323198485) | 1;
    (0..BLOOM_HASHES)
        .map(|index| {
            let step = (index as i32).wrapping_mul(h2 as i32) as u32;
            h1.wrapping_add(step) % bits
        })
        .collect()
}

fn build_bloom(values: &BTreeSet<String>, count: usize) -> String {
    let mut bytes: usize = 8;
    while bytes < BLOOM_MAX_BYTES && bytes * 8 < count * 10 {
        bytes *= 2;
    }
    let mut filter = vec![0u8; bytes];
    for value in values {
        for position in bloom_positions(value, (bytes * 8) as u32) {
            filter[(position >> 3) as usize] |= 1 << (position & 7);
        }
    }
    STANDARD.encode(filter)
}

/// False only when `value` is certainly absent from the filter's set.
pub fn bloom_may_contain(bloom: &str, value: &str) -> bool {
    let filter = match STANDARD.decode(bloom) {
        Ok(f) if !f.is_empty() => f,
        _ => return true,
    };
    bloom_positions(value, (filter.len() * 8) as u32)
        .into_iter()
        .all(|position| filter[(position >> 3) as usize] & (1 << (position & 7)) != 0)
}

fn column_stats(values: &[Value], max_column_values: usize) -> ColumnStats {
    let mut nulls: i64 = 0;
    let mut types: BTreeSet<&'static str> = BTreeSet::new();
    for value in values {
        match value {
            Value::Null => nulls += 1,
            Value::Number(_) => {
                types.insert("number");
            }
            Value::String(_) => {
                types.insert("string");
            }
            Value::Bool(_) => {
                types.insert("boolean");
            }
            _ => {
                types.insert("object");
            }
        }
    }
    if types.len() != 1 {
        return ColumnStats::Mixed { nulls };
    }
    match *types.iter().next().expect("one type") {
        "number" => {
            let mut min = f64::INFINITY;
            let mut max = f64::NEG_INFINITY;
            for value in values {
                if let Some(n) = value.as_f64() {
                    min = min.min(n);
                    max = max.max(n);
                }
            }
            ColumnStats::Number { nulls, min, max }
        }
        "boolean" => ColumnStats::Boolean { nulls },
        "string" => {
            let distinct: BTreeSet<String> =
                values.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect();
            if distinct.len() <= max_column_values {
                ColumnStats::String {
                    nulls,
                    values: Some(distinct.into_iter().collect()),
                    bloom: None,
                }
            } else {
                let bloom = build_bloom(&distinct, distinct.len());
                ColumnStats::String { nulls, values: None, bloom: Some(bloom) }
            }
        }
        _ => ColumnStats::Mixed { nulls },
    }
}

/// What an encoded object records about itself besides its points.
pub struct ObjectMeta<'a> {
    pub series: &'a str,
    pub name: &'a str,
    pub window: i64,
    pub subsumes: Option<Vec<String>>,
    pub compacted_at: Option<i64>,
}

/// Encode points, already in [`compare_points`] order, as one object. A segment
/// names only itself as a source; a chunk carries every point's.
pub fn encode_object(
    meta: &ObjectMeta<'_>,
    points: &[StoredPoint],
    max_column_values: usize,
) -> Result<Vec<u8>> {
    if points.is_empty() {
        return Err(Error::other("A series object holds at least one point"));
    }

    let mut names: BTreeSet<String> = BTreeSet::new();
    names.insert(TYPE_COLUMN.to_string());
    for point in points {
        for name in point.fields.keys() {
            names.insert(name.clone());
        }
    }

    let t0 = points[0].ts;
    let mut header_columns: Map<String, Value> = Map::new();
    let mut body_columns: Map<String, Value> = Map::new();
    let mut dt: Vec<i64> = Vec::with_capacity(points.len());
    let mut previous = t0;
    for point in points {
        dt.push(point.ts - previous);
        previous = point.ts;
    }

    for name in &names {
        let values: Vec<Value> = points
            .iter()
            .map(|p| stored_point_value(p, name).unwrap_or(Value::Null))
            .collect();
        let stats = column_stats(&values, max_column_values);
        let column: Vec<Value> = match &stats {
            ColumnStats::String { values: Some(dictionary), .. } => values
                .iter()
                .map(|value| match value.as_str() {
                    Some(text) => {
                        let position = dictionary.iter().position(|d| d == text).unwrap_or(0);
                        Value::from(position as u64)
                    }
                    None => Value::Null,
                })
                .collect(),
            _ => values,
        };
        header_columns.insert(name.clone(), serde_json::to_value(&stats)?);
        body_columns.insert(name.clone(), Value::Array(column));
    }

    let mut header = ObjectHeader {
        v: 1,
        series: meta.series.to_string(),
        name: meta.name.to_string(),
        window: meta.window,
        count: points.len(),
        from: points[0].ts,
        to: points[points.len() - 1].ts,
        columns: header_columns,
        subsumes: None,
        compacted_at: None,
    };
    let mut body = ObjectBody {
        t0,
        dt,
        segments: None,
        src: None,
        idx: None,
        columns: body_columns,
    };

    if let Some(subsumes) = &meta.subsumes {
        header.subsumes = Some(subsumes.clone());
        header.compacted_at = meta.compacted_at;
        let segments: Vec<String> =
            points.iter().map(|p| p.src.clone()).collect::<BTreeSet<String>>().into_iter().collect();
        body.src = Some(
            points
                .iter()
                .map(|p| segments.iter().position(|s| *s == p.src).unwrap_or(0))
                .collect(),
        );
        body.idx = Some(points.iter().map(|p| p.idx).collect());
        body.segments = Some(segments);
    }

    let header_json = serde_json::to_vec(&header)?;
    if header_json.len() >= 10usize.pow(HEADER_LENGTH_DIGITS as u32) {
        return Err(Error::other("Series object header is too large"));
    }
    let body_json = serde_json::to_vec(&body)?;
    let mut compressed: Vec<u8> = Vec::new();
    {
        let mut writer = brotli::CompressorWriter::new(&mut compressed, 4096, 5, 22);
        writer.write_all(&body_json)?;
        writer.flush()?;
    }

    let mut out = format!("{:0width$}", header_json.len(), width = HEADER_LENGTH_DIGITS).into_bytes();
    out.extend_from_slice(&header_json);
    out.extend_from_slice(&compressed);
    Ok(out)
}

/// The header's byte length, from an object's first bytes.
pub fn header_length(prefix: &[u8]) -> Result<usize> {
    if prefix.len() < HEADER_LENGTH_DIGITS
        || !prefix[..HEADER_LENGTH_DIGITS].iter().all(|b| b.is_ascii_digit())
    {
        return Err(Error::other("Not a series object"));
    }
    let digits = std::str::from_utf8(&prefix[..HEADER_LENGTH_DIGITS])
        .map_err(|_| Error::other("Not a series object"))?;
    digits.parse::<usize>().map_err(|_| Error::other("Not a series object"))
}

/// Parse the header from a prefix that holds all of it.
pub fn decode_header(prefix: &[u8]) -> Result<ObjectHeader> {
    let length = header_length(prefix)?;
    let end = HEADER_LENGTH_DIGITS + length;
    if prefix.len() < end {
        return Err(Error::other("Series object header is truncated"));
    }
    Ok(serde_json::from_slice(&prefix[HEADER_LENGTH_DIGITS..end])?)
}

/// Decode a whole object. `source` names the segment a segment's points came from.
pub fn decode_object(buffer: &[u8], source: &str) -> Result<DecodedObject> {
    let header = decode_header(buffer)?;
    let body_start = HEADER_LENGTH_DIGITS + header_length(buffer)?;
    let mut body_json: Vec<u8> = Vec::new();
    brotli::Decompressor::new(&buffer[body_start..], 4096).read_to_end(&mut body_json)?;
    let body: ObjectBody = serde_json::from_slice(&body_json)?;

    let mut decoded: Vec<(String, Vec<Value>)> = Vec::new();
    for (name, column) in &body.columns {
        let items: Vec<Value> = match column {
            Value::Array(items) => items.clone(),
            _ => Vec::new(),
        };
        let dictionary = match header.column(name) {
            Some(ColumnStats::String { values: Some(values), .. }) => Some(values),
            _ => None,
        };
        let values = match dictionary {
            Some(dictionary) => items
                .into_iter()
                .map(|value| match value.as_u64() {
                    Some(i) => dictionary.get(i as usize).cloned().map(Value::String).unwrap_or(Value::Null),
                    None => Value::Null,
                })
                .collect(),
            None => items,
        };
        decoded.push((name.clone(), values));
    }

    let mut points: Vec<StoredPoint> = Vec::with_capacity(header.count);
    let mut ts = body.t0;
    for index in 0..header.count {
        ts += body.dt.get(index).copied().unwrap_or(0);
        let src = match (&body.segments, &body.src) {
            (Some(segments), Some(src)) => src
                .get(index)
                .and_then(|i| segments.get(*i))
                .cloned()
                .unwrap_or_else(|| source.to_string()),
            (Some(segments), None) => segments.first().cloned().unwrap_or_else(|| source.to_string()),
            _ => source.to_string(),
        };
        let mut point = StoredPoint {
            ts,
            point_type: String::new(),
            fields: Map::new(),
            src,
            idx: match &body.idx {
                Some(idx) => idx.get(index).copied().unwrap_or(index as i64),
                None => index as i64,
            },
        };
        for (name, values) in &decoded {
            let value = match values.get(index) {
                None | Some(Value::Null) => continue,
                Some(v) => v.clone(),
            };
            if name == TYPE_COLUMN {
                point.point_type = value.as_str().unwrap_or("").to_string();
            } else {
                point.fields.insert(name.clone(), value);
            }
        }
        points.push(point);
    }
    Ok(DecodedObject { header, points })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn point(ts: i64, src: &str, idx: i64, kind: &str, fields: &[(&str, Value)]) -> StoredPoint {
        let mut map = Map::new();
        for (k, v) in fields {
            map.insert((*k).to_string(), v.clone());
        }
        StoredPoint { ts, point_type: kind.into(), fields: map, src: src.into(), idx }
    }

    #[test]
    fn roundtrips_a_segment() {
        let points = vec![
            point(1000, "s-1", 0, "a", &[("v", Value::from(1)), ("n", Value::from("x"))]),
            point(1500, "s-1", 1, "b", &[("v", Value::from(2.5))]),
        ];
        let meta = ObjectMeta { series: "id", name: "n", window: 0, subsumes: None, compacted_at: None };
        let bytes = encode_object(&meta, &points, 256).unwrap();
        assert_eq!(&bytes[..8], format!("{:08}", header_length(&bytes).unwrap()).as_bytes());
        let decoded = decode_object(&bytes, "s-1").unwrap();
        assert_eq!(decoded.header.count, 2);
        assert_eq!((decoded.header.from, decoded.header.to), (1000, 1500));
        assert_eq!(decoded.points.len(), 2);
        assert_eq!(decoded.points[1].ts, 1500);
        assert_eq!(decoded.points[0].point_type, "a");
        assert_eq!(decoded.points[0].fields.get("n"), Some(&Value::from("x")));
        assert!(decoded.points[1].fields.get("n").is_none());
        assert_eq!(decoded.points[1].src, "s-1");
        assert_eq!(decoded.points[1].idx, 1);
    }

    #[test]
    fn chunk_keeps_sources() {
        let points = vec![point(1, "s-a", 3, "t", &[]), point(2, "s-b", 0, "t", &[])];
        let meta = ObjectMeta {
            series: "id",
            name: "n",
            window: 0,
            subsumes: Some(vec!["s-a".into(), "s-b".into()]),
            compacted_at: Some(9),
        };
        let bytes = encode_object(&meta, &points, 256).unwrap();
        let decoded = decode_object(&bytes, "c-1").unwrap();
        assert_eq!(decoded.header.compacted_at, Some(9));
        assert_eq!(decoded.points[0].src, "s-a");
        assert_eq!(decoded.points[0].idx, 3);
        assert_eq!(decoded.points[1].src, "s-b");
    }

    #[test]
    fn bloom_has_no_false_negatives() {
        let values: BTreeSet<String> = (0..50).map(|i| format!("value-{i}")).collect();
        let bloom = build_bloom(&values, values.len());
        for value in &values {
            assert!(bloom_may_contain(&bloom, value));
        }
    }

    #[test]
    fn rejects_non_objects() {
        assert!(header_length(b"nope").is_err());
        assert!(decode_header(b"00000010{}").is_err());
    }
}
