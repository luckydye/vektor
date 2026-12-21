use vektor_core::platform::deps::SpaceDeps;
use vektor_core::Error;

use crate::{TestSpace, DAY};

#[tokio::test]
async fn a_reservation_is_replaced_by_what_was_used() {
    let space = TestSpace::new().await;
    let usage = space.ai().usage().await.unwrap();
    assert_eq!((usage.week_start.as_str(), usage.used, usage.limit), ("2026-01-05", 0, None));

    let reservation = space.ai().reserve_tokens(1_000).await.unwrap();
    assert!(space.ai().usage().await.unwrap().used > 1_000, "the answer is reserved too");
    space.ai().settle_tokens(reservation, Some(1_200)).await.unwrap();
    assert_eq!(space.ai().usage().await.unwrap().used, 1_200);

    let unknown = space.ai().reserve_tokens(1_000).await.unwrap();
    let reserved = space.ai().usage().await.unwrap().used;
    space.ai().settle_tokens(unknown, None).await.unwrap();
    assert_eq!(space.ai().usage().await.unwrap().used, reserved);
}

#[tokio::test]
async fn the_weekly_limit_holds_until_monday() {
    let space = TestSpace::new().await;
    space.ai().set_weekly_token_limit(1_000).await.unwrap();
    space.ai().reserve_tokens(900).await.unwrap();
    assert_eq!(space.ai().usage().await.unwrap().used, 1_000, "a reservation never exceeds the limit");
    assert!(matches!(space.ai().reserve_tokens(1).await, Err(Error::Conflict(_))));

    space.advance(6 * DAY);
    assert!(space.ai().reserve_tokens(1).await.is_err());
    space.advance(DAY);
    let usage = space.ai().usage().await.unwrap();
    assert_eq!((usage.week_start.as_str(), usage.used), ("2026-01-12", 0));
    assert!(space.ai().reserve_tokens(1).await.is_ok());
}

#[tokio::test]
async fn a_space_cannot_raise_the_limit_of_the_deployment() {
    let deps = SpaceDeps { max_weekly_ai_tokens: Some(5_000), ..Default::default() };
    let space = TestSpace::with_deps(deps).await;
    assert_eq!(space.ai().usage().await.unwrap().limit, Some(5_000));
    space.ai().set_weekly_token_limit(50_000).await.unwrap();
    assert_eq!(space.ai().usage().await.unwrap().limit, Some(5_000));
    space.ai().set_weekly_token_limit(100).await.unwrap();
    let usage = space.ai().usage().await.unwrap();
    assert_eq!((usage.limit, usage.max_limit), (Some(100), Some(5_000)));
}
