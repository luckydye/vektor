use serde_json::Value;

use vektor_core::space::email_notification_preferences as notification_preferences;
use vektor_core::space::email_outbox::{
    self, EmailNotificationInit, EmailNotificationKind, EmailNotificationOutbox,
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

/// The retry only reads the row's id and attempts, so the rest is left empty.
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
            notification_preferences::is_email_muted(
                space.store(),
                args.str("userId")?,
                args.opt_str("documentId"),
            )
            .await?
        ),
        "email.mutedUserIds" => to_value(
            notification_preferences::get_email_muted_user_ids(
                space.store(),
                &args.strings("userIds")?,
                args.opt_str("documentId"),
            )
            .await?,
        )?,
        "email.setMuted" => {
            notification_preferences::set_email_muted(
                space.store(),
                args.str("userId")?,
                args.bool("muted"),
                args.opt_str("documentId"),
            )
            .await?;
            Value::Null
        }
        "email.deleteDocumentPreferences" => {
            notification_preferences::delete_document_email_preferences(
                space.store(),
                args.str("documentId")?,
            )
            .await?;
            Value::Null
        }
        "email.insertNotifications" => to_value(
            email_outbox::insert_email_notifications(
                space.store(),
                &notification(args)?,
                &args.strings("recipientUserIds")?,
            )
            .await?,
        )?,
        "email.nextAt" => to_value(email_outbox::next_email_notification_at(space.store()).await?)?,
        "email.claimDue" => to_value(
            email_outbox::claim_due_email_notifications(
                space.store(),
                args.opt_i64("limit").unwrap_or(50),
            )
            .await?,
        )?,
        "email.markSent" => {
            email_outbox::mark_email_notification_sent(space.store(), args.str("id")?).await?;
            Value::Null
        }
        "email.markSkipped" => {
            email_outbox::mark_email_notification_skipped(
                space.store(),
                args.str("id")?,
                args.str("reason")?,
            )
            .await?;
            Value::Null
        }
        "email.retry" => {
            email_outbox::retry_email_notification(
                space.store(),
                &retry_row(args)?,
                args.str("error")?,
            )
            .await?;
            Value::Null
        }
        "email.outboxForDocument" => to_value(
            vektor_core::space::email_outbox::list_email_notifications_for_document(
                space.store(),
                args.str("documentId")?,
            )
            .await?,
        )?,
        _ => return Ok(None),
    };
    Ok(Some(value))
}
