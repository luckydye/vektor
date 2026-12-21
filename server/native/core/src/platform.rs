use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use napi::bindgen_prelude::{Promise, *};
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use serde::{Deserialize, Serialize};

use vektor_core::acl::actor::Actor;
use vektor_core::acl::store::AclGrantee;
use vektor_core::blob::{BlobStore, ByteRange, ConditionalPut, ListOptions, PutCondition};
use vektor_core::db::{ChangeSink, SpaceChange};
use vektor_core::platform::config::{Config, S3Config};
use vektor_core::platform::deps::SpaceDeps;
use vektor_core::platform::locator::SpaceLocation;
use vektor_core::db::{create_id, IdType};
use vektor_core::platform::spaces::NewSpace;
use vektor_core::platform::state::{
    configured_blob_store, configured_locator, Platform, SpaceInspection,
};
use vektor_core::search::embedding::Embedder;
use vektor_core::search::stats::search_stats;

use crate::body::{body_from, BodySource, CoreBody};
use crate::files::{ImageCallback, JsFiles, PdfCallback};
use crate::napi_err;
use crate::reservations::{Reservations, Transactions};
use crate::space::CoreSpace;

struct JsSink {
    on_change: Mutex<Option<ThreadsafeFunction<String, ErrorStrategy::Fatal>>>,
}

impl JsSink {
    fn abort(&self) {
        if let Some(callback) = self.on_change.lock().expect("sink poisoned").take() {
            let _ = callback.abort();
        }
    }
}

