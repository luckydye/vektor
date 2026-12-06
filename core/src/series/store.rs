//! The series storage engine. A window is read as its newest chunk plus every
//! segment that chunk does not name; appends only ever add a segment.
//! Port of `server/src/series/store.ts`.
//!
//! Deviation: the TS also coalesces concurrent loads of one key (`inflight`);
//! here concurrent loads just both load (the cache still dedupes the result).

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use futures::StreamExt;
use regex::Regex;
use serde_json::{Map, Value};

use crate::blob::{list_all_files, ByteRange, ConditionalPut, PutCondition};
use crate::db::SpaceStore;
use crate::series::catalog::{record_append, require_series, series_prefix, SeriesRow};
use crate::series::format::{
    compare_points, compare_stored_points, decode_header, decode_object, encode_object,
    header_length, DecodedObject, ObjectHeader, ObjectMeta, SeriesPoint, StoredPoint,
    HEADER_LENGTH_DIGITS, HEADER_PROBE_BYTES, TYPE_COLUMN,
};
use crate::series::limits::{
    input_error, input_error_status, series_limits, with_deadline, SERIES_READ_DEADLINE_MS,
    SERIES_WRITE_DEADLINE_MS,
};
use crate::series::predicates::{matches_all, SeriesPredicate};
use crate::{Error, Result};
use crate::wire;
use crate::time;

const OBJECT_SUFFIX: &str = ".tsc.br";
const LISTING_TTL_MS: i64 = 1000;
/// Windows one read or query may span.
pub const SERIES_MAX_WINDOWS: i64 = 10_000;
const WINDOW_CONCURRENCY: usize = 8;
const MAX_FIELDS: usize = 64;
const MAX_STRING_LENGTH: usize = 16 * 1024;

fn field_re() -> &'static Regex {
    crate::static_regex!(r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$")
}

fn pad(value: i64) -> String {
    format!("{:015}", value)
}

pub fn window_ms(row: &SeriesRow) -> i64 {
    row.window_seconds * 1000
}

pub fn window_of(row: &SeriesRow, ts: i64) -> i64 {
    ts.div_euclid(window_ms(row)) * window_ms(row)
}

pub fn window_prefix(series_id: &str, window: i64) -> String {
    format!("{}{}/", series_prefix(series_id), pad(window))
}

/// `s-{arrival}-{uuid}` or `c-{watermark}`, from a stored key.
pub fn object_name(key: &str) -> String {
    let start = key.rfind('/').map(|i| i + 1).unwrap_or(0);
    let end = key.len().saturating_sub(OBJECT_SUFFIX.len()).max(start);
    key[start..end].to_string()
}

pub fn chunk_key(series_id: &str, window: i64, watermark: i64) -> String {
    format!("{}c-{}{}", window_prefix(series_id, window), pad(watermark), OBJECT_SUFFIX)
}

/// A segment's arrival or a chunk's watermark.
pub fn object_stamp(name: &str) -> i64 {
    name.get(2..17).and_then(|digits| digits.parse::<i64>().ok()).unwrap_or(0)
}

pub fn is_chunk(key: &str) -> bool {
    object_name(key).starts_with("c-")
}

/// `map` with at most `WINDOW_CONCURRENCY` calls in flight, results in order.
pub async fn map_limited<T, R, F, Fut>(items: &[T], map: F) -> Result<Vec<R>>
where
    F: Fn(&T) -> Fut,
    Fut: Future<Output = Result<R>>,
{
    let mut results: Vec<R> = Vec::with_capacity(items.len());
    for batch in items.chunks(WINDOW_CONCURRENCY) {
        let outcomes = futures::future::join_all(batch.iter().map(|item| map(item))).await;
        for outcome in outcomes {
            results.push(outcome?);
        }
    }
    Ok(results)
}

// --- caches ------------------------------------------------------------------

#[derive(Clone)]
enum Cached {
    Object(Arc<DecodedObject>),
    Header(Arc<ObjectHeader>),
}

struct CacheEntry {
    value: Cached,
    bytes: usize,
    used: u64,
}

#[derive(Default)]
struct ObjectCache {
    entries: HashMap<String, CacheEntry>,
    bytes: usize,
    tick: u64,
}

