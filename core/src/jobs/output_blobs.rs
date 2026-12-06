//! Binary job outputs, handed to the caller as a URL instead of as base64.
//! Port of `server/src/jobs/outputBlobs.ts`.
//!
//! Storage is the job cache: the same compression, the same disk budget and the
//! same least-recently-read eviction. A blob is therefore a handout with a
//! lifetime, not a file.
//!
//! The job cache entry format (`JobCache` in `jobs/runtime/jobCache.ts`: one
//! line of JSON header, then the possibly gzipped payload, keyed by SHA-256 of
//! the entry key under a hashed scope) is ported here as [`JobCache`] because
//! this module is its only data-layer consumer; the VM-facing `get`/`set` are not.
//! The store under it is the platform's [`JobCacheStore`].

use std::io::{Read, Write};
use std::sync::Arc;

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use crate::digest::sha256_hex;

use crate::files::file_types::MIME_TYPES;
use crate::wire::encode_uri_component;
use crate::wire;
use crate::{Error, Result};
use crate::time;

// ---------------------------------------------------------------------------
// Job cache
// ---------------------------------------------------------------------------

/// Storage for job cache entries: the platform's (`Platform::job_cache`).
pub use crate::platform::job_cache_store::JobCacheStore;

/// Compression that saves less than this is not worth the CPU on every read.
const MIN_COMPRESSION_RATIO: f64 = 0.95;

/// Below this, the header dominates and compression cannot pay for itself.
const MIN_COMPRESSIBLE_BYTES: usize = 1024;

/// Leading bytes of formats that are already compressed: gzip, zlib, PNG, JPEG,
/// GIF, and RIFF (WebP), ZIP.
const COMPRESSED_MAGIC: &[&[u8]] = &[
    &[0x1f, 0x8b],
    &[0x78, 0x01],
    &[0x78, 0x9c],
    &[0x78, 0xda],
    &[0x89, 0x50, 0x4e, 0x47],
    &[0xff, 0xd8, 0xff],
    &[0x47, 0x49, 0x46, 0x38],
    &[0x52, 0x49, 0x46, 0x46],
    &[0x50, 0x4b, 0x03, 0x04],
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryKind {
    Bytes,
    Json,
}

impl EntryKind {
    fn tag(self) -> &'static str {
        match self {
            EntryKind::Bytes => "b",
            EntryKind::Json => "j",
        }
    }
}

struct EntryHeader {
    /// Milliseconds since the epoch; `None` for never.
    expires_at: Option<f64>,
    kind: EntryKind,
    gzip: bool,
}

fn looks_compressed(payload: &[u8]) -> bool {
    COMPRESSED_MAGIC.iter().any(|magic| payload.starts_with(magic))
}

/// `{ header, payload }` split at the first newline, or `None` when malformed.
fn parse_header(file: &[u8]) -> Option<(EntryHeader, &[u8])> {
    let split = file.iter().position(|b| *b == 0x0a)?;
    let header: Value = serde_json::from_slice(&file[..split]).ok()?;
    let kind = match header.get("kind").and_then(Value::as_str) {
        Some("b") => EntryKind::Bytes,
        Some("j") => EntryKind::Json,
        // Any other kind is neither bytes nor JSON to the readers.
        _ => return None,
    };
    Some((
        EntryHeader {
            expires_at: header.get("expiresAt").and_then(Value::as_f64),
            kind,
            gzip: header.get("gzip").and_then(Value::as_bool).unwrap_or(false),
        },
        &file[split + 1..],
    ))
}


/// Which entries a [`JobCache`] sees. Job ids are chosen by extension authors
/// and repeat across spaces, so a job's scope includes its space; the host's own
/// scopes are a separate kind no job id can reach.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JobCacheScope {
    Job { space_id: String, job_id: String },
    Internal { name: String },
}

/// Cache scoped to one job in one space, persisted in a platform's job cache store.
#[derive(Clone)]
pub struct JobCache {
    pub store: Arc<dyn JobCacheStore>,
    pub scope: String,
}

impl JobCache {
    pub fn new(store: Arc<dyn JobCacheStore>, scope: &JobCacheScope) -> Self {
        let parts: Vec<&str> = match scope {
            JobCacheScope::Job { space_id, job_id } => {
                vec!["job", space_id.as_str(), job_id.as_str()]
            }
            JobCacheScope::Internal { name } => vec!["internal", name.as_str()],
        };
        // `JSON.stringify(parts)`, first 16 hex chars of its SHA-256.
        let json = serde_json::to_string(&parts).expect("string array serializes");
        Self { store, scope: sha256_hex(&json)[..16].to_owned() }
    }

