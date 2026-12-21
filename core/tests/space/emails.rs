use std::collections::HashSet;

use vektor_core::space::email_outbox::{EmailNotificationInit, EmailNotificationKind};

use crate::{strings, TestSpace, HOUR, MINUTE, START};

async fn mention(space: &TestSpace) -> EmailNotificationInit {
    EmailNotificationInit {
        kind: EmailNotificationKind::CommentMention,
        source_id: "comment_1".into(),
        document_id: space.document("page").await,
        published_revision: None,
        previous_published_revision: None,
        actor_id: "user_1".into(),
    }
}

#[tokio::test]
async fn each_recipient_is_notified_once_per_event() {
    let space = TestSpace::new().await;
    let event = mention(&space).await;
    assert_eq!(space.emails().enqueue(&event, &strings(&["user_2", "user_3"])).await.unwrap(), 2);
    assert_eq!(space.emails().enqueue(&event, &strings(&["user_3", "user_4"])).await.unwrap(), 1);

    let claimed = space.emails().claim_due(10).await.unwrap();
    let recipients: HashSet<_> = claimed.iter().map(|email| email.recipient_user_id.as_str()).collect();
    assert_eq!(recipients, HashSet::from(["user_2", "user_3", "user_4"]));
    assert!(space.emails().claim_due(10).await.unwrap().is_empty());

    space.emails().mark_sent(&claimed[0].id).await.unwrap();
    space.emails().mark_skipped(&claimed[1].id, "muted").await.unwrap();
    space.advance(5 * MINUTE);
    let abandoned = space.emails().claim_due(10).await.unwrap();
    assert_eq!(abandoned.len(), 1, "an email whose sender died is claimed again");
    assert_eq!(abandoned[0].id, claimed[2].id);
}

#[tokio::test]
async fn failures_back_off_and_give_up() {
    let space = TestSpace::new().await;
    space.emails().enqueue(&mention(&space).await, &strings(&["user_2"])).await.unwrap();
    assert_eq!(space.emails().next_at().await.unwrap(), Some(START));
    let mut now = START;
    for delay in [30, 60, 120, 240] {
        let email = space.emails().claim_due(1).await.unwrap().remove(0);
        space.emails().retry(&email, "smtp is down").await.unwrap();
        assert_eq!(space.emails().next_at().await.unwrap(), Some(now + delay));
        assert!(space.emails().claim_due(1).await.unwrap().is_empty());
        space.advance(delay);
        now += delay;
    }
    let email = space.emails().claim_due(1).await.unwrap().remove(0);
    assert_eq!((email.attempts, email.last_error.as_deref()), (4, Some("smtp is down")));
    space.emails().retry(&email, "smtp is down").await.unwrap();
    space.advance(24 * HOUR);
    assert!(space.emails().claim_due(1).await.unwrap().is_empty());
    assert_eq!(space.emails().next_at().await.unwrap(), None);
}

#[tokio::test]
async fn muting_a_document_overrides_muting_the_space() {
    let space = TestSpace::new().await;
    let id = space.document("page").await;
    let emails = space.emails();
    emails.set_muted("user_2", true, None).await.unwrap();
    emails.set_muted("user_2", false, Some(&id)).await.unwrap();
    emails.set_muted("user_3", true, Some(&id)).await.unwrap();
    assert!(emails.is_muted("user_2", None).await.unwrap());
    assert!(!emails.is_muted("user_2", Some(&id)).await.unwrap());
    assert!(!emails.is_muted("user_3", None).await.unwrap());

    let users = strings(&["user_1", "user_2", "user_3"]);
    let muted = |document: Option<String>| {
        let (space, users) = (&space, &users);
        async move { space.emails().muted_users(users, document.as_deref()).await.unwrap() }
    };
    assert_eq!(muted(Some(id.clone())).await, HashSet::from(["user_3".to_owned()]));
    assert_eq!(muted(None).await, HashSet::from(["user_2".to_owned()]));

    space.documents().delete(&id, None).await.unwrap();
    assert!(emails.is_muted("user_2", Some(&id)).await.unwrap(), "its own setting is gone");
}
