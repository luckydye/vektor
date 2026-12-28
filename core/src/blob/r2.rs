use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use bytes::Bytes;
use futures::StreamExt;
use js_sys::{Array, Promise, Reflect, Uint8Array};
use sha2::{Digest, Sha256};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{spawn_local, JsFuture};

use super::*;
use crate::db::conn::js_error;
use crate::wasm::AssertSend;
use crate::Error;

type Js<T> = std::result::Result<T, JsValue>;

#[wasm_bindgen]
extern "C" {
    #[derive(Clone)]
    pub type JsBucket;
    #[wasm_bindgen(method, catch)]
    async fn put(this: &JsBucket, key: &str, data: Uint8Array, if_match: Option<String>, if_none: bool) -> Js<JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn get(this: &JsBucket, key: &str) -> Js<JsValue>;
    /// A reader over the object's body, `None` when there is no such object.
    #[wasm_bindgen(method, catch)]
    async fn open(this: &JsBucket, key: &str, start: Option<f64>, end: Option<f64>) -> Js<Option<JsReader>>;
    #[wasm_bindgen(method, catch)]
    async fn head(this: &JsBucket, key: &str) -> Js<JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn delete(this: &JsBucket, key: &str) -> Js<JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn create_upload(this: &JsBucket, key: &str) -> Js<JsUpload>;
    /// Streams an object to another key without passing it through wasm.
    #[wasm_bindgen(method, catch)]
    async fn copy(this: &JsBucket, from: &str, to: &str) -> Js<JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn list(this: &JsBucket, prefix: &str, cursor: Option<String>, limit: Option<f64>) -> Js<JsValue>;

    pub type JsUpload;
    #[wasm_bindgen(method, catch)]
    async fn part(this: &JsUpload, number: u32, data: Uint8Array) -> Js<JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn complete(this: &JsUpload) -> Js<JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn abort(this: &JsUpload) -> Js<JsValue>;

    /// A `ReadableStreamDefaultReader` of bytes.
    pub type JsReader;
    #[wasm_bindgen(method, catch)]
    async fn read(this: &JsReader) -> Js<JsValue>;
    #[wasm_bindgen(method)]
    fn cancel(this: &JsReader) -> Promise;
}

/// Cancels the read when dropped, so R2 stops sending what nobody will take.
struct Reader(JsReader);
unsafe impl Send for Reader {}

impl Reader {
    async fn next(&self) -> Js<Option<Bytes>> {
        let step = self.0.read().await?;
        if Reflect::get(&step, &"done".into())?.is_truthy() {
            return Ok(None);
        }
        let chunk: Uint8Array = Reflect::get(&step, &"value".into())?.dyn_into()?;
        Ok(Some(Bytes::from(chunk.to_vec())))
    }
}

impl Drop for Reader {
    fn drop(&mut self) {
        let cancelled = JsFuture::from(self.0.cancel());
        spawn_local(async move {
            // A read that already failed rejects this too, and its error was returned by `next`.
            let _ = cancelled.await;
        });
    }
}

/// Parts of a multipart upload have one size, at least 5 MiB; only the last may be smaller.
const PART_BYTES: usize = 5 * 1024 * 1024;

const STAGING: &str = ".staging/";
const STAGING_KEPT: Duration = Duration::from_secs(24 * 60 * 60);

/// Fills `part` up to `PART_BYTES`; `rest` keeps what the last chunk had beyond it.
/// `body` is fused, since a part may end exactly where it does.
async fn fill_part(body: &mut ByteStream, rest: &mut Bytes, part: &mut Vec<u8>) -> Result<()> {
    part.clear();
    loop {
        let taken = rest.split_to(rest.len().min(PART_BYTES - part.len()));
        if part.len() + taken.len() > part.capacity() && part.len() >= PART_BYTES / 4 {
            // Doubling from here would overshoot the part.
            part.reserve_exact(PART_BYTES - part.len());
        }
        part.extend_from_slice(&taken);
        if part.len() == PART_BYTES {
            return Ok(());
        }
        match body.next().await {
            Some(chunk) => *rest = chunk?,
            None => return Ok(()),
        }
    }
}

/// An R2 bucket; `JsBucket` is a thin wrapper over the binding.
pub struct R2BlobStore(pub JsBucket);
unsafe impl Send for R2BlobStore {}
unsafe impl Sync for R2BlobStore {}