struct Listing {
    keys: Vec<String>,
    at: i64,
}

/// Decoded objects and headers of every space of the platform, under one byte
/// budget; keys carry the space id.
#[derive(Default)]
struct SharedObjectCache(Mutex<ObjectCache>);

fn object_cache(store: &SpaceStore) -> Arc<SharedObjectCache> {
    store.state().shared().get::<SharedObjectCache>()
}

/// The space's window listings, keyed by window prefix.
#[derive(Default)]
struct Listings(Mutex<HashMap<String, Listing>>);

fn listings(store: &SpaceStore) -> Arc<Listings> {
    store.state().cache::<Listings>()
}

/// Objects are immutable, so a key names the same bytes for as long as it exists.
fn cache_get(store: &SpaceStore, key: &str) -> Option<Cached> {
    let shared = object_cache(store);
    let mut cache = shared.0.lock().expect("series cache poisoned");
    cache.tick += 1;
    let tick = cache.tick;
    let entry = cache.entries.get_mut(key)?;
    entry.used = tick;
    Some(entry.value.clone())
}

fn cache_put(store: &SpaceStore, key: String, value: Cached, bytes: usize) {
    let limit = match series_limits() {
        Ok(limits) => limits.cache_bytes,
        Err(_) => return,
    };
    let shared = object_cache(store);
    let mut cache = shared.0.lock().expect("series cache poisoned");
    if bytes > limit || cache.entries.contains_key(&key) {
        return;
    }
    cache.tick += 1;
    let tick = cache.tick;
    cache.entries.insert(key, CacheEntry { value, bytes, used: tick });
    cache.bytes += bytes;
    while cache.bytes > limit {
        let oldest = cache
            .entries
            .iter()
            .min_by_key(|(_, entry)| entry.used)
            .map(|(key, _)| key.clone());
        match oldest {
            Some(oldest) => {
                if let Some(entry) = cache.entries.remove(&oldest) {
                    cache.bytes -= entry.bytes;
                }
            }
            None => break,
        }
    }
}

/// Drop a window's cached listing after this process changed it.
pub(crate) fn forget_listing(store: &SpaceStore, series_id: &str, window: i64) {
    listings(store)
        .0
        .lock()
        .expect("series listings poisoned")
        .remove(&window_prefix(series_id, window));
}

// --- objects -----------------------------------------------------------------

async fn read_range(store: &SpaceStore, key: &str, end: usize) -> Result<Vec<u8>> {
    let stream = store
        .blobs
        .read_stream(&store.space_id, key, Some(ByteRange { start: 0, end: end as u64 }))
        .await?;
    let mut stream = match stream {
        Some(stream) => stream,
        None => return Err(Error::other(format!("Series object vanished mid-read: {}", key))),
    };
    let mut out: Vec<u8> = Vec::new();
    while let Some(chunk) = stream.next().await {
        out.extend_from_slice(&chunk?);
    }
    Ok(out)
}

pub async fn read_header(store: &SpaceStore, key: &str) -> Result<Arc<ObjectHeader>> {
    if let Some(Cached::Object(full)) = cache_get(store, &format!("o:{}/{}", store.space_id, key)) {
        return Ok(Arc::new(full.header.clone()));
    }
    let cache_key = format!("h:{}/{}", store.space_id, key);
    if let Some(Cached::Header(header)) = cache_get(store, &cache_key) {
        return Ok(header);
    }
    let mut prefix = read_range(store, key, HEADER_PROBE_BYTES - 1).await?;
    let end = HEADER_LENGTH_DIGITS + header_length(&prefix)?;
    if prefix.len() < end {
        prefix = read_range(store, key, end - 1).await?;
    }
    let header = Arc::new(decode_header(&prefix)?);
    cache_put(store, cache_key, Cached::Header(header.clone()), end);
    Ok(header)
}

