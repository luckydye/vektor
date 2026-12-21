use napi::bindgen_prelude::{Buffer, Promise, Result};
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction};
use napi::tokio::sync::Mutex;
use napi_derive::napi;

use vektor_core::blob::ByteStream;

use crate::napi_err;

/// Pulls the next chunk of a JavaScript body; it resolves to null at the end and rejects on failure.
pub type BodySource = ThreadsafeFunction<(), ErrorStrategy::Fatal>;

pub fn body_from(source: BodySource) -> ByteStream {
    Box::pin(futures::stream::unfold(Some(source), |source| async move {
        let source = source?;
        let pulled = async {
            source.call_async::<Promise<Option<Buffer>>>(()).await?.await
        }
        .await;
        match pulled {
            Ok(Some(chunk)) => Some((Ok(chunk.to_vec().into()), Some(source))),
            Ok(None) => None,
            Err(error) => Some((Err(std::io::Error::other(error.to_string())), None)),
        }
    }))
}

/// A stream read chunk by chunk from JavaScript.
#[napi]
pub struct CoreBody {
    stream: Mutex<Option<ByteStream>>,
    meta: Option<String>,
}

impl CoreBody {
    pub fn new(stream: ByteStream, meta: Option<String>) -> Self {
        Self { stream: Mutex::new(Some(stream)), meta }
    }
}

#[napi]
impl CoreBody {
    /// JSON describing the body: its size, or the response it belongs to.
    #[napi(getter)]
    pub fn meta(&self) -> Option<String> {
        self.meta.clone()
    }

    #[napi]
    pub async fn next(&self) -> Result<Option<Buffer>> {
        use futures::StreamExt;
        let mut held = self.stream.lock().await;
        while let Some(stream) = held.as_mut() {
            match stream.next().await {
                Some(Ok(chunk)) if chunk.is_empty() => {}
                Some(Ok(chunk)) => return Ok(Some(Buffer::from(chunk.to_vec()))),
                Some(Err(error)) => {
                    *held = None;
                    return Err(napi_err(error.into()));
                }
                None => *held = None,
            }
        }
        Ok(None)
    }

    #[napi]
    pub async fn close(&self) -> Result<()> {
        *self.stream.lock().await = None;
        Ok(())
    }
}
