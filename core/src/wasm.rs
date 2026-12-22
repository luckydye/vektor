//! What a Workers isolate has instead of threads and a tokio runtime.
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use futures::future::{select, Either};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_name = setTimeout)]
    fn set_timeout(done: &js_sys::Function, ms: f64) -> JsValue;
    #[wasm_bindgen(js_name = clearTimeout)]
    fn clear_timeout(id: &JsValue);
}

struct Timer(JsValue);

impl Drop for Timer {
    fn drop(&mut self) {
        clear_timeout(&self.0);
    }
}

pub struct Elapsed;

/// `tokio::time::timeout` on the isolate's timers; like it, this only interrupts work that awaits.
pub async fn timeout<F: Future>(limit: Duration, work: F) -> Result<F::Output, Elapsed> {
    AssertSend(async {
        let mut timer = None;
        let elapsed = js_sys::Promise::new(&mut |resolve, _| {
            timer = Some(Timer(set_timeout(&resolve, limit.as_millis() as f64)));
        });
        match select(std::pin::pin!(work), JsFuture::from(elapsed)).await {
            Either::Left((output, _)) => Ok(output),
            Either::Right(_) => Err(Elapsed),
        }
    })
    .await
}

/// A future over JS handles; one isolate is one thread.
pub struct AssertSend<F>(pub F);
unsafe impl<F> Send for AssertSend<F> {}
impl<F: Future> Future for AssertSend<F> {
    type Output = F::Output;
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<F::Output> {
        unsafe { self.map_unchecked_mut(|s| &mut s.0) }.poll(cx)
    }
}
