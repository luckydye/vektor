//! Canvas blobs and base files. Port of `server/src/db/space/canvasBase.ts`.
//!
//! Besides the TS file's exports (naming, coalesced range reads, reading a base's
//! header and tables, streaming a new base out, writing a base from snapshot
//! JSON) this file holds the `.vcanvas` format layer the TS keeps under
//! `canvas/document/format/*` (varints, records, packed R-tree, id lookup
//! tables, Hilbert keys, per-key property merge, objects) because no other
//! module of the crate ports it. Encodings are byte-for-byte those of the TS.
//!
//! Deviations from the TS (all invisible on the wire):
//! * Numbers are `u64` / `f64`; offsets and sequence numbers are `u64`.
//! * Streams are fed through a bounded channel ([`put_blob_stream`]) instead of
//!   async generators.
//! * `TODO(cross)`: [`object_bounds`] approximates connector (`line`) routes by
//!   the polyline through their endpoints and `via` points, the TS routes
//!   (elbow, curve, outline clipping) live in the renderer which is not ported.
//!   Bounding boxes only drive the R-tree index, never object state.

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};

use bytes::Bytes;
use futures::StreamExt;
use regex::Regex;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;
use yrs::updates::decoder::Decode;
use yrs::{Doc, ReadTxn, StateVector, Transact, Update};

use crate::blob::{ByteRange, ByteStream};
use crate::db::SpaceStore;
use crate::documents::markdown::{nodes_to_markdown, render_message_markdown};
use crate::documents::schema::parse::html_to_doc;
use crate::documents::schema::y_decode::fragment_to_nodes;
use crate::documents::schema::y_encode::apply_doc_to_fragment;
use crate::{Error, Result};
use crate::wire;

// ---------------------------------------------------------------------------
// Constants and small types
// ---------------------------------------------------------------------------

/// World-space AABB as `[x0, y0, x1, y1]`.
pub type BBox = [f64; 4];

pub const MAGIC: [u8; 4] = [0x56, 0x43, 0x4e, 0x56]; // "VCNV"
pub const FORMAT_VERSION: u8 = 1;
pub const PREAMBLE_BYTES: u64 = 5;

pub const RECORD_HEADER: u8 = 0x01;
pub const RECORD_INDEX: u8 = 0x02;
pub const RECORD_IDS: u8 = 0x03;
pub const RECORD_REFS: u8 = 0x04;
pub const RECORD_OBJECT: u8 = 0x10;
pub const RECORD_CURSOR: u8 = 0x20;

const FLAG_DELETED: u8 = 1;
const FLAG_FULL: u8 = 2;

const TAG_NULL: u8 = 0;
const TAG_FALSE: u8 = 1;
const TAG_TRUE: u8 = 2;
const TAG_F64: u8 = 3;
const TAG_STRING: u8 = 4;
const TAG_BYTES: u8 = 5;
const TAG_JSON: u8 = 6;

/// Fixed width, so the offsets a header holds do not depend on its own length.
pub const HEADER_PAYLOAD_BYTES: u64 = 4 + 8 + 16 + 6 * 8;
/// Bytes of the header record, `kind | length | payload`.
pub const HEADER_RECORD_BYTES: u64 = 1 + 1 + HEADER_PAYLOAD_BYTES;

/// Ranges closer than this are read as one.
pub const RANGE_GAP_BYTES: u64 = 16 * 1024;

pub const NODE_SIZE: usize = 16;

/// The type of objects that are strokes rather than shapes.
pub const STROKE_TYPE: &str = "stroke";
/// The one object per canvas whose body is the extensions' shared Y.Doc.
pub const EXTENSION_STATE_ID: &str = "extension-state";
pub const EXTENSION_STATE_TYPE: &str = "extension-state";
/// The `XmlFragment` of a body doc the rich-text editor binds to.
pub const BODY_FIELD: &str = "text";
/// Writer 0 is reserved for migration.
pub const MIGRATION_WRITER: &str = "0000000000000000";
/// Ids pinned while building a body twice; the client ids of live edits are random.
const SNAPSHOT_BODY_CLIENT: u64 = 1;

fn invalid<T>(message: impl Into<String>) -> Result<T> {
    Err(Error::invalid(message))
}

// ---------------------------------------------------------------------------
// Byte codec
// ---------------------------------------------------------------------------

/// A growable little-endian byte buffer.
#[derive(Debug, Default, Clone)]
pub struct ByteWriter {
    pub bytes: Vec<u8>,
}

impl ByteWriter {
    pub fn new() -> Self {
        Self { bytes: Vec::new() }
    }

    pub fn len(&self) -> u64 {
        self.bytes.len() as u64
    }

    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }

    pub fn u8(&mut self, value: u8) {
        self.bytes.push(value);
    }

    pub fn u16(&mut self, value: u16) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub fn u32(&mut self, value: u32) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub fn u64(&mut self, value: u64) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub fn f32(&mut self, value: f32) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub fn f64(&mut self, value: f64) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    /// Unsigned LEB128.
    pub fn varint(&mut self, value: u64) {
        let mut rest = value;
        while rest >= 0x80 {
            self.bytes.push((rest & 0x7f) as u8 | 0x80);
            rest >>= 7;
        }
        self.bytes.push(rest as u8);
    }

    pub fn zigzag(&mut self, value: i64) {
        let encoded = if value < 0 { (-value as u64) * 2 - 1 } else { (value as u64) * 2 };
        self.varint(encoded);
    }

    pub fn raw(&mut self, bytes: &[u8]) {
        self.bytes.extend_from_slice(bytes);
    }

    pub fn bytes_field(&mut self, bytes: &[u8]) {
        self.varint(bytes.len() as u64);
        self.raw(bytes);
    }

    pub fn string(&mut self, value: &str) {
        self.bytes_field(value.as_bytes());
    }

    pub fn finish(self) -> Vec<u8> {
        self.bytes
    }
}

pub struct ByteReader<'a> {
    pub bytes: &'a [u8],
    pub offset: usize,
}

impl<'a> ByteReader<'a> {
    pub fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, offset: 0 }
    }

    pub fn done(&self) -> bool {
        self.offset >= self.bytes.len()
    }

    fn need(&self, count: usize) -> Result<()> {
        if self.offset + count > self.bytes.len() {
            return invalid("Truncated canvas record");
        }
        Ok(())
    }

    pub fn u8(&mut self) -> Result<u8> {
        self.need(1)?;
        let value = self.bytes[self.offset];
        self.offset += 1;
        Ok(value)
    }

    pub fn u16(&mut self) -> Result<u16> {
        let raw = self.raw(2)?;
        Ok(u16::from_le_bytes([raw[0], raw[1]]))
    }

    pub fn u32(&mut self) -> Result<u32> {
        let raw = self.raw(4)?;
        Ok(u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]))
    }

    pub fn u64(&mut self) -> Result<u64> {
        let raw = self.raw(8)?;
        let mut array = [0u8; 8];
        array.copy_from_slice(raw);
        Ok(u64::from_le_bytes(array))
    }

    pub fn f32(&mut self) -> Result<f32> {
        let raw = self.raw(4)?;
        Ok(f32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]))
    }

    pub fn f64(&mut self) -> Result<f64> {
        let raw = self.raw(8)?;
        let mut array = [0u8; 8];
        array.copy_from_slice(raw);
        Ok(f64::from_le_bytes(array))
    }

    pub fn varint(&mut self) -> Result<u64> {
        let mut value: u64 = 0;
        let mut shift: u32 = 0;
        loop {
            let byte = self.u8()?;
            value |= ((byte & 0x7f) as u64) << shift;
            if byte < 0x80 {
                return Ok(value);
            }
            shift += 7;
            if shift > 56 {
                return invalid("Varint too long");
            }
        }
    }

    pub fn zigzag(&mut self) -> Result<i64> {
        let value = self.varint()?;
        Ok(if value % 2 == 0 { (value / 2) as i64 } else { -(((value + 1) / 2) as i64) })
    }

    pub fn raw(&mut self, count: usize) -> Result<&'a [u8]> {
        self.need(count)?;
        let bytes = &self.bytes[self.offset..self.offset + count];
        self.offset += count;
        Ok(bytes)
    }

    pub fn bytes_field(&mut self) -> Result<&'a [u8]> {
        let length = self.varint()? as usize;
        self.raw(length)
    }

    pub fn string(&mut self) -> Result<String> {
        Ok(String::from_utf8_lossy(self.bytes_field()?).into_owned())
    }
}

/// Reads a varint at `offset` of `bytes`: `(value, length)`, or `None` when the bytes end first.
pub fn peek_varint(bytes: &[u8], offset: usize) -> Option<(u64, usize)> {
    let mut value: u64 = 0;
    let mut shift: u32 = 0;
    let mut i = offset;
    while i < bytes.len() {
        let byte = bytes[i];
        if shift < 64 {
            value |= ((byte & 0x7f) as u64) << shift;
        }
        if byte < 0x80 {
            return Some((value, i - offset + 1));
        }
        shift += 7;
        i += 1;
    }
    None
}

pub fn preamble() -> Vec<u8> {
    let mut writer = ByteWriter::new();
    writer.raw(&MAGIC);
    writer.u8(FORMAT_VERSION);
    writer.finish()
}

/// Asserts `bytes` start with the preamble this build reads.
pub fn assert_preamble(bytes: &[u8]) -> Result<()> {
    for i in 0..MAGIC.len() {
        if bytes.get(i) != Some(&MAGIC[i]) {
            return invalid("Not a canvas file");
        }
    }
    match bytes.get(MAGIC.len()) {
        Some(&FORMAT_VERSION) => Ok(()),
        other => invalid(format!("Unsupported canvas format version {other:?}")),
    }
}

/// `kind | length | payload`.
pub fn encode_record(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut writer = ByteWriter::new();
    writer.u8(kind);
    writer.varint(payload.len() as u64);
    writer.raw(payload);
    writer.finish()
}

/// The payload of the record whose bytes are `record`.
pub fn record_payload(record: &[u8]) -> Result<&[u8]> {
    let mut reader = ByteReader::new(record);
    reader.u8()?;
    reader.bytes_field()
}

// ---------------------------------------------------------------------------
// Property values, groups and the per-key merge
// ---------------------------------------------------------------------------

/// A property value: `Null` removes the key.
#[derive(Debug, Clone, PartialEq)]
pub enum PropertyValue {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Bytes(Vec<u8>),
    /// A JSON array or object.
    Json(Value),
}

impl PropertyValue {
    pub fn from_json(value: &Value) -> PropertyValue {
        match value {
            Value::Null => PropertyValue::Null,
            Value::Bool(b) => PropertyValue::Bool(*b),
            Value::Number(n) => PropertyValue::Number(n.as_f64().unwrap_or(0.0)),
            Value::String(s) => PropertyValue::String(s.clone()),
            Value::Array(_) | Value::Object(_) => PropertyValue::Json(value.clone()),
        }
    }

