//! The server side of the canvas object store: one working set per open canvas
//! holding the `seq` counter, the records not yet flushed and the segment map,
//! never the objects themselves. Port of `server/src/db/space/canvasStore.ts`.
//!
//! Deviations from the TS: promise chains (`appending`, `flushing`, `compacting`)
//! are async mutexes; async generators are callbacks (`load_canvas` takes an
//! `emit` closure); a `RecordLocation` also carries its object `id`, since the
//! pending buffer and the segment map hold copies rather than shared objects.
//! Callers must pass a store that is not inside a transaction to
//! [`canvas_working_set`], because the working set keeps it.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::SystemTime;

use bytes::Bytes;
use futures::StreamExt;
use serde_json::Value;
use tokio::sync::OnceCell;

use crate::blob::{ByteRange, StoredFileInfo};
use crate::db::SpaceStore;
use crate::canvas::base::*;
use crate::{Error, Result};
use crate::wire;
use crate::time;

/// Flush once this much is pending.
pub const FLUSH_BYTES: u64 = 64 * 1024;
/// Flush this long after the oldest pending record.
pub const FLUSH_DELAY_MS: u64 = 1000;
/// Input records one compaction chunk reads at a time.
const CHUNK_BYTES: u64 = 8 * 1024 * 1024;
const SEGMENT_MERGE_COUNT: usize = 4;
const SEGMENT_MERGE_RATIO: u64 = 2;
const REWRITE_RATIO: f64 = 0.25;
const REWRITE_MIN_BYTES: u64 = 1024 * 1024;
/// Garbage is deleted only after this long, which covers open reads and a rewrite's commit.
pub const GC_AGE_MS: u64 = 60 * 60 * 1000;

const MAX_ID_LENGTH: usize = 256;
const MAX_REFS: usize = 64;
const MAX_RECORD_BYTES: usize = 4 * 1024 * 1024;

fn warn(message: &str) {
    eprintln!("[canvas] {message}");
}

// ---------------------------------------------------------------------------
// Insertion-ordered map
// ---------------------------------------------------------------------------

/// A string-keyed map that iterates in first-insertion order, like a JS `Map`.
#[derive(Debug, Clone)]
pub struct OrderedMap<V> {
    entries: Vec<(String, V)>,
    index: HashMap<String, usize>,
}

impl<V> Default for OrderedMap<V> {
    fn default() -> Self {
        Self { entries: Vec::new(), index: HashMap::new() }
    }
}

impl<V> OrderedMap<V> {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn get(&self, key: &str) -> Option<&V> {
        self.index.get(key).map(|i| &self.entries[*i].1)
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut V> {
        match self.index.get(key) {
            Some(i) => Some(&mut self.entries[*i].1),
            None => None,
        }
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.index.contains_key(key)
    }

    /// Sets `key`; an existing key keeps its position.
    pub fn insert(&mut self, key: String, value: V) {
        match self.index.get(&key) {
            Some(i) => self.entries[*i].1 = value,
            None => {
                self.index.insert(key.clone(), self.entries.len());
                self.entries.push((key, value));
            }
        }
    }