pub async fn read_object(store: &SpaceStore, key: &str) -> Result<Arc<DecodedObject>> {
    let cache_key = format!("o:{}/{}", store.space_id, key);
    if let Some(Cached::Object(object)) = cache_get(store, &cache_key) {
        return Ok(object);
    }
    let buffer: Bytes = match store.blobs.read(&store.space_id, key).await? {
        Some(buffer) => buffer,
        None => return Err(Error::other(format!("Series object vanished mid-read: {}", key))),
    };
    let object = Arc::new(decode_object(&buffer, &object_name(key))?);
    // Decoded JSON runs roughly ten times the brotli bytes.
    cache_put(store, cache_key, Cached::Object(object.clone()), buffer.len() * 10);
    Ok(object)
}

/// Every key under the window, listed fresh or from a listing under a second old.
pub async fn list_window(
    store: &SpaceStore,
    series_id: &str,
    window: i64,
    fresh: bool,
) -> Result<Vec<String>> {
    let prefix = window_prefix(series_id, window);
    let cache_key = prefix.clone();
    if !fresh {
        let cached = listings(store);
        let guard = cached.0.lock().expect("series listings poisoned");
        if let Some(hit) = guard.get(&cache_key) {
            if store.now_ms() - hit.at < LISTING_TTL_MS {
                return Ok(hit.keys.clone());
            }
        }
    }
    let at = store.now_ms();
    let mut keys: Vec<String> = list_all_files(store.blobs.as_ref(), &store.space_id, Some(prefix))
        .await?
        .into_iter()
        .map(|file| file.key)
        .filter(|key| key.ends_with(OBJECT_SUFFIX))
        .collect();
    keys.sort();
    listings(store)
        .0
        .lock()
        .expect("series listings poisoned")
        .insert(cache_key, Listing { keys: keys.clone(), at });
    Ok(keys)
}

#[derive(Debug, Clone)]
pub struct ResolvedWindow {
    /// The newest chunk, if any, and the segments it does not name.
    pub keys: Vec<String>,
    pub chunk: Option<(String, Arc<ObjectHeader>)>,
}

/// Rule 2: the newest chunk plus every segment it does not name.
pub async fn resolve_window(store: &SpaceStore, keys: Vec<String>) -> Result<ResolvedWindow> {
    let newest = keys.iter().filter(|key| is_chunk(key)).last().cloned();
    let newest = match newest {
        Some(newest) => newest,
        None => return Ok(ResolvedWindow { keys, chunk: None }),
    };
    let header = read_header(store, &newest).await?;
    let subsumed: Vec<&String> = header.subsumes.iter().flatten().collect();
    let mut live: Vec<String> = vec![newest.clone()];
    for key in &keys {
        if !is_chunk(key) && !subsumed.iter().any(|name| **name == object_name(key)) {
            live.push(key.clone());
        }
    }
    Ok(ResolvedWindow { keys: live, chunk: Some((newest, header)) })
}

pub async fn window_points(store: &SpaceStore, series_id: &str, window: i64) -> Result<Vec<StoredPoint>> {
    let listed = list_window(store, series_id, window, false).await?;
    let resolved = resolve_window(store, listed).await?;
    let objects = futures::future::join_all(resolved.keys.iter().map(|key| read_object(store, key))).await;
    let mut points: Vec<StoredPoint> = Vec::new();
    for object in objects {
        points.extend(object?.points.iter().cloned());
    }
    points.sort_by(compare_points);
    Ok(points)
}

/// Windows covering `[from, to)`, clipped to what may hold objects at `now_ms`.
pub fn windows_between(row: &SeriesRow, from: i64, to: i64, now_ms: i64) -> Result<Vec<i64>> {
    let oldest = match row.oldest_window {
        Some(oldest) => oldest,
        None => return Ok(Vec::new()),
    };
    let first = window_of(row, from).max(oldest);
    let max_future = series_limits()?.max_future_ms;
    let last = window_of(row, to.min(now_ms + max_future) - 1);
    let count = (last - first).div_euclid(window_ms(row)) + 1;
    if count <= 0 {
        return Ok(Vec::new());
    }
    if count > SERIES_MAX_WINDOWS {
        return Err(input_error_status(
            format!(
                "The range spans {} windows; at most {} may be read at once",
                count, SERIES_MAX_WINDOWS
            ),
            422,
        ));
    }
    Ok((0..count).map(|index| first + index * window_ms(row)).collect())
}