fn text(o: &JsValue, name: &str) -> Option<String> {
    Reflect::get(o, &name.into()).ok()?.as_string()
}
fn number(o: &JsValue, name: &str) -> f64 {
    Reflect::get(o, &name.into()).ok().and_then(|v| v.as_f64()).expect("numeric field")
}
fn time(o: &JsValue) -> SystemTime {
    UNIX_EPOCH + Duration::from_millis(number(o, "uploaded") as u64)
}

impl R2BlobStore {
    fn key(space_id: &str, key: &str) -> Result<String> {
        contained_key(space_id, key).ok_or_else(|| Error::OutsideSpace(key.to_owned()))
    }

    async fn write(&self, key: String, data: &[u8], condition: Option<PutCondition>) -> Result<Option<String>> {
        let (if_match, if_none) = match condition {
            Some(PutCondition::IfMatch(etag)) => (Some(etag), false),
            Some(PutCondition::IfNoneMatch) => (None, true),
            None => (None, false),
        };
        let data = Uint8Array::from(data);
        let etag = AssertSend(async { self.0.put(&key, data, if_match, if_none).await }).await.map_err(js_error)?;
        Ok(etag.as_string())
    }

    /// Deletes staged uploads whose isolate died before removing them; a live one is copied at once.
    async fn sweep_staging(&self, space_id: &str) -> Result<()> {
        let options = ListOptions { prefix: Some(STAGING.to_owned()), cursor: None, limit: None };
        let abandoned = crate::time::now_ms() as u128 - STAGING_KEPT.as_millis();
        for file in self.list(space_id, options).await?.files {
            if file.updated_at.duration_since(UNIX_EPOCH).expect("after 1970").as_millis() < abandoned {
                self.delete(space_id, &file.key).await?;
            }
        }
        Ok(())
    }

    /// Uploads `part` and the rest of `body` in parts; nothing appears at `key` unless all of it does.
    async fn write_parts(
        &self,
        key: &str,
        mut part: Vec<u8>,
        mut rest: Bytes,
        mut body: ByteStream,
        hasher: &mut Sha256,
    ) -> Result<u64> {
        let upload = self.0.create_upload(key).await.map_err(js_error)?;
        let written = async {
            let (mut size, mut number) = (0u64, 1);
            while !part.is_empty() {
                size += part.len() as u64;
                if size > super::MAX_UPLOAD_BYTES {
                    return Err(Error::invalid(format!(
                        "Upload exceeds maximum size of {} bytes",
                        super::MAX_UPLOAD_BYTES
                    )));
                }
                hasher.update(&part);
                upload.part(number, Uint8Array::from(&part[..])).await.map_err(js_error)?;
                number += 1;
                fill_part(&mut body, &mut rest, &mut part).await?;
            }
            upload.complete().await.map_err(js_error)?;
            Ok(size)
        }
        .await;
        if written.is_err() {
            // R2 drops an upload that could not be aborted after a week; the first error matters.
            let _ = upload.abort().await;
        }
        written
    }
}

#[async_trait]
impl BlobStore for R2BlobStore {
    async fn put(&self, space_id: &str, key: &str, data: Bytes) -> Result<()> {
        self.write(Self::key(space_id, key)?, &data, None).await.map(|_| ())
    }

    async fn put_conditional(&self, space_id: &str, key: &str, data: Bytes, condition: PutCondition) -> Result<ConditionalPut> {
        Ok(match self.write(Self::key(space_id, key)?, &data, Some(condition)).await? {
            Some(etag) => ConditionalPut::Stored { etag },
            None => ConditionalPut::Conflict,
        })
    }

    /// The key is the content hash and R2 has no rename, so what exceeds one part is staged and copied.
    async fn put_hashed(&self, space_id: &str, extension: &str, body: ByteStream) -> Result<StoredUpload> {
        let mut body: ByteStream = Box::pin(body.fuse());
        let hashed_key = |hasher: Sha256| {
            let digest = hex::encode(hasher.finalize());
            format!("{}/{digest}.{extension}", &digest[..2])
        };
        let (mut part, mut rest, mut hasher) = (Vec::new(), Bytes::new(), Sha256::new());
        fill_part(&mut body, &mut rest, &mut part).await?;
        if part.len() < PART_BYTES {
            hasher.update(&part);
            let key = hashed_key(hasher);
            self.write(Self::key(space_id, &key)?, &part, None).await?;
            return Ok(StoredUpload { key, size: part.len() as u64 });
        }

        self.sweep_staging(space_id).await?;
        let staged = Self::key(space_id, &format!("{STAGING}{}", uuid::Uuid::new_v4()))?;
        AssertSend(async {
            let size = self.write_parts(&staged, part, rest, body, &mut hasher).await?;
            let key = hashed_key(hasher);
            let copied = self.0.copy(&staged, &Self::key(space_id, &key)?).await.map_err(js_error);
            let removed = self.0.delete(&staged).await.map_err(js_error);
            copied?;
            removed?;
            Ok(StoredUpload { key, size })
        })
        .await
    }