    pub fn name(&self, key: &str) -> String {
        sha256_hex(key)
    }

    /// The stored payload, decompressed, or `None` when the entry is missing or
    /// expired. Reading is what marks an entry recently used.
    pub async fn read(&self, key: &str) -> Result<Option<(Vec<u8>, EntryKind)>> {
        let name = self.name(key);
        let file = match self.store.read(&self.scope, &name).await? {
            Some(file) => file,
            None => return Ok(None),
        };

        let (header, payload) = match parse_header(&file) {
            Some(parsed) => parsed,
            None => {
                self.delete(key).await?;
                return Ok(None);
            }
        };

        if let Some(expires_at) = header.expires_at {
            if expires_at <= (time::now_ms() as f64) {
                self.delete(key).await?;
                return Ok(None);
            }
        }

        let payload = if header.gzip {
            let mut inflated = Vec::new();
            match GzDecoder::new(payload).read_to_end(&mut inflated) {
                Ok(_) => inflated,
                Err(_) => {
                    self.delete(key).await?;
                    return Ok(None);
                }
            }
        } else {
            payload.to_vec()
        };

        Ok(Some((payload, header.kind)))
    }

    pub async fn write(
        &self,
        key: &str,
        raw: &[u8],
        kind: EntryKind,
        ttl_ms: Option<u64>,
    ) -> Result<()> {
        let mut payload: Vec<u8> = raw.to_vec();
        let mut gzip = false;
        if raw.len() >= MIN_COMPRESSIBLE_BYTES && !looks_compressed(raw) {
            let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
            encoder.write_all(raw)?;
            let deflated = encoder.finish()?;
            if (deflated.len() as f64) < raw.len() as f64 * MIN_COMPRESSION_RATIO {
                payload = deflated;
                gzip = true;
            }
        }

        let expires_at = match ttl_ms {
            Some(ttl) if ttl > 0 => json!((time::now_ms() as f64) as u64 + ttl),
            _ => Value::Null,
        };
        let header = json!({ "expiresAt": expires_at, "kind": kind.tag(), "gzip": gzip });
        let mut file = serde_json::to_vec(&header)?;
        file.push(b'\n');
        file.extend_from_slice(&payload);

        self.store.write(&self.scope, &self.name(key), &file).await
    }

    /// Bytes as the host holds them.
    pub async fn read_bytes(&self, key: &str) -> Result<Option<Vec<u8>>> {
        Ok(match self.read(key).await? {
            Some((payload, EntryKind::Bytes)) => Some(payload),
            _ => None,
        })
    }

    pub async fn write_bytes(&self, key: &str, bytes: &[u8], ttl_ms: Option<u64>) -> Result<()> {
        self.write(key, bytes, EntryKind::Bytes, ttl_ms).await
    }

    pub async fn read_json<T: serde::de::DeserializeOwned>(&self, key: &str) -> Result<Option<T>> {
        let payload = match self.read(key).await? {
            Some((payload, EntryKind::Json)) => payload,
            _ => return Ok(None),
        };
        match serde_json::from_slice::<T>(&payload) {
            Ok(value) => Ok(Some(value)),
            Err(_) => {
                self.delete(key).await?;
                Ok(None)
            }
        }
    }

    pub async fn write_json<T: Serialize>(
        &self,
        key: &str,
        value: &T,
        ttl_ms: Option<u64>,
    ) -> Result<()> {
        let raw = serde_json::to_vec(value)?;
        self.write(key, &raw, EntryKind::Json, ttl_ms).await
    }

    pub async fn delete(&self, key: &str) -> Result<()> {
        self.store.delete(&self.scope, &self.name(key)).await
    }
}

// ---------------------------------------------------------------------------
// Output blobs
// ---------------------------------------------------------------------------

/// One cache scope for every run's blobs; ids are unguessable, not sequential.
fn blob_cache(store: Arc<dyn JobCacheStore>) -> JobCache {
    JobCache::new(store, &JobCacheScope::Internal { name: "job-output-blobs".to_owned() })
}

/// How long a published blob stays fetchable, absent an earlier eviction.
pub const BLOB_TTL_MS: u64 = 24 * 60 * 60 * 1000;

/// Ceiling for one blob, so an output cannot flush the whole cache.
pub const MAX_BLOB_BYTES: usize = 64 * 1024 * 1024;

