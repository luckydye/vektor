use std::sync::Arc;

use js_sys::{Function, Promise};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

use vektor_core::db::conn::js_error;
use vektor_core::files::ingest::NewUpload;
use vektor_core::space::SpaceHandle;

use crate::body::body_from;
use crate::calls;
use crate::reservations::{Reservations, Transactions};
use crate::{js_err, Js};

#[wasm_bindgen]
pub struct CoreSpace {
    pub(crate) inner: SpaceHandle,
    pub(crate) reservations: Arc<Reservations>,
    pub(crate) transactions: Arc<Transactions>,
}

#[wasm_bindgen]
impl CoreSpace {
    pub async fn read(&self) -> Js<Option<String>> {
        calls::read_space(&self.inner).await.map_err(js_err)
    }

    pub async fn update(
        &self,
        name: String,
        slug: String,
        preferences: Option<String>,
    ) -> Js<Option<String>> {
        calls::update_space(&self.inner, &name, &slug, preferences.as_deref()).await.map_err(js_err)
    }

    /// Runs `callback` with the ID of an open transaction and waits for the promise it returns.
    pub async fn tx(&self, callback: Function) -> Js<()> {
        let transactions = &self.transactions;
        self.inner
            .tx(|tx| async move {
                let id = transactions.open(tx);
                let settled = async {
                    let running = callback.call1(&JsValue::NULL, &JsValue::from_f64(id as f64))?;
                    JsFuture::from(running.dyn_into::<Promise>()?).await
                }
                .await;
                transactions.close(id);
                settled.map(|_| ()).map_err(js_error)
            })
            .await
            .map_err(js_err)
    }

    #[wasm_bindgen(js_name = txInvoke)]
    pub async fn tx_invoke(&self, tx_id: u32, method: String, args: Option<String>) -> Js<String> {
        let space = self
            .transactions
            .get(tx_id as u64)
            .ok_or_else(|| js_sys::Error::new("transaction is not open"))?;
        calls::invoke_in_tx(&space, &self.reservations, &method, args.as_deref()).await.map_err(js_err)
    }

    /// Stores a file under its content hash and indexes it.
    #[wasm_bindgen(js_name = storeUpload)]
    pub async fn store_upload(
        &self,
        original_name: String,
        reference_id: Option<String>,
        mime_type: Option<String>,
        body: Function,
        limits: Option<String>,
    ) -> Js<String> {
        let upload = NewUpload { original_name, reference_id, mime_type };
        let space = calls::with_limits(&self.inner, limits.as_deref()).map_err(js_err)?;
        let stored =
            space.files().store_upload(upload, body_from(body)).await.map_err(js_err)?;
        calls::to_json(&stored).map_err(js_err)
    }

    pub async fn invoke(&self, method: String, args: Option<String>) -> Js<String> {
        calls::invoke(&self.inner, &self.reservations, &method, args.as_deref())
            .await
            .map_err(js_err)
    }
}
