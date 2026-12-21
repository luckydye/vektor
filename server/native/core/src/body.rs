use napi::bindgen_prelude::{Buffer, Promise, Result};
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction};
use napi::tokio::sync::Mutex;
use napi::Error;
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

/// The status and headers of a response whose body is streamed.
#[napi(object)]
#[derive(Clone)]
pub struct CoreResponseHead {
    pub status: u32,
    #[napi(ts_type = "Array<[string, string]>")]
    pub headers: Vec<Vec<String>>,
}

/// A stream read chunk by chunk from JavaScript.
#[napi]
pub struct CoreBody {
    stream: Mutex<Option<ByteStream>>,
    size: Option<u64>,
    head: Option<CoreResponseHead>,
}

impl CoreBody {
    pub fn new(stream: ByteStream) -> Self {
        Self { stream: Mutex::new(Some(stream)), size: None, head: None }
    }

    pub fn sized(stream: ByteStream, size: u64) -> Self {
        Self { size: Some(size), ..Self::new(stream) }
    }

    pub fn response(stream: ByteStream, head: CoreResponseHead) -> Self {
        Self { head: Some(head), ..Self::new(stream) }
    }
}

#[napi]
impl CoreBody {
    /// Throws for a body whose size was not known up front.
    #[napi(getter)]
    pub fn size(&self) -> Result<f64> {
        let size = self.size.ok_or_else(|| Error::from_reason("the body has no known size"))?;
        Ok(size as f64)
    }

    /// Throws for a body that is not a response.
    #[napi(getter)]
    pub fn head(&self) -> Result<CoreResponseHead> {
        self.head.clone().ok_or_else(|| Error::from_reason("the body is not a response"))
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