// --- append ------------------------------------------------------------------

fn validate_point(point: &Value) -> Result<SeriesPoint> {
    let ts = wire::value_safe_integer(point.get("ts"))
        .ok_or_else(|| input_error("ts must be an integer (ms)"))?;
    let point_type = match point.get("type") {
        Some(Value::String(t)) if !t.is_empty() && wire::utf16_len(t) <= 128 => t.clone(),
        _ => return Err(input_error("type must be a string of 1-128 characters")),
    };
    let input: Map<String, Value> = match point.get("fields") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(map)) => map.clone(),
        Some(_) => return Err(input_error("fields must be an object")),
    };
    if input.len() > MAX_FIELDS {
        return Err(input_error(format!("A point carries at most {} fields", MAX_FIELDS)));
    }
    let mut clean: Map<String, Value> = Map::new();
    for (name, value) in input {
        if !field_re().is_match(&name) || name == TYPE_COLUMN || name == "ts" {
            return Err(input_error(format!("Invalid field name \"{}\"", name)));
        }
        let valid = match &value {
            Value::Null | Value::Bool(_) | Value::Number(_) => true,
            Value::String(s) => wire::utf16_len(s) <= MAX_STRING_LENGTH,
            _ => false,
        };
        if !valid {
            return Err(input_error(format!("Invalid value for field \"{}\"", name)));
        }
        if !value.is_null() {
            clean.insert(name, value);
        }
    }
    Ok(SeriesPoint { ts, point_type, fields: clean })
}

#[derive(Debug, Clone)]
pub struct AppendResult {
    pub series: SeriesRow,
    pub points: Vec<SeriesPoint>,
    pub latest_ts: i64,
    pub count: usize,
}

struct Landed {
    window: i64,
    bytes: i64,
    points: i64,
}

/// Store a batch as one new segment per window it touches. The whole batch is
/// refused if any point is invalid or out of bounds.
pub(crate) async fn append_points(store: &SpaceStore, name: &str, input: &[Value]) -> Result<AppendResult> {
    let limits = series_limits()?;
    if input.is_empty() || input.len() > limits.max_batch {
        return Err(input_error(format!(
            "points must be an array of 1-{} points",
            limits.max_batch
        )));
    }
    let row = require_series(store, name).await?;
    let mut points: Vec<SeriesPoint> = Vec::with_capacity(input.len());
    for raw in input {
        points.push(validate_point(raw)?);
    }

    let arrival = store.now_ms();
    let oldest_allowed = row.retention_days.map(|days| arrival - days * time::DAY_MS);
    let newest_allowed = arrival + limits.max_future_ms;
    for point in &points {
        if let Some(oldest) = oldest_allowed {
            if point.ts < oldest {
                return Err(input_error("A point is older than the series' retention"));
            }
        }
        if point.ts > newest_allowed {
            return Err(input_error("A point is too far in the future"));
        }
    }

    let mut by_window: Vec<(i64, Vec<SeriesPoint>)> = Vec::new();
    for point in &points {
        let window = window_of(&row, point.ts);
        match by_window.iter_mut().find(|(w, _)| *w == window) {
            Some((_, group)) => group.push(point.clone()),
            None => by_window.push((window, vec![point.clone()])),
        }
    }

    let writes = by_window.iter().map(|(window, window_points)| {
        let row = &row;
        let max_column_values = limits.max_column_values;
        async move {
            let segment = format!("s-{}-{}", pad(arrival), uuid::Uuid::new_v4());
            let mut ordered: Vec<(usize, &SeriesPoint)> = window_points.iter().enumerate().collect();
            ordered.sort_by(|a, b| a.1.ts.cmp(&b.1.ts).then(a.0.cmp(&b.0)));
            let stored: Vec<StoredPoint> = ordered
                .into_iter()
                .enumerate()
                .map(|(idx, (_, point))| StoredPoint {
                    ts: point.ts,
                    point_type: point.point_type.clone(),
                    fields: point.fields.clone(),
                    src: segment.clone(),
                    idx: idx as i64,
                })
                .collect();
            let buffer = encode_object(
                &ObjectMeta {
                    series: &row.id,
                    name: &row.name,
                    window: *window,
                    subsumes: None,
                    compacted_at: None,
                },
                &stored,
                max_column_values,
            )?;
            let key = format!("{}{}{}", window_prefix(&row.id, *window), segment, OBJECT_SUFFIX);
            let length = buffer.len() as i64;
            let result = with_deadline(
                store.blobs.put_conditional(
                    &store.space_id,
                    &key,
                    Bytes::from(buffer),
                    PutCondition::IfNoneMatch,
                ),
                SERIES_WRITE_DEADLINE_MS,
                "Series append",
            )
            .await?;
            if let ConditionalPut::Conflict = result {
                return Err(Error::other(format!("Series segment already exists: {}", key)));
            }
            forget_listing(store, &row.id, *window);
            Ok::<Landed, Error>(Landed {
                window: *window,
                bytes: length,
                points: window_points.len() as i64,
            })
        }
    });

    // Account for every segment that landed, even when a sibling failed.
    let settled = futures::future::join_all(writes).await;
    let mut landed: Vec<Landed> = Vec::new();
    let mut failure: Option<Error> = None;
    for outcome in settled {
        match outcome {
            Ok(entry) => landed.push(entry),
            Err(error) => {
                if failure.is_none() {
                    failure = Some(error);
                }
            }
        }
    }
    if !landed.is_empty() {
        let windows: Vec<i64> = landed.iter().map(|e| e.window).collect();
        record_append(
            store,
            &row.id,
            &windows,
            landed.iter().map(|e| e.points).sum(),
            landed.iter().map(|e| e.bytes).sum(),
        )
        .await?;
    }
    if let Some(error) = failure {
        return Err(error);
    }

    let latest_ts = points.iter().map(|p| p.ts).max().unwrap_or(0);
    let count = points.len();
    Ok(AppendResult { series: row, points, latest_ts, count })
}

