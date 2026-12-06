//! Email notification outbox: port of `server/src/db/space/emailOutbox.ts`.
//!
//! Timestamps are Unix seconds; the TS millisecond delays are expressed in seconds.
//! Queueing wakes the space after commit (`SpaceChange::Wake`).

use serde::Serialize;

use crate::db::{create_id, IdType, SpaceStore, Value};
use crate::{params, Result};
use crate::time;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EmailNotificationKind {
    DocumentPublished,
    DocumentMention,
    CommentCreated,
    CommentMention,
    JobNotification,
}

impl EmailNotificationKind {
    pub fn as_str(self) -> &'static str {
        match self {
            EmailNotificationKind::DocumentPublished => "document_published",
            EmailNotificationKind::DocumentMention => "document_mention",
            EmailNotificationKind::CommentCreated => "comment_created",
            EmailNotificationKind::CommentMention => "comment_mention",
            EmailNotificationKind::JobNotification => "job_notification",
        }
    }
}

#[derive(Debug, Clone)]
pub struct EmailNotificationInit {
    pub kind: EmailNotificationKind,
    pub source_id: String,
    pub document_id: String,
    pub published_revision: Option<i64>,
    pub previous_published_revision: Option<i64>,
    pub actor_id: String,
}

/// An `email_notification_outbox` row.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmailNotificationOutbox {
    pub id: String,
    pub kind: String,
    pub source_id: String,
    pub document_id: String,
    pub published_revision: Option<i64>,
    pub previous_published_revision: Option<i64>,
    pub actor_id: String,
    pub recipient_user_id: String,
    pub status: String,
    pub attempts: i64,
    pub available_at: i64,
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub sent_at: Option<i64>,
}

impl EmailNotificationOutbox {
    pub const COLUMNS: &'static str = "id, kind, source_id, document_id, published_revision, previous_published_revision, actor_id, recipient_user_id, status, attempts, available_at, last_error, created_at, updated_at, sent_at";

    pub fn from_row(r: &crate::db::Row) -> Result<Self> {
        Ok(Self {
            id: r.string(0)?,
            kind: r.string(1)?,
            source_id: r.string(2)?,
            document_id: r.string(3)?,
            published_revision: r.opt_i64(4)?,
            previous_published_revision: r.opt_i64(5)?,
            actor_id: r.string(6)?,
            recipient_user_id: r.string(7)?,
            status: r.string(8)?,
            attempts: r.i64(9)?,
            available_at: r.ts(10)?,
            last_error: r.opt_string(11)?,
            created_at: r.ts(12)?,
            updated_at: r.ts(13)?,
            sent_at: r.opt_ts(14)?,
        })
    }
}

/// After this long a `sending` row is presumed abandoned by a crashed delivery and claimed again.
const SENDING_STALE_SECS: i64 = 5 * 60;

/// Rows per INSERT statement, to stay far below SQLite's bound-variable limit.
const INSERT_CHUNK: usize = 500;

/// Queue one outbox row per recipient. Returns how many rows were actually
/// written: a recipient already queued for the same source is dropped by the
/// conflict clause rather than notified twice.
pub async fn insert_email_notifications(
    s: &SpaceStore,
    notification: &EmailNotificationInit,
    recipient_user_ids: &[String],
) -> Result<u64> {
    if recipient_user_ids.is_empty() {
        return Ok(0);
    }
    let now = time::now_secs();
    let mut inserted: u64 = 0;
    for chunk in recipient_user_ids.chunks(INSERT_CHUNK) {
        let mut values: Vec<Value> = Vec::with_capacity(chunk.len() * 11);
        let mut tuples: Vec<&str> = Vec::with_capacity(chunk.len());
        for recipient in chunk {
            tuples.push("(?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)");
            values.extend(params![
                create_id(IdType::EmailNotification),
                notification.kind.as_str(),
                notification.source_id.clone(),
                notification.document_id.clone(),
                notification.published_revision,
                notification.previous_published_revision,
                notification.actor_id.clone(),
                recipient.clone(),
                now,
                now,
                now
            ]);
        }
        let sql = format!(
            "INSERT INTO email_notification_outbox (id, kind, source_id, document_id, published_revision, previous_published_revision, actor_id, recipient_user_id, status, attempts, available_at, created_at, updated_at) VALUES {} ON CONFLICT DO NOTHING",
            tuples.join(", ")
        );
        inserted += s.db.execute(&sql, values).await?;
    }
    if inserted > 0 {
        s.wake_after_commit();
    }
    Ok(inserted)
}