    /// As the TS value would serialize to JSON (bytes as `{"0":..}` like `JSON.stringify(Uint8Array)`).
    pub fn to_json(&self) -> Value {
        match self {
            PropertyValue::Null => Value::Null,
            PropertyValue::Bool(b) => Value::Bool(*b),
            PropertyValue::Number(n) => wire::number_value(*n),
            PropertyValue::String(s) => Value::String(s.clone()),
            PropertyValue::Bytes(bytes) => {
                let mut map = Map::new();
                for (i, byte) in bytes.iter().enumerate() {
                    map.insert(i.to_string(), Value::from(*byte as u64));
                }
                Value::Object(map)
            }
            PropertyValue::Json(v) => v.clone(),
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            PropertyValue::Number(n) => Some(*n),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            PropertyValue::String(s) => Some(s),
            _ => None,
        }
    }
}

/// Writes of one timestamp: `(counter, writer)`; `writer` is 16 hex digits of a u64.
#[derive(Debug, Clone, PartialEq)]
pub struct PropertyGroup {
    pub counter: u64,
    pub writer: String,
    pub entries: Vec<(String, PropertyValue)>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PropertyEntry {
    pub value: PropertyValue,
    pub counter: u64,
    pub writer: String,
}

/// Winning value and timestamp per key, in first-write order. A `Null` value is
/// a removed key that still wins.
#[derive(Debug, Clone, Default)]
pub struct PropertyState {
    order: Vec<String>,
    map: HashMap<String, PropertyEntry>,
}

impl PropertyState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, key: &str) -> Option<&PropertyEntry> {
        self.map.get(key)
    }

    /// Sets `key`; an existing key keeps its position, like `Map.set`.
    pub fn set(&mut self, key: &str, entry: PropertyEntry) {
        if self.map.insert(key.to_owned(), entry).is_none() {
            self.order.push(key.to_owned());
        }
    }

    pub fn keys(&self) -> impl Iterator<Item = &String> {
        self.order.iter()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&String, &PropertyEntry)> {
        self.order.iter().map(move |key| (key, &self.map[key]))
    }

    pub fn len(&self) -> usize {
        self.order.len()
    }

    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }
}

pub fn compare_timestamps(
    a_counter: u64,
    a_writer: &str,
    b_counter: u64,
    b_writer: &str,
) -> std::cmp::Ordering {
    a_counter.cmp(&b_counter).then_with(|| a_writer.cmp(b_writer))
}

/// Applies one write; returns whether it won.
pub fn apply_write(
    state: &mut PropertyState,
    key: &str,
    value: &PropertyValue,
    counter: u64,
    writer: &str,
) -> bool {
    if let Some(current) = state.get(key) {
        if compare_timestamps(current.counter, &current.writer, counter, writer)
            != std::cmp::Ordering::Less
        {
            return false;
        }
    }
    state.set(
        key,
        PropertyEntry { value: value.clone(), counter, writer: writer.to_owned() },
    );
    true
}

/// Applies every write of `groups`; returns the keys whose winning value changed.
pub fn apply_groups(state: &mut PropertyState, groups: &[PropertyGroup]) -> Vec<String> {
    let mut changed = Vec::new();
    for group in groups {
        for (key, value) in &group.entries {
            if apply_write(state, key, value, group.counter, &group.writer) {
                changed.push(key.clone());
            }
        }
    }
    changed
}

/// The winning values, one group per distinct timestamp, as a base stores them.
pub fn state_to_groups(state: &PropertyState) -> Vec<PropertyGroup> {
    let mut groups: Vec<PropertyGroup> = Vec::new();
    let mut by_stamp: HashMap<String, usize> = HashMap::new();
    for (key, entry) in state.iter() {
        let stamp = format!("{}:{}", entry.counter, entry.writer);
        let index = match by_stamp.get(&stamp) {
            Some(i) => *i,
            None => {
                groups.push(PropertyGroup {
                    counter: entry.counter,
                    writer: entry.writer.clone(),
                    entries: Vec::new(),
                });
                by_stamp.insert(stamp, groups.len() - 1);
                groups.len() - 1
            }
        };
        groups[index].entries.push((key.clone(), entry.value.clone()));
    }
    groups.sort_by(|a, b| compare_timestamps(a.counter, &a.writer, b.counter, &b.writer));
    groups
}

