use std::collections::{HashMap, HashSet};
use std::time::SystemTime;

use crate::blob::StoredFileInfo;
use crate::db::SpaceStore;
use crate::canvas::base::*;
use crate::{Error, Result};

pub const GC_AGE_MS: u64 = 60 * 60 * 1000;

fn warn(message: &str) {
    eprintln!("[canvas] {message}");
}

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

    pub fn insert(&mut self, key: String, value: V) {
        match self.index.get(&key) {
            Some(i) => self.entries[*i].1 = value,
            None => {
                self.index.insert(key.clone(), self.entries.len());
                self.entries.push((key, value));
            }
        }
    }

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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SegmentInfo {
    pub key: String,
    pub first_seq: u64,
    pub last_seq: u64,
    pub size: u64,
}

#[derive(Debug, Clone)]
struct RecordLocation {
    seq: u64,
    blob: String,
    offset: u64,
    length: u64,
}

/// A canvas as committed to storage: its base plus the segments written after
/// it. Live canvases are owned by the server process, which may hold edits
/// it has not flushed yet; the core only ever reads, never caches, and never
/// writes a canvas through this.
pub struct CommittedCanvas {
    store: SpaceStore,
    base: CanvasBase,
    /// Segment records per object, oldest first.
    segments: OrderedMap<Vec<RecordLocation>>,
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
            warn(&format!(
                "segment {} overlaps the base's covered seq {}; loading it anyway",
                segment.key, covered_seq
            ));
        }
    }
    Ok(live)
}

pub async fn open_committed_canvas(s: &SpaceStore, document_id: &str) -> Result<CommittedCanvas> {
    let key = canvas_base_key(s, document_id).await?;
    let base = read_canvas_base(s, &key).await?;
    let listed = list_segments(s, document_id).await?;
    let mut segments: OrderedMap<Vec<RecordLocation>> = OrderedMap::new();
    for segment in live_segments(&listed, base.header.covered_seq)? {
        let mut reader = blob_records(s, &segment.key, PREAMBLE_BYTES, segment.size).await?;
        while let Some(record) = reader.next().await? {
            if record.kind != RECORD_OBJECT {
                continue;
            }
            let summary = decode_object_summary(&record.payload)?;
            let location = RecordLocation {
                seq: summary.seq,
                blob: segment.key.clone(),
                offset: record.offset,
                length: record.bytes.len() as u64,
            };
            match segments.get_mut(&summary.id) {
                Some(locations) => {
                    locations.push(location);
                    locations.sort_by_key(|l| l.seq);
                }
                None => segments.insert(summary.id, vec![location]),
            }
        }
    }
    Ok(CommittedCanvas { store: s.clone(), base, segments })
}

async fn base_records_of(
    base: &CanvasBase,
    s: &SpaceStore,
    ids: &[String],
) -> Result<HashMap<String, Vec<u8>>> {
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
    let mut found: HashMap<String, Vec<u8>> = HashMap::new();
    for (offset, record) in bytes {
        if let Some(id) = candidates.get(&offset) {
            let summary = decode_object_summary(record_payload(&record)?)?;
            if &summary.id == id {
                found.insert(id.clone(), record);
            }
        }
    }
    Ok(found)
}

async fn read_locations(s: &SpaceStore, locations: &[RecordLocation]) -> Result<Vec<Vec<u8>>> {
    let mut result: Vec<Vec<u8>> = vec![Vec::new(); locations.len()];
    let mut blob_order: Vec<String> = Vec::new();
    let mut by_blob: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, location) in locations.iter().enumerate() {
        if !by_blob.contains_key(&location.blob) {
            blob_order.push(location.blob.clone());
        }
        by_blob.entry(location.blob.clone()).or_default().push(i);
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

fn merge_records(id: &str, records: &[&[u8]]) -> Result<CanvasObject> {
    if records.is_empty() {
        return Err(Error::Other(format!("No records for canvas object {id}")));
    }
    let mut object = create_object(id);
    for bytes in records {
        let record = decode_object_payload(record_payload(bytes)?)?;
        apply_record(&mut object, &record.groups, &record.body)?;
    }
    Ok(object)
}

async fn merged_objects(canvas: &CommittedCanvas, ids: &[String]) -> Result<Vec<CanvasObject>> {
    let from_base = base_records_of(&canvas.base, &canvas.store, ids).await?;
    let mut all: Vec<RecordLocation> = Vec::new();
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    for id in ids {
        let start = all.len();
        all.extend(canvas.segments.get(id).into_iter().flatten().cloned());
        ranges.push((start, all.len()));
    }
    let segment_bytes = read_locations(&canvas.store, &all).await?;
    let mut merged: Vec<CanvasObject> = Vec::new();
    for (i, id) in ids.iter().enumerate() {
        let mut records: Vec<&[u8]> = Vec::new();
        if let Some(bytes) = from_base.get(id) {
            records.push(bytes.as_slice());
        }
        let (from, to) = ranges[i];
        records.extend(segment_bytes[from..to].iter().map(Vec::as_slice));
        if !records.is_empty() {
            merged.push(merge_records(id, &records)?);
        }
    }
    Ok(merged)
}

pub async fn read_all_canvas_objects(canvas: &CommittedCanvas) -> Result<Vec<CanvasObject>> {
    let mut objects: Vec<CanvasObject> = Vec::new();
    let offsets = &canvas.base.tree.offsets;
    if !offsets.is_empty() {
        let mut reader =
            blob_records(&canvas.store, &canvas.base.key, offsets[0], canvas.base.size).await?;
        while let Some(record) = reader.next().await? {
            let id = decode_object_summary(&record.payload)?.id;
            if canvas.segments.contains_key(&id) {
                continue;
            }
            objects.push(merge_records(&id, &[record.bytes.as_slice()])?);
        }
    }
    let ids: Vec<String> = canvas.segments.keys().cloned().collect();
    for chunk in ids.chunks(256) {
        for object in merged_objects(canvas, chunk).await? {
            if !object_deleted(&object) {
                objects.push(object);
            }
        }
    }
    Ok(objects)
}

pub async fn read_base_objects(s: &SpaceStore, key: &str) -> Result<Vec<CanvasObject>> {
    let base = read_canvas_base(s, key).await?;
    let mut objects: Vec<CanvasObject> = Vec::new();
    if base.tree.offsets.is_empty() {
        return Ok(objects);
    }
    let mut reader = blob_records(s, key, base.tree.offsets[0], base.size).await?;
    while let Some(record) = reader.next().await? {
        let id = decode_object_summary(&record.payload)?.id;
        objects.push(merge_records(&id, &[record.bytes.as_slice()])?);
    }
    Ok(objects)
}

pub async fn commit_base_key(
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
                crate::params![to, change_seq, s.now_secs(), document_id, from],
                |r| r.string(0),
            )
            .await?;
        Ok(!rows.is_empty())
    })
    .await
}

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
}
