//! Timers and heavy work: on tokio, or in a WebAssembly isolate, which has neither its clock nor threads.

#[cfg(not(target_family = "wasm"))]
mod platform {
    use crate::{Error, Result};

    pub use tokio::time::sleep;

    pub async fn blocking<T: Send + 'static>(
        name: &str,
        work: impl FnOnce() -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let done = tokio::task::spawn_blocking(work).await;
        done.unwrap_or_else(|error| Err(Error::new(format!("{name} failed: {error}"))))
    }
}

#[cfg(target_family = "wasm")]
mod platform {
    use std::future::Future;
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use std::time::Duration;

    use wasm_bindgen::prelude::*;
    use wasm_bindgen_futures::JsFuture;

    use crate::Result;

    #[wasm_bindgen]
    extern "C" {
        #[wasm_bindgen(js_name = setTimeout)]
        fn set_timeout(done: &js_sys::Function, ms: f64) -> JsValue;
        #[wasm_bindgen(js_name = clearTimeout)]
        fn clear_timeout(id: &JsValue);
    }

    pub struct Sleep {
        timer: JsValue,
        elapsed: JsFuture,
    }

    // One isolate is one thread.
    unsafe impl Send for Sleep {}

    impl Future for Sleep {
        type Output = ();

        fn poll(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<()> {
            Pin::new(&mut self.elapsed).poll(context).map(drop)
        }
    }

    impl Drop for Sleep {
        fn drop(&mut self) {
            clear_timeout(&self.timer);
        }
    }

    pub fn sleep(duration: Duration) -> Sleep {
        let mut timer = JsValue::NULL;
        let elapsed = js_sys::Promise::new(&mut |resolve, _| {
            timer = set_timeout(&resolve, duration.as_millis() as f64);
        });
        Sleep { timer, elapsed: elapsed.into() }
    }

    pub async fn blocking<T>(_: &str, work: impl FnOnce() -> Result<T>) -> Result<T> {
        work()
    }
}

pub use platform::{blocking, sleep};