/// The live value of `key`, `None` when absent or removed.
pub fn read_property<'a>(state: &'a PropertyState, key: &str) -> Option<&'a PropertyValue> {
    match state.get(key) {
        Some(entry) if entry.value != PropertyValue::Null => Some(&entry.value),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct ObjectRecord {
    pub id: String,
    /// 0 from a client, the server's order otherwise; in a base, the covered `seq`.
    pub seq: u64,
    pub bbox: BBox,
    pub refs: Vec<String>,
    pub deleted: bool,
    /// The record holds every property and the whole body.
    pub full: bool,
    pub groups: Vec<PropertyGroup>,
    /// A Yjs update for the body, empty for none.
    pub body: Vec<u8>,
}

/// The leading fields of an object payload: what an index needs, and no values.
#[derive(Debug, Clone, PartialEq)]
pub struct ObjectSummary {
    pub id: String,
    pub seq: u64,
    pub bbox: BBox,
    pub refs: Vec<String>,
    pub deleted: bool,
    pub full: bool,
}

impl ObjectRecord {
    pub fn summary(&self) -> ObjectSummary {
        ObjectSummary {
            id: self.id.clone(),
            seq: self.seq,
            bbox: self.bbox,
            refs: self.refs.clone(),
            deleted: self.deleted,
            full: self.full,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Span {
    pub offset: u64,
    pub length: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BaseHeader {
    pub count: u32,
    pub covered_seq: u64,
    pub bounds: BBox,
    pub index: Span,
    pub ids: Span,
    pub refs: Span,
}

fn next_float32(value: f32, direction: i32) -> f32 {
    if value == 0.0 {
        let tiny = f32::from_bits(1);
        return if direction > 0 { tiny } else { -tiny };
    }
    let towards_larger = (value > 0.0) == (direction > 0);
    let bits = value.to_bits();
    f32::from_bits(if towards_larger { bits.wrapping_add(1) } else { bits.wrapping_sub(1) })
}

fn f32_down(value: f64) -> f32 {
    let narrow = value as f32;
    if (narrow as f64) > value {
        next_float32(narrow, -1)
    } else {
        narrow
    }
}

fn f32_up(value: f64) -> f32 {
    let narrow = value as f32;
    if (narrow as f64) < value {
        next_float32(narrow, 1)
    } else {
        narrow
    }
}

/// Narrows to f32, rounding outward so the box still contains the f64 one.
pub fn outward_bbox(bbox: &BBox) -> [f32; 4] {
    [f32_down(bbox[0]), f32_down(bbox[1]), f32_up(bbox[2]), f32_up(bbox[3])]
}

pub fn assert_bbox(bbox: &BBox) -> Result<()> {
    if !bbox.iter().all(|v| v.is_finite()) || bbox[0] > bbox[2] || bbox[1] > bbox[3] {
        return invalid(format!(
            "Invalid canvas bbox {},{},{},{}",
            bbox[0], bbox[1], bbox[2], bbox[3]
        ));
    }
    Ok(())
}

fn write_value(writer: &mut ByteWriter, value: &PropertyValue) {
    match value {
        PropertyValue::Null => writer.u8(TAG_NULL),
        PropertyValue::Bool(false) => writer.u8(TAG_FALSE),
        PropertyValue::Bool(true) => writer.u8(TAG_TRUE),
        PropertyValue::Number(n) => {
            writer.u8(TAG_F64);
            writer.f64(*n);
        }
        PropertyValue::String(s) => {
            writer.u8(TAG_STRING);
            writer.string(s);
        }
        PropertyValue::Bytes(bytes) => {
            writer.u8(TAG_BYTES);
            writer.bytes_field(bytes);
        }
        PropertyValue::Json(v) => {
            writer.u8(TAG_JSON);
            writer.string(&wire::stringify(v));
        }
    }
}

fn read_value(reader: &mut ByteReader) -> Result<PropertyValue> {
    let tag = reader.u8()?;
    Ok(match tag {
        TAG_NULL => PropertyValue::Null,
        TAG_FALSE => PropertyValue::Bool(false),
        TAG_TRUE => PropertyValue::Bool(true),
        TAG_F64 => PropertyValue::Number(reader.f64()?),
        TAG_STRING => PropertyValue::String(reader.string()?),
        TAG_BYTES => PropertyValue::Bytes(reader.bytes_field()?.to_vec()),
        TAG_JSON => {
            let text = reader.string()?;
            let parsed: Value = serde_json::from_str(&text)?;
            PropertyValue::from_json(&parsed)
        }
        other => return invalid(format!("Unknown canvas value tag {other}")),
    })
}

fn write_writer_id(writer: &mut ByteWriter, id: &str) -> Result<()> {
    if id.len() != 16 || !id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        return invalid(format!("Not a writer id: {id}"));
    }
    let value = u64::from_str_radix(id, 16)
        .map_err(|_| Error::invalid(format!("Not a writer id: {id}")))?;
    writer.u64(value);
    Ok(())
}

fn read_writer_id(reader: &mut ByteReader) -> Result<String> {
    Ok(format!("{:016x}", reader.u64()?))
}

pub fn encode_object_payload(record: &ObjectRecord) -> Result<Vec<u8>> {
    let mut writer = ByteWriter::new();
    writer.string(&record.id);
    writer.varint(record.seq);
    for value in outward_bbox(&record.bbox) {
        writer.f32(value);
    }
    writer.varint(record.refs.len() as u64);
    for reference in &record.refs {
        writer.string(reference);
    }
    writer.u8((if record.deleted { FLAG_DELETED } else { 0 }) | (if record.full { FLAG_FULL } else { 0 }));
    writer.varint(record.groups.len() as u64);
    for group in &record.groups {
        writer.varint(group.counter);
        write_writer_id(&mut writer, &group.writer)?;
        writer.varint(group.entries.len() as u64);
        for (key, value) in &group.entries {
            writer.string(key);
            write_value(&mut writer, value);
        }
    }
    writer.bytes_field(&record.body);
    Ok(writer.finish())
}

pub fn encode_object_record(record: &ObjectRecord) -> Result<Vec<u8>> {
    Ok(encode_record(RECORD_OBJECT, &encode_object_payload(record)?))
}

fn read_summary_fields(reader: &mut ByteReader) -> Result<ObjectSummary> {
    let id = reader.string()?;
    let seq = reader.varint()?;
    let bbox: BBox = [
        reader.f32()? as f64,
        reader.f32()? as f64,
        reader.f32()? as f64,
        reader.f32()? as f64,
    ];
    let count = reader.varint()?;
    let mut refs = Vec::new();
    for _ in 0..count {
        refs.push(reader.string()?);
    }
    let flags = reader.u8()?;
    Ok(ObjectSummary {
        id,
        seq,
        bbox,
        refs,
        deleted: flags & FLAG_DELETED != 0,
        full: flags & FLAG_FULL != 0,
    })
}

pub fn decode_object_summary(payload: &[u8]) -> Result<ObjectSummary> {
    read_summary_fields(&mut ByteReader::new(payload))
}

pub fn decode_object_payload(payload: &[u8]) -> Result<ObjectRecord> {
    let mut reader = ByteReader::new(payload);
    let summary = read_summary_fields(&mut reader)?;
    let mut groups = Vec::new();
    let count = reader.varint()?;
    for _ in 0..count {
        let counter = reader.varint()?;
        let writer = read_writer_id(&mut reader)?;
        let entry_count = reader.varint()?;
        let mut entries = Vec::new();
        for _ in 0..entry_count {
            let key = reader.string()?;
            entries.push((key, read_value(&mut reader)?));
        }
        groups.push(PropertyGroup { counter, writer, entries });
    }
    let body = reader.bytes_field()?.to_vec();
    Ok(ObjectRecord {
        id: summary.id,
        seq: summary.seq,
        bbox: summary.bbox,
        refs: summary.refs,
        deleted: summary.deleted,
        full: summary.full,
        groups,
        body,
    })
}

/// Rewrites the `seq` of an encoded object payload without decoding the rest.
pub fn with_seq(payload: &[u8], seq: u64) -> Result<Vec<u8>> {
    let mut reader = ByteReader::new(payload);
    reader.string()?;
    let seq_start = reader.offset;
    reader.varint()?;
    let mut writer = ByteWriter::new();
    writer.raw(&payload[..seq_start]);
    writer.varint(seq);
    writer.raw(&payload[reader.offset..]);
    Ok(writer.finish())
}

pub fn encode_header_payload(header: &BaseHeader) -> Vec<u8> {
    let mut writer = ByteWriter::new();
    writer.u32(header.count);
    writer.u64(header.covered_seq);
    for value in outward_bbox(&header.bounds) {
        writer.f32(value);
    }
    for span in [&header.index, &header.ids, &header.refs] {
        writer.u64(span.offset);
        writer.u64(span.length);
    }
    writer.finish()
}

pub fn decode_header_payload(payload: &[u8]) -> Result<BaseHeader> {
    let mut reader = ByteReader::new(payload);
    let count = reader.u32()?;
    let covered_seq = reader.u64()?;
    let bounds: BBox = [
        reader.f32()? as f64,
        reader.f32()? as f64,
        reader.f32()? as f64,
        reader.f32()? as f64,
    ];
    let span = |reader: &mut ByteReader| -> Result<Span> {
        Ok(Span { offset: reader.u64()?, length: reader.u64()? })
    };
    let index = span(&mut reader)?;
    let ids = span(&mut reader)?;
    let refs = span(&mut reader)?;
    Ok(BaseHeader { count, covered_seq, bounds, index, ids, refs })
}

pub fn encode_cursor_record(epoch: &str) -> Vec<u8> {
    let mut writer = ByteWriter::new();
    writer.string(epoch);
    encode_record(RECORD_CURSOR, &writer.finish())
}

pub fn decode_cursor_payload(payload: &[u8]) -> Result<String> {
    ByteReader::new(payload).string()
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StrokePoint {
    pub x: f64,
    pub y: f64,
    pub width: f64,
}

/// Points per world unit.
const POINT_SCALE: f64 = 64.0;

/// Quantized to 1/64 world unit; deltas between quantized points, so errors do not add up.
pub fn encode_points(points: &[StrokePoint]) -> Vec<u8> {
    let mut writer = ByteWriter::new();
    writer.varint(points.len() as u64);
    let mut previous = (0i64, 0i64, 0i64);
    for (index, point) in points.iter().enumerate() {
        let current = (
            wire::round(point.x * POINT_SCALE) as i64,
            wire::round(point.y * POINT_SCALE) as i64,
            (wire::round(point.width * POINT_SCALE) as i64).max(0),
        );
        if index == 0 {
            writer.zigzag(current.0);
            writer.zigzag(current.1);
            writer.varint(current.2 as u64);
        } else {
            writer.zigzag(current.0 - previous.0);
            writer.zigzag(current.1 - previous.1);
            writer.zigzag(current.2 - previous.2);
        }
        previous = current;
    }
    writer.finish()
}

pub fn decode_points(bytes: &[u8]) -> Result<Vec<StrokePoint>> {
    let mut reader = ByteReader::new(bytes);
    let count = reader.varint()?;
    let mut points = Vec::new();
    let (mut x, mut y, mut w) = (0i64, 0i64, 0i64);
    for index in 0..count {
        if index == 0 {
            x = reader.zigzag()?;
            y = reader.zigzag()?;
            w = reader.varint()? as i64;
        } else {
            x += reader.zigzag()?;
            y += reader.zigzag()?;
            w += reader.zigzag()?;
        }
        points.push(StrokePoint {
            x: x as f64 / POINT_SCALE,
            y: y as f64 / POINT_SCALE,
            width: w as f64 / POINT_SCALE,
        });
    }
    Ok(points)
}

// ---------------------------------------------------------------------------
// Packed Hilbert R-tree
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct IndexLeaf {
    pub bbox: BBox,
    pub offset: u64,
    pub key: u64,
}

#[derive(Debug, Clone)]
pub struct PackedRTree {
    pub node_size: usize,
    /// `levels[0]` are the leaves; each holds 4 floats per entry.
    pub levels: Vec<Vec<f32>>,
    /// Per internal level, the first child entry of each entry; `children[0]` is unused.
    pub children: Vec<Vec<u64>>,
    pub offsets: Vec<u64>,
    pub keys: Vec<u64>,
}

fn level_sizes(leaf_count: usize, node_size: usize) -> Vec<usize> {
    let mut sizes = vec![leaf_count];
    while *sizes.last().unwrap_or(&0) > 1 {
        let last = *sizes.last().unwrap_or(&0);
        sizes.push((last + node_size - 1) / node_size);
    }
    sizes
}

/// Builds the tree over leaves already in Hilbert order.
pub fn build_rtree(leaves: &[IndexLeaf]) -> PackedRTree {
    let node_size = NODE_SIZE;
    let sizes = level_sizes(leaves.len(), node_size);
    let mut leaf_boxes: Vec<f32> = Vec::with_capacity(leaves.len() * 4);
    let mut offsets = Vec::with_capacity(leaves.len());
    let mut keys = Vec::with_capacity(leaves.len());
    for leaf in leaves {
        leaf_boxes.extend_from_slice(&outward_bbox(&leaf.bbox));
        offsets.push(leaf.offset);
        keys.push(leaf.key);
    }
    let mut levels: Vec<Vec<f32>> = vec![leaf_boxes];
    let mut children: Vec<Vec<u64>> = vec![Vec::new()];
    for level in 1..sizes.len() {
        let below = &levels[level - 1];
        let mut boxes: Vec<f32> = Vec::with_capacity(sizes[level] * 4);
        let mut firsts: Vec<u64> = Vec::with_capacity(sizes[level]);
        for i in 0..sizes[level] {
            let first = i * node_size;
            let last = (first + node_size).min(sizes[level - 1]);
            let mut x0 = f32::INFINITY;
            let mut y0 = f32::INFINITY;
            let mut x1 = f32::NEG_INFINITY;
            let mut y1 = f32::NEG_INFINITY;
            for j in first..last {
                x0 = x0.min(below[j * 4]);
                y0 = y0.min(below[j * 4 + 1]);
                x1 = x1.max(below[j * 4 + 2]);
                y1 = y1.max(below[j * 4 + 3]);
            }
            boxes.extend_from_slice(&[x0, y0, x1, y1]);
            firsts.push(first as u64);
        }
        levels.push(boxes);
        children.push(firsts);
    }
    PackedRTree { node_size, levels, children, offsets, keys }
}

pub fn encode_rtree(tree: &PackedRTree) -> Vec<u8> {
    let mut writer = ByteWriter::new();
    writer.u32(tree.offsets.len() as u32);
    writer.u16(tree.node_size as u16);
    for level in (1..tree.levels.len()).rev() {
        let boxes = &tree.levels[level];
        for i in 0..boxes.len() / 4 {
            for k in 0..4 {
                writer.f32(boxes[i * 4 + k]);
            }
            writer.u64(tree.children[level][i]);
        }
    }
    let leaves = &tree.levels[0];
    for i in 0..tree.offsets.len() {
        for k in 0..4 {
            writer.f32(leaves[i * 4 + k]);
        }
        writer.u64(tree.offsets[i]);
        writer.u64(tree.keys[i]);
    }
    writer.finish()
}

pub fn decode_rtree(payload: &[u8]) -> Result<PackedRTree> {
    let mut reader = ByteReader::new(payload);
    let leaf_count = reader.u32()? as usize;
    let node_size = reader.u16()? as usize;
    if node_size < 2 {
        return invalid("Invalid canvas index node size");
    }
    let sizes = level_sizes(leaf_count, node_size);
    let mut levels: Vec<Vec<f32>> = vec![Vec::new(); sizes.len()];
    let mut children: Vec<Vec<u64>> = vec![Vec::new(); sizes.len()];
    for level in (1..sizes.len()).rev() {
        let mut boxes = Vec::with_capacity(sizes[level] * 4);
        let mut firsts = Vec::with_capacity(sizes[level]);
        for _ in 0..sizes[level] {
            for _ in 0..4 {
                boxes.push(reader.f32()?);
            }
            firsts.push(reader.u64()?);
        }
        levels[level] = boxes;
        children[level] = firsts;
    }
    let mut leaves = Vec::with_capacity(leaf_count * 4);
    let mut offsets = Vec::with_capacity(leaf_count);
    let mut keys = Vec::with_capacity(leaf_count);
    for _ in 0..leaf_count {
        for _ in 0..4 {
            leaves.push(reader.f32()?);
        }
        offsets.push(reader.u64()?);
        keys.push(reader.u64()?);
    }
    levels[0] = leaves;
    Ok(PackedRTree { node_size, levels, children, offsets, keys })
}

fn rtree_intersects(boxes: &[f32], i: usize, rect: &BBox) -> bool {
    (boxes[i * 4] as f64) <= rect[2]
        && (boxes[i * 4 + 2] as f64) >= rect[0]
        && (boxes[i * 4 + 1] as f64) <= rect[3]
        && (boxes[i * 4 + 3] as f64) >= rect[1]
}

/// Leaf indices whose bbox intersects `rect`, in file order.
pub fn query_rtree(tree: &PackedRTree, rect: &BBox) -> Vec<usize> {
    if tree.offsets.is_empty() {
        return Vec::new();
    }
    let top = tree.levels.len() - 1;
    let mut found = Vec::new();
    let mut stack: Vec<(usize, usize)> = vec![(top, 0)];
    while let Some((level, index)) = stack.pop() {
        if !rtree_intersects(&tree.levels[level], index, rect) {
            continue;
        }
        if level == 0 {
            found.push(index);
            continue;
        }
        let first = tree.children[level][index] as usize;
        let last = (first + tree.node_size).min(tree.levels[level - 1].len() / 4);
        let mut child = last;
        while child > first {
            child -= 1;
            stack.push((level - 1, child));
        }
    }
    found.sort_unstable();
    found
}

// ---------------------------------------------------------------------------
// Id lookup tables
// ---------------------------------------------------------------------------

/// `hash u64 | recordOffset u64` entries sorted by hash.
#[derive(Debug, Clone, Default)]
pub struct LookupTable {
    pub hashes: Vec<u64>,
    pub offsets: Vec<u64>,
}

/// The first 8 bytes of SHA-256 of an id, big-endian.
pub fn id_hash(id: &str) -> u64 {
    let digest = Sha256::digest(id.as_bytes());
    let mut array = [0u8; 8];
    array.copy_from_slice(&digest[..8]);
    u64::from_be_bytes(array)
}

pub fn build_lookup(mut entries: Vec<(u64, u64)>) -> LookupTable {
    entries.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    LookupTable {
        hashes: entries.iter().map(|e| e.0).collect(),
        offsets: entries.iter().map(|e| e.1).collect(),
    }
}

pub fn encode_lookup(table: &LookupTable) -> Vec<u8> {
    let mut writer = ByteWriter::new();
    writer.u32(table.hashes.len() as u32);
    for i in 0..table.hashes.len() {
        writer.u64(table.hashes[i]);
        writer.u64(table.offsets[i]);
    }
    writer.finish()
}

pub fn decode_lookup(payload: &[u8]) -> Result<LookupTable> {
    let mut reader = ByteReader::new(payload);
    let count = reader.u32()? as usize;
    let mut table = LookupTable::default();
    for _ in 0..count {
        table.hashes.push(reader.u64()?);
        table.offsets.push(reader.u64()?);
    }
    Ok(table)
}

/// Record offsets whose entry hash equals `hash`.
pub fn lookup_offsets(table: &LookupTable, hash: u64) -> Vec<u64> {
    let low = table.hashes.partition_point(|h| *h < hash);
    let mut found = Vec::new();
    let mut i = low;
    while i < table.hashes.len() && table.hashes[i] == hash {
        found.push(table.offsets[i]);
        i += 1;
    }
    found
}

// ---------------------------------------------------------------------------
// Hilbert keys
// ---------------------------------------------------------------------------

const GRID: f64 = 4294967296.0; // 2^32
const HALF: u64 = 1 << 31;

fn hilbert_cell(value: f64) -> u64 {
    let shifted = value.floor() + HALF as f64;
    shifted.max(0.0).min(GRID - 1.0) as u64
}

/// The Hilbert key of a bbox's centre on a fixed grid of one-world-unit cells
/// centred on the origin (2^32 per axis, clamped at the edges).
pub fn hilbert_key(bbox: &BBox) -> u64 {
    let mut x = hilbert_cell((bbox[0] + bbox[2]) / 2.0);
    let mut y = hilbert_cell((bbox[1] + bbox[3]) / 2.0);
    let mut key: u64 = 0;
    let mut s = HALF;
    while s >= 1 {
        let rx: u64 = if x >= s { 1 } else { 0 };
        let ry: u64 = if y >= s { 1 } else { 0 };
        key = (key << 2) | ((3 * rx) ^ ry);
        if rx == 1 {
            x -= s;
        }
        if ry == 1 {
            y -= s;
        }
        if ry == 0 {
            if rx == 1 {
                x = s - 1 - x;
                y = s - 1 - y;
            }
            std::mem::swap(&mut x, &mut y);
        }
        s /= 2;
    }
    key
}

/// Hilbert key order, ties by id.
pub fn compare_hilbert(a_key: u64, a_id: &str, b_key: u64, b_id: &str) -> std::cmp::Ordering {
    a_key.cmp(&b_key).then_with(|| a_id.cmp(b_id))
}

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

pub fn union_bbox(a: Option<BBox>, b: Option<BBox>) -> Option<BBox> {
    match (a, b) {
        (None, other) => other,
        (other, None) => other,
        (Some(a), Some(b)) => Some([
            a[0].min(b[0]),
            a[1].min(b[1]),
            a[2].max(b[2]),
            a[3].max(b[3]),
        ]),
    }
}

pub fn bbox_contains(outer: &BBox, inner: &BBox) -> bool {
    outer[0] <= inner[0] && outer[1] <= inner[1] && outer[2] >= inner[2] && outer[3] >= inner[3]
}

pub fn bbox_intersects(a: &BBox, b: &BBox) -> bool {
    a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1]
}

// ---------------------------------------------------------------------------
// Objects
// ---------------------------------------------------------------------------

/// An id, properties merged per key, and optionally a body (a Yjs update holding rich text).
#[derive(Debug, Clone)]
pub struct CanvasObject {
    pub id: String,
    pub properties: PropertyState,
    /// The body's encoded state, `None` for none.
    pub body: Option<Vec<u8>>,
}

pub fn create_object(id: &str) -> CanvasObject {
    CanvasObject { id: id.to_owned(), properties: PropertyState::new(), body: None }
}

pub(crate) fn yrs_error(error: impl std::fmt::Display) -> Error {
    Error::Other(format!("yjs: {error}"))
}

fn merge_updates(a: &[u8], b: &[u8]) -> Result<Vec<u8>> {
    yrs::merge_updates_v1(&[a, b]).map_err(yrs_error)
}

/// Merges a record into `object`: the winning value per key, the body updates combined.
/// Returns the keys that changed and whether a body update applied.
pub fn apply_record(
    object: &mut CanvasObject,
    groups: &[PropertyGroup],
    body: &[u8],
) -> Result<(Vec<String>, bool)> {
    let keys = apply_groups(&mut object.properties, groups);
    let has_body = !body.is_empty();
    if has_body {
        object.body = Some(match &object.body {
            Some(existing) => merge_updates(existing, body)?,
            None => body.to_vec(),
        });
    }
    Ok((keys, has_body))
}

pub fn object_deleted(object: &CanvasObject) -> bool {
    matches!(read_property(&object.properties, "deleted"), Some(PropertyValue::Bool(true)))
}

pub fn object_type(object: &CanvasObject) -> Option<String> {
    match read_property(&object.properties, "type") {
        Some(PropertyValue::String(s)) => Some(s.clone()),
        _ => None,
    }
}

/// The ids named by `refs.<role>` properties, in role order.
pub fn object_refs(object: &CanvasObject) -> Vec<String> {
    let mut refs: Vec<String> = Vec::new();
    let mut keys: Vec<&String> = object.properties.keys().collect();
    keys.sort();
    for key in keys {
        if !key.starts_with("refs.") {
            continue;
        }
        if let Some(PropertyValue::String(value)) = read_property(&object.properties, key) {
            if !refs.contains(value) {
                refs.push(value.clone());
            }
        }
    }
    refs
}

/// The object's whole state as one `full` record.
pub fn object_to_record(object: &CanvasObject, bbox: BBox, seq: u64) -> ObjectRecord {
    ObjectRecord {
        id: object.id.clone(),
        seq,
        bbox,
        refs: object_refs(object),
        deleted: object_deleted(object),
        full: true,
        groups: state_to_groups(&object.properties),
        body: object.body.clone().unwrap_or_default(),
    }
}

/// Re-encodes a body, which garbage-collects deleted content.
pub fn compact_body(state: &[u8]) -> Result<Vec<u8>> {
    let doc = Doc::new();
    {
        let mut txn = doc.transact_mut();
        let update = Update::decode_v1(state).map_err(yrs_error)?;
        txn.apply_update(update).map_err(yrs_error)?;
    }
    let txn = doc.transact();
    Ok(txn.encode_state_as_update_v1(&StateVector::default()))
}

/// `refs.<role>` for a type whose `data` names other objects. `line` is built in.
pub fn data_refs(item_type: &str, data: Option<&Map<String, Value>>) -> Vec<(String, Option<String>)> {
    if item_type != "line" {
        return Vec::new();
    }
    let end = |key: &str| -> Option<String> {
        data.and_then(|d| d.get(key))
            .and_then(|v| v.get("shape"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_owned())
    };
    vec![("start".to_owned(), end("start")), ("end".to_owned(), end("end"))]
}

/// A snapshot item as properties, and the rich text that becomes its body.
#[derive(Debug, Clone)]
pub struct FlattenedItem {
    pub id: String,
    pub entries: Vec<(String, PropertyValue)>,
    pub text: Option<String>,
}


/// A shape of the snapshot JSON as properties; `data.text` is split off for the body.
pub fn flatten_shape(shape: &Map<String, Value>) -> Result<FlattenedItem> {
    let id = match shape.get("id") {
        Some(Value::String(id)) => id.clone(),
        _ => return invalid("Canvas shape without an id"),
    };
    let item_type = match shape.get("type") {
        Some(Value::String(t)) => t.clone(),
        _ => "geo".to_owned(),
    };
    let mut entries: Vec<(String, PropertyValue)> =
        vec![("type".to_owned(), PropertyValue::String(item_type.clone()))];
    let data = shape.get("data").and_then(Value::as_object);
    if let Some(frame) = shape.get("frame").and_then(Value::as_object) {
        for (key, value) in frame {
            entries.push((format!("frame.{key}"), PropertyValue::from_json(value)));
        }
    }
    if let Some(style) = shape.get("style").and_then(Value::as_object) {
        for (key, value) in style {
            entries.push((format!("style.{key}"), PropertyValue::from_json(value)));
        }
    }
    if let Some(data) = data {
        for (key, value) in data {
            if key == "text" {
                continue;
            }
            entries.push((format!("data.{key}"), PropertyValue::from_json(value)));
        }
    }
    for (role, reference) in data_refs(&item_type, data) {
        entries.push((
            format!("refs.{role}"),
            match reference {
                Some(id) => PropertyValue::String(id),
                None => PropertyValue::Null,
            },
        ));
    }
    for key in ["z", "updatedAt", "authorId"] {
        if let Some(value) = shape.get(key) {
            entries.push((key.to_owned(), PropertyValue::from_json(value)));
        }
    }
    if shape.get("locked") == Some(&Value::Bool(true)) {
        entries.push(("locked".to_owned(), PropertyValue::Bool(true)));
    }
    let text = data.and_then(|d| d.get("text")).and_then(|v| v.as_str()).map(|s| s.to_owned());
    Ok(FlattenedItem { id, entries, text })
}

/// A stroke of the snapshot JSON as properties, its points packed.
pub fn flatten_stroke(stroke: &Map<String, Value>) -> Result<FlattenedItem> {
    let id = match stroke.get("id") {
        Some(Value::String(id)) => id.clone(),
        _ => return invalid("Canvas stroke without an id"),
    };
    let style = stroke.get("style").and_then(Value::as_object);
    // Deprecated: stamped shapes used to store points without a width; those
    // take the stroke's `style.width`.
    let fallback_width = style.and_then(|style| style.get("width")).and_then(Value::as_f64);
    let mut points: Vec<StrokePoint> = Vec::new();
    if let Some(Value::Array(items)) = stroke.get("points") {
        for item in items {
            let coordinate = |name: &str| item.get(name).and_then(Value::as_f64);
            let width = coordinate("width").or(fallback_width);
            if let (Some(x), Some(y), Some(width)) = (coordinate("x"), coordinate("y"), width) {
                points.push(StrokePoint { x, y, width });
            }
        }
    }
    let mut entries: Vec<(String, PropertyValue)> = vec![
        ("type".to_owned(), PropertyValue::String(STROKE_TYPE.to_owned())),
        ("points".to_owned(), PropertyValue::Bytes(encode_points(&points))),
    ];
    if let Some(style) = style {
        for (key, value) in style {
            entries.push((format!("style.{key}"), PropertyValue::from_json(value)));
        }
    }
    if stroke.get("kind") == Some(&Value::String("shape".to_owned())) {
        entries.push(("kind".to_owned(), PropertyValue::String("shape".to_owned())));
    }
    for key in ["rotation", "z", "updatedAt", "authorId"] {
        if let Some(value) = stroke.get(key) {
            entries.push((key.to_owned(), PropertyValue::from_json(value)));
        }
    }
    if stroke.get("locked") == Some(&Value::Bool(true)) {
        entries.push(("locked".to_owned(), PropertyValue::Bool(true)));
    }
    Ok(FlattenedItem { id, entries, text: None })
}

fn unflatten(properties: &PropertyState, prefix: &str) -> Map<String, Value> {
    let mut result = Map::new();
    for key in properties.keys() {
        if !key.starts_with(prefix) {
            continue;
        }
        if let Some(value) = read_property(properties, key) {
            result.insert(key[prefix.len()..].to_owned(), value.to_json());
        }
    }
    result
}

/// Notes are rounded rectangles now. A note stored before that reads as one,
/// keeping its text, fill and corner radius (`noteAsGeo`).
#[deprecated(note = "only for reading canvases written before notes were removed")]
fn note_as_geo(data: &mut Map<String, Value>) {
    if !matches!(data.get("kind"), Some(Value::String(_))) {
        data.insert("kind".to_owned(), Value::String("rect".to_owned()));
    }
    if !matches!(data.get("radius"), Some(Value::Number(_))) {
        data.insert("radius".to_owned(), Value::from(8));
    }
    // Notes were a flat fill; a rectangle's default outline would change that.
    if !matches!(data.get("strokeWidth"), Some(Value::Number(_))) {
        data.insert("strokeWidth".to_owned(), Value::from(0));
    }
}

/// The object as a shape or stroke of the snapshot JSON, `text` being its
/// body's decoded text. The inverse of [`flatten_shape`] and [`flatten_stroke`].
/// Returns `(is_stroke, item)`.
pub fn object_to_item(object: &CanvasObject, text: Option<String>) -> Result<(bool, Map<String, Value>)> {
    let properties = &object.properties;
    let read = |key: &str| read_property(properties, key);
    let mut item = Map::new();
    item.insert("id".to_owned(), Value::String(object.id.clone()));
    let item_type = object_type(object);
    if item_type.as_deref() == Some(STROKE_TYPE) {
        let points = match read("points") {
            Some(PropertyValue::Bytes(bytes)) => decode_points(bytes)?,
            _ => Vec::new(),
        };
        let points: Vec<Value> = points
            .iter()
            .map(|p| {
                let mut map = Map::new();
                map.insert("x".to_owned(), wire::number_value(p.x));
                map.insert("y".to_owned(), wire::number_value(p.y));
                map.insert("width".to_owned(), wire::number_value(p.width));
                Value::Object(map)
            })
            .collect();
        item.insert("points".to_owned(), Value::Array(points));
        item.insert("style".to_owned(), Value::Object(unflatten(properties, "style.")));
        if let Some(PropertyValue::String(kind)) = read("kind") {
            if kind == "shape" {
                item.insert("kind".to_owned(), Value::String("shape".to_owned()));
            }
        }
        for key in ["rotation", "z", "updatedAt", "authorId"] {
            if let Some(value) = read(key) {
                item.insert(key.to_owned(), value.to_json());
            }
        }
        if matches!(read("locked"), Some(PropertyValue::Bool(true))) {
            item.insert("locked".to_owned(), Value::Bool(true));
        }
        return Ok((true, item));
    }
    // Deprecated: notes were an element of their own; anything stored as one
    // reads as the rectangle that replaced them.
    let is_note = item_type.as_deref() == Some("note");
    let item_type = match item_type {
        Some(t) if t != "note" => t,
        _ => "geo".to_owned(),
    };
    item.insert("type".to_owned(), Value::String(item_type));
    item.insert("frame".to_owned(), Value::Object(unflatten(properties, "frame.")));
    item.insert("style".to_owned(), Value::Object(unflatten(properties, "style.")));
    let mut data = unflatten(properties, "data.");
    if let Some(text) = text {
        data.insert("text".to_owned(), Value::String(text));
    }
    if is_note {
        #[allow(deprecated)]
        note_as_geo(&mut data);
    }
    item.insert("data".to_owned(), Value::Object(data));
    for key in ["z", "updatedAt", "authorId"] {
        if let Some(value) = read(key) {
            item.insert(key.to_owned(), value.to_json());
        }
    }
    if matches!(read("locked"), Some(PropertyValue::Bool(true))) {
        item.insert("locked".to_owned(), Value::Bool(true));
    }
    Ok((false, item))
}

// ---------------------------------------------------------------------------
// Body text
// ---------------------------------------------------------------------------

/// A new body's whole state holding `markdown`. `client_id` pins the encoding,
/// for a caller that must build the same bytes twice.
pub fn body_from_markdown(markdown: &str, client_id: Option<u64>) -> Result<Vec<u8>> {
    let doc = match client_id {
        Some(id) => Doc::with_client_id(id),
        None => Doc::new(),
    };
    let fragment = doc.get_or_insert_xml_fragment(BODY_FIELD);
    write_body_markdown(&fragment, &mut doc.transact_mut(), markdown);
    let txn = doc.transact();
    Ok(txn.encode_state_as_update_v1(&StateVector::default()))
}

/// Replace the body text in `fragment` with `markdown`, rendered through the
/// document schema as documents build their Y.Docs from content.
pub(crate) fn write_body_markdown(
    fragment: &yrs::XmlFragmentRef,
    txn: &mut yrs::TransactionMut,
    markdown: &str,
) {
    let tree = html_to_doc(&render_message_markdown(markdown));
    apply_doc_to_fragment(txn, fragment, &tree);
}

/// A body's rich text as markdown (what the snapshot JSON stores in `data.text`).
pub fn body_markdown(state: Option<&[u8]>) -> Result<String> {
    let state = match state {
        Some(state) => state,
        None => return Ok(String::new()),
    };
    let doc = Doc::new();
    {
        let mut txn = doc.transact_mut();
        let update = Update::decode_v1(state).map_err(yrs_error)?;
        txn.apply_update(update).map_err(yrs_error)?;
    }
    let fragment = doc.get_or_insert_xml_fragment(BODY_FIELD);
    let txn = doc.transact();
    Ok(nodes_to_markdown(fragment_to_nodes(&txn, &fragment)))
}

// ---------------------------------------------------------------------------
// Object bounds
// ---------------------------------------------------------------------------

fn number_property(object: &CanvasObject, key: &str) -> Option<f64> {
    read_property(&object.properties, key).and_then(|v| v.as_f64())
}

fn json_property(object: &CanvasObject, key: &str) -> Option<Value> {
    read_property(&object.properties, key).map(|v| v.to_json())
}

#[derive(Debug, Clone, Copy)]
struct Frame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    rotation: f64,
}

fn frame_of(object: &CanvasObject) -> Frame {
    // As `objectToItem` reads it: no type, or a deprecated note, is a geo.
    let (default_width, default_height) = match object_type(object).as_deref().unwrap_or("geo") {
        "section" => (560.0, 340.0),
        "geo" | "note" => (200.0, 120.0),
        "text" => (1.0, 1.0),
        _ => (320.0, 200.0),
    };
    Frame {
        x: number_property(object, "frame.x").unwrap_or(0.0),
        y: number_property(object, "frame.y").unwrap_or(0.0),
        width: number_property(object, "frame.width").unwrap_or(default_width),
        height: number_property(object, "frame.height").unwrap_or(default_height),
        rotation: number_property(object, "frame.rotation").unwrap_or(0.0),
    }
}

fn normalize_rotation(rotation: f64) -> f64 {
    let value = if rotation.is_finite() { rotation } else { 0.0 };
    ((value % 360.0) + 360.0) % 360.0
}

fn rotated_frame_bounds(frame: &Frame) -> BBox {
    let angle = normalize_rotation(frame.rotation) * std::f64::consts::PI / 180.0;
    let (sin, cos) = (angle.sin(), angle.cos());
    let cx = frame.x + frame.width / 2.0;
    let cy = frame.y + frame.height / 2.0;
    let hw = frame.width / 2.0;
    let hh = frame.height / 2.0;
    let mut bounds: BBox = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
    for (px, py) in [(-hw, -hh), (hw, -hh), (hw, hh), (-hw, hh)] {
        let x = cx + (px * cos - py * sin);
        let y = cy + (px * sin + py * cos);
        bounds = [bounds[0].min(x), bounds[1].min(y), bounds[2].max(x), bounds[3].max(y)];
    }
    bounds
}

fn json_number(value: Option<&Value>) -> Option<f64> {
    value.and_then(|v| v.as_f64())
}

/// A line's polyline approximated by its ends (a bound end by its shape's
/// centre) and `via` points. `TODO(cross)`: the renderer's real routes.
fn line_bounds<'o>(
    object: &CanvasObject,
    lookup: &dyn Fn(&str) -> Option<&'o CanvasObject>,
) -> BBox {
    let mut points: Vec<(f64, f64)> = Vec::new();
    let end_point = |key: &str| -> (f64, f64) {
        let end = json_property(object, key);
        let end = end.as_ref();
        if let Some(shape_id) = end.and_then(|e| e.get("shape")).and_then(|v| v.as_str()) {
            if let Some(target) = lookup(shape_id) {
                let frame = frame_of(target);
                return (frame.x + frame.width / 2.0, frame.y + frame.height / 2.0);
            }
        }
        (
            json_number(end.and_then(|e| e.get("x"))).unwrap_or(0.0),
            json_number(end.and_then(|e| e.get("y"))).unwrap_or(0.0),
        )
    };
    points.push(end_point("data.start"));
    if let Some(Value::Array(via)) = json_property(object, "data.via") {
        for point in &via {
            if let (Some(x), Some(y)) = (json_number(point.get("x")), json_number(point.get("y"))) {
                points.push((x, y));
            }
        }
    }
    points.push(end_point("data.end"));
    let mut bounds: BBox = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
    for (x, y) in points {
        bounds = [bounds[0].min(x), bounds[1].min(y), bounds[2].max(x), bounds[3].max(y)];
    }
    let pad = match number_property(object, "data.strokeWidth") {
        Some(w) if w.is_finite() && w >= 0.0 && w != 0.0 => w,
        _ => 2.0,
    };
    [bounds[0] - pad, bounds[1] - pad, bounds[2] + pad, bounds[3] + pad]
}

fn drawn_bounds<'o>(
    object: &CanvasObject,
    lookup: &dyn Fn(&str) -> Option<&'o CanvasObject>,
) -> BBox {
    if object_type(object).as_deref() == Some("line") {
        return line_bounds(object, lookup);
    }
    rotated_frame_bounds(&frame_of(object))
}

/// The widest a freehand stroke of `width` can get (`maxStrokeWidth`).
fn max_stroke_width(width: f64) -> f64 {
    width * 1.8_f64.max(1.8)
}

/// The object's bounds, or `None` for a stroke without points and for the
/// extensions' state, which has no place on the canvas. `lookup` resolves the
/// objects its `refs` name.
pub fn object_bounds<'o>(
    object: &CanvasObject,
    lookup: &dyn Fn(&str) -> Option<&'o CanvasObject>,
) -> Option<BBox> {
    let kind = object_type(object);
    if kind.as_deref() == Some(EXTENSION_STATE_TYPE) {
        return None;
    }
    if kind.as_deref() == Some(STROKE_TYPE) {
        let decoded = match read_property(&object.properties, "points") {
            Some(PropertyValue::Bytes(bytes)) => decode_points(bytes).unwrap_or_default(),
            _ => Vec::new(),
        };
        if decoded.is_empty() {
            return None;
        }
        let width = match read_property(&object.properties, "style.width") {
            Some(PropertyValue::Number(w)) => *w,
            _ => 10.0,
        };
        let mut reach = max_stroke_width(width) / 2.0;
        let mut bounds: BBox = [decoded[0].x, decoded[0].y, decoded[0].x, decoded[0].y];
        for point in &decoded {
            bounds[0] = bounds[0].min(point.x);
            bounds[1] = bounds[1].min(point.y);
            bounds[2] = bounds[2].max(point.x);
            bounds[3] = bounds[3].max(point.y);
            reach = reach.max(point.width / 2.0);
        }
        return Some([bounds[0] - reach, bounds[1] - reach, bounds[2] + reach, bounds[3] + reach]);
    }
    let mut bounds = drawn_bounds(object, lookup);
    // A connector's box spans its endpoints too, so moving one never leaves it outside.
    for id in object_refs(object) {
        if let Some(target) = lookup(&id) {
            if object_type(target).as_deref() != Some(STROKE_TYPE) {
                bounds = union_bbox(Some(bounds), Some(drawn_bounds(target, lookup))).unwrap_or(bounds);
            }
        }
    }
    Some(bounds)
}

// ---------------------------------------------------------------------------
// Blob naming
// ---------------------------------------------------------------------------

pub fn canvas_prefix(document_id: &str) -> String {
    format!("documents/{document_id}/")
}

pub fn new_base_key(document_id: &str) -> String {
    format!("{}base-{}.vcanvas", canvas_prefix(document_id), uuid::Uuid::new_v4())
}

pub fn segment_key(document_id: &str, first_seq: u64, last_seq: u64) -> String {
    format!("{}seg-{first_seq}-{last_seq}.vcanvas", canvas_prefix(document_id))
}

pub fn new_fold_key(document_id: &str) -> String {
    format!("{}fold-{}.vcanvas", canvas_prefix(document_id), uuid::Uuid::new_v4())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CanvasBlobName {
    Base,
    Fold,
    Segment { first_seq: u64, last_seq: u64 },
}

struct NamePatterns {
    base: Regex,
    fold: Regex,
    segment: Regex,
}

fn name_patterns() -> &'static NamePatterns {
    static PATTERNS: OnceLock<NamePatterns> = OnceLock::new();
    PATTERNS.get_or_init(|| NamePatterns {
        base: Regex::new(r"^base-[0-9a-f-]+\.vcanvas$").expect("valid regex"),
        fold: Regex::new(r"^fold-[0-9a-f-]+\.vcanvas$").expect("valid regex"),
        segment: Regex::new(r"^seg-([0-9]+)-([0-9]+)\.vcanvas$").expect("valid regex"),
    })
}

pub fn parse_canvas_blob_key(key: &str) -> Option<CanvasBlobName> {
    let name = key.rsplit('/').next().unwrap_or(key);
    let patterns = name_patterns();
    if patterns.base.is_match(name) {
        return Some(CanvasBlobName::Base);
    }
    if patterns.fold.is_match(name) {
        return Some(CanvasBlobName::Fold);
    }
    let captures = patterns.segment.captures(name)?;
    Some(CanvasBlobName::Segment {
        first_seq: captures.get(1)?.as_str().parse().ok()?,
        last_seq: captures.get(2)?.as_str().parse().ok()?,
    })
}

/// Whether a row's `content_key` names a canvas base rather than spilled content.
pub fn is_canvas_base_key(key: &str) -> bool {
    parse_canvas_blob_key(key) == Some(CanvasBlobName::Base)
}

/// [`is_canvas_base_key`] for a nullable column.
pub fn is_canvas_base_key_opt(key: Option<&str>) -> bool {
    key.map(is_canvas_base_key).unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Blob reads
// ---------------------------------------------------------------------------

/// Bytes `[start, end)` of a blob.
pub async fn read_blob_range(s: &SpaceStore, key: &str, start: u64, end: u64) -> Result<Vec<u8>> {
    if end <= start {
        return Ok(Vec::new());
    }
    let stream = s
        .blobs
        .read_stream(&s.space_id, key, Some(ByteRange { start, end: end - 1 }))
        .await?;
    let mut stream = match stream {
        Some(stream) => stream,
        None => return Err(Error::Other(format!("Canvas blob {key} is missing from storage"))),
    };
    let mut bytes: Vec<u8> = Vec::with_capacity((end - start) as usize);
    while let Some(chunk) = stream.next().await {
        bytes.extend_from_slice(&chunk?);
    }
    if bytes.len() as u64 != end - start {
        return Err(Error::Other(format!("Short read of canvas blob {key}")));
    }
    Ok(bytes)
}

/// The bytes of each span, read as few ranges: spans sorted by offset, gaps
/// under [`RANGE_GAP_BYTES`] read through. Keyed by span offset.
pub async fn read_spans(
    s: &SpaceStore,
    key: &str,
    spans: &[Span],
) -> Result<HashMap<u64, Vec<u8>>> {
    let mut sorted: Vec<Span> = spans.to_vec();
    sorted.sort_by_key(|span| span.offset);
    let mut result: HashMap<u64, Vec<u8>> = HashMap::new();
    let mut i = 0;
    while i < sorted.len() {
        let start = sorted[i].offset;
        let mut end = start + sorted[i].length;
        let mut j = i + 1;
        while j < sorted.len() && sorted[j].offset.saturating_sub(end) < RANGE_GAP_BYTES && sorted[j].offset < end + RANGE_GAP_BYTES {
            end = end.max(sorted[j].offset + sorted[j].length);
            j += 1;
        }
        let bytes = read_blob_range(s, key, start, end).await?;
        for span in &sorted[i..j] {
            let from = (span.offset - start) as usize;
            let to = from + span.length as usize;
            result.insert(span.offset, bytes[from..to].to_vec());
        }
        i = j;
    }
    Ok(result)
}

/// A record streamed out of a blob.
#[derive(Debug, Clone)]
pub struct BlobRecord {
    /// The whole record, `kind | length | payload`.
    pub bytes: Vec<u8>,
    pub payload: Vec<u8>,
    /// Offset of the record's `kind` byte within the blob.
    pub offset: u64,
    pub kind: u8,
}

/// Decodes records as their bytes arrive (`streamRecords` with no preamble).
pub struct RecordReader {
    stream: Option<ByteStream>,
    buf: Vec<u8>,
    start: usize,
    /// Blob offset of `buf[start]`.
    position: u64,
    done: bool,
}

impl RecordReader {
    fn empty() -> Self {
        Self { stream: None, buf: Vec::new(), start: 0, position: 0, done: true }
    }

    /// The next record, `None` at a clean end of the range.
    pub async fn next(&mut self) -> Result<Option<BlobRecord>> {
        loop {
            if self.buf.len() - self.start >= 2 {
                if let Some((length, length_bytes)) = peek_varint(&self.buf, self.start + 1) {
                    let total = 1 + length_bytes + length as usize;
                    if self.buf.len() - self.start >= total {
                        let payload_start = self.start + 1 + length_bytes;
                        let record = BlobRecord {
                            bytes: self.buf[self.start..self.start + total].to_vec(),
                            payload: self.buf[payload_start..payload_start + length as usize].to_vec(),
                            offset: self.position,
                            kind: self.buf[self.start],
                        };
                        self.start += total;
                        self.position += total as u64;
                        return Ok(Some(record));
                    }
                }
            }
            if self.done {
                if self.start < self.buf.len() {
                    return invalid("Canvas stream ended inside a record");
                }
                return Ok(None);
            }
            let next = match self.stream.as_mut() {
                Some(stream) => stream.next().await,
                None => None,
            };
            match next {
                Some(chunk) => {
                    let chunk = chunk?;
                    if self.start > 0 {
                        self.buf.drain(..self.start);
                        self.start = 0;
                    }
                    self.buf.extend_from_slice(&chunk);
                }
                None => self.done = true,
            }
        }
    }
}

/// Records of bytes `[start, end)` of a blob, which must begin on a record boundary.
pub async fn blob_records(s: &SpaceStore, key: &str, start: u64, end: u64) -> Result<RecordReader> {
    if end <= start {
        return Ok(RecordReader::empty());
    }
    let stream = s
        .blobs
        .read_stream(&s.space_id, key, Some(ByteRange { start, end: end - 1 }))
        .await?;
    match stream {
        Some(stream) => Ok(RecordReader {
            stream: Some(stream),
            buf: Vec::new(),
            start: 0,
            position: start,
            done: false,
        }),
        None => Err(Error::Other(format!("Canvas blob {key} is missing from storage"))),
    }
}

// ---------------------------------------------------------------------------
// Bases
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct CanvasBase {
    pub key: String,
    pub size: u64,
    pub header: BaseHeader,
    pub tree: PackedRTree,
    pub ids: LookupTable,
    pub refs: LookupTable,
    /// Record offset -> id hash, the `ids` table inverted.
    pub hash_by_offset: HashMap<u64, u64>,
}

fn invert_ids(ids: &LookupTable) -> HashMap<u64, u64> {
    let mut by_offset = HashMap::new();
    for i in 0..ids.offsets.len() {
        by_offset.insert(ids.offsets[i], ids.hashes[i]);
    }
    by_offset
}

/// Reads a base's header and its `index`, `ids` and `refs`, which the caller keeps.
pub async fn read_canvas_base(s: &SpaceStore, key: &str) -> Result<CanvasBase> {
    let info = match s.blobs.stat(&s.space_id, key).await? {
        Some(info) => info,
        None => return Err(Error::Other(format!("Canvas base {key} is missing from storage"))),
    };
    let head = read_blob_range(s, key, 0, PREAMBLE_BYTES + HEADER_RECORD_BYTES).await?;
    assert_preamble(&head)?;
    let header_record = &head[PREAMBLE_BYTES as usize..];
    if header_record[0] != RECORD_HEADER {
        return Err(Error::Other(format!("Canvas base {key} has no header")));
    }
    let header = decode_header_payload(record_payload(header_record)?)?;
    let start = header.index.offset;
    let tables = read_blob_range(s, key, start, header.refs.offset + header.refs.length).await?;
    let payload_at = |span: &Span| -> Result<Vec<u8>> {
        let from = (span.offset - start) as usize;
        let to = from + span.length as usize;
        if to > tables.len() {
            return invalid("Canvas base table is truncated");
        }
        Ok(record_payload(&tables[from..to])?.to_vec())
    };
    let ids = decode_lookup(&payload_at(&header.ids)?)?;
    let tree = decode_rtree(&payload_at(&header.index)?)?;
    let refs = decode_lookup(&payload_at(&header.refs)?)?;
    let hash_by_offset = invert_ids(&ids);
    Ok(CanvasBase { key: key.to_owned(), size: info.size, header, tree, ids, refs, hash_by_offset })
}

/// Length of the base record at `offset`: up to the next record, or the end of the file.
pub fn base_record_length(base: &CanvasBase, offset: u64) -> Result<u64> {
    let offsets = &base.tree.offsets;
    let low = offsets.partition_point(|o| *o <= offset);
    if low == 0 || offsets[low - 1] != offset {
        return Err(Error::Other(format!("No base record at {offset}")));
    }
    let next = if low < offsets.len() { offsets[low] } else { base.size };
    Ok(next - offset)
}

/// One object of a base as its tables see it, in output order.
#[derive(Debug, Clone)]
pub struct BaseEntry {
    pub hash: u64,
    pub ref_hashes: Vec<u64>,
    pub bbox: BBox,
    pub key: u64,
    pub length: u64,
}

#[derive(Debug, Clone)]
pub struct CanvasBasePlan {
    pub covered_seq: u64,
    pub bounds: BBox,
    pub entries: Vec<BaseEntry>,
}

const ABORTED: &str = "canvas blob write was aborted";

/// The writing end of a streamed blob; see [`put_blob_stream`].
#[derive(Clone)]
pub struct ChunkSink {
    tx: mpsc::Sender<std::io::Result<Bytes>>,
    lengths: Option<Arc<Vec<u64>>>,
    sent: Arc<AtomicUsize>,
}

impl ChunkSink {
    /// Appends raw bytes.
    pub async fn send(&self, bytes: Vec<u8>) -> Result<()> {
        if bytes.is_empty() {
            return Ok(());
        }
        self.tx
            .send(Ok(Bytes::from(bytes)))
            .await
            .map_err(|_| Error::Other(ABORTED.to_owned()))
    }

    /// Appends one record of a planned base, checking it against the plan.
    pub async fn send_record(&self, bytes: Vec<u8>) -> Result<()> {
        if let Some(lengths) = &self.lengths {
            let index = self.sent.load(Ordering::SeqCst);
            match lengths.get(index) {
                Some(length) if *length == bytes.len() as u64 => {}
                _ => return Err(Error::Other("Canvas base record does not match its plan".to_owned())),
            }
            self.sent.fetch_add(1, Ordering::SeqCst);
        }
        self.send(bytes).await
    }
}

fn is_aborted(error: &Error) -> bool {
    matches!(error, Error::Other(message) if message == ABORTED)
}

/// Streams what `produce` sends into a blob. With `lengths`, `produce` must
/// send exactly that many records through [`ChunkSink::send_record`]. Nothing
/// lands under `key` unless `produce` finishes cleanly.
pub async fn put_blob_stream<F, Fut>(
    s: &SpaceStore,
    key: &str,
    lengths: Option<Vec<u64>>,
    produce: F,
) -> Result<()>
where
    F: FnOnce(ChunkSink) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    let (tx, rx) = mpsc::channel::<std::io::Result<Bytes>>(4);
    let sent = Arc::new(AtomicUsize::new(0));
    let expected = lengths.as_ref().map(|l| l.len());
    let sink = ChunkSink { tx: tx.clone(), lengths: lengths.map(Arc::new), sent: sent.clone() };
    let stream: ByteStream = Box::pin(futures::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    }));
    let producer = async move {
        let mut result = produce(sink).await;
        if result.is_ok() {
            if let Some(count) = expected {
                if sent.load(Ordering::SeqCst) != count {
                    result = Err(Error::Other("Canvas base is missing records".to_owned()));
                }
            }
        }
        if let Err(error) = &result {
            let _ = tx
                .send(Err(std::io::Error::new(std::io::ErrorKind::Other, error.to_string())))
                .await;
        }
        drop(tx);
        result
    };
    let (put, produced) = futures::join!(s.blobs.put_stream(&s.space_id, key, stream), producer);
    match (put, produced) {
        (_, Err(error)) if !is_aborted(&error) => Err(error),
        (Err(error), _) => Err(error),
        (Ok(()), result) => result,
    }
}