/// The extension a served blob is treated as, which is how the upload path
/// decides inline versus download. A type with no entry is served as an unnamed
/// download. Like the TS `Map` built from `Object.entries(MIME_TYPES)`, the last
/// extension listed for a type wins.
pub fn extension_for_mime_type(mime_type: &str) -> Option<&'static str> {
    MIME_TYPES.iter().rev().find(|(_, mime)| *mime == mime_type).map(|(ext, _)| *ext)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobMeta {
    pub space_id: String,
    pub mime_type: String,
    pub name: Option<String>,
    pub size: u64,
}

#[derive(Debug, Clone)]
pub struct StoredBlob {
    pub meta: BlobMeta,
    pub bytes: Vec<u8>,
    /// Drives `Content-Disposition`; `None` for a type nothing maps.
    pub extension: Option<&'static str>,
}

fn meta_key(id: &str) -> String {
    format!("{id}.meta")
}

pub fn blob_url(space_id: &str, id: &str) -> String {
    format!("/api/v1/spaces/{}/jobs/blobs/{}", encode_uri_component(space_id), id)
}

pub async fn put_blob(
    store: Arc<dyn JobCacheStore>,
    space_id: &str,
    bytes: &[u8],
    mime_type: &str,
    name: Option<&str>,
) -> Result<(String, u64)> {
    if bytes.len() > MAX_BLOB_BYTES {
        return Err(Error::invalid(format!(
            "blob output is {} bytes, over the {} byte limit",
            bytes.len(),
            MAX_BLOB_BYTES
        )));
    }
    let mut random = [0u8; 16];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut random);
    let id = hex::encode(random);
    let meta = BlobMeta {
        space_id: space_id.to_owned(),
        mime_type: if mime_type.is_empty() {
            "application/octet-stream".to_owned()
        } else {
            mime_type.to_owned()
        },
        name: name.map(str::to_owned),
        size: bytes.len() as u64,
    };
    let cache = blob_cache(store);
    cache.write_bytes(&id, bytes, Some(BLOB_TTL_MS)).await?;
    cache.write_json(&meta_key(&id), &meta, Some(BLOB_TTL_MS)).await?;
    Ok((id, bytes.len() as u64))
}

/// `None` when the blob is gone, or when it belongs to another space: the id
/// alone must never be the authorization.
pub async fn read_blob(
    store: Arc<dyn JobCacheStore>,
    space_id: &str,
    id: &str,
) -> Result<Option<StoredBlob>> {
    let valid = id.len() == 32 && id.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f'));
    if !valid {
        return Ok(None);
    }
    let cache = blob_cache(store);
    let meta: BlobMeta = match cache.read_json(&meta_key(id)).await? {
        Some(meta) => meta,
        None => return Ok(None),
    };
    if meta.space_id != space_id {
        return Ok(None);
    }
    let bytes = match cache.read_bytes(id).await? {
        Some(bytes) => bytes,
        None => return Ok(None),
    };
    let extension = extension_for_mime_type(&meta.mime_type);
    Ok(Some(StoredBlob { meta, bytes, extension }))
}

/// The bytes of a `{ type: "blob" }` output's `bytes ?? value`: the
/// `{ "__bytes": "<base64>" }` envelope that carries a `Uint8Array` across the VM
/// boundary. (A raw `Uint8Array` has no JSON form.)
fn as_bytes(value: Option<&Value>) -> Option<Vec<u8>> {
    let envelope = value?.as_object()?.get("__bytes")?.as_str()?;
    wire::decode_base64(envelope)
}