// --- read --------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct ReadOptions {
    pub from: i64,
    pub to: i64,
    pub where_: Vec<SeriesPredicate>,
    /// Default 1000.
    pub limit: Option<usize>,
    pub cursor: Option<String>,
    /// `desc` reads newest first; the cursor then pages further back in time.
    pub descending: bool,
}

#[derive(Debug, Clone)]
pub struct ReadResult {
    pub points: Vec<SeriesPoint>,
    pub next_cursor: Option<String>,
}

/// A cursor names the last point returned, so it survives compaction.
fn encode_cursor(point: &StoredPoint) -> String {
    format!("{}:{}:{}", point.ts, point.src, point.idx)
}

/// A cursor part as a safe integer; the empty string reads as 0.
fn cursor_int(text: Option<&str>) -> Option<i64> {
    wire::safe_integer(wire::parse_number(text?))
}

fn decode_cursor(cursor: &str) -> Result<(i64, String, i64)> {
    let mut parts = cursor.split(':');
    let ts = cursor_int(parts.next());
    let src = parts.next().unwrap_or("");
    let idx = cursor_int(parts.next());
    match (ts, idx) {
        (Some(ts), Some(idx)) if !src.is_empty() => Ok((ts, src.to_string(), idx)),
        _ => Err(input_error("Invalid cursor")),
    }
}

fn assert_range(from: i64, to: i64) -> Result<()> {
    if from >= to {
        return Err(input_error("from and to must be integers (ms) with from < to"));
    }
    Ok(())
}