fn varint_encoded_length(value: u64) -> u64 {
    let mut writer = ByteWriter::new();
    writer.varint(value);
    writer.len()
}

fn encoded_length(payload_length: u64) -> u64 {
    1 + varint_encoded_length(payload_length) + payload_length
}

/// Streams a base out: header, index, ids, refs, then the records `produce`
/// sends through [`ChunkSink::send_record`], one per entry, in order, of the
/// entry's length.
pub async fn write_canvas_base_with<F, Fut>(
    s: &SpaceStore,
    key: &str,
    plan: &CanvasBasePlan,
    produce: F,
) -> Result<CanvasBase>
where
    F: FnOnce(ChunkSink) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    // The tables' sizes follow from the counts, so object offsets are known before any is written.
    let placeholder = build_rtree(
        &plan
            .entries
            .iter()
            .map(|entry| IndexLeaf { bbox: entry.bbox, offset: 0, key: entry.key })
            .collect::<Vec<_>>(),
    );
    let index_length = encoded_length(encode_rtree(&placeholder).len() as u64);
    let ids_length = encoded_length(4 + 16 * plan.entries.len() as u64);
    let ref_count: u64 = plan.entries.iter().map(|e| e.ref_hashes.len() as u64).sum();
    let refs_length = encoded_length(4 + 16 * ref_count);
    let index_offset = PREAMBLE_BYTES + HEADER_RECORD_BYTES;
    let ids_offset = index_offset + index_length;
    let refs_offset = ids_offset + ids_length;
    let mut offset = refs_offset + refs_length;
    let mut offsets: Vec<u64> = Vec::with_capacity(plan.entries.len());
    for entry in &plan.entries {
        offsets.push(offset);
        offset += entry.length;
    }
    let size = offset;

    let tree = build_rtree(
        &plan
            .entries
            .iter()
            .enumerate()
            .map(|(i, entry)| IndexLeaf { bbox: entry.bbox, offset: offsets[i], key: entry.key })
            .collect::<Vec<_>>(),
    );
    let ids = build_lookup(
        plan.entries.iter().enumerate().map(|(i, entry)| (entry.hash, offsets[i])).collect(),
    );
    let mut ref_entries: Vec<(u64, u64)> = Vec::new();
    for (i, entry) in plan.entries.iter().enumerate() {
        for hash in &entry.ref_hashes {
            ref_entries.push((*hash, offsets[i]));
        }
    }
    let refs = build_lookup(ref_entries);
    let header = BaseHeader {
        count: plan.entries.len() as u32,
        covered_seq: plan.covered_seq,
        bounds: plan.bounds,
        index: Span { offset: index_offset, length: index_length },
        ids: Span { offset: ids_offset, length: ids_length },
        refs: Span { offset: refs_offset, length: refs_length },
    };
    let mut head = ByteWriter::new();
    head.raw(&preamble());
    head.raw(&encode_record(RECORD_HEADER, &encode_header_payload(&header)));
    head.raw(&encode_record(RECORD_INDEX, &encode_rtree(&tree)));
    head.raw(&encode_record(RECORD_IDS, &encode_lookup(&ids)));
    head.raw(&encode_record(RECORD_REFS, &encode_lookup(&refs)));
    if !plan.entries.is_empty() && head.len() != offsets[0] {
        return Err(Error::Other("Canvas base tables do not match their planned size".to_owned()));
    }

    let lengths: Vec<u64> = plan.entries.iter().map(|e| e.length).collect();
    let head_bytes = head.finish();
    put_blob_stream(s, key, Some(lengths), move |sink| async move {
        sink.send(head_bytes).await?;
        produce(sink).await
    })
    .await?;
    let hash_by_offset = invert_ids(&ids);
    Ok(CanvasBase { key: key.to_owned(), size, header, tree, ids, refs, hash_by_offset })
}