    async fn put_stream(&self, space_id: &str, key: &str, body: ByteStream) -> Result<()> {
        let mut body: ByteStream = Box::pin(body.fuse());
        let key = Self::key(space_id, key)?;
        let (mut part, mut rest) = (Vec::new(), Bytes::new());
        fill_part(&mut body, &mut rest, &mut part).await?;
        if part.len() < PART_BYTES {
            return self.write(key, &part, None).await.map(|_| ());
        }
        AssertSend(self.write_parts(&key, part, rest, body, &mut Sha256::new())).await.map(|_| ())
    }

    async fn read(&self, space_id: &str, key: &str) -> Result<Option<Bytes>> {
        let Some(key) = contained_key(space_id, key) else { return Ok(None) };
        AssertSend(async {
            let body = self.0.get(&key).await.map_err(js_error)?;
            Ok((!body.is_null()).then(|| Bytes::from(Uint8Array::new(&body).to_vec())))
        })
        .await
    }

    async fn stat(&self, space_id: &str, key: &str) -> Result<Option<StoredFileStat>> {
        let Some(key) = contained_key(space_id, key) else { return Ok(None) };
        AssertSend(async {
            let head = self.0.head(&key).await.map_err(js_error)?;
            Ok((!head.is_null()).then(|| StoredFileStat {
                size: number(&head, "size") as u64,
                updated_at: time(&head),
                etag: text(&head, "etag").expect("etag"),
            }))
        })
        .await
    }

    async fn read_stream(&self, space_id: &str, key: &str, range: Option<ByteRange>) -> Result<Option<ByteStream>> {
        let Some(key) = contained_key(space_id, key) else { return Ok(None) };
        let (start, end) = (range.map(|r| r.start as f64), range.map(|r| r.end as f64));
        let reader = AssertSend(async { self.0.open(&key, start, end).await.map(|reader| reader.map(Reader)) })
            .await
            .map_err(js_error)?;
        Ok(reader.map(|reader| {
            Box::pin(futures::stream::try_unfold(reader, |reader| {
                AssertSend(async move {
                    let chunk = reader.next().await.map_err(|error| std::io::Error::other(js_error(error)))?;
                    Ok(chunk.map(|chunk| (chunk, reader)))
                })
            })) as ByteStream
        }))
    }

    async fn delete(&self, space_id: &str, key: &str) -> Result<()> {
        let Some(key) = contained_key(space_id, key) else { return Ok(()) };
        AssertSend(async { self.0.delete(&key).await }).await.map(|_| ()).map_err(js_error)
    }

    async fn delete_all(&self, space_id: &str) -> Result<()> {
        delete_prefix(self, space_id, "").await.map(|_| ())
    }

    async fn list(&self, space_id: &str, options: ListOptions) -> Result<StoredFileListing> {
        if !is_safe_space_id(space_id) {
            return Ok(StoredFileListing::default());
        }
        if let Some(prefix) = options.prefix.as_deref() {
            if prefix.starts_with('/')
                || prefix.contains('\\')
                || prefix.split('/').any(|part| part == "..")
            {
                return Ok(StoredFileListing::default());
            }
        }
        let root = format!("{space_id}/");
        let uploads_only = options.prefix.is_none();
        let prefix = format!("{root}{}", options.prefix.unwrap_or_default());
        AssertSend(async {
            let page = self.0.list(&prefix, options.cursor, options.limit.map(|l| l as f64)).await.map_err(js_error)?;
            let objects: Array = Reflect::get(&page, &"objects".into()).map_err(js_error)?.into();
            let files = objects.iter().filter_map(|o| {
                let key = text(&o, "key")?.strip_prefix(&root)?.to_owned();
                Some(StoredFileInfo {
                    key,
                    size: number(&o, "size") as u64,
                    updated_at: time(&o),
                })
            });
            Ok(StoredFileListing { files: files.filter(|f| !uploads_only || content_addressed_key().is_match(&f.key)).collect(), cursor: text(&page, "cursor") })
        })
        .await
    }
}
