use napi::bindgen_prelude::{Promise, Result};
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction};
use napi::Error;
use napi_derive::napi;

use std::sync::Arc;

use serde_json::json;

use vektor_core::files::ingest::NewUpload;
use vektor_core::space::SpaceHandle;

use crate::body::{body_from, BodySource};
use crate::reservations::{Reservations, Transactions};

use crate::dispatch::{self, Args};
use crate::napi_err;

#[napi]
pub struct CoreSpace {
    inner: SpaceHandle,
    reservations: Arc<Reservations>,
    transactions: Arc<Transactions>,
}

impl CoreSpace {
    pub(crate) fn new(
        inner: SpaceHandle,
        reservations: Arc<Reservations>,
        transactions: Arc<Transactions>,
    ) -> Self {
        Self {
            inner,
            reservations,
            transactions,
        }
    }
}

#[napi]
impl CoreSpace {
    #[napi]
    pub fn with_actor(&self, actor: String) -> Result<CoreSpace> {
        let actor: vektor_core::acl::actor::Actor = serde_json::from_str(&actor)
            .map_err(|error| Error::from_reason(format!("invalid actor: {error}")))?;
        Ok(CoreSpace::new(
            self.inner.clone().with_actor(actor),
            self.reservations.clone(),
            self.transactions.clone(),
        ))
    }

    #[napi]
    pub fn id(&self) -> String {
        self.inner.id().to_owned()
    }

    #[napi]
    pub fn invalidate(&self) {
        self.inner.invalidate();
    }

    #[napi]
    pub async fn check_foreign_writes(&self) -> Result<bool> {
        self.inner
            .store()
            .check_foreign_writes()
            .await
            .map_err(napi_err)
    }

    #[napi]
    pub async fn read(&self) -> Result<Option<String>> {
        self.inner
            .read()
            .await
            .map_err(napi_err)?
            .map(|space| {
                serde_json::to_string(&space).map_err(|e| Error::from_reason(e.to_string()))
            })
            .transpose()
    }

    #[napi]
    pub async fn update(
        &self,
        name: String,
        slug: String,
        preferences: Option<String>,
    ) -> Result<Option<String>> {
        let preferences: Vec<(String, String)> = match preferences {
            Some(raw) => serde_json::from_str(&raw)
                .map_err(|error| Error::from_reason(format!("invalid preferences: {error}")))?,
            None => Vec::new(),
        };
        self.inner
            .update(&name, &slug, Some(&preferences))
            .await
            .map_err(napi_err)?
            .map(|space| {
                serde_json::to_string(&space).map_err(|e| Error::from_reason(e.to_string()))
            })
            .transpose()
    }

    #[napi]
    pub async fn tx(&self, callback: ThreadsafeFunction<u32, ErrorStrategy::Fatal>) -> Result<()> {
        let transactions = self.transactions.clone();
        self.inner
            .clone()
            .tx(move |tx| {
                let transactions = transactions.clone();
                let callback = callback.clone();
                async move {
                    let id = transactions.open(SpaceHandle::from(tx));
                    let result = callback.call_async::<Promise<()>>(id as u32).await;
                    let promise = result.map_err(|error| {
                        vektor_core::Error::other(format!("transaction callback failed: {error}"))
                    })?;
                    let settled = promise.await.map_err(|error| {
                        vektor_core::Error::other(format!("transaction callback failed: {error}"))
                    });
                    transactions.close(id);
                    settled?;
                    Ok(())
                }
            })
            .await
            .map_err(napi_err)
    }

    #[napi]
    pub async fn tx_invoke(
        &self,
        tx_id: u32,
        method: String,
        args: Option<String>,
    ) -> Result<String> {
        let handle = self
            .transactions
            .get(tx_id as u64)
            .ok_or_else(|| Error::from_reason("transaction is not open"))?;
        let args: serde_json::Value = match args {
            Some(raw) if !raw.trim().is_empty() => serde_json::from_str(&raw)
                .map_err(|error| Error::from_reason(format!("invalid arguments: {error}")))?,
            _ => serde_json::Value::Object(Default::default()),
        };
        let args = Args::new(args)?;
        let value = dispatch::dispatch(&handle, &method, &args)
            .await
            .map_err(napi_err)?;
        serde_json::to_string(&value).map_err(|error| Error::from_reason(error.to_string()))
    }

    /// Stores a file under its content hash and indexes it.
    #[napi]
    pub async fn store_upload(
        &self,
        original_name: String,
        document_id: Option<String>,
        mime_type: Option<String>,
        #[napi(ts_arg_type = "() => Promise<Buffer | null>")] body: BodySource,
    ) -> Result<String> {
        let upload = NewUpload { original_name, document_id, mime_type };
        let stored =
            self.inner.files().store_upload(upload, body_from(body)).await.map_err(napi_err)?;
        serde_json::to_string(&stored).map_err(|error| Error::from_reason(error.to_string()))
    }

    #[napi]
    pub async fn invoke(&self, method: String, args: Option<String>) -> Result<String> {
        let args: serde_json::Value = match args {
            Some(raw) if !raw.trim().is_empty() => serde_json::from_str(&raw)
                .map_err(|error| Error::from_reason(format!("invalid arguments: {error}")))?,
            _ => serde_json::Value::Object(Default::default()),
        };
        let args = Args::new(args)?;
        let value = match method.as_str() {
            "ai.reserveTokens" => {
                let reservation = self
                    .inner
                    .ai()
                    .reserve_tokens(args.i64("inputTokens").map_err(napi_err)?)
                    .await
                    .map_err(napi_err)?;
                json!({ "id": self.reservations.insert(self.inner.id(), reservation) })
            }
            "ai.settleTokens" => {
                let id = args.i64("id").map_err(napi_err)? as u64;
                let mut reservation = self
                    .reservations
                    .take(self.inner.id(), id)
                    .ok_or_else(|| Error::from_reason("unknown AI token reservation"))?;
                reservation
                    .settle(self.inner.store(), args.opt_i64("actualTokens"))
                    .await
                    .map_err(napi_err)?;
                serde_json::Value::Null
            }
            _ => dispatch::dispatch(&self.inner, &method, &args)
                .await
                .map_err(napi_err)?,
        };
        serde_json::to_string(&value).map_err(|error| Error::from_reason(error.to_string()))
    }
}