/// [`write_canvas_base_with`] over records already in memory.
pub async fn write_canvas_base(
    s: &SpaceStore,
    key: &str,
    plan: &CanvasBasePlan,
    records: Vec<Vec<u8>>,
) -> Result<CanvasBase> {
    write_canvas_base_with(s, key, plan, move |sink| async move {
        for record in records {
            sink.send_record(record).await?;
        }
        Ok(())
    })
    .await
}

fn object_from_item(flat: &FlattenedItem) -> Result<CanvasObject> {
    let mut object = create_object(&flat.id);
    let body = match &flat.text {
        Some(text) => body_from_markdown(text, Some(SNAPSHOT_BODY_CLIENT))?,
        None => Vec::new(),
    };
    let groups = vec![PropertyGroup {
        counter: 1,
        writer: MIGRATION_WRITER.to_owned(),
        entries: flat.entries.clone(),
    }];
    apply_record(&mut object, &groups, &body)?;
    Ok(object)
}

fn snapshot_items(value: Option<&Value>) -> Vec<&Map<String, Value>> {
    match value {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| match item {
                Value::Object(map) if matches!(map.get("id"), Some(Value::String(_))) => Some(map),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// Writes a snapshot JSON (`{ shapes, strokes }`) as a base, the one point the
/// server holds a whole canvas. `snapshot` is the parsed content (an object;
/// anything else counts as empty). The TS default `coveredSeq` is 0.
pub async fn write_base_from_snapshot(
    s: &SpaceStore,
    document_id: &str,
    snapshot: &Value,
    covered_seq: u64,
) -> Result<CanvasBase> {
    let shapes = snapshot_items(snapshot.get("shapes"));
    let strokes = snapshot_items(snapshot.get("strokes"));
    let mut objects: Vec<CanvasObject> = Vec::with_capacity(shapes.len() + strokes.len());
    let mut shape_by_id: HashMap<String, usize> = HashMap::new();
    for (index, shape) in shapes.iter().enumerate() {
        let object = object_from_item(&flatten_shape(shape)?)?;
        shape_by_id.insert(object.id.clone(), index);
        objects.push(object);
    }
    for stroke in &strokes {
        // Strokes rendered in `updatedAt` order and had no `z`.
        let mut stroke = (*stroke).clone();
        let z = [stroke.get("z"), stroke.get("updatedAt")]
            .into_iter()
            .flatten()
            .find(|v| !v.is_null())
            .cloned()
            .unwrap_or_else(|| Value::from(0));
        stroke.insert("z".to_owned(), z);
        objects.push(object_from_item(&flatten_stroke(&stroke)?)?);
    }

    struct Row {
        id: String,
        bbox: BBox,
        key: u64,
        refs: Vec<String>,
        record: Vec<u8>,
    }
    let mut table: Vec<Row> = Vec::with_capacity(objects.len());
    let mut bounds: Option<BBox> = None;
    {
        let lookup = |id: &str| shape_by_id.get(id).map(|i| &objects[*i]);
        for object in &objects {
            let bbox = object_bounds(object, &lookup).unwrap_or([0.0, 0.0, 0.0, 0.0]);
            bounds = union_bbox(bounds, Some(bbox));
            table.push(Row {
                id: object.id.clone(),
                bbox,
                key: hilbert_key(&bbox),
                refs: object_refs(object),
                record: encode_object_record(&object_to_record(object, bbox, covered_seq))?,
            });
        }
    }
    table.sort_by(|a, b| compare_hilbert(a.key, &a.id, b.key, &b.id));

    let plan = CanvasBasePlan {
        covered_seq,
        bounds: bounds.unwrap_or([0.0, 0.0, 0.0, 0.0]),
        entries: table
            .iter()
            .map(|row| BaseEntry {
                hash: id_hash(&row.id),
                ref_hashes: row.refs.iter().map(|r| id_hash(r)).collect(),
                bbox: row.bbox,
                key: row.key,
                length: row.record.len() as u64,
            })
            .collect(),
    };
    let records: Vec<Vec<u8>> = table.into_iter().map(|row| row.record).collect();
    write_canvas_base(s, &new_base_key(document_id), &plan, records).await
}

/// Every page of the listing under `prefix`: `(key, size, updated_at)`.
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn varint_and_zigzag_round_trip() {
        let mut writer = ByteWriter::new();
        for value in [0u64, 1, 127, 128, 300, 1 << 40] {
            writer.varint(value);
        }
        for value in [0i64, 1, -1, 63, -64, 1000, -1000] {
            writer.zigzag(value);
        }
        let bytes = writer.finish();
        let mut reader = ByteReader::new(&bytes);
        for value in [0u64, 1, 127, 128, 300, 1 << 40] {
            assert_eq!(reader.varint().unwrap(), value);
        }
        for value in [0i64, 1, -1, 63, -64, 1000, -1000] {
            assert_eq!(reader.zigzag().unwrap(), value);
        }
        assert!(reader.done());
    }

    #[test]
    fn outward_bbox_contains_the_f64_box() {
        let bbox: BBox = [0.1, -0.1, 0.3, 1.0 / 3.0];
        let out = outward_bbox(&bbox);
        assert!((out[0] as f64) <= bbox[0]);
        assert!((out[1] as f64) <= bbox[1]);
        assert!((out[2] as f64) >= bbox[2]);
        assert!((out[3] as f64) >= bbox[3]);
        assert_eq!(outward_bbox(&[0.5, 0.5, 1.0, 2.0]), [0.5, 0.5, 1.0, 2.0]);
    }

    #[test]
    fn hilbert_keys_are_stable() {
        assert_eq!(hilbert_key(&[0.0, 0.0, 0.0, 0.0]), hilbert_key(&[0.0, 0.0, 0.5, 0.5]));
        assert_ne!(hilbert_key(&[0.0, 0.0, 0.0, 0.0]), hilbert_key(&[100.0, 0.0, 100.0, 0.0]));
    }

    #[test]
    fn object_payload_round_trips() {
        let record = ObjectRecord {
            id: "a".to_owned(),
            seq: 7,
            bbox: [0.0, 1.0, 2.0, 3.0],
            refs: vec!["b".to_owned()],
            deleted: false,
            full: true,
            groups: vec![PropertyGroup {
                counter: 2,
                writer: MIGRATION_WRITER.to_owned(),
                entries: vec![
                    ("type".to_owned(), PropertyValue::String("note".to_owned())),
                    ("frame.x".to_owned(), PropertyValue::Number(12.5)),
                    ("locked".to_owned(), PropertyValue::Bool(true)),
                    ("points".to_owned(), PropertyValue::Bytes(vec![1, 2, 3])),
                    ("data.tags".to_owned(), PropertyValue::Json(serde_json::json!([1, "x"]))),
                    ("gone".to_owned(), PropertyValue::Null),
                ],
            }],
            body: vec![9, 9],
        };
        let payload = encode_object_payload(&record).unwrap();
        assert_eq!(decode_object_payload(&payload).unwrap(), record);
        assert_eq!(decode_object_summary(&payload).unwrap(), record.summary());
        let moved = with_seq(&payload, 1000).unwrap();
        assert_eq!(decode_object_payload(&moved).unwrap().seq, 1000);
    }

    #[test]
    fn rtree_and_lookup_round_trip() {
        let leaves: Vec<IndexLeaf> = (0..40)
            .map(|i| IndexLeaf {
                bbox: [i as f64, 0.0, i as f64 + 0.5, 1.0],
                offset: 1000 + i * 10,
                key: i,
            })
            .collect();
        let tree = build_rtree(&leaves);
        let decoded = decode_rtree(&encode_rtree(&tree)).unwrap();
        assert_eq!(decoded.offsets, tree.offsets);
        assert_eq!(query_rtree(&decoded, &[10.2, 0.0, 12.1, 1.0]), vec![10, 11, 12]);

        let table = build_lookup(vec![(5, 100), (3, 50), (5, 20)]);
        let table = decode_lookup(&encode_lookup(&table)).unwrap();
        assert_eq!(lookup_offsets(&table, 5), vec![20, 100]);
        assert_eq!(lookup_offsets(&table, 4), Vec::<u64>::new());
    }

    #[test]
    fn points_round_trip_quantized() {
        let points = vec![
            StrokePoint { x: 1.0, y: -2.5, width: 4.0 },
            StrokePoint { x: 1.5, y: -2.0, width: 3.5 },
        ];
        let decoded = decode_points(&encode_points(&points)).unwrap();
        assert_eq!(decoded, points);
    }

    #[test]
    fn blob_names_parse() {
        assert!(is_canvas_base_key("documents/d/base-0a1b-2c.vcanvas"));
        assert!(!is_canvas_base_key("documents/d/seg-1-2.vcanvas"));
        assert_eq!(
            parse_canvas_blob_key("documents/d/seg-12-30.vcanvas"),
            Some(CanvasBlobName::Segment { first_seq: 12, last_seq: 30 })
        );
        assert_eq!(parse_canvas_blob_key("documents/d/fold-ab.vcanvas"), Some(CanvasBlobName::Fold));
        assert_eq!(parse_canvas_blob_key("documents/d/other"), None);
        assert_eq!(segment_key("d", 1, 2), "documents/d/seg-1-2.vcanvas");
    }

    #[test]
    fn shapes_flatten_and_unflatten() {
        let shape: Value = serde_json::json!({
            "id": "s1", "type": "geo",
            "frame": {"x": 1, "y": 2, "width": 3, "height": 4, "rotation": 0},
            "style": {"color": "#fff"},
            "data": {"text": "hi", "kind": "rect", "radius": 16, "k": [1]},
            "z": 3, "updatedAt": 9
        });
        let object = object_from_shape(&shape);
        let (stroke, item) = object_to_item(&object, Some("hi".to_owned())).unwrap();
        assert!(!stroke);
        assert_eq!(Value::Object(item), shape);
    }

    fn object_from_shape(shape: &Value) -> CanvasObject {
        let flat = flatten_shape(shape.as_object().unwrap()).unwrap();
        let mut object = create_object(&flat.id);
        apply_record(
            &mut object,
            &[PropertyGroup {
                counter: 1,
                writer: MIGRATION_WRITER.to_owned(),
                entries: flat.entries,
            }],
            &[],
        )
        .unwrap();
        object
    }

    #[test]
    fn a_shape_without_a_type_is_a_geo() {
        let flat = flatten_shape(serde_json::json!({"id": "s1"}).as_object().unwrap()).unwrap();
        assert_eq!(flat.entries[0], ("type".to_owned(), PropertyValue::String("geo".to_owned())));
        let object = create_object("s1");
        let (_, item) = object_to_item(&object, None).unwrap();
        assert_eq!(item["type"], "geo");
        assert_eq!(frame_of(&object).width, 200.0);
    }

    #[test]
    fn a_stored_note_reads_as_a_rounded_rectangle() {
        let note = serde_json::json!({
            "id": "n1", "type": "note",
            "frame": {"x": 0, "y": 0, "width": 180, "height": 120, "rotation": 0},
            "style": {"color": "#fef3c7"},
            "data": {"text": "Note", "fontSize": 15},
            "updatedAt": 1
        });
        let object = object_from_shape(&note);
        let (_, item) = object_to_item(&object, Some("Note".to_owned())).unwrap();
        assert_eq!(
            Value::Object(item),
            serde_json::json!({
                "id": "n1", "type": "geo",
                "frame": {"x": 0, "y": 0, "width": 180, "height": 120, "rotation": 0},
                "style": {"color": "#fef3c7"},
                "data": {"text": "Note", "fontSize": 15, "kind": "rect", "radius": 8, "strokeWidth": 0},
                "updatedAt": 1
            })
        );

        // What a note already carried wins over the defaults.
        let styled = serde_json::json!({
            "id": "n2", "type": "note",
            "data": {"kind": "ellipse", "radius": 2, "strokeWidth": 3}
        });
        let (_, item) = object_to_item(&object_from_shape(&styled), None).unwrap();
        assert_eq!(item["data"], serde_json::json!({"kind": "ellipse", "radius": 2, "strokeWidth": 3}));
        assert_eq!(frame_of(&object_from_shape(&styled)).width, 200.0);
    }

}