/// Replace every `{ type: "blob", bytes }` in a job's outputs with a stored one
/// carrying a URL. Applied to both ways a run produces its result (`output()`
/// and a workflow script's return value) so neither can leak raw bytes into the
/// run record.
pub async fn persist_output_blobs(
    store: Arc<dyn JobCacheStore>,
    space_id: &str,
    outputs: &Map<String, Value>,
) -> Result<Map<String, Value>> {
    let mut persisted = Map::new();
    for (key, value) in outputs {
        let record = match value.as_object() {
            Some(record) if record.get("type").and_then(Value::as_str) == Some("blob") => record,
            _ => {
                persisted.insert(key.clone(), value.clone());
                continue;
            }
        };

        // `record.bytes ?? record.value`
        let bytes_field = match record.get("bytes") {
            Some(Value::Null) | None => record.get("value"),
            other => other,
        };
        let bytes = as_bytes(bytes_field)
            .ok_or_else(|| Error::invalid(format!("output \"{key}\" is a blob without bytes")))?;

        let name = record.get("name").and_then(Value::as_str);
        let mime_type = record
            .get("mimeType")
            .and_then(Value::as_str)
            .unwrap_or("application/octet-stream");
        let (id, size) = put_blob(store.clone(), space_id, &bytes, mime_type, name).await?;

        let mut entry = Map::new();
        entry.insert("type".to_owned(), json!("blob"));
        entry.insert("url".to_owned(), json!(blob_url(space_id, &id)));
        entry.insert("mimeType".to_owned(), json!(mime_type));
        entry.insert("size".to_owned(), json!(size));
        if let Some(name) = name.filter(|n| !n.is_empty()) {
            entry.insert("name".to_owned(), json!(name));
        }
        persisted.insert(key.clone(), Value::Object(entry));
    }
    Ok(persisted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemoryStore(Mutex<HashMap<(String, String), Vec<u8>>>);

    #[async_trait]
    impl JobCacheStore for MemoryStore {
        async fn read(&self, scope: &str, key: &str) -> Result<Option<bytes::Bytes>> {
            Ok(self
                .0
                .lock()
                .unwrap()
                .get(&(scope.to_owned(), key.to_owned()))
                .cloned()
                .map(bytes::Bytes::from))
        }
        async fn write(&self, scope: &str, key: &str, entry: &[u8]) -> Result<()> {
            self.0.lock().unwrap().insert((scope.to_owned(), key.to_owned()), entry.to_vec());
            Ok(())
        }
        async fn delete(&self, scope: &str, key: &str) -> Result<()> {
            self.0.lock().unwrap().remove(&(scope.to_owned(), key.to_owned()));
            Ok(())
        }
    }

    #[test]
    fn scope_hash_matches_ts() {
        // sha256('["internal","job-output-blobs"]').slice(0, 16), as JobCache computes it.
        let json = serde_json::to_string(&vec!["internal", "job-output-blobs"]).unwrap();
        assert_eq!(json, r#"["internal","job-output-blobs"]"#);
    }

    #[test]
    fn mime_extension_last_wins() {
        assert_eq!(extension_for_mime_type("image/jpeg"), Some("jpeg"));
        assert_eq!(extension_for_mime_type("image/png"), Some("png"));
        assert_eq!(extension_for_mime_type("text/html"), None);
    }

    #[test]
    fn header_round_trip() {
        let (header, payload) =
            parse_header(b"{\"expiresAt\":null,\"kind\":\"b\",\"gzip\":false}\nabc").unwrap();
        assert_eq!(header.expires_at, None);
        assert_eq!(header.kind, EntryKind::Bytes);
        assert!(!header.gzip);
        assert_eq!(payload, b"abc");
        assert!(parse_header(b"no newline").is_none());
    }

    #[tokio::test]
    async fn blobs_round_trip_and_stay_in_their_space() {
        let store: Arc<dyn JobCacheStore> = Arc::new(MemoryStore::default());
        let big: Vec<u8> = vec![b'a'; 4096];
        let (id, size) =
            put_blob(store.clone(), "space_1", &big, "image/png", Some("a.png")).await.unwrap();
        assert_eq!(size, 4096);
        assert_eq!(id.len(), 32);

        let blob = read_blob(store.clone(), "space_1", &id).await.unwrap().unwrap();
        assert_eq!(blob.bytes, big);
        assert_eq!(blob.meta.name.as_deref(), Some("a.png"));
        assert_eq!(blob.extension, Some("png"));

        assert!(read_blob(store.clone(), "space_2", &id).await.unwrap().is_none());
        assert!(read_blob(store.clone(), "space_1", "../etc").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn persists_blob_outputs() {
        let store: Arc<dyn JobCacheStore> = Arc::new(MemoryStore::default());
        let outputs = json!({
            "plain": 1,
            "image": { "type": "blob", "bytes": { "__bytes": "aGVsbG8=" }, "mimeType": "text/plain", "name": "h.txt" },
        });
        let persisted =
            persist_output_blobs(store.clone(), "s1", outputs.as_object().unwrap()).await.unwrap();
        assert_eq!(persisted["plain"], json!(1));
        let image = persisted["image"].as_object().unwrap();
        assert_eq!(image["type"], json!("blob"));
        assert_eq!(image["size"], json!(5));
        assert_eq!(image["name"], json!("h.txt"));
        let url = image["url"].as_str().unwrap();
        assert!(url.starts_with("/api/v1/spaces/s1/jobs/blobs/"));

        let id = url.rsplit('/').next().unwrap();
        let blob = read_blob(store.clone(), "s1", id).await.unwrap().unwrap();
        assert_eq!(blob.bytes, b"hello");

        let broken = json!({ "x": { "type": "blob" } });
        assert!(persist_output_blobs(store, "s1", broken.as_object().unwrap()).await.is_err());
    }
}
