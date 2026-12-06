//! The attribution of the request being served, so every audit entry the request
//! writes credits the app without each call passing it along.
//! Port of `server/src/acl/attribution.ts` (an `AsyncLocalStorage` there, a tokio
//! task-local here).
//!
//! The consumer wraps one request in [`with_attribution_scope`], notes the
//! attribution of a verified job token with [`note_request_attribution`], and the
//! audit writers read [`current_attribution`].

use std::cell::RefCell;
use std::future::Future;

use super::apps::Attribution;

tokio::task_local! {
    static SCOPE: RefCell<Option<Attribution>>;
}

/// Run `fut` as one request, with no attribution until a job token supplies one.
pub async fn with_attribution_scope<F: Future>(fut: F) -> F::Output {
    SCOPE.scope(RefCell::new(None), fut).await
}

/// Records the attribution of a job token the current request was verified with.
/// A no-op outside a scope.
pub fn note_request_attribution(attribution: Attribution) {
    let _ = SCOPE.try_with(|scope| {
        *scope.borrow_mut() = Some(attribution);
    });
}

/// The attribution noted for the current request; `None` outside a scope.
pub fn current_attribution() -> Option<Attribution> {
    SCOPE.try_with(|scope| scope.borrow().clone()).ok().flatten()
}