/// Points in `[from, to)` in stable order, oldest or newest first, one page at a time.
pub async fn read_series_points(
    store: &SpaceStore,
    name: &str,
    options: &ReadOptions,
) -> Result<ReadResult> {
    assert_range(options.from, options.to)?;
    let limit = options.limit.unwrap_or(1000);
    let descending = options.descending;
    let row = require_series(store, name).await?;
    let after = match &options.cursor {
        Some(cursor) => Some(decode_cursor(cursor)?),
        None => None,
    };
    // Windows disjoint in ts: reversing their order and each window's points is newest first.
    let windows: Vec<i64> = if descending {
        let upper = match &after {
            Some((ts, _, _)) => options.to.min(ts + 1),
            None => options.to,
        };
        let mut windows = windows_between(&row, options.from, upper, store.now_ms())?;
        windows.reverse();
        windows
    } else {
        let lower = match &after {
            Some((ts, _, _)) => options.from.max(*ts),
            None => options.from,
        };
        windows_between(&row, lower, options.to, store.now_ms())?
    };

    let read = async {
        let mut collected: Vec<StoredPoint> = Vec::new();
        let mut start = 0;
        while start < windows.len() && collected.len() <= limit {
            let end = (start + WINDOW_CONCURRENCY).min(windows.len());
            let batch = &windows[start..end];
            start = end;
            let pages = futures::future::join_all(
                batch.iter().map(|window| window_points(store, &row.id, *window)),
            )
            .await;
            for page in pages {
                let mut page = page?;
                if descending {
                    page.reverse();
                }
                for point in page {
                    if point.ts < options.from || point.ts >= options.to {
                        continue;
                    }
                    if let Some((ts, src, idx)) = &after {
                        let position = compare_stored_points(
                            (point.ts, point.src.as_str(), point.idx),
                            (*ts, src.as_str(), *idx),
                        );
                        let skip = if descending {
                            position != std::cmp::Ordering::Less
                        } else {
                            position != std::cmp::Ordering::Greater
                        };
                        if skip {
                            continue;
                        }
                    }
                    if !matches_all(&point.public(), &options.where_) {
                        continue;
                    }
                    collected.push(point);
                }
            }
        }
        let more = collected.len() > limit;
        collected.truncate(limit);
        let next_cursor = if more { collected.last().map(encode_cursor) } else { None };
        Ok(ReadResult { points: collected.iter().map(|p| p.public()).collect(), next_cursor })
    };
    with_deadline(read, SERIES_READ_DEADLINE_MS, "Series read").await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn names_and_keys() {
        let key = chunk_key("sid", 3_600_000, 42);
        assert_eq!(key, "series/sid/000000003600000/c-000000000000042.tsc.br");
        assert_eq!(object_name(&key), "c-000000000000042");
        assert!(is_chunk(&key));
        assert_eq!(object_stamp("c-000000000000042"), 42);
        let segment = "series/sid/000000003600000/s-000000000000007-abc.tsc.br";
        assert!(!is_chunk(segment));
        assert_eq!(object_name(segment), "s-000000000000007-abc");
        assert_eq!(object_stamp(&object_name(segment)), 7);
    }

    #[test]
    fn validates_points() {
        let ok = validate_point(&json!({"ts": 5, "type": "t", "fields": {"a": 1, "b": null}})).unwrap();
        assert_eq!(ok.ts, 5);
        assert_eq!(ok.fields.len(), 1);
        assert!(validate_point(&json!({"ts": 1.5, "type": "t"})).is_err());
        assert!(validate_point(&json!({"ts": 1, "type": ""})).is_err());
        assert!(validate_point(&json!({"ts": 1, "type": "t", "fields": [1]})).is_err());
        assert!(validate_point(&json!({"ts": 1, "type": "t", "fields": {"ts": 1}})).is_err());
        assert!(validate_point(&json!({"ts": 1, "type": "t", "fields": {"a": [1]}})).is_err());
        assert!(validate_point(&json!({"ts": 1, "type": "t", "fields": {"1bad": 1}})).is_err());
    }

    #[test]
    fn cursors() {
        let (ts, src, idx) = decode_cursor("100:s-1-x:3").unwrap();
        assert_eq!((ts, src.as_str(), idx), (100, "s-1-x", 3));
        assert!(decode_cursor("nope").is_err());
        assert!(decode_cursor("1::2").is_err());
    }

    #[test]
    fn windows_floor_for_negative_times() {
        let row = SeriesRow {
            id: "i".into(),
            name: "n".into(),
            kind: "log".into(),
            document_id: None,
            window_seconds: 10,
            retention_days: None,
            compact_after_segments: 20,
            compacting_at: None,
            oldest_window: Some(0),
            point_count: 0,
            byte_count: 0,
            created_at: 0,
            updated_at: 0,
            created_by: "u".into(),
        };
        assert_eq!(window_of(&row, 25_000), 20_000);
        assert_eq!(window_of(&row, -1), -10_000);
    }
}