/// When (Unix seconds) the next row becomes claimable, or `None` when none will.
pub async fn next_email_notification_at(s: &SpaceStore) -> Result<Option<i64>> {
    let pending = s
        .db
        .query_opt(
            "SELECT available_at FROM email_notification_outbox WHERE status = 'pending' ORDER BY available_at ASC LIMIT 1",
            params![],
            |r| r.ts(0),
        )
        .await?;
    let sending = s
        .db
        .query_opt(
            "SELECT updated_at FROM email_notification_outbox WHERE status = 'sending' ORDER BY updated_at ASC LIMIT 1",
            params![],
            |r| r.ts(0),
        )
        .await?;
    let stale = sending.map(|at| at + SENDING_STALE_SECS);
    Ok(match (pending, stale) {
        (None, stale) => stale,
        (Some(p), Some(st)) if st < p => Some(st),
        (Some(p), _) => Some(p),
    })
}

/// Claim up to `limit` (TS default 50) due rows by moving them to `sending`.
pub async fn claim_due_email_notifications(
    s: &SpaceStore,
    limit: i64,
) -> Result<Vec<EmailNotificationOutbox>> {
    let now = time::now_secs();
    let stale_at = now - SENDING_STALE_SECS;
    let due = s
        .db
        .query_all(
            &format!(
                "SELECT {} FROM email_notification_outbox WHERE (status = 'pending' AND available_at <= ?) OR (status = 'sending' AND updated_at <= ?) LIMIT ?",
                EmailNotificationOutbox::COLUMNS
            ),
            params![now, stale_at, limit],
            EmailNotificationOutbox::from_row,
        )
        .await?;

    let mut claimed = Vec::new();
    for row in due {
        let updated = s
            .db
            .query_all(
                &format!(
                    "UPDATE email_notification_outbox SET status = 'sending', updated_at = ? WHERE id = ? AND (status = 'pending' OR (status = 'sending' AND updated_at <= ?)) RETURNING {}",
                    EmailNotificationOutbox::COLUMNS
                ),
                params![now, row.id.clone(), stale_at],
                EmailNotificationOutbox::from_row,
            )
            .await?;
        if let Some(updated) = updated.into_iter().next() {
            claimed.push(updated);
        }
    }
    Ok(claimed)
}

pub async fn mark_email_notification_sent(s: &SpaceStore, id: &str) -> Result<()> {
    let now = time::now_secs();
    s.db.execute(
        "UPDATE email_notification_outbox SET status = 'sent', sent_at = ?, updated_at = ?, last_error = NULL WHERE id = ?",
        params![now, now, id],
    )
    .await?;
    Ok(())
}

pub async fn mark_email_notification_skipped(s: &SpaceStore, id: &str, reason: &str) -> Result<()> {
    s.db.execute(
        "UPDATE email_notification_outbox SET status = 'skipped', last_error = ?, updated_at = ? WHERE id = ?",
        params![reason, time::now_secs(), id],
    )
    .await?;
    Ok(())
}

/// Backoff for the given (already incremented) attempt count, in seconds:
/// `min(1h, 30s * 2^(attempts - 1))`.
fn retry_delay_secs(attempts: i64) -> i64 {
    let exponent = (attempts - 1).clamp(0, 20) as u32;
    (30i64 << exponent).min(60 * 60)
}

/// Record a failed delivery: retry later, or mark failed after the fifth attempt.
/// `error` is the error's message.
pub async fn retry_email_notification(
    s: &SpaceStore,
    row: &EmailNotificationOutbox,
    error: &str,
) -> Result<()> {
    let attempts = row.attempts + 1;
    let permanently_failed = attempts >= 5;
    let now = time::now_secs();
    s.db.execute(
        "UPDATE email_notification_outbox SET status = ?, attempts = ?, available_at = ?, last_error = ?, updated_at = ? WHERE id = ?",
        params![
            if permanently_failed { "failed" } else { "pending" },
            attempts,
            now + retry_delay_secs(attempts),
            error,
            now,
            row.id.clone()
        ],
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff() {
        assert_eq!(retry_delay_secs(1), 30);
        assert_eq!(retry_delay_secs(2), 60);
        assert_eq!(retry_delay_secs(5), 480);
        assert_eq!(retry_delay_secs(30), 3600);
    }
}
