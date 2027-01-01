use napi::bindgen_prelude::{Promise, Result};
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction};
use napi::Error;
use napi_derive::napi;

use std::sync::Arc;

use vektor_core::files::ingest::NewUpload;
use vektor_core::space::SpaceHandle;

use crate::body::{body_from, BodySource};
use crate::reservations::{Reservations, Transactions};

use crate::calls;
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
    pub async fn read(&self) -> Result<Option<String>> {
        calls::read_space(&self.inner).await.map_err(napi_err)
    }

    #[napi]
    pub async fn update(
        &self,
        name: String,
        slug: String,
        preferences: Option<String>,
    ) -> Result<Option<String>> {
        calls::update_space(&self.inner, &name, &slug, preferences.as_deref())
            .await
            .map_err(napi_err)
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
                    let id = transactions.open(tx);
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
        calls::invoke_in_tx(&handle, &self.reservations, &method, args.as_deref()).await.map_err(napi_err)
    }

    /// Stores a file under its content hash and indexes it.
    #[napi]
    pub async fn store_upload(
        &self,
        original_name: String,
        reference_id: Option<String>,
        mime_type: Option<String>,
        #[napi(ts_arg_type = "() => Promise<Buffer | null>")] body: BodySource,
        limits: Option<String>,
    ) -> Result<String> {
        let upload = NewUpload { original_name, reference_id, mime_type };
        let space = calls::with_limits(&self.inner, limits.as_deref()).map_err(napi_err)?;
        let stored =
            space.files().store_upload(upload, body_from(body)).await.map_err(napi_err)?;
        calls::to_json(&stored).map_err(napi_err)
    }

    #[napi]
    pub async fn invoke(&self, method: String, args: Option<String>) -> Result<String> {
        calls::invoke(&self.inner, &self.reservations, &method, args.as_deref())
            .await
            .map_err(napi_err)
    }
}