    /// Removes every key in `keys`.
    pub fn remove_all(&mut self, keys: &HashSet<String>) {
        if keys.is_empty() {
            return;
        }
        self.entries.retain(|(k, _)| !keys.contains(k));
        self.index.clear();
        for (i, (k, _)) in self.entries.iter().enumerate() {
            self.index.insert(k.clone(), i);
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = (&String, &V)> {
        self.entries.iter().map(|(k, v)| (k, v))
    }

    pub fn iter_mut(&mut self) -> impl Iterator<Item = (&String, &mut V)> {
        self.entries.iter_mut().map(|(k, v)| (&*k, v))
    }

    pub fn keys(&self) -> impl Iterator<Item = &String> {
        self.entries.iter().map(|(k, _)| k)
    }

    pub fn values(&self) -> impl Iterator<Item = &V> {
        self.entries.iter().map(|(_, v)| v)
    }
}

// ---------------------------------------------------------------------------
// Working set
// ---------------------------------------------------------------------------

/// Where one record lives: a blob, or the pending buffer while `bytes` is set.
#[derive(Debug, Clone)]
pub struct RecordLocation {
    /// The object the record belongs to (not in the TS: it shares the object instead).
    pub id: String,
    pub seq: u64,
    pub blob: Option<String>,
    pub offset: u64,
    pub length: u64,
    pub bytes: Option<Vec<u8>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SegmentInfo {
    pub key: String,
    pub first_seq: u64,
    pub last_seq: u64,
    pub size: u64,
}

/// An object with records in the live segments or the pending buffer.
#[derive(Debug, Clone)]
pub struct SegmentMapEntry {
    /// The summary of its record with the highest `seq`.
    pub summary: ObjectSummary,
    pub locations: Vec<RecordLocation>,
}

/// The mutable part of a working set.
#[derive(Debug)]
pub struct CanvasState {
    /// Names this working set; a new one after a crash or a restore.
    pub epoch: String,
    /// The last `seq` handed out.
    pub seq: u64,
    pub base: Arc<CanvasBase>,
    /// The base header's bounds, grown by every record since.
    pub bounds: BBox,
    /// Live segments, by `first_seq`.
    pub segments: Vec<SegmentInfo>,
    /// Records not yet flushed, by `seq`.
    pub pending: Vec<RecordLocation>,
    pub map: OrderedMap<SegmentMapEntry>,
    /// Referenced id -> ids of map objects whose latest summary names it.
    pub reverse: HashMap<String, Vec<String>>,
}

pub struct CanvasWorkingSet {
    pub store: SpaceStore,
    pub document_id: String,
    state: Mutex<CanvasState>,
    /// Serializes appends, so `seq` follows the order frames were accepted in.
    appending: tokio::sync::Mutex<()>,
    /// One flush at a time, so segments commit in `seq` order.
    flushing: tokio::sync::Mutex<()>,
    /// One compaction at a time.
    compacting: tokio::sync::Mutex<()>,
}

impl CanvasWorkingSet {
    fn new(store: SpaceStore, document_id: &str, state: CanvasState) -> Self {
        Self {
            store,
            document_id: document_id.to_owned(),
            state: Mutex::new(state),
            appending: tokio::sync::Mutex::new(()),
            flushing: tokio::sync::Mutex::new(()),
            compacting: tokio::sync::Mutex::new(()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, CanvasState> {
        self.state.lock().expect("canvas state poisoned")
    }

    pub fn epoch(&self) -> String {
        self.lock().epoch.clone()
    }

    pub fn seq(&self) -> u64 {
        self.lock().seq
    }

    pub fn bounds(&self) -> BBox {
        self.lock().bounds
    }

    pub fn base(&self) -> Arc<CanvasBase> {
        self.lock().base.clone()
    }

    pub fn segments(&self) -> Vec<SegmentInfo> {
        self.lock().segments.clone()
    }
}

type Slot = Arc<OnceCell<Arc<CanvasWorkingSet>>>;

fn registry() -> &'static Mutex<HashMap<String, Slot>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, Slot>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn working_set_key(space_id: &str, document_id: &str) -> String {
    format!("{space_id}:{document_id}")
}

/// The canvas's working set, opened on first use; concurrent first calls share one open.
pub async fn canvas_working_set(s: &SpaceStore, document_id: &str) -> Result<Arc<CanvasWorkingSet>> {
    let key = working_set_key(&s.space_id, document_id);
    let slot: Slot = {
        let mut map = registry().lock().expect("registry poisoned");
        map.entry(key).or_insert_with(|| Arc::new(OnceCell::new())).clone()
    };
    let ws = slot
        .get_or_try_init(|| async {
            open_canvas_working_set(s, document_id).await.map(Arc::new)
        })
        .await?;
    Ok(ws.clone())
}

/// Forgets the working set; callers flush first.
pub fn drop_canvas_working_set(space_id: &str, document_id: &str) {
    registry().lock().expect("registry poisoned").remove(&working_set_key(space_id, document_id));
}

pub fn open_canvas_working_set_keys() -> Vec<String> {
    registry()
        .lock()
        .expect("registry poisoned")
        .iter()
        .filter(|(_, slot)| slot.initialized())
        .map(|(key, _)| key.clone())
        .collect()
}

pub async fn canvas_base_key(s: &SpaceStore, document_id: &str) -> Result<String> {
    let row = s
        .db
        .query_opt(
            "SELECT content_key FROM document WHERE id = ?",
            crate::params![document_id],
            |r| r.opt_string(0),
        )
        .await?;
    match row {
        None => Err(Error::Other(format!("Canvas {document_id} does not exist"))),
        Some(Some(key)) if is_canvas_base_key(&key) => Ok(key),
        Some(_) => Err(Error::Other(format!(
            "Canvas {document_id} has no base; it was never migrated"
        ))),
    }
}

async fn list_segments(s: &SpaceStore, document_id: &str) -> Result<Vec<SegmentInfo>> {
    let prefix = format!("{}seg-", canvas_prefix(document_id));
    let files: Vec<StoredFileInfo> = crate::blob::list_all_files(&*s.blobs, &s.space_id, Some(prefix.clone())).await?;
    Ok(files
        .into_iter()
        .filter_map(|file| match parse_canvas_blob_key(&file.key) {
            Some(CanvasBlobName::Segment { first_seq, last_seq }) => {
                Some(SegmentInfo { key: file.key, first_seq, last_seq, size: file.size })
            }
            _ => None,
        })
        .collect())
}

/// Listed segments neither the base covers nor another listed segment contains.
fn live_segments(listed: &[SegmentInfo], covered_seq: u64) -> Result<Vec<SegmentInfo>> {
    let mut live: Vec<SegmentInfo> = Vec::new();
    for (i, segment) in listed.iter().enumerate() {
        if segment.last_seq <= covered_seq {
            continue;
        }
        let contained = listed.iter().enumerate().any(|(j, other)| {
            j != i
                && other.first_seq <= segment.first_seq
                && other.last_seq >= segment.last_seq
                && (other.first_seq != segment.first_seq || other.last_seq != segment.last_seq)
        });
        if !contained {
            live.push(segment.clone());
        }
    }
    live.sort_by_key(|segment| segment.first_seq);
    for segment in &live {
        if segment.first_seq <= covered_seq {
            return Err(Error::Other(format!(
                "Segment {} straddles the base's covered seq {covered_seq}",
                segment.key
            )));
        }
    }
    Ok(live)
}

fn unlink_refs(state: &mut CanvasState, summary: &ObjectSummary) {
    for reference in &summary.refs {
        let empty = match state.reverse.get_mut(reference) {
            Some(ids) => {
                ids.retain(|id| id != &summary.id);
                ids.is_empty()
            }
            None => false,
        };
        if empty {
            state.reverse.remove(reference);
        }
    }
}

fn index_record(state: &mut CanvasState, summary: ObjectSummary, location: RecordLocation) {
    let id = summary.id.clone();
    if let Some(entry) = state.map.get_mut(&id) {
        if entry.summary.seq > summary.seq {
            entry.locations.push(location);
            entry.locations.sort_by_key(|l| l.seq);
            return;
        }
    }
    let previous = state.map.get(&id).map(|entry| entry.summary.clone());
    if let Some(previous) = previous {
        unlink_refs(state, &previous);
    }
    match state.map.get_mut(&id) {
        Some(entry) => {
            entry.summary = summary.clone();
            entry.locations.push(location);
        }
        None => {
            state.map.insert(
                id.clone(),
                SegmentMapEntry { summary: summary.clone(), locations: vec![location] },
            );
        }
    }
    for reference in &summary.refs {
        let ids = state.reverse.entry(reference.clone()).or_default();
        if !ids.contains(&id) {
            ids.push(id.clone());
        }
    }
}

/// Builds a working set: reads the base's tables and streams the live segments once.
pub async fn open_canvas_working_set(s: &SpaceStore, document_id: &str) -> Result<CanvasWorkingSet> {
    let key = canvas_base_key(s, document_id).await?;
    let base = read_canvas_base(s, &key).await?;
    let listed = list_segments(s, document_id).await?;
    let state = working_set_over(s, base, &listed).await?;
    Ok(CanvasWorkingSet::new(s.clone(), document_id, state))
}

async fn working_set_over(
    s: &SpaceStore,
    base: CanvasBase,
    listed: &[SegmentInfo],
) -> Result<CanvasState> {
    let segments = live_segments(listed, base.header.covered_seq)?;
    let mut state = CanvasState {
        epoch: uuid::Uuid::new_v4().to_string(),
        seq: segments.last().map(|s| s.last_seq).unwrap_or(base.header.covered_seq),
        bounds: base.header.bounds,
        base: Arc::new(base),
        segments: segments.clone(),
        pending: Vec::new(),
        map: OrderedMap::new(),
        reverse: HashMap::new(),
    };
    for segment in &segments {
        let mut reader = blob_records(s, &segment.key, PREAMBLE_BYTES, segment.size).await?;
        while let Some(record) = reader.next().await? {
            if record.kind != RECORD_OBJECT {
                continue;
            }
            let summary = decode_object_summary(&record.payload)?;
            let location = RecordLocation {
                id: summary.id.clone(),
                seq: summary.seq,
                blob: Some(segment.key.clone()),
                offset: record.offset,
                length: record.bytes.len() as u64,
                bytes: None,
            };
            if !summary.deleted {
                state.bounds = union_bbox(Some(state.bounds), Some(summary.bbox)).unwrap_or(state.bounds);
            }
            index_record(&mut state, summary, location);
        }
    }
    Ok(state)
}

/// Records of base `base` whose id is among `ids`, verified by reading them:
/// id -> (offset, record bytes).
async fn base_offsets_of(
    base: &CanvasBase,
    s: &SpaceStore,
    ids: &[String],
) -> Result<HashMap<String, (u64, Vec<u8>)>> {
    let mut candidates: HashMap<u64, String> = HashMap::new();
    for id in ids {
        for offset in lookup_offsets(&base.ids, id_hash(id)) {
            candidates.insert(offset, id.clone());
        }
    }
    let mut spans: Vec<Span> = Vec::new();
    for offset in candidates.keys() {
        spans.push(Span { offset: *offset, length: base_record_length(base, *offset)? });
    }
    let bytes = read_spans(s, &base.key, &spans).await?;
    let mut found: HashMap<String, (u64, Vec<u8>)> = HashMap::new();
    for (offset, record) in bytes {
        if let Some(id) = candidates.get(&offset) {
            let summary = decode_object_summary(record_payload(&record)?)?;
            if &summary.id == id {
                found.insert(id.clone(), (offset, record));
            }
        }
    }
    Ok(found)
}

fn validate_summary(summary: &ObjectSummary, payload_length: usize) -> Result<()> {
    if summary.id.is_empty() || summary.id.chars().count() > MAX_ID_LENGTH {
        return Err(Error::invalid("Invalid canvas object id"));
    }
    if summary.refs.len() > MAX_REFS
        || summary.refs.iter().any(|r| r.chars().count() > MAX_ID_LENGTH)
    {
        return Err(Error::invalid("Invalid canvas object refs"));
    }
    if payload_length > MAX_RECORD_BYTES {
        return Err(Error::invalid("Canvas record too large"));
    }
    assert_bbox(&summary.bbox)
}

fn parse_incoming(record: &[u8]) -> Result<(Vec<u8>, ObjectSummary)> {
    if record.first() != Some(&RECORD_OBJECT) {
        return Err(Error::invalid("Not an object record"));
    }
    let payload = record_payload(record)?.to_vec();
    let summary = decode_object_summary(&payload)?;
    validate_summary(&summary, payload.len())?;
    decode_object_payload(&payload)?;
    Ok((payload, summary))
}

/// Orders a frame's `object` records: each gets the next `seq` and goes to the
/// pending buffer. Drops malformed records and records without `full` for ids
/// that exist in neither the map nor the base. Returns the accepted records,
/// encoded with their `seq`, for the broadcast.
pub async fn append_canvas_records(
    ws: &CanvasWorkingSet,
    records: &[Vec<u8>],
) -> Result<Vec<Vec<u8>>> {
    let _appending = ws.appending.lock().await;
    let mut parsed: Vec<(Vec<u8>, ObjectSummary)> = Vec::new();
    for record in records {
        match parse_incoming(record) {
            Ok(item) => parsed.push(item),
            Err(error) => warn(&format!(
                "Dropped an invalid canvas record ({}/{}): {error}",
                ws.store.space_id, ws.document_id
            )),
        }
    }
    let (base, unknown): (Arc<CanvasBase>, Vec<String>) = {
        let state = ws.lock();
        let unknown = parsed
            .iter()
            .filter(|(_, summary)| !summary.full && !state.map.contains_key(&summary.id))
            .map(|(_, summary)| summary.id.clone())
            .collect();
        (state.base.clone(), unknown)
    };
    let in_base = if unknown.is_empty() {
        HashMap::new()
    } else {
        base_offsets_of(&base, &ws.store, &unknown).await?
    };
    let mut accepted: Vec<Vec<u8>> = Vec::new();
    for (payload, summary) in parsed {
        let mut state = ws.lock();
        if !summary.full && !state.map.contains_key(&summary.id) && !in_base.contains_key(&summary.id) {
            warn(&format!(
                "Dropped a canvas record for an unknown object {} ({}/{})",
                summary.id, ws.store.space_id, ws.document_id
            ));
            continue;
        }
        state.seq += 1;
        let seq = state.seq;
        let bytes = encode_record(RECORD_OBJECT, &with_seq(&payload, seq)?);
        let location = RecordLocation {
            id: summary.id.clone(),
            seq,
            blob: None,
            offset: 0,
            length: bytes.len() as u64,
            bytes: Some(bytes.clone()),
        };
        state.pending.push(location.clone());
        let mut indexed = summary.clone();
        indexed.seq = seq;
        index_record(&mut state, indexed, location);
        if !summary.deleted {
            state.bounds = union_bbox(Some(state.bounds), Some(summary.bbox)).unwrap_or(state.bounds);
        }
        accepted.push(bytes);
    }
    Ok(accepted)
}

pub fn pending_bytes(ws: &CanvasWorkingSet) -> u64 {
    ws.lock().pending.iter().map(|l| l.length).sum()
}

#[derive(Debug, Clone)]
pub struct FlushResult {
    pub seq: u64,
    pub bounds: BBox,
}

/// Writes the pending records as one segment. Returns the flushed `seq` and the
/// bounds, or `None` when nothing was pending. A failed write leaves the
/// records pending, to be retried under the same name.
pub async fn flush_canvas(ws: &CanvasWorkingSet) -> Result<Option<FlushResult>> {
    let _flushing = ws.flushing.lock().await;
    let (batch, epoch) = {
        let state = ws.lock();
        (state.pending.clone(), state.epoch.clone())
    };
    if batch.is_empty() {
        return Ok(None);
    }
    let first = batch[0].seq;
    let last = batch[batch.len() - 1].seq;
    let key = segment_key(&ws.document_id, first, last);
    let mut writer = ByteWriter::new();
    writer.raw(&preamble());
    let mut offsets: Vec<u64> = Vec::with_capacity(batch.len());
    for location in &batch {
        offsets.push(writer.len());
        writer.raw(location.bytes.as_deref().unwrap_or(&[]));
    }
    let size = writer.len();
    ws.store.blobs.put(&ws.store.space_id, &key, Bytes::from(writer.finish())).await?;
    let mut state = ws.lock();
    // A restore while the write ran covered these records; the segment is garbage.
    if state.epoch != epoch {
        return Ok(None);
    }
    for (i, flushed) in batch.iter().enumerate() {
        if let Some(entry) = state.map.get_mut(&flushed.id) {
            for location in entry.locations.iter_mut() {
                if location.seq == flushed.seq && location.bytes.is_some() {
                    location.blob = Some(key.clone());
                    location.offset = offsets[i];
                    location.bytes = None;
                }
            }
        }
    }
    let count = batch.len().min(state.pending.len());
    state.pending.drain(..count);
    state.segments.push(SegmentInfo { key, first_seq: first, last_seq: last, size });
    Ok(Some(FlushResult { seq: last, bounds: state.bounds }))
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/// A load's view of the working set, taken when it starts.
struct CanvasReadView {
    store: SpaceStore,
    epoch: String,
    seq: u64,
    base: Arc<CanvasBase>,
    segments: Vec<SegmentInfo>,
    pending: Vec<RecordLocation>,
    map: OrderedMap<SegmentMapEntry>,
    reverse: HashMap<String, Vec<String>>,
}

fn read_view(ws: &CanvasWorkingSet) -> CanvasReadView {
    let state = ws.lock();
    CanvasReadView {
        store: ws.store.clone(),
        epoch: state.epoch.clone(),
        seq: state.seq,
        base: state.base.clone(),
        segments: state.segments.clone(),
        pending: state.pending.clone(),
        map: state.map.clone(),
        reverse: state.reverse.clone(),
    }
}

/// The bytes of each location, in order, grouped by blob with coalesced ranges.
async fn read_locations(s: &SpaceStore, locations: &[RecordLocation]) -> Result<Vec<Vec<u8>>> {
    let mut result: Vec<Vec<u8>> = vec![Vec::new(); locations.len()];
    let mut blob_order: Vec<String> = Vec::new();
    let mut by_blob: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, location) in locations.iter().enumerate() {
        if let Some(bytes) = &location.bytes {
            result[i] = bytes.clone();
            continue;
        }
        let blob = match &location.blob {
            Some(blob) => blob.clone(),
            None => return Err(Error::Other("Canvas record has no location".to_owned())),
        };
        if !by_blob.contains_key(&blob) {
            blob_order.push(blob.clone());
        }
        by_blob.entry(blob).or_default().push(i);
    }
    for blob in blob_order {
        let indices = &by_blob[&blob];
        let spans: Vec<Span> = indices
            .iter()
            .map(|i| Span { offset: locations[*i].offset, length: locations[*i].length })
            .collect();
        let bytes = read_spans(s, &blob, &spans).await?;
        for i in indices {
            match bytes.get(&locations[*i].offset) {
                Some(record) => result[*i] = record.clone(),
                None => return Err(Error::Other(format!("Canvas record missing in {blob}"))),
            }
        }
    }
    Ok(result)
}

/// A query of `POST .../canvas`.
#[derive(Debug, Clone, Default)]
pub struct CanvasLoadQuery {
    pub view: Option<BBox>,
    pub ids: Option<Vec<String>>,
    pub since: Option<u64>,
    pub epoch: Option<String>,
}

/// Why `since` cannot be answered from the records: another epoch, or a base
/// rewrite past it. Returned as `Error::Conflict` (`CanvasCatchUpError` in TS).
pub fn assert_can_catch_up(ws: &CanvasWorkingSet, query: &CanvasLoadQuery) -> Result<()> {
    let since = match query.since {
        Some(since) => since,
        None => return Ok(()),
    };
    let state = ws.lock();
    if query.epoch.as_deref() != Some(state.epoch.as_str()) || state.base.header.covered_seq > since {
        return Err(Error::Conflict("Cannot catch up; reload the canvas".to_owned()));
    }
    Ok(())
}

struct ObjectBytes {
    id: String,
    refs: Vec<String>,
    bytes: Vec<Vec<u8>>,
}

fn send_batch(
    records: Vec<ObjectBytes>,
    sent: &mut OrderedMap<Vec<String>>,
    emit: &mut (dyn FnMut(Vec<u8>) + Send),
) {
    for record in records {
        if sent.contains_key(&record.id) {
            continue;
        }
        sent.insert(record.id.clone(), record.refs.clone());
        for bytes in record.bytes {
            emit(bytes);
        }
    }
}

/// Streams a load response through `emit`: a preamble and a `cursor`, then for
/// every matching object its base record and its segment records, which the
/// client merges.
pub async fn load_canvas(
    ws: &CanvasWorkingSet,
    query: &CanvasLoadQuery,
    emit: &mut (dyn FnMut(Vec<u8>) + Send),
) -> Result<()> {
    assert_can_catch_up(ws, query)?;
    let view = read_view(ws);
    emit(preamble());
    emit(encode_cursor_record(&view.epoch));

    if let Some(since) = query.since {
        return catch_up(&view, since, emit).await;
    }
    if query.view.is_none() && query.ids.is_none() {
        return everything(&view, emit).await;
    }

    let mut sent: OrderedMap<Vec<String>> = OrderedMap::new();

    if let Some(rect) = &query.view {
        let hits: Vec<u64> = query_rtree(&view.base.tree, rect)
            .into_iter()
            .map(|leaf| view.base.tree.offsets[leaf])
            .collect();
        let mut spans: Vec<Span> = Vec::new();
        for offset in &hits {
            spans.push(Span { offset: *offset, length: base_record_length(&view.base, *offset)? });
        }
        let records = read_spans(&view.store, &view.base.key, &spans).await?;
        for offset in &hits {
            let bytes = match records.get(offset) {
                Some(bytes) => bytes,
                None => continue,
            };
            let summary = decode_object_summary(record_payload(bytes)?)?;
            // An object with segment records matches by its latest summary instead.
            if view.map.contains_key(&summary.id) || sent.contains_key(&summary.id) {
                continue;
            }
            sent.insert(summary.id.clone(), summary.refs.clone());
            emit(bytes.clone());
        }
        let map_hits: Vec<String> = view
            .map
            .iter()
            .filter(|(_, entry)| !entry.summary.deleted && bbox_intersects(&entry.summary.bbox, rect))
            .map(|(id, _)| id.clone())
            .collect();
        let batch = object_records(&view, &map_hits, false).await?;
        send_batch(batch, &mut sent, emit);
    }

    if let Some(ids) = &query.ids {
        let named: Vec<String> = ids.iter().filter(|id| !sent.contains_key(id)).cloned().collect();
        let found = object_records(&view, &named, true).await?;
        let found_ids: HashSet<String> = found.iter().map(|r| r.id.clone()).collect();
        send_batch(found, &mut sent, emit);
        for id in &named {
            if found_ids.contains(id) {
                continue;
            }
            // Gone for good: a base rewrite dropped it. The client drops it too.
            sent.insert(id.clone(), Vec::new());
            emit(encode_object_record(&ObjectRecord {
                id: id.clone(),
                seq: view.seq,
                bbox: [0.0, 0.0, 0.0, 0.0],
                refs: Vec::new(),
                deleted: true,
                full: false,
                groups: Vec::new(),
                body: Vec::new(),
            })?);
        }
    }

    // Referencing, transitively: a client holding an object holds what references it.
    let mut frontier: Vec<String> = sent.keys().cloned().collect();
    while !frontier.is_empty() {
        let referencing = referencing_records(&view, &frontier, &sent).await?;
        frontier = referencing.iter().map(|r| r.id.clone()).collect();
        send_batch(referencing, &mut sent, emit);
    }

    // Referenced, one hop: a client holding a connector holds its endpoints.
    let mut endpoints: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (_, refs) in sent.iter() {
        for reference in refs {
            if !sent.contains_key(reference) && seen.insert(reference.clone()) {
                endpoints.push(reference.clone());
            }
        }
    }
    let batch = object_records(&view, &endpoints, false).await?;
    send_batch(batch, &mut sent, emit);
    Ok(())
}

/// Each object's base record and segment records. Deleted objects only with `deleted`.
async fn object_records(
    view: &CanvasReadView,
    ids: &[String],
    deleted: bool,
) -> Result<Vec<ObjectBytes>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let live: Vec<String> = ids
        .iter()
        .filter(|id| match view.map.get(id) {
            None => true,
            Some(entry) => deleted || !entry.summary.deleted,
        })
        .cloned()
        .collect();
    let from_base = base_offsets_of(&view.base, &view.store, &live).await?;
    let mut locations: Vec<RecordLocation> = Vec::new();
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    for id in &live {
        let start = locations.len();
        if let Some(entry) = view.map.get(id) {
            locations.extend(entry.locations.iter().cloned());
        }
        ranges.push((start, locations.len()));
    }
    let segment_bytes = read_locations(&view.store, &locations).await?;
    let mut out: Vec<ObjectBytes> = Vec::new();
    for (i, id) in live.iter().enumerate() {
        let entry = view.map.get(id);
        let base = from_base.get(id);
        if entry.is_none() && base.is_none() {
            continue;
        }
        let mut bytes: Vec<Vec<u8>> = Vec::new();
        if let Some((_, record)) = base {
            bytes.push(record.clone());
        }
        let (from, to) = ranges[i];
        for record in &segment_bytes[from..to] {
            bytes.push(record.clone());
        }
        let refs = match (entry, base) {
            (Some(entry), _) => entry.summary.refs.clone(),
            (None, Some((_, record))) => decode_object_summary(record_payload(record)?)?.refs,
            (None, None) => Vec::new(),
        };
        out.push(ObjectBytes { id: id.clone(), refs, bytes });
    }
    Ok(out)
}

/// Live objects referencing any of `ids` that were not sent yet.
async fn referencing_records(
    view: &CanvasReadView,
    ids: &[String],
    sent: &OrderedMap<Vec<String>>,
) -> Result<Vec<ObjectBytes>> {
    let mut candidates: Vec<String> = Vec::new();
    let mut candidate_set: HashSet<String> = HashSet::new();
    let mut base_offsets: Vec<u64> = Vec::new();
    let mut offset_set: HashSet<u64> = HashSet::new();
    for id in ids {
        for offset in lookup_offsets(&view.base.refs, id_hash(id)) {
            if offset_set.insert(offset) {
                base_offsets.push(offset);
            }
        }
        if let Some(referencing) = view.reverse.get(id) {
            for r in referencing {
                if candidate_set.insert(r.clone()) {
                    candidates.push(r.clone());
                }
            }
        }
    }
    let targets: HashSet<&String> = ids.iter().collect();
    let mut spans: Vec<Span> = Vec::new();
    for offset in &base_offsets {
        spans.push(Span { offset: *offset, length: base_record_length(&view.base, *offset)? });
    }
    let records = read_spans(&view.store, &view.base.key, &spans).await?;
    for offset in &base_offsets {
        let bytes = match records.get(offset) {
            Some(bytes) => bytes,
            None => continue,
        };
        let summary = decode_object_summary(record_payload(bytes)?)?;
        if view.map.contains_key(&summary.id) {
            continue;
        }
        if summary.refs.iter().any(|r| targets.contains(r)) && candidate_set.insert(summary.id.clone()) {
            candidates.push(summary.id);
        }
    }
    let fresh: Vec<String> = candidates.into_iter().filter(|id| !sent.contains_key(id)).collect();
    object_records(view, &fresh, false).await
}

/// Every record after `since`, from the segments and the pending buffer.
async fn catch_up(
    view: &CanvasReadView,
    since: u64,
    emit: &mut (dyn FnMut(Vec<u8>) + Send),
) -> Result<()> {
    for segment in &view.segments {
        if segment.last_seq <= since {
            continue;
        }
        let mut reader = blob_records(&view.store, &segment.key, PREAMBLE_BYTES, segment.size).await?;
        while let Some(record) = reader.next().await? {
            if decode_object_summary(&record.payload)?.seq > since {
                emit(record.bytes);
            }
        }
    }
    for location in &view.pending {
        if location.seq > since {
            if let Some(bytes) = &location.bytes {
                emit(bytes.clone());
            }
        }
    }
    Ok(())
}

/// Every live object: the base front to back, then the objects with segment records.
async fn everything(view: &CanvasReadView, emit: &mut (dyn FnMut(Vec<u8>) + Send)) -> Result<()> {
    let offsets = &view.base.tree.offsets;
    if !offsets.is_empty() {
        let mut reader = blob_records(&view.store, &view.base.key, offsets[0], view.base.size).await?;
        while let Some(record) = reader.next().await? {
            if view.map.contains_key(&decode_object_summary(&record.payload)?.id) {
                continue;
            }
            emit(record.bytes);
        }
    }
    let ids: Vec<String> = view
        .map
        .iter()
        .filter(|(_, entry)| !entry.summary.deleted)
        .map(|(id, _)| id.clone())
        .collect();
    for chunk in ids.chunks(256) {
        for record in object_records(view, chunk, false).await? {
            for bytes in record.bytes {
                emit(bytes);
            }
        }
    }
    Ok(())
}

/// One object merged from its records, with the summary of the latest.
#[derive(Debug, Clone)]
pub struct MergedObject {
    pub object: CanvasObject,
    pub summary: ObjectSummary,
    pub full: bool,
    pub base_offset: Option<u64>,
}

fn merge_records(id: &str, records: &[&[u8]]) -> Result<MergedObject> {
    let mut object = create_object(id);
    let mut summary: Option<ObjectSummary> = None;
    let mut full = false;
    for bytes in records {
        let record = decode_object_payload(record_payload(bytes)?)?;
        apply_record(&mut object, &record.groups, &record.body)?;
        full = full || record.full;
        let replace = match &summary {
            None => true,
            Some(current) => record.seq >= current.seq,
        };
        if replace {
            summary = Some(record.summary());
        }
    }
    match summary {
        Some(summary) => Ok(MergedObject { object, summary, full, base_offset: None }),
        None => Err(Error::Other(format!("No records for canvas object {id}"))),
    }
}

/// Merges each object from its base record and its segment records, those in
/// `segments` only when given, the pending buffer included otherwise.
async fn merged_objects(
    s: &SpaceStore,
    base: &CanvasBase,
    map: &OrderedMap<SegmentMapEntry>,
    ids: &[String],
    segments: Option<&HashSet<String>>,
) -> Result<OrderedMap<MergedObject>> {
    let from_base = base_offsets_of(base, s, ids).await?;
    let mut all: Vec<RecordLocation> = Vec::new();
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    for id in ids {
        let start = all.len();
        if let Some(entry) = map.get(id) {
            for location in &entry.locations {
                let keep = match segments {
                    None => true,
                    Some(set) => location.blob.as_ref().map(|b| set.contains(b)).unwrap_or(false),
                };
                if keep {
                    all.push(location.clone());
                }
            }
        }
        ranges.push((start, all.len()));
    }
    let segment_bytes = read_locations(s, &all).await?;
    let mut merged: OrderedMap<MergedObject> = OrderedMap::new();
    for (i, id) in ids.iter().enumerate() {
        let base_entry = from_base.get(id);
        let mut records: Vec<&[u8]> = Vec::new();
        if let Some((_, bytes)) = base_entry {
            records.push(bytes.as_slice());
        }
        let (from, to) = ranges[i];
        for bytes in &segment_bytes[from..to] {
            records.push(bytes.as_slice());
        }
        if records.is_empty() {
            continue;
        }
        let mut result = merge_records(id, &records)?;
        result.base_offset = base_entry.map(|(offset, _)| *offset);
        merged.insert(id.clone(), result);
    }
    Ok(merged)
}

/// The state of each object as merged now, deleted ones included.
pub async fn read_canvas_objects(
    ws: &CanvasWorkingSet,
    ids: &[String],
) -> Result<HashMap<String, CanvasObject>> {
    let view = read_view(ws);
    let merged = merged_objects(&view.store, &view.base, &view.map, ids, None).await?;
    Ok(merged.iter().map(|(id, entry)| (id.clone(), entry.object.clone())).collect())
}

/// Every live object, merged; the whole canvas in memory, for describe, export and search.
pub async fn read_all_canvas_objects(ws: &CanvasWorkingSet) -> Result<Vec<CanvasObject>> {
    let view = read_view(ws);
    let mut objects: Vec<CanvasObject> = Vec::new();
    let offsets = &view.base.tree.offsets;
    if !offsets.is_empty() {
        let mut reader = blob_records(&view.store, &view.base.key, offsets[0], view.base.size).await?;
        while let Some(record) = reader.next().await? {
            let id = decode_object_summary(&record.payload)?.id;
            if view.map.contains_key(&id) {
                continue;
            }
            objects.push(merge_records(&id, &[record.bytes.as_slice()])?.object);
        }
    }
    let ids: Vec<String> = view.map.keys().cloned().collect();
    for chunk in ids.chunks(256) {
        let merged = merged_objects(&view.store, &view.base, &view.map, chunk, None).await?;
        for entry in merged.values() {
            if !object_deleted(&entry.object) {
                objects.push(entry.object.clone());
            }
        }
    }
    Ok(objects)
}

/// Every object of a base alone, as a revision holds it; segments never apply.
pub async fn read_base_objects(s: &SpaceStore, key: &str) -> Result<Vec<CanvasObject>> {
    let base = read_canvas_base(s, key).await?;
    let mut objects: Vec<CanvasObject> = Vec::new();
    if base.tree.offsets.is_empty() {
        return Ok(objects);
    }
    let mut reader = blob_records(s, key, base.tree.offsets[0], base.size).await?;
    while let Some(record) = reader.next().await? {
        let id = decode_object_summary(&record.payload)?.id;
        objects.push(merge_records(&id, &[record.bytes.as_slice()])?.object);
    }
    Ok(objects)
}

// ---------------------------------------------------------------------------
// Compaction
// ---------------------------------------------------------------------------

/// Merges adjacent segments and rewrites the base when due; call after a flush.
pub async fn compact_canvas(ws: &CanvasWorkingSet) -> Result<()> {
    let _compacting = ws.compacting.lock().await;
    while merge_segments(ws).await? {}
    let (segment_bytes, base_size): (u64, u64) = {
        let state = ws.lock();
        (state.segments.iter().map(|s| s.size).sum(), state.base.size)
    };
    if segment_bytes as f64 > REWRITE_RATIO * base_size as f64 && segment_bytes >= REWRITE_MIN_BYTES {
        rewrite_base(ws).await?;
    }
    Ok(())
}

/// Flushes and rewrites the base so it covers every broadcast op; returns its key.
pub async fn canvas_revision_base(ws: &CanvasWorkingSet) -> Result<String> {
    flush_canvas(ws).await?;
    {
        let _compacting = ws.compacting.lock().await;
        rewrite_base(ws).await?;
    }
    Ok(ws.lock().base.key.clone())
}

/// Index of ranges of `lengths`, each at most `CHUNK_BYTES` (a single item may exceed it).
fn chunk_ranges(lengths: &[u64]) -> Vec<std::ops::Range<usize>> {
    let mut ranges = Vec::new();
    let mut start = 0usize;
    let mut size = 0u64;
    for (i, length) in lengths.iter().enumerate() {
        if i > start && size + length > CHUNK_BYTES {
            ranges.push(start..i);
            start = i;
            size = 0;
        }
        size += length;
    }
    if start < lengths.len() {
        ranges.push(start..lengths.len());
    }
    ranges
}

struct MergeItem {
    id: String,
    key: u64,
    locations: Vec<RecordLocation>,
    length: u64,
}

/// Size-tiered: merges the first 4 adjacent segments within 2x of each other
/// into one, record per id. Returns whether it merged.
async fn merge_segments(ws: &CanvasWorkingSet) -> Result<bool> {
    let segments = ws.lock().segments.clone();
    let mut start: Option<usize> = None;
    if segments.len() >= SEGMENT_MERGE_COUNT {
        for i in 0..=(segments.len() - SEGMENT_MERGE_COUNT) {
            let sizes: Vec<u64> =
                segments[i..i + SEGMENT_MERGE_COUNT].iter().map(|s| s.size).collect();
            let max = sizes.iter().copied().max().unwrap_or(0);
            let min = sizes.iter().copied().min().unwrap_or(0);
            if max <= SEGMENT_MERGE_RATIO * min {
                start = Some(i);
                break;
            }
        }
    }
    let start = match start {
        Some(start) => start,
        None => return Ok(false),
    };
    let window = &segments[start..start + SEGMENT_MERGE_COUNT];
    let keys: HashSet<String> = window.iter().map(|s| s.key.clone()).collect();
    let (epoch, view_map) = {
        let state = ws.lock();
        (state.epoch.clone(), state.map.clone())
    };
    let mut items: Vec<MergeItem> = Vec::new();
    for (id, entry) in view_map.iter() {
        let locations: Vec<RecordLocation> = entry
            .locations
            .iter()
            .filter(|l| l.blob.as_ref().map(|b| keys.contains(b)).unwrap_or(false))
            .cloned()
            .collect();
        if locations.is_empty() {
            continue;
        }
        let length = locations.iter().map(|l| l.length).sum();
        items.push(MergeItem {
            id: id.clone(),
            key: hilbert_key(&entry.summary.bbox),
            locations,
            length,
        });
    }
    items.sort_by(|a, b| compare_hilbert(a.key, &a.id, b.key, &b.id));
    let first_seq = window[0].first_seq;
    let last_seq = window[window.len() - 1].last_seq;
    let key = segment_key(&ws.document_id, first_seq, last_seq);
    let lengths: Vec<u64> = items.iter().map(|i| i.length).collect();
    let ranges = chunk_ranges(&lengths);

    type Written = (u64, HashMap<String, RecordLocation>);
    let result: Arc<Mutex<Option<Written>>> = Arc::new(Mutex::new(None));
    let result_in = result.clone();
    let store = ws.store.clone();
    let blob_key = key.clone();
    put_blob_stream(&ws.store, &key, None, move |sink| async move {
        sink.send(preamble()).await?;
        let mut size = PREAMBLE_BYTES;
        let mut written: HashMap<String, RecordLocation> = HashMap::new();
        for range in ranges {
            let chunk = &items[range];
            let locations: Vec<RecordLocation> =
                chunk.iter().flat_map(|item| item.locations.iter().cloned()).collect();
            let bytes = read_locations(&store, &locations).await?;
            let mut cursor = 0usize;
            for item in chunk {
                let count = item.locations.len();
                let slices: Vec<&[u8]> =
                    bytes[cursor..cursor + count].iter().map(|b| b.as_slice()).collect();
                cursor += count;
                let merged = merge_records(&item.id, &slices)?;
                let record = encode_object_record(&ObjectRecord {
                    id: merged.summary.id.clone(),
                    seq: merged.summary.seq,
                    bbox: merged.summary.bbox,
                    refs: merged.summary.refs.clone(),
                    deleted: merged.summary.deleted,
                    full: merged.full,
                    groups: state_to_groups(&merged.object.properties),
                    body: merged.object.body.clone().unwrap_or_default(),
                })?;
                written.insert(
                    item.id.clone(),
                    RecordLocation {
                        id: item.id.clone(),
                        seq: merged.summary.seq,
                        blob: Some(blob_key.clone()),
                        offset: size,
                        length: record.len() as u64,
                        bytes: None,
                    },
                );
                size += record.len() as u64;
                sink.send(record).await?;
            }
        }
        *result_in.lock().expect("merge result poisoned") = Some((size, written));
        Ok::<(), Error>(())
    })
    .await?;
    let (size, written) = match result.lock().expect("merge result poisoned").take() {
        Some(done) => done,
        None => return Err(Error::Other("Canvas segment merge produced nothing".to_owned())),
    };

    let mut state = ws.lock();
    if state.epoch != epoch {
        return Ok(false);
    }
    for (id, location) in written {
        if let Some(entry) = state.map.get_mut(&id) {
            let mut locations: Vec<RecordLocation> = entry
                .locations
                .iter()
                .filter(|l| !l.blob.as_ref().map(|b| keys.contains(b)).unwrap_or(false))
                .cloned()
                .collect();
            locations.push(location);
            locations.sort_by_key(|l| l.seq);
            entry.locations = locations;
        }
    }
    let mut next: Vec<SegmentInfo> = Vec::new();
    next.extend(
        state.segments.iter().filter(|s| !keys.contains(&s.key) && s.first_seq < first_seq).cloned(),
    );
    next.push(SegmentInfo { key, first_seq, last_seq, size });
    next.extend(
        state.segments.iter().filter(|s| !keys.contains(&s.key) && s.first_seq > last_seq).cloned(),
    );
    state.segments = next;
    Ok(true)
}

/// Points the row at `to`, only while it still names `from`.
async fn commit_base_key(
    s: &SpaceStore,
    document_id: &str,
    from: &str,
    to: &str,
) -> Result<bool> {
    let (document_id, from, to) = (document_id.to_owned(), from.to_owned(), to.to_owned());
    s.tx(move |tx| async move {
        let change_seq = crate::space::change_seq::next_change_seq(&tx).await?;
        let rows = tx
            .db
            .query_all(
                "UPDATE document SET content_key = ?, content = '', change_seq = ?, updated_at = ? \
                 WHERE id = ? AND content_key = ? RETURNING id",
                crate::params![to, change_seq, time::now_secs(), document_id, from],
                |r| r.string(0),
            )
            .await?;
        Ok(!rows.is_empty())
    })
    .await
}

fn endpoints_missing(objects: &HashMap<String, CanvasObject>) -> Vec<String> {
    let mut missing: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for object in objects.values() {
        for reference in object_refs(object) {
            if !objects.contains_key(&reference) && seen.insert(reference.clone()) {
                missing.push(reference);
            }
        }
    }
    missing
}

struct Planned {
    entry: BaseEntry,
    from_fold: bool,
    offset: u64,
}

struct ChangedItem {
    id: String,
    bbox: BBox,
    key: u64,
    length: u64,
}

/// Folds the live segments into a new base: the changed objects are merged
/// (in memory, not through a fold file), then the old base's unchanged records
/// and the folded ones are streamed out in Hilbert order behind fresh tables.
async fn rewrite_base(ws: &CanvasWorkingSet) -> Result<()> {
    let view = read_view(ws);
    let covered = view.segments.clone();
    if covered.is_empty() {
        return Ok(());
    }
    let s = &ws.store;
    let epoch = view.epoch.clone();
    let base = view.base.clone();
    let covered_seq = covered[covered.len() - 1].last_seq;
    let covered_keys: HashSet<String> = covered.iter().map(|s| s.key.clone()).collect();

    // 1. The changed objects, and the connectors referencing them, transitively.
    let mut changed: OrderedMap<BBox> = OrderedMap::new();
    for (id, entry) in view.map.iter() {
        if entry.locations.iter().any(|l| l.blob.as_ref().map(|b| covered_keys.contains(b)).unwrap_or(false)) {
            changed.insert(id.clone(), entry.summary.bbox);
        }
    }
    let mut frontier: Vec<String> = changed.keys().cloned().collect();
    while !frontier.is_empty() {
        let mut next: Vec<String> = Vec::new();
        let mut offsets: Vec<u64> = Vec::new();
        let mut offset_set: HashSet<u64> = HashSet::new();
        for id in &frontier {
            for offset in lookup_offsets(&base.refs, id_hash(id)) {
                if offset_set.insert(offset) {
                    offsets.push(offset);
                }
            }
            if let Some(referencing) = view.reverse.get(id) {
                for r in referencing {
                    if !changed.contains_key(r) {
                        let bbox = match view.map.get(r) {
                            Some(entry) => entry.summary.bbox,
                            None => return Err(Error::Other(format!("Canvas object {r} is not mapped"))),
                        };
                        changed.insert(r.clone(), bbox);
                        next.push(r.clone());
                    }
                }
            }
        }
        let targets: HashSet<&String> = frontier.iter().collect();
        let mut spans: Vec<Span> = Vec::new();
        for offset in &offsets {
            spans.push(Span { offset: *offset, length: base_record_length(&base, *offset)? });
        }
        let records = read_spans(s, &base.key, &spans).await?;
        for offset in &offsets {
            let bytes = match records.get(offset) {
                Some(bytes) => bytes,
                None => continue,
            };
            let summary = decode_object_summary(record_payload(bytes)?)?;
            if changed.contains_key(&summary.id) || !summary.refs.iter().any(|r| targets.contains(r)) {
                continue;
            }
            let bbox = view.map.get(&summary.id).map(|e| e.summary.bbox).unwrap_or(summary.bbox);
            changed.insert(summary.id.clone(), bbox);
            next.push(summary.id);
        }
        frontier = next;
    }

    // 2.-3. Fold the changed objects, in Hilbert order.
    let mut ordered: Vec<ChangedItem> = changed
        .iter()
        .map(|(id, bbox)| ChangedItem {
            id: id.clone(),
            bbox: *bbox,
            key: hilbert_key(bbox),
            length: view
                .map
                .get(id)
                .map(|e| e.locations.iter().map(|l| l.length).sum::<u64>())
                .unwrap_or(0)
                + 1024,
        })
        .collect();
    ordered.sort_by(|a, b| compare_hilbert(a.key, &a.id, b.key, &b.id));
    let mut removed_base_offsets: HashSet<u64> = HashSet::new();
    let mut folded: Vec<BaseEntry> = Vec::new();
    let mut fold_records: Vec<Vec<u8>> = Vec::new();
    let lengths: Vec<u64> = ordered.iter().map(|i| i.length).collect();
    for range in chunk_ranges(&lengths) {
        let chunk = &ordered[range];
        let ids: Vec<String> = chunk.iter().map(|i| i.id.clone()).collect();
        let merged = merged_objects(s, &base, &view.map, &ids, Some(&covered_keys)).await?;
        // A connector's route needs its endpoints, read for their geometry only.
        let mut geometry: HashMap<String, CanvasObject> =
            merged.iter().map(|(id, entry)| (id.clone(), entry.object.clone())).collect();
        let mut missing = endpoints_missing(&geometry);
        while !missing.is_empty() {
            let hop = merged_objects(s, &base, &view.map, &missing, Some(&covered_keys)).await?;
            for (id, entry) in hop.iter() {
                geometry.insert(id.clone(), entry.object.clone());
            }
            for id in &missing {
                if !geometry.contains_key(id) {
                    geometry.insert(id.clone(), create_object(id));
                }
            }
            missing = endpoints_missing(&geometry);
        }
        let lookup = |id: &str| {
            geometry.get(id).filter(|o| !o.properties.is_empty() && !object_deleted(o))
        };
        for item in chunk {
            let entry = match merged.get(&item.id) {
                Some(entry) => entry,
                None => continue,
            };
            if let Some(offset) = entry.base_offset {
                removed_base_offsets.insert(offset);
            }
            if object_deleted(&entry.object) {
                continue;
            }
            let bbox = union_bbox(Some(entry.summary.bbox), object_bounds(&entry.object, &lookup))
                .unwrap_or(entry.summary.bbox);
            let refs = object_refs(&entry.object);
            let record = encode_object_record(&ObjectRecord {
                id: item.id.clone(),
                seq: covered_seq,
                bbox,
                refs: refs.clone(),
                deleted: false,
                full: true,
                groups: state_to_groups(&entry.object.properties),
                body: match &entry.object.body {
                    Some(body) => compact_body(body)?,
                    None => Vec::new(),
                },
            })?;
            folded.push(BaseEntry {
                hash: id_hash(&item.id),
                ref_hashes: refs.iter().map(|r| id_hash(r)).collect(),
                bbox,
                key: item.key,
                length: record.len() as u64,
            });
            fold_records.push(record);
        }
    }
    let _ = ordered.iter().map(|i| i.bbox).count();

    // 4. Output order: unchanged records by their stored key, then the fold, merged.
    let mut ref_hashes_by_offset: HashMap<u64, Vec<u64>> = HashMap::new();
    for i in 0..base.refs.offsets.len() {
        ref_hashes_by_offset.entry(base.refs.offsets[i]).or_default().push(base.refs.hashes[i]);
    }
    let mut unchanged: Vec<Planned> = Vec::new();
    for leaf in 0..base.tree.offsets.len() {
        let offset = base.tree.offsets[leaf];
        if removed_base_offsets.contains(&offset) {
            continue;
        }
        let boxes = &base.tree.levels[0];
        let hash = match base.hash_by_offset.get(&offset) {
            Some(hash) => *hash,
            None => return Err(Error::Other(format!("No id hash for base record at {offset}"))),
        };
        unchanged.push(Planned {
            entry: BaseEntry {
                hash,
                ref_hashes: ref_hashes_by_offset.get(&offset).cloned().unwrap_or_default(),
                bbox: [
                    boxes[leaf * 4] as f64,
                    boxes[leaf * 4 + 1] as f64,
                    boxes[leaf * 4 + 2] as f64,
                    boxes[leaf * 4 + 3] as f64,
                ],
                key: base.tree.keys[leaf],
                length: base_record_length(&base, offset)?,
            },
            from_fold: false,
            offset,
        });
    }
    let mut plan: Vec<Planned> = Vec::with_capacity(unchanged.len() + folded.len());
    let mut unchanged_iter = unchanged.into_iter().peekable();
    let mut folded_iter = folded.into_iter().peekable();
    loop {
        let take_unchanged = match (unchanged_iter.peek(), folded_iter.peek()) {
            (None, None) => break,
            (Some(_), None) => true,
            (None, Some(_)) => false,
            (Some(u), Some(f)) => u.entry.key <= f.key,
        };
        if take_unchanged {
            if let Some(item) = unchanged_iter.next() {
                plan.push(item);
            }
        } else if let Some(entry) = folded_iter.next() {
            plan.push(Planned { entry, from_fold: true, offset: 0 });
        }
    }
    let bounds = plan.iter().fold(None, |box_, p| union_bbox(box_, Some(p.entry.bbox)));
    let base_plan = CanvasBasePlan {
        covered_seq,
        bounds: bounds.unwrap_or([0.0, 0.0, 0.0, 0.0]),
        entries: plan.iter().map(|p| p.entry.clone()).collect(),
    };
    let marks: Vec<(bool, u64)> = plan.iter().map(|p| (p.from_fold, p.offset)).collect();

    // 5. Stream the new base from the old one and the fold.
    let store = ws.store.clone();
    let old_base = base.clone();
    let rewritten = write_canvas_base_with(
        s,
        &new_base_key(&ws.document_id),
        &base_plan,
        move |sink| async move {
            let mut from_base = if old_base.tree.offsets.is_empty() {
                None
            } else {
                Some(blob_records(&store, &old_base.key, old_base.tree.offsets[0], old_base.size).await?)
            };
            let mut fold_iter = fold_records.into_iter();
            for (from_fold, offset) in marks {
                if from_fold {
                    let record = fold_iter
                        .next()
                        .ok_or_else(|| Error::Other("Canvas fold ended early".to_owned()))?;
                    sink.send_record(record).await?;
                    continue;
                }
                let reader = from_base
                    .as_mut()
                    .ok_or_else(|| Error::Other("Canvas base ended early".to_owned()))?;
                loop {
                    match reader.next().await? {
                        None => return Err(Error::Other("Canvas base ended early".to_owned())),
                        Some(record) => {
                            if record.offset == offset {
                                sink.send_record(record.bytes).await?;
                                break;
                            }
                        }
                    }
                }
            }
            Ok::<(), Error>(())
        },
    )
    .await?;

    // 6. Commit, conditional on the base being unchanged: a restore since discards this.
    if !commit_base_key(s, &ws.document_id, &base.key, &rewritten.key).await? {
        return Ok(());
    }
    let mut state = ws.lock();
    if state.epoch != epoch {
        return Ok(());
    }
    let mut grown = rewritten.header.bounds;
    state.base = Arc::new(rewritten);
    state.segments.retain(|segment| !covered_keys.contains(&segment.key));
    let mut dropped: HashSet<String> = HashSet::new();
    let mut dropped_summaries: Vec<ObjectSummary> = Vec::new();
    for (id, entry) in state.map.iter_mut() {
        entry.locations.retain(|l| !l.blob.as_ref().map(|b| covered_keys.contains(b)).unwrap_or(false));
        if entry.locations.is_empty() {
            dropped.insert(id.clone());
            dropped_summaries.push(entry.summary.clone());
        } else if !entry.summary.deleted {
            grown = union_bbox(Some(grown), Some(entry.summary.bbox)).unwrap_or(grown);
        }
    }
    for summary in &dropped_summaries {
        unlink_refs(&mut state, summary);
    }
    state.map.remove_all(&dropped);
    state.bounds = grown;
    Ok(())
}

/// Replaces the canvas with a revision's base: a copy whose covered `seq` is
/// the last one handed out, so every existing segment is covered. Starts a new
/// epoch; the caller broadcasts `CanvasReload`.
pub async fn restore_canvas_base(ws: &CanvasWorkingSet, revision_base_key: &str) -> Result<()> {
    // In the append queue, so no record is ordered between the copy and the new epoch.
    let _appending = ws.appending.lock().await;
    let s = &ws.store;
    let source = read_canvas_base(s, revision_base_key).await?;
    let key = new_base_key(&ws.document_id);
    let mut header = ByteWriter::new();
    header.raw(&preamble());
    let mut source_header = source.header.clone();
    source_header.covered_seq = ws.lock().seq;
    header.raw(&encode_record(RECORD_HEADER, &encode_header_payload(&source_header)));
    let start = PREAMBLE_BYTES + HEADER_RECORD_BYTES;
    let rest = if source.size > start {
        match s
            .blobs
            .read_stream(&s.space_id, revision_base_key, Some(ByteRange { start, end: source.size - 1 }))
            .await?
        {
            Some(stream) => Some(stream),
            None => {
                return Err(Error::Other(format!(
                    "Canvas base {revision_base_key} is missing from storage"
                )))
            }
        }
    } else {
        None
    };
    put_blob_stream(s, &key, None, move |sink| async move {
        sink.send(header.finish()).await?;
        if let Some(mut rest) = rest {
            while let Some(chunk) = rest.next().await {
                sink.send(chunk?.to_vec()).await?;
            }
        }
        Ok::<(), Error>(())
    })
    .await?;
    let current = ws.lock().base.key.clone();
    if !commit_base_key(s, &ws.document_id, &current, &key).await? {
        return Err(Error::Other("The canvas changed while it was being restored".to_owned()));
    }
    let base = read_canvas_base(s, &key).await?;
    let listed = list_segments(s, &ws.document_id).await?;
    let fresh = working_set_over(s, base, &listed).await?;
    *ws.lock() = fresh;
    Ok(())
}

/// Deletes a canvas's garbage an hour after it became garbage: covered
/// segments, bases neither the row nor a revision names, finished folds.
pub async fn collect_canvas_garbage(s: &SpaceStore, document_id: &str) -> Result<usize> {
    let current = canvas_base_key(s, document_id).await?;
    let base = read_canvas_base(s, &current).await?;
    let snapshots = s
        .db
        .query_all(
            "SELECT snapshot FROM revision WHERE document_id = ?",
            crate::params![document_id],
            |r| Ok(r.opt_blob(0)?.unwrap_or_default()),
        )
        .await?;
    let mut named: HashSet<String> = HashSet::new();
    named.insert(current);
    for snapshot in snapshots {
        named.insert(String::from_utf8_lossy(&snapshot).into_owned());
    }
    let listed = crate::blob::list_all_files(&*s.blobs, &s.space_id, Some(canvas_prefix(document_id))).await?;
    let mut segments: Vec<SegmentInfo> = Vec::new();
    for file in &listed {
        if let Some(CanvasBlobName::Segment { first_seq, last_seq }) = parse_canvas_blob_key(&file.key) {
            segments.push(SegmentInfo { key: file.key.clone(), first_seq, last_seq, size: file.size });
        }
    }
    let live: HashSet<String> = live_segments(&segments, base.header.covered_seq)?
        .into_iter()
        .map(|s| s.key)
        .collect();
    let mut deleted = 0usize;
    for file in &listed {
        let age_ms = SystemTime::now()
            .duration_since(file.updated_at)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        if age_ms < GC_AGE_MS {
            continue;
        }
        let garbage = match parse_canvas_blob_key(&file.key) {
            Some(CanvasBlobName::Base) => !named.contains(&file.key),
            Some(CanvasBlobName::Fold) => true,
            Some(CanvasBlobName::Segment { .. }) => !live.contains(&file.key),
            None => false,
        };
        if !garbage {
            continue;
        }
        s.blobs.delete(&s.space_id, &file.key).await?;
        deleted += 1;
    }
    Ok(deleted)
}

// ---------------------------------------------------------------------------
// Snapshot writes: port of `writeCanvasSnapshot` (realtime/canvasEdits.ts)
// ---------------------------------------------------------------------------

/// The server's Lamport clock: its own writer, one counter for every canvas it
/// edits (`createClock` in TS).
struct ServerClock {
    writer: String,
    counter: u64,
}

fn server_clock() -> &'static Mutex<ServerClock> {
    static CLOCK: OnceLock<Mutex<ServerClock>> = OnceLock::new();
    CLOCK.get_or_init(|| {
        Mutex::new(ServerClock { writer: format!("{:016x}", rand::random::<u64>()), counter: 0 })
    })
}

/// `max(clock, highest counter in the object) + 1`, under the server's writer.
fn next_server_group(state: &PropertyState, entries: Vec<(String, PropertyValue)>) -> PropertyGroup {
    let highest = state.iter().map(|(_, entry)| entry.counter).max().unwrap_or(0);
    let mut clock = server_clock().lock().expect("server clock poisoned");
    clock.counter = clock.counter.max(highest) + 1;
    PropertyGroup { counter: clock.counter, writer: clock.writer.clone(), entries }
}

/// `sameValue`: bytes compare by content, everything else by `JSON.stringify`.
fn same_value(a: Option<&PropertyValue>, b: Option<&PropertyValue>) -> bool {
    match (a, b) {
        (Some(PropertyValue::Bytes(x)), Some(PropertyValue::Bytes(y))) => x == y,
        (Some(PropertyValue::Bytes(_)), _) | (_, Some(PropertyValue::Bytes(_))) => false,
        _ => {
            let json = |v: Option<&PropertyValue>| wire::stringify(&v.map(|v| v.to_json()).unwrap_or(Value::Null));
            json(a) == json(b)
        }
    }
}

/// The update that replaces the body text of `state` with `text`
/// (`writeBodyMarkdown` diffed against the state before it).
///
/// `TODO(cross)`: like `body_from_markdown`, every blank-line separated block is
/// written as a plain `paragraph`; the TS renders markdown through the document
/// schema. Swap in the documents codec once it is wired for canvas bodies.
fn body_text_update(state: Option<&[u8]>, text: &str) -> Result<Vec<u8>> {
    use yrs::updates::decoder::Decode;
    use yrs::{Doc, ReadTxn, Transact, Update, XmlFragment};

    let doc = Doc::new();
    if let Some(state) = state {
        let mut txn = doc.transact_mut();
        let update = Update::decode_v1(state).map_err(yrs_error)?;
        txn.apply_update(update).map_err(yrs_error)?;
    }
    let fragment = doc.get_or_insert_xml_fragment(BODY_FIELD);
    let before = doc.transact().state_vector();
    {
        let mut txn = doc.transact_mut();
        let existing = fragment.len(&txn);
        if existing > 0 {
            fragment.remove_range(&mut txn, 0, existing);
        }
        write_body_paragraphs(&fragment, &mut txn, text);
    }
    let txn = doc.transact();
    Ok(txn.encode_diff_v1(&before))
}

fn snapshot_items(value: Option<&Value>, shape: bool) -> Result<Vec<FlattenedItem>> {
    let mut items = Vec::new();
    if let Some(Value::Array(list)) = value {
        for item in list {
            let Value::Object(map) = item else { continue };
            if !matches!(map.get("id"), Some(Value::String(_))) {
                continue;
            }
            items.push(if shape { flatten_shape(map)? } else { flatten_stroke(map)? });
        }
    }
    Ok(items)
}

struct SnapshotWrite {
    group: Option<PropertyGroup>,
    body: Vec<u8>,
    full: bool,
}

/// Writes `next` (`{ shapes, strokes }` snapshot JSON) over the canvas: changed
/// keys, removed keys as `Null`, new objects whole, missing ones deleted, changed
/// text as body updates. Returns the ids it changed, once a flush covers them.
///
/// Headless deviation from TS: the records go straight into the working set
/// (`append_canvas_records` + `flush_canvas`) instead of through a realtime
/// room, so connected clients are not told; the consumer broadcasts if it has any.
pub async fn write_canvas_snapshot(
    s: &SpaceStore,
    document_id: &str,
    next: &Value,
) -> Result<Vec<String>> {
    let ws = canvas_working_set(s, document_id).await?;
    // The extensions' state is not in the snapshot, so a snapshot never deletes it.
    let mut current: OrderedMap<CanvasObject> = OrderedMap::new();
    for object in read_all_canvas_objects(&ws).await? {
        if object_type(&object).as_deref() != Some(EXTENSION_STATE_TYPE) {
            current.insert(object.id.clone(), object);
        }
    }
    let mut wanted = snapshot_items(next.get("shapes"), true)?;
    wanted.extend(snapshot_items(next.get("strokes"), false)?);
    // Ids that exist only as deleted objects come back with a write that beats their delete.
    let missing: Vec<String> =
        wanted.iter().filter(|f| current.get(&f.id).is_none()).map(|f| f.id.clone()).collect();
    let revived = read_canvas_objects(&ws, &missing).await?;

    let mut writes: Vec<(String, SnapshotWrite)> = Vec::new();
    let mut merged: HashMap<String, CanvasObject> = HashMap::new();
    let mut merged_order: Vec<String> = Vec::new();
    for (id, object) in current.iter() {
        merged.insert(id.clone(), object.clone());
        merged_order.push(id.clone());
    }

    for flat in &wanted {
        let existing = current.get(&flat.id);
        let state = existing
            .cloned()
            .or_else(|| revived.get(&flat.id).cloned())
            .unwrap_or_else(|| create_object(&flat.id));
        let mut entries: Vec<(String, PropertyValue)> = match existing {
            Some(existing) => flat
                .entries
                .iter()
                .filter(|(key, value)| !same_value(read_property(&existing.properties, key), Some(value)))
                .cloned()
                .collect(),
            None => {
                let mut all = flat.entries.clone();
                all.push(("deleted".to_owned(), PropertyValue::Bool(false)));
                all
            }
        };
        if let Some(existing) = existing {
            let kept: HashSet<&String> = flat.entries.iter().map(|(key, _)| key).collect();
            for (key, entry) in existing.properties.iter() {
                if entry.value != PropertyValue::Null && !kept.contains(key) && key != "deleted" {
                    entries.push((key.clone(), PropertyValue::Null));
                }
            }
        }
        let text = flat.text.clone().unwrap_or_default();
        let body = if body_markdown(state.body.as_deref())? != text {
            body_text_update(state.body.as_deref(), &text)?
        } else {
            Vec::new()
        };
        if entries.is_empty() && body.is_empty() {
            continue;
        }
        let group = if entries.is_empty() { None } else { Some(next_server_group(&state.properties, entries)) };
        let mut after = create_object(&flat.id);
        after.properties = state.properties.clone();
        after.body = state.body.clone();
        let groups: Vec<PropertyGroup> = group.iter().cloned().collect();
        apply_record(&mut after, &groups, &body)?;
        if !merged.contains_key(&flat.id) {
            merged_order.push(flat.id.clone());
        }
        merged.insert(flat.id.clone(), after);
        writes.push((flat.id.clone(), SnapshotWrite { group, body, full: existing.is_none() }));
    }

    let wanted_ids: HashSet<&String> = wanted.iter().map(|f| &f.id).collect();
    for (id, object) in current.iter() {
        if wanted_ids.contains(id) {
            continue;
        }
        let group = next_server_group(
            &object.properties,
            vec![("deleted".to_owned(), PropertyValue::Bool(true))],
        );
        let mut after = create_object(id);
        after.properties = object.properties.clone();
        apply_record(&mut after, std::slice::from_ref(&group), &[])?;
        merged.insert(id.clone(), after);
        writes.push((id.clone(), SnapshotWrite { group: Some(group), body: Vec::new(), full: false }));
    }
    if writes.is_empty() {
        return Ok(Vec::new());
    }

    // Connectors attached to a changed object get a summary for their new route.
    let written: HashSet<String> = writes.iter().map(|(id, _)| id.clone()).collect();
    for id in &merged_order {
        let object = &merged[id];
        if written.contains(id) || object_deleted(object) {
            continue;
        }
        if object_refs(object).iter().any(|r| written.contains(r)) {
            writes.push((id.clone(), SnapshotWrite { group: None, body: Vec::new(), full: false }));
        }
    }

    let lookup = |id: &str| merged.get(id).filter(|object| !object_deleted(object));
    let mut records: Vec<Vec<u8>> = Vec::with_capacity(writes.len());
    for (id, write) in &writes {
        let object = &merged[id];
        let bbox = object_bounds(object, &lookup).unwrap_or([0.0, 0.0, 0.0, 0.0]);
        records.push(encode_object_record(&ObjectRecord {
            id: id.clone(),
            seq: 0,
            bbox,
            refs: object_refs(object),
            deleted: object_deleted(object),
            full: write.full,
            groups: write.group.iter().cloned().collect(),
            body: if write.full { object.body.clone().unwrap_or_default() } else { write.body.clone() },
        })?);
    }

    let accepted = append_canvas_records(&ws, &records).await?;
    if accepted.len() < records.len() {
        return Err(Error::Other(format!(
            "The canvas rejected {} of {} records",
            records.len() - accepted.len(),
            records.len()
        )));
    }
    // An edit the caller is told succeeded must survive a crash.
    flush_canvas(&ws).await?;
    Ok(writes.into_iter().map(|(id, _)| id).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn segment(first: u64, last: u64) -> SegmentInfo {
        SegmentInfo { key: format!("seg-{first}-{last}"), first_seq: first, last_seq: last, size: 10 }
    }

    #[test]
    fn live_segments_drop_covered_and_contained() {
        let listed = vec![segment(1, 3), segment(4, 6), segment(7, 9), segment(4, 9), segment(10, 10)];
        let live = live_segments(&listed, 3).unwrap();
        let ranges: Vec<(u64, u64)> = live.iter().map(|s| (s.first_seq, s.last_seq)).collect();
        assert_eq!(ranges, vec![(4, 9), (10, 10)]);
    }

    #[test]
    fn live_segments_reject_straddling() {
        assert!(live_segments(&[segment(2, 8)], 5).is_err());
    }

    #[test]
    fn ordered_map_keeps_first_position() {
        let mut map: OrderedMap<i32> = OrderedMap::new();
        map.insert("b".to_owned(), 1);
        map.insert("a".to_owned(), 2);
        map.insert("b".to_owned(), 3);
        let keys: Vec<&String> = map.keys().collect();
        assert_eq!(keys, vec!["b", "a"]);
        assert_eq!(map.get("b"), Some(&3));
        let mut gone = HashSet::new();
        gone.insert("b".to_owned());
        map.remove_all(&gone);
        assert_eq!(map.get("a"), Some(&2));
        assert_eq!(map.len(), 1);
    }

    #[test]
    fn chunks_split_on_size() {
        let lengths = [CHUNK_BYTES - 1, 5, 5, CHUNK_BYTES];
        assert_eq!(chunk_ranges(&lengths), vec![0..1, 1..3, 3..4]);
        assert!(chunk_ranges(&[]).is_empty());
    }
}
