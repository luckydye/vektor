//! AI chat sessions: port of `server/src/db/space/aiChatSessions.ts`.
//!
//! `created_by` (the `user_id` arguments) is the session owner as data: the
//! queries are scoped to it exactly like the TS, but nothing is authorized here.
//! Session `created_at` / `updated_at` are returned in **milliseconds** like the
//! TS `Date.getTime()`, while the columns hold seconds.


use regex::Captures;
use serde::Serialize;
use serde_json::{json, Value};

use crate::db::{create_id, IdType, SpaceStore};
use crate::{params, Error, Result};
use crate::time;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AiChatSessionSource {
    Chat,
    Job,
}

impl AiChatSessionSource {
    pub fn as_str(self) -> &'static str {
        match self {
            AiChatSessionSource::Chat => "chat",
            AiChatSessionSource::Job => "job",
        }
    }

    fn parse(value: &str) -> Result<Self> {
        match value {
            "chat" => Ok(AiChatSessionSource::Chat),
            "job" => Ok(AiChatSessionSource::Job),
            other => Err(Error::invalid(format!("unknown AI chat session source: {other}"))),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAiChatSession {
    pub id: String,
    pub title: String,
    pub space_id: String,
    pub source: AiChatSessionSource,
    /// The node the agent runs on; `None` runs it on the server.
    pub node: Option<String>,
    /// Milliseconds.
    pub created_at: i64,
    /// Milliseconds.
    pub updated_at: i64,
    pub messages: Vec<Value>,
    pub conversation_history: Vec<Value>,
    pub shell_snapshot: Option<String>,
}

/// A session as the picker lists it: no transcript.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatSessionSummary {
    pub id: String,
    pub title: String,
    pub space_id: String,
    /// Milliseconds.
    pub created_at: i64,
    /// Milliseconds.
    pub updated_at: i64,
    pub source: AiChatSessionSource,
    /// Role of the last turn: "user" means a turn is running.
    pub last_message_role: Option<String>,
}

pub struct NewAiChatSession {
    pub title: String,
    pub source: AiChatSessionSource,
    pub node: Option<String>,
}

/// A session's transcript after a turn; title, owner, source and node never change.
pub struct AiChatSessionUpdate {
    pub messages: Vec<Value>,
    pub conversation_history: Vec<Value>,
    /// `None` leaves the stored snapshot alone; `Some(None)` clears it.
    pub shell_snapshot: Option<Option<String>>,
}

/// Replace `@[label](mention:...)` / `[@label](doc:...)` mentions with `@label`
/// (`mentionsToText` in `utils/markdown.ts`).
pub fn mentions_to_text(markdown: &str) -> String {
    let re = crate::static_regex!(r"(?:@\[([^\]]+)\]|\[@([^\]]+)\])\((?:mention|doc):(?:\\.|[^)\\])*(?:\)|$)");
    re.replace_all(markdown, |caps: &Captures| {
        let label = caps.get(1).or_else(|| caps.get(2)).map(|m| m.as_str()).unwrap_or("");
        format!("@{label}")
    })
    .into_owned()
}

/// The turn role the picker's status dot reads, or `None` for an empty history.
pub fn last_message_role_of(conversation_history: &[Value]) -> Option<String> {
    conversation_history
        .last()?
        .as_object()?
        .get("role")?
        .as_str()
        .map(str::to_owned)
}

fn parse_json_array(value: &str, field: &str) -> Result<Vec<Value>> {
    match serde_json::from_str::<Value>(value)? {
        Value::Array(items) => Ok(items),
        _ => Err(Error::invalid(format!("Invalid AI chat session {field}"))),
    }
}

struct SessionRow {
    id: String,
    title: String,
    created_by: String,
    created_at: i64,
    updated_at: i64,
    messages: String,
    conversation_history: String,
    shell_snapshot: Option<String>,
    source: String,
    node: Option<String>,
}

const SESSION_COLUMNS: &str =
    "id, title, created_by, created_at, updated_at, messages, conversation_history, shell_snapshot, source, node";

fn session_row(r: &crate::db::Row) -> Result<SessionRow> {
    Ok(SessionRow {
        id: r.string(0)?,
        title: r.string(1)?,
        created_by: r.string(2)?,
        created_at: r.ts(3)?,
        updated_at: r.ts(4)?,
        messages: r.string(5)?,
        conversation_history: r.string(6)?,
        shell_snapshot: r.opt_string(7)?,
        source: r.string(8)?,
        node: r.opt_string(9)?,
    })
}

fn to_stored(s: &SpaceStore, row: &SessionRow) -> Result<StoredAiChatSession> {
    Ok(StoredAiChatSession {
        id: row.id.clone(),
        title: mentions_to_text(&row.title),
        space_id: s.space_id.clone(),
        source: AiChatSessionSource::parse(&row.source)?,
        node: row.node.clone(),
        created_at: row.created_at * 1000,
        updated_at: row.updated_at * 1000,
        messages: parse_json_array(&row.messages, "messages")?,
        conversation_history: parse_json_array(&row.conversation_history, "conversationHistory")?,
        shell_snapshot: row.shell_snapshot.clone(),
    })
}

/// Titles are flattened on read too: ones saved before creation-time flattening still hold raw mentions.
pub async fn list_ai_chat_session_summaries(
    s: &SpaceStore,
    user_id: &str,
) -> Result<Vec<AiChatSessionSummary>> {
    let space_id = s.space_id.clone();
    s.db.query_all(
        "SELECT id, title, source, created_at, updated_at, last_message_role FROM ai_chat_session WHERE created_by = ? ORDER BY updated_at DESC",
        params![user_id],
        |r| {
            Ok(AiChatSessionSummary {
                id: r.string(0)?,
                title: mentions_to_text(&r.string(1)?),
                space_id: space_id.clone(),
                source: AiChatSessionSource::parse(&r.string(2)?)?,
                created_at: r.ts(3)? * 1000,
                updated_at: r.ts(4)? * 1000,
                last_message_role: r.opt_string(5)?,
            })
        },
    )
    .await
}

pub async fn get_ai_chat_session(
    s: &SpaceStore,
    session_id: &str,
    user_id: &str,
) -> Result<Option<StoredAiChatSession>> {
    let row = s
        .db
        .query_opt(
            &format!("SELECT {SESSION_COLUMNS} FROM ai_chat_session WHERE id = ? AND created_by = ?"),
            params![session_id, user_id],
            session_row,
        )
        .await?;
    match row {
        Some(row) => Ok(Some(to_stored(s, &row)?)),
        None => Ok(None),
    }
}

/// Open an empty session; the id is generated here.
pub async fn create_ai_chat_session(
    s: &SpaceStore,
    user_id: &str,
    session: NewAiChatSession,
) -> Result<StoredAiChatSession> {
    let now = time::now_secs();
    let id = create_id(IdType::ChatSession);
    s.db.execute(
        "INSERT INTO ai_chat_session (id, title, created_by, created_at, updated_at, messages, conversation_history, source, node) VALUES (?, ?, ?, ?, ?, '[]', '[]', ?, ?)",
        params![id.clone(), session.title, user_id, now, now, session.source.as_str(), session.node],
    )
    .await?;
    let row = s
        .db
        .query_opt(
            &format!("SELECT {SESSION_COLUMNS} FROM ai_chat_session WHERE id = ?"),
            params![id],
            session_row,
        )
        .await?
        .ok_or_else(|| Error::other("Failed to create AI chat session"))?;
    to_stored(s, &row)
}

pub async fn update_ai_chat_session(
    s: &SpaceStore,
    session_id: &str,
    user_id: &str,
    session: &AiChatSessionUpdate,
) -> Result<()> {
    let mut sql = String::from(
        "UPDATE ai_chat_session SET updated_at = ?, messages = ?, conversation_history = ?, last_message_role = ?",
    );
    let mut values = params![
        time::now_secs(),
        serde_json::to_string(&session.messages)?,
        serde_json::to_string(&session.conversation_history)?,
        last_message_role_of(&session.conversation_history)
    ];
    if let Some(snapshot) = &session.shell_snapshot {
        sql.push_str(", shell_snapshot = ?");
        values.push(crate::db::IntoValue::into_value(snapshot.clone()));
    }
    sql.push_str(" WHERE id = ? AND created_by = ?");
    values.push(crate::db::IntoValue::into_value(session_id));
    values.push(crate::db::IntoValue::into_value(user_id));

    let updated = s.db.execute(&sql, values).await?;
    if updated == 0 {
        return Err(Error::NotFound(format!("AI chat session {session_id} not found")));
    }
    Ok(())
}

/// Close every turn a previous process left running. Turns live in that
/// process's memory, so after a restart a session ending on its user message
/// has no agent behind it. Call before the server takes requests.
pub async fn fail_interrupted_ai_chat_turns(s: &SpaceStore) -> Result<()> {
    let rows = s
        .db
        .query_all(
            &format!("SELECT {SESSION_COLUMNS} FROM ai_chat_session WHERE last_message_role = 'user'"),
            params![],
            session_row,
        )
        .await?;
    let content = "Sorry, this response was interrupted by a server restart.";

    for row in rows {
        let session = to_stored(s, &row)?;
        let mut messages = session.messages;
        messages.push(json!({ "role": "assistant", "content": content, "timestamp": time::now_ms() }));
        let mut history = session.conversation_history;
        history.push(json!({ "role": "assistant", "content": content }));
        update_ai_chat_session(
            s,
            &session.id,
            &row.created_by,
            &AiChatSessionUpdate {
                messages,
                conversation_history: history,
                shell_snapshot: None,
            },
        )
        .await?;
    }
    Ok(())
}

pub async fn delete_ai_chat_session(s: &SpaceStore, session_id: &str, user_id: &str) -> Result<()> {
    s.db.execute(
        "DELETE FROM ai_chat_session WHERE id = ? AND created_by = ?",
        params![session_id, user_id],
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mentions() {
        assert_eq!(mentions_to_text("hi @[Doc A](mention:doc_1) and [@B](doc:x)"), "hi @Doc A and @B");
        assert_eq!(mentions_to_text("plain"), "plain");
    }

    #[test]
    fn last_role() {
        assert_eq!(last_message_role_of(&[]), None);
        assert_eq!(
            last_message_role_of(&[json!({"role": "user"})]).as_deref(),
            Some("user")
        );
        assert_eq!(last_message_role_of(&[json!("x")]), None);
    }
}
