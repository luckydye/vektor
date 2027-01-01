use std::sync::Arc;

use async_trait::async_trait;
use js_sys::{Array, Float32Array, Function, Object, Promise, Reflect, Uint8Array};
use serde_json::json;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

use vektor_core::blob::r2::{JsBucket, R2BlobStore};
use vektor_core::blob::{BlobStore, ByteRange, ConditionalPut, ListOptions, PutCondition};
use vektor_core::db::conn::{js_error, DurableSql, JsSql};
use vektor_core::db::{create_id, ChangeSink, IdType, SpaceChange};
use vektor_core::platform::config::Config;
use vektor_core::platform::deps::SpaceDeps;
use vektor_core::platform::locator::{SpaceLocation, SpaceLocator};
use vektor_core::platform::state::Platform;
use vektor_core::search::embedding::Embedder;
use vektor_core::wasm::AssertSend;
use vektor_core::{Error, Result};

use crate::body::{body_from, CoreBody};
use crate::calls::{self, SpaceCreation};
use crate::reservations::{Reservations, Transactions};
use crate::space::CoreSpace;
use crate::{js_err, Js};

struct JsSink(Function);
// One isolate is one thread.
unsafe impl Send for JsSink {}
unsafe impl Sync for JsSink {}

impl ChangeSink for JsSink {
    fn publish(&self, space_id: &str, changes: &[SpaceChange]) {
        let payload = calls::to_json(&json!({ "spaceId": space_id, "changes": changes }))
            .expect("change set serializes");
        if let Err(error) = self.0.call1(&JsValue::NULL, &payload.into()) {
            wasm_bindgen::throw_val(error);
        }
    }
}

/// The model runs elsewhere; `embed` takes the texts and resolves to their vectors.
struct JsEmbedder {
    model: String,
    embed: Function,
}
unsafe impl Send for JsEmbedder {}
unsafe impl Sync for JsEmbedder {}

impl JsEmbedder {
    async fn call(&self, texts: &[String]) -> Js<Vec<Vec<f32>>> {
        let texts: Array = texts.iter().map(|text| JsValue::from_str(text)).collect();
        let vectors = self.embed.call1(&JsValue::NULL, &texts)?.dyn_into::<Promise>()?;
        let vectors = JsFuture::from(vectors).await?.dyn_into::<Array>()?;
        Ok(vectors.iter().map(|vector| Float32Array::new(&vector).to_vec()).collect())
    }
}

#[async_trait]
impl Embedder for JsEmbedder {
    fn model(&self) -> &str {
        &self.model
    }

    async fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        AssertSend(self.call(texts)).await.map_err(js_error)
    }
}

/// A Durable Object reaches the one database it owns, and a Worker reaches none.
struct OwnSpace(Option<DurableSql>);

#[async_trait]
impl SpaceLocator for OwnSpace {
    async fn locate(&self, _: &str) -> Result<Option<SpaceLocation>> {
        Ok(self.0.clone().map(SpaceLocation::Durable))
    }
}

#[wasm_bindgen]
pub struct CorePlatform {
    inner: Platform,
    transform_cache: Arc<dyn BlobStore>,
    reservations: Arc<Reservations>,
    transactions: Arc<Transactions>,
    sql: Option<DurableSql>,
}

impl CorePlatform {
    fn store(&self, name: &str) -> Js<&dyn BlobStore> {
        match name {
            "blobs" => Ok(&*self.inner.blobs),
            "transforms" => Ok(&*self.transform_cache),
            other => Err(js_err(Error::other(format!("unknown blob store: {other}")))),
        }
    }
}

#[wasm_bindgen]
impl CorePlatform {
    /// `settings` holds what the native core reads from its environment.
    pub fn open(
        sql: Option<JsSql>,
        blobs: JsBucket,
        transforms: JsBucket,
        on_change: Function,
        embedding_model: String,
        embed: Function,
        settings: &Object,
    ) -> Js<CorePlatform> {
        let config =
            Config::from_settings(|name| Reflect::get(settings, &name.into()).ok()?.as_string());
        let deps = SpaceDeps::from_config(&config)
            .map_err(js_err)?
            .with_embedder(Arc::new(JsEmbedder { model: embedding_model, embed }));
        let sql = sql.map(DurableSql);
        Ok(Self {
            inner: Platform::open_with(
                deps,
                config,
                Arc::new(OwnSpace(sql.clone())),
                Arc::new(JsSink(on_change)),
                Arc::new(R2BlobStore(blobs)),
            ),
            transform_cache: Arc::new(R2BlobStore(transforms)),
            reservations: Arc::default(),
            transactions: Arc::default(),
            sql,
        })
    }

    pub async fn space(
        &self,
        space_id: String,
        actor: Option<String>,
        limits: Option<String>,
    ) -> Js<CoreSpace> {
        let space = self.inner.space(&space_id).await.map_err(js_err)?;
        let space = space
            .with_actor(calls::actor_from(actor.as_deref()).map_err(js_err)?);
        let inner = calls::with_limits(&space, limits.as_deref()).map_err(js_err)?;
        Ok(CoreSpace {
            inner,
            reservations: self.reservations.clone(),
            transactions: self.transactions.clone(),
        })
    }

    #[wasm_bindgen(js_name = createSpaceId)]
    pub fn create_space_id(&self) -> String {
        create_id(IdType::Space)
    }

