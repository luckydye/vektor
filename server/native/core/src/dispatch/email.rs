use serde_json::Value;

use vektor_core::space::email_outbox::{
    EmailNotificationInit, EmailNotificationKind, EmailNotificationOutbox,
};
use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

use super::{to_value, Args};

fn kind(value: &str) -> Result<EmailNotificationKind> {
    match value {
        "document_published" => Ok(EmailNotificationKind::DocumentPublished),
        "document_mention" => Ok(EmailNotificationKind::DocumentMention),
        "comment_created" => Ok(EmailNotificationKind::CommentCreated),
        "comment_mention" => Ok(EmailNotificationKind::CommentMention),
        "job_notification" => Ok(EmailNotificationKind::JobNotification),
        other => Err(Error::invalid(format!(
            "unknown email notification kind: {other}"
        ))),
    }
}

fn notification(args: &Args) -> Result<EmailNotificationInit> {
    let value = args
        .get("notification")
        .ok_or_else(|| Error::invalid("missing argument: notification"))?;
    let required = |key: &str| {
        value
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| Error::invalid(format!("missing notification.{key}")))
    };
    Ok(EmailNotificationInit {
        kind: kind(&required("kind")?)?,
        source_id: required("sourceId")?,
        document_id: required("documentId")?,
        published_revision: value.get("publishedRevision").and_then(Value::as_i64),
        previous_published_revision: value
            .get("previousPublishedRevision")
            .and_then(Value::as_i64),
        actor_id: required("actorId")?,
    })
}

fn retry_row(args: &Args) -> Result<EmailNotificationOutbox> {
    Ok(EmailNotificationOutbox {
        id: args.string("id")?,
        kind: String::new(),
        source_id: String::new(),
        document_id: String::new(),
        published_revision: None,
        previous_published_revision: None,
        actor_id: String::new(),
        recipient_user_id: String::new(),
        status: String::new(),
        attempts: args.i64("attempts")?,
        available_at: 0,
        last_error: None,
        created_at: 0,
        updated_at: 0,
        sent_at: None,
    })
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let value = match method {
        "email.isMuted" => serde_json::json!(
            space.emails().is_muted(args.str("userId")?,
                args.opt_str("documentId"),
            )
            .await?
        ),
        "email.mutedUserIds" => to_value(
            space.emails().muted_users(&args.strings("userIds")?,
                args.opt_str("documentId"),
            )
            .await?,
        )?,
        "email.setMuted" => {
            space.emails().set_muted(args.str("userId")?,
                args.bool("muted"),
                args.opt_str("documentId"),
            )
            .await?;
            Value::Null
        }
        "email.insertNotifications" => to_value(
            space.emails().enqueue(&notification(args)?,
                &args.strings("recipientUserIds")?,
            )
            .await?,
        )?,
        "email.nextAt" => to_value(space.emails().next_at().await?)?,
        "email.claimDue" => to_value(
            space.emails().claim_due(args.opt_i64("limit").unwrap_or(50),
            )
            .await?,
        )?,
        "email.markSent" => {
            space.emails().mark_sent(args.str("id")?).await?;
            Value::Null
        }
        "email.markSkipped" => {
            space.emails().mark_skipped(args.str("id")?,
                args.str("reason")?,
            )
            .await?;
            Value::Null
        }
        "email.retry" => {
            space.emails().retry(&retry_row(args)?,
                args.str("error")?,
            )
            .await?;
            Value::Null
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
