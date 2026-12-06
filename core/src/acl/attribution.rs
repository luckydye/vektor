use std::cell::RefCell;
use std::future::Future;

use super::apps::Attribution;

tokio::task_local! {
    static SCOPE: RefCell<Option<Attribution>>;
}

pub async fn with_attribution_scope<F: Future>(fut: F) -> F::Output {
    SCOPE.scope(RefCell::new(None), fut).await
}

pub fn note_request_attribution(attribution: Attribution) {
    let _ = SCOPE.try_with(|scope| {
        *scope.borrow_mut() = Some(attribution);
    });
}

pub fn current_attribution() -> Option<Attribution> {
    SCOPE.try_with(|scope| scope.borrow().clone()).ok().flatten()
}