impl ChangeSink for JsSink {
    fn publish(&self, space_id: &str, changes: &[SpaceChange]) {
        let Some(on_change) = self
            .on_change
            .lock()
            .expect("sink poisoned")
            .as_ref()
            .cloned()
        else {
            return;
        };
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Payload<'a> {
            space_id: &'a str,
            changes: &'a [SpaceChange],
        }
        let payload =
            serde_json::to_string(&Payload { space_id, changes }).expect("change set serializes");
        let _ = on_change.call(payload, ThreadsafeFunctionCallMode::NonBlocking);
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PlatformOptions {
    data_dir: Option<String>,
    in_memory_db: bool,
    secrets_encryption_key: Option<String>,
    auth_secret: Option<String>,
    max_open_space_dbs: Option<String>,
    job_cache_max_bytes: Option<String>,
    s3: Option<S3Options>,
    embedding_model: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct S3Options {
    bucket: String,
    endpoint: Option<String>,
    region: Option<String>,
    access_key_id: Option<String>,
    secret_access_key: Option<String>,
    session_token: Option<String>,
    virtual_hosted_style: bool,
    prefix: Option<String>,
}

impl S3Options {
    fn into_config(self) -> S3Config {
        S3Config {
            bucket: self.bucket,
            endpoint: self.endpoint,
            region: self.region,
            access_key_id: self.access_key_id,
            secret_access_key: self.secret_access_key,
            session_token: self.session_token,
            virtual_hosted_style: self.virtual_hosted_style,
            prefix: self.prefix,
        }
    }
}

struct JsEmbedder {
    callback: Mutex<Option<ThreadsafeFunction<Vec<String>, ErrorStrategy::Fatal>>>,
    model: String,
}

impl JsEmbedder {
    fn abort(&self) {
        if let Some(callback) = self.callback.lock().expect("embedder poisoned").take() {
            let _ = callback.abort();
        }
    }
}

#[async_trait]
impl Embedder for JsEmbedder {
    fn model(&self) -> &str {
        &self.model
    }

    async fn embed(&self, texts: &[String]) -> vektor_core::Result<Vec<Vec<f32>>> {
        let callback = self
            .callback
            .lock()
            .expect("embedder poisoned")
            .as_ref()
            .cloned()
            .ok_or_else(|| vektor_core::Error::other("embedding callback closed"))?;
        let promise = callback
            .call_async::<Promise<Vec<Vec<f64>>>>(texts.to_vec())
            .await
            .map_err(|error| vektor_core::Error::other(format!("embedding callback: {error}")))?;
        let embeddings = promise
            .await
            .map_err(|error| vektor_core::Error::other(format!("embedding callback: {error}")))?;
        Ok(embeddings
            .into_iter()
            .map(|row| row.into_iter().map(|value| value as f32).collect())
            .collect())
    }
}

fn embedding_model(options: &Option<String>) -> Option<String> {
    let raw = options.as_deref()?.trim();
    if raw.is_empty() {
        return None;
    }
    serde_json::from_str::<PlatformOptions>(raw).ok()?.embedding_model
}

fn config_from(options: Option<String>) -> Result<Config> {
    let mut config = Config::from_env();
    if let Some(raw) = options.filter(|raw| !raw.trim().is_empty()) {
        let options: PlatformOptions = serde_json::from_str(&raw)
            .map_err(|error| Error::from_reason(format!("invalid platform options: {error}")))?;
        if let Some(value) = options.data_dir {
            config.data_dir = Some(value);
        }
        if options.in_memory_db {
            config.in_memory_db = true;
        }
        if let Some(value) = options.secrets_encryption_key {
            config.secrets_encryption_key = Some(value);
        }
        if let Some(value) = options.auth_secret {
            config.auth_secret = Some(value);
        }
        if let Some(value) = options.max_open_space_dbs {
            config.max_open_space_dbs = Some(value);
        }
        if let Some(value) = options.job_cache_max_bytes {
            config.job_cache_max_bytes = Some(value);
        }
        if let Some(s3) = options.s3 {
            config.s3 = Some(s3.into_config());
        }
    }
    Ok(config)
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum LocationInput {
    File { path: String },
    Memory,
    Remote { url: String, auth_token: String },
}

impl LocationInput {
    fn into_location(self) -> SpaceLocation {
        match self {
            LocationInput::File { path } => SpaceLocation::File(path.into()),
            LocationInput::Memory => SpaceLocation::Memory,
            LocationInput::Remote { url, auth_token } => SpaceLocation::Remote { url, auth_token },
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InitialGrant {
    user_id: Option<String>,
    group_id: Option<String>,
    target_name: Option<String>,
    permission: String,
}

impl InitialGrant {
    fn grantee(&self) -> AclGrantee {
        AclGrantee {
            user_id: self.user_id.clone(),
            group_id: self.group_id.clone(),
            target_name: self.target_name.clone(),
        }
    }
}

fn actor_from(raw: Option<String>) -> Result<Actor> {
    match raw.filter(|raw| !raw.trim().is_empty()) {
        Some(raw) => serde_json::from_str(&raw)
            .map_err(|error| Error::from_reason(format!("invalid actor: {error}"))),
        None => Ok(Actor::system()),
    }
}

#[napi]
pub struct CorePlatform {
    pub(crate) inner: Platform,
    sink: Arc<JsSink>,
    embedder: Option<Arc<JsEmbedder>>,
    files: Option<Arc<JsFiles>>,
    reservations: Arc<Reservations>,
    transactions: Arc<Transactions>,
}

#[napi]
impl CorePlatform {
    #[napi(factory)]
    pub async fn open(
        on_change: Option<ThreadsafeFunction<String, ErrorStrategy::Fatal>>,
        options: Option<String>,
        on_embed: Option<ThreadsafeFunction<Vec<String>, ErrorStrategy::Fatal>>,
        #[napi(ts_arg_type = "((pdf: Buffer) => Promise<string | null>) | undefined | null")]
        on_pdf: Option<PdfCallback>,
        #[napi(
            ts_arg_type = "((input: Buffer, options: string) => Promise<Buffer | null>) | undefined | null"
        )]
        on_image: Option<ImageCallback>,
    ) -> Result<Self> {
        let model = embedding_model(&options);
        let config = config_from(options)?;
        let mut deps = SpaceDeps::from_config(&config).map_err(napi_err)?;
        let mut embedder: Option<Arc<JsEmbedder>> = None;
        if let Some(callback) = on_embed {
            let js_embedder = Arc::new(JsEmbedder {
                callback: Mutex::new(Some(callback)),
                model: model.unwrap_or_else(|| "vektor-core".to_owned()),
            });
            deps = deps.with_embedder(js_embedder.clone());
            embedder = Some(js_embedder);
        }
        let files = on_pdf.zip(on_image).map(|(pdf, image)| Arc::new(JsFiles::new(pdf, image)));
        if let Some(files) = &files {
            deps = deps.with_pdf(files.clone()).with_images(files.clone());
        }
        let locator = configured_locator(&config);
        let blobs = configured_blob_store(&config).map_err(napi_err)?;
        let transform_cache: Arc<dyn vektor_core::blob::BlobStore> = Arc::new(
            vektor_core::blob::LocalBlobStore::new(config.transform_cache_directory()),
        );
        let sink = Arc::new(JsSink { on_change: Mutex::new(on_change) });
        Ok(Self {
            inner: Platform::open_with(deps, config, locator, sink.clone(), blobs, transform_cache),
            sink,
            embedder,
            files,
            reservations: Arc::new(Reservations::default()),
            transactions: Arc::new(Transactions::default()),
        })
    }

    #[napi]
    pub fn shutdown(&self) {
        self.sink.abort();
        if let Some(embedder) = &self.embedder {
            embedder.abort();
        }
        if let Some(files) = &self.files {
            files.abort();
        }
    }

    #[napi]
    pub async fn space(&self, space_id: String, actor: Option<String>) -> Result<CoreSpace> {
        let handle = self.inner.space(&space_id).await.map_err(napi_err)?;
        Ok(CoreSpace::new(
            handle.with_actor(actor_from(actor)?),
            self.reservations.clone(),
            self.transactions.clone(),
        ))
    }

    #[napi]
    pub async fn space_at(
        &self,
        space_id: String,
        location: String,
        actor: Option<String>,
    ) -> Result<CoreSpace> {
        let location: LocationInput = serde_json::from_str(&location)
            .map_err(|error| Error::from_reason(format!("invalid space location: {error}")))?;
        let space = self
            .inner
            .open_space_at(&space_id, &location.into_location())
            .await
            .map_err(napi_err)?;
        Ok(CoreSpace::new(
            space.with_actor(actor_from(actor)?),
            self.reservations.clone(),
            self.transactions.clone(),
        ))
    }

    #[napi]
    pub async fn wipe_space(&self, location: String) -> Result<()> {
        let location: LocationInput = serde_json::from_str(&location)
            .map_err(|error| Error::from_reason(format!("invalid space location: {error}")))?;
        self.inner
            .wipe_space_at(&location.into_location())
            .await
            .map_err(napi_err)
    }

    #[napi]
    pub async fn inspect_space(&self, location: String) -> Result<String> {
        let location: LocationInput = serde_json::from_str(&location)
            .map_err(|error| Error::from_reason(format!("invalid space location: {error}")))?;
        let inspected = self
            .inner
            .inspect_space_at(&location.into_location())
            .await
            .map_err(napi_err)?;
        let payload = match inspected {
            SpaceInspection::Empty => serde_json::json!({ "status": "empty" }),
            SpaceInspection::Foreign => serde_json::json!({ "status": "foreign" }),
            SpaceInspection::Space(space) => {
                serde_json::json!({ "status": "space", "space": space })
            }
        };
        serde_json::to_string(&payload).map_err(|error| Error::from_reason(error.to_string()))
    }

    /// Taken before `createSpace`, because where a space is stored depends on its id.
    #[napi]
    pub fn create_space_id(&self) -> String {
        create_id(IdType::Space)
    }

    /// `grants` is a JSON list of the first grants on the space: `{ userId | groupId, targetName?, permission }`.
    #[napi]
    pub async fn create_space(
        &self,
        space_id: String,
        name: String,
        slug: String,
        location: String,
        actor: String,
        grants: Option<String>,
        preferences: Option<String>,
    ) -> Result<String> {
        let location: LocationInput = serde_json::from_str(&location)
            .map_err(|error| Error::from_reason(format!("invalid space location: {error}")))?;
        let preferences: Vec<(String, String)> = match preferences {
            Some(raw) => serde_json::from_str(&raw)
                .map_err(|error| Error::from_reason(format!("invalid preferences: {error}")))?,
            None => Vec::new(),
        };
        let grants: Vec<InitialGrant> = match grants {
            Some(raw) => serde_json::from_str(&raw)
                .map_err(|error| Error::from_reason(format!("invalid grants: {error}")))?,
            None => Vec::new(),
        };
        let grants: Vec<(AclGrantee, &str)> = grants
            .iter()
            .map(|grant| (grant.grantee(), grant.permission.as_str()))
            .collect();
        let space = self
            .inner
            .create_space(
                actor_from(Some(actor))?,
                &location.into_location(),
                NewSpace {
                    id: &space_id,
                    name: &name,
                    slug: &slug,
                    grants: &grants,
                    preferences: &preferences,
                },
            )
            .await
            .map_err(napi_err)?;
        serde_json::to_string(&space).map_err(|error| Error::from_reason(error.to_string()))
    }

    #[napi]
    pub async fn get_space(&self, space_id: String) -> Result<Option<String>> {
        self.inner
            .get_space(&space_id)
            .await
            .map_err(napi_err)?
            .map(|space| {
                serde_json::to_string(&space).map_err(|e| Error::from_reason(e.to_string()))
            })
            .transpose()
    }

    #[napi]
    pub fn close_space(&self, space_id: String) -> bool {
        self.inner.close_space(&space_id)
    }

    #[napi]
    pub fn open_space_count(&self) -> u32 {
        self.inner.open_space_count() as u32
    }

    #[napi]
    pub fn search_stats(&self) -> CoreSearchStats {
        let stats = search_stats();
        CoreSearchStats {
            candidates: stats.candidates as f64,
            embedding_bytes: stats.embedding_bytes as f64,
        }
    }

    fn select_blob_store(&self, store: &str) -> Result<Arc<dyn BlobStore>> {
        match store {
            "blobs" => Ok(self.inner.blobs.clone()),
            "transforms" => Ok(self.inner.transform_cache.clone()),
            other => Err(Error::from_reason(format!("unknown blob store: {other}"))),
        }
    }

    #[napi]
    pub async fn blob_put(
        &self,
        store: String,
        space_id: String,
        key: String,
        data: Buffer,
    ) -> Result<()> {
        let blobs = self.select_blob_store(&store)?;
        blobs
            .put(&space_id, &key, data.to_vec().into())
            .await
            .map_err(napi_err)
    }

    #[napi]
    pub async fn blob_put_conditional(
        &self,
        store: String,
        space_id: String,
        key: String,
        data: Buffer,
        if_match: Option<String>,
    ) -> Result<Option<String>> {
        let blobs = self.select_blob_store(&store)?;
        let condition = match if_match {
            Some(etag) => PutCondition::IfMatch(etag),
            None => PutCondition::IfNoneMatch,
        };
        match blobs
            .put_conditional(&space_id, &key, data.to_vec().into(), condition)
            .await
            .map_err(napi_err)?
        {
            ConditionalPut::Stored { etag } => Ok(Some(etag)),
            ConditionalPut::Conflict => Ok(None),
        }
    }

    #[napi]
    pub async fn blob_put_hashed(
        &self,
        store: String,
        space_id: String,
        extension: String,
        #[napi(ts_arg_type = "() => Promise<Buffer | null>")] body: BodySource,
    ) -> Result<String> {
        let blobs = self.select_blob_store(&store)?;
        let upload = blobs
            .put_hashed(&space_id, &extension, body_from(body))
            .await
            .map_err(napi_err)?;
        serde_json::to_string(&upload).map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub async fn blob_put_stream(
        &self,
        store: String,
        space_id: String,
        key: String,
        #[napi(ts_arg_type = "() => Promise<Buffer | null>")] body: BodySource,
    ) -> Result<()> {
        let blobs = self.select_blob_store(&store)?;
        blobs.put_stream(&space_id, &key, body_from(body)).await.map_err(napi_err)
    }

    #[napi]
    pub async fn blob_read(
        &self,
        store: String,
        space_id: String,
        key: String,
    ) -> Result<Option<Buffer>> {
        let blobs = self.select_blob_store(&store)?;
        let data = blobs.read(&space_id, &key).await.map_err(napi_err)?;
        Ok(data.map(|b| Buffer::from(b.to_vec())))
    }

    /// `start` and `end` are inclusive and given together, or omitted for the whole blob.
    #[napi]
    pub async fn blob_read_stream(
        &self,
        store: String,
        space_id: String,
        key: String,
        start: Option<f64>,
        end: Option<f64>,
    ) -> Result<Option<CoreBody>> {
        let blobs = self.select_blob_store(&store)?;
        let range = start.zip(end).map(|(start, end)| ByteRange {
            start: start.max(0.0) as u64,
            end: end.max(0.0) as u64,
        });
        let stream = blobs.read_stream(&space_id, &key, range).await.map_err(napi_err)?;
        Ok(stream.map(|stream| CoreBody::new(stream, None)))
    }

    #[napi]
    pub async fn blob_stat(
        &self,
        store: String,
        space_id: String,
        key: String,
    ) -> Result<Option<String>> {
        let blobs = self.select_blob_store(&store)?;
        let Some(stat) = blobs.stat(&space_id, &key).await.map_err(napi_err)? else {
            return Ok(None);
        };
        let updated_ms = stat
            .updated_at
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        serde_json::to_string(&serde_json::json!({
            "size": stat.size,
            "updatedAt": updated_ms,
            "etag": stat.etag,
        }))
        .map(Some)
        .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub async fn blob_delete(&self, store: String, space_id: String, key: String) -> Result<()> {
        let blobs = self.select_blob_store(&store)?;
        blobs.delete(&space_id, &key).await.map_err(napi_err)
    }

    #[napi]
    pub async fn blob_delete_all(&self, store: String, space_id: String) -> Result<()> {
        let blobs = self.select_blob_store(&store)?;
        blobs.delete_all(&space_id).await.map_err(napi_err)
    }

    #[napi]
    pub async fn blob_list(
        &self,
        store: String,
        space_id: String,
        prefix: Option<String>,
        cursor: Option<String>,
        limit: Option<u32>,
    ) -> Result<String> {
        let blobs = self.select_blob_store(&store)?;
        let listing = blobs
            .list(
                &space_id,
                ListOptions {
                    prefix,
                    cursor,
                    limit: limit.map(|n| n as usize),
                },
            )
            .await
            .map_err(napi_err)?;
        let files: Vec<serde_json::Value> = listing
            .files
            .into_iter()
            .map(|f| {
                let updated_ms = f
                    .updated_at
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                serde_json::json!({
                    "key": f.key,
                    "size": f.size,
                    "updatedAt": updated_ms,
                })
            })
            .collect();
        serde_json::to_string(&serde_json::json!({
            "files": files,
            "cursor": listing.cursor,
        }))
        .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub async fn blob_redirect_url(
        &self,
        store: String,
        space_id: String,
        key: String,
    ) -> Result<Option<String>> {
        let blobs = self.select_blob_store(&store)?;
        blobs.redirect_url(&space_id, &key).await.map_err(napi_err)
    }

    #[napi]
    pub async fn job_cache_read(&self, scope: String, key: String) -> Result<Option<Buffer>> {
        let data = self
            .inner
            .job_cache
            .read(&scope, &key)
            .await
            .map_err(napi_err)?;
        Ok(data.map(|b| Buffer::from(b.to_vec())))
    }

    #[napi]
    pub async fn job_cache_write(
        &self,
        scope: String,
        key: String,
        entry: Buffer,
    ) -> Result<()> {
        self.inner
            .job_cache
            .write(&scope, &key, &entry)
            .await
            .map_err(napi_err)
    }

    #[napi]
    pub async fn job_cache_delete(&self, scope: String, key: String) -> Result<()> {
        self.inner
            .job_cache
            .delete(&scope, &key)
            .await
            .map_err(napi_err)
    }
}

/// Process-wide totals of the work query searches did.
#[napi(object)]
pub struct CoreSearchStats {
    pub candidates: f64,
    pub embedding_bytes: f64,
}
