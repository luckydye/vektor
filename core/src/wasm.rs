//! What a Workers isolate has instead of threads and a tokio runtime.
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};

/// A future over JS handles; one isolate is one thread.
pub struct AssertSend<F>(pub F);
unsafe impl<F> Send for AssertSend<F> {}
impl<F: Future> Future for AssertSend<F> {
    type Output = F::Output;
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<F::Output> {
        unsafe { self.map_unchecked_mut(|s| &mut s.0) }.poll(cx)
    }
}