    #[wasm_bindgen(js_name = createSpace)]
    pub async fn create_space(
        &self,
        id: String,
        name: String,
        slug: String,
        actor: String,
        preferences: Option<String>,
        limits: Option<String>,
    ) -> Js<String> {
        let sql = self.sql.clone().ok_or_else(|| {
            js_err(Error::other("only a Durable Object can hold a space"))
        })?;
        let new = SpaceCreation {
            id: &id,
            name: &name,
            slug: &slug,
            actor: &actor,
            preferences: preferences.as_deref(),
            limits: limits.as_deref(),
        };
        calls::create_space(&self.inner, &SpaceLocation::Durable(sql), new).await.map_err(js_err)
    }

    /// Embeds a query once for a search over several spaces.
    #[wasm_bindgen(js_name = embedQuery)]
    pub async fn embed_query(&self, query: String) -> Js<Option<Vec<f64>>> {
        self.inner.embed_query(&query).await.map_err(js_err)
    }

    #[wasm_bindgen(js_name = blobPut)]
    pub async fn blob_put(&self, store: String, space_id: String, key: String, data: Vec<u8>) -> Js<()> {
        self.store(&store)?.put(&space_id, &key, data.into()).await.map_err(js_err)
    }

    /// Returns the new etag, or nothing when the condition did not hold.
    #[wasm_bindgen(js_name = blobPutConditional)]
    pub async fn blob_put_conditional(
        &self,
        store: String,
        space_id: String,
        key: String,
        data: Vec<u8>,
        if_match: Option<String>,
    ) -> Js<Option<String>> {
        let condition = if_match.map_or(PutCondition::IfNoneMatch, PutCondition::IfMatch);
        let put = self
            .store(&store)?
            .put_conditional(&space_id, &key, data.into(), condition)
            .await
            .map_err(js_err)?;
        Ok(match put {
            ConditionalPut::Stored { etag } => Some(etag),
            ConditionalPut::Conflict => None,
        })
    }

    #[wasm_bindgen(js_name = blobPutHashed)]
    pub async fn blob_put_hashed(
        &self,
        store: String,
        space_id: String,
        extension: String,
        body: Function,
    ) -> Js<String> {
        let upload = self
            .store(&store)?
            .put_hashed(&space_id, &extension, body_from(body))
            .await
            .map_err(js_err)?;
        calls::to_json(&upload).map_err(js_err)
    }

    #[wasm_bindgen(js_name = blobPutStream)]
    pub async fn blob_put_stream(
        &self,
        store: String,
        space_id: String,
        key: String,
        body: Function,
    ) -> Js<()> {
        self.store(&store)?.put_stream(&space_id, &key, body_from(body)).await.map_err(js_err)
    }

    #[wasm_bindgen(js_name = blobRead)]
    pub async fn blob_read(&self, store: String, space_id: String, key: String) -> Js<Option<Uint8Array>> {
        let data = self.store(&store)?.read(&space_id, &key).await.map_err(js_err)?;
        Ok(data.map(|data| Uint8Array::from(&data[..])))
    }

    /// `start` and `end` are inclusive and given together, or omitted for the whole blob.
    #[wasm_bindgen(js_name = blobReadStream)]
    pub async fn blob_read_stream(
        &self,
        store: String,
        space_id: String,
        key: String,
        start: Option<f64>,
        end: Option<f64>,
    ) -> Js<Option<CoreBody>> {
        let range =
            start.zip(end).map(|(start, end)| ByteRange { start: start as u64, end: end as u64 });
        let stream =
            self.store(&store)?.read_stream(&space_id, &key, range).await.map_err(js_err)?;
        Ok(stream.map(CoreBody::new))
    }

    #[wasm_bindgen(js_name = blobStat)]
    pub async fn blob_stat(&self, store: String, space_id: String, key: String) -> Js<Option<String>> {
        let stat = self.store(&store)?.stat(&space_id, &key).await.map_err(js_err)?;
        stat.map(calls::stat_json).transpose().map_err(js_err)
    }

    #[wasm_bindgen(js_name = blobDelete)]
    pub async fn blob_delete(&self, store: String, space_id: String, key: String) -> Js<()> {
        self.store(&store)?.delete(&space_id, &key).await.map_err(js_err)
    }

    #[wasm_bindgen(js_name = blobDeleteAll)]
    pub async fn blob_delete_all(&self, store: String, space_id: String) -> Js<()> {
        self.store(&store)?.delete_all(&space_id).await.map_err(js_err)
    }

    #[wasm_bindgen(js_name = blobList)]
    pub async fn blob_list(
        &self,
        store: String,
        space_id: String,
        prefix: Option<String>,
        cursor: Option<String>,
        limit: Option<u32>,
    ) -> Js<String> {
        let options = ListOptions { prefix, cursor, limit: limit.map(|n| n as usize) };
        let listing = self.store(&store)?.list(&space_id, options).await.map_err(js_err)?;
        calls::listing_json(listing).map_err(js_err)
    }

    #[wasm_bindgen(js_name = blobRedirectUrl)]
    pub async fn blob_redirect_url(
        &self,
        store: String,
        space_id: String,
        key: String,
    ) -> Js<Option<String>> {
        self.store(&store)?.redirect_url(&space_id, &key).await.map_err(js_err)
    }
}
