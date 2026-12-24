use futures::StreamExt;
use js_sys::{Function, Promise, Uint8Array};
use tokio::sync::Mutex;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

use vektor_core::blob::ByteStream;
use vektor_core::db::conn::js_error;
use vektor_core::wasm::AssertSend;

use crate::{js_err, Js};

/// Pulls the next chunk of a JavaScript body; it resolves to null at the end and rejects on failure.
struct BodySource(Function);
unsafe impl Send for BodySource {}

impl BodySource {
    async fn pull(&self) -> Js<Option<Uint8Array>> {
        let pulled = self.0.call0(&JsValue::NULL)?.dyn_into::<Promise>()?;
        let chunk = JsFuture::from(pulled).await?;
        if chunk.is_null() { Ok(None) } else { Ok(Some(chunk.dyn_into()?)) }
    }
}

pub fn body_from(source: Function) -> ByteStream {
    Box::pin(futures::stream::unfold(Some(BodySource(source)), |source| {
        AssertSend(async move {
            let source = source?;
            match source.pull().await {
                Ok(Some(chunk)) => Some((Ok(chunk.to_vec().into()), Some(source))),
                Ok(None) => None,
                Err(error) => Some((Err(std::io::Error::other(js_error(error))), None)),
            }
        })
    }))
}

/// A stream read chunk by chunk from JavaScript.
#[wasm_bindgen]
pub struct CoreBody(Mutex<Option<ByteStream>>);

impl CoreBody {
    pub fn new(stream: ByteStream) -> Self {
        Self(Mutex::new(Some(stream)))
    }
}

#[wasm_bindgen]
impl CoreBody {
    pub async fn next(&self) -> Js<Option<Uint8Array>> {
        let mut held = self.0.lock().await;
        while let Some(stream) = held.as_mut() {
            match stream.next().await {
                Some(Ok(chunk)) if chunk.is_empty() => {}
                Some(Ok(chunk)) => return Ok(Some(Uint8Array::from(&chunk[..]))),
                Some(Err(error)) => {
                    *held = None;
                    return Err(js_err(error.into()));
                }
                None => *held = None,
            }
        }
        Ok(None)
    }

    pub async fn close(&self) {
        *self.0.lock().await = None;
    }
}
