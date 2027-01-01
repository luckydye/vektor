use std::sync::Arc;

use vektor_core::quota::{QuotaKey, QuotaLimits};
use vektor_core::Error;

use crate::{TestSpace, DAY};

fn limited(space: &TestSpace, json: &str) -> vektor_core::space::SpaceHandle {
    space.handle.with_limits(Arc::new(QuotaLimits::from_json(json).unwrap()))
}

#[tokio::test]
async fn a_reservation_is_replaced_by_what_was_used() {
    let space = TestSpace::new().await;
    let usage = space.quota().usage(QuotaKey::SpaceAiWeeklyTokens).await.unwrap();
    assert_eq!((usage.period_start.as_deref(), usage.used, usage.limit), (Some("2026-01-05"), 0, None));

    let reservation = space.quota().reserve(QuotaKey::SpaceAiWeeklyTokens, 1_000).await.unwrap();
    assert!(space.quota().usage(QuotaKey::SpaceAiWeeklyTokens).await.unwrap().used > 1_000, "the answer is reserved too");
    space.quota().settle(&reservation.id, Some(1_200)).await.unwrap();
    assert_eq!(space.quota().usage(QuotaKey::SpaceAiWeeklyTokens).await.unwrap().used, 1_200);

    let unknown = space.quota().reserve(QuotaKey::SpaceAiWeeklyTokens, 1_000).await.unwrap();
    let reserved = space.quota().usage(QuotaKey::SpaceAiWeeklyTokens).await.unwrap().used;
    space.quota().settle(&unknown.id, None).await.unwrap();
    assert_eq!(space.quota().usage(QuotaKey::SpaceAiWeeklyTokens).await.unwrap().used, reserved);
}

#[tokio::test]
async fn the_weekly_limit_holds_until_monday() {
    let space = TestSpace::new().await;
    let handle = limited(&space, &format!(r#"{{"{}":1000}}"#, QuotaKey::SpaceAiWeeklyTokens.as_str()));
    let quota = handle.quota();
    quota.reserve(QuotaKey::SpaceAiWeeklyTokens, 900).await.unwrap();
    assert_eq!(quota.usage(QuotaKey::SpaceAiWeeklyTokens).await.unwrap().used, 1_000, "a reservation never exceeds the limit");
    assert!(matches!(quota.reserve(QuotaKey::SpaceAiWeeklyTokens, 1).await, Err(Error::QuotaExceeded { .. })));

    space.advance(6 * DAY);
    assert!(quota.reserve(QuotaKey::SpaceAiWeeklyTokens, 1).await.is_err());
    space.advance(DAY);
    let usage = quota.usage(QuotaKey::SpaceAiWeeklyTokens).await.unwrap();
    assert_eq!((usage.period_start.as_deref(), usage.used), (Some("2026-01-12"), 0));
    assert!(quota.reserve(QuotaKey::SpaceAiWeeklyTokens, 1).await.is_ok());
}

#[tokio::test]
async fn absent_limits_are_not_enforced() {
    let space = TestSpace::new().await;
    assert!(space.quota().reserve(QuotaKey::SpaceAiWeeklyTokens, 1_000).await.is_ok());
    let handle = limited(&space, &format!(r#"{{"{}":null}}"#, QuotaKey::SpaceAiWeeklyTokens.as_str()));
    assert_eq!(handle.quota().usage(QuotaKey::SpaceAiWeeklyTokens).await.unwrap().limit, None);
    assert!(handle.quota().reserve(QuotaKey::SpaceAiWeeklyTokens, 1_000).await.is_ok());
}
