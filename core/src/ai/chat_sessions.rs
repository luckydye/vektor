use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

use crate::acl::permissions::{bot_principal, resource_type};
use crate::acl::store::{log_acl_change, AclChangeLog, AclEvent, AclRow};
use crate::db::{create_id, json_list, IdType, IntoValue, Params, Row, SpaceStore, LISTED};
use crate::{params, wire, Error, Result};

macro_rules! text_enum {
    ($name:ident, $what:literal, { $($variant:ident => $text:literal),+ $(,)? }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
        #[serde(rename_all = "lowercase")]
        pub enum $name {
            $($variant),+
        }

        impl $name {
            pub fn as_str(self) -> &'static str {
                match self {
                    $($name::$variant => $text),+
                }
            }

            pub fn parse(value: &str) -> Result<Self> {
                match value {
                    $($text => Ok($name::$variant),)+
                    other => Err(Error::invalid(format!(concat!("unknown chat ", $what, ": {}"), other))),
                }
            }
        }
    };
}

text_enum!(ChatSessionSource, "session source", { Chat => "chat", Job => "job" });
text_enum!(ChatVisibility, "visibility", { Space => "space", Private => "private" });
text_enum!(ChatAccess, "access", { Viewer => "viewer", Editor => "editor" });
text_enum!(ChatRole, "message role", { User => "user", Assistant => "assistant", Tool => "tool" });

const BOT_ACL_KIND: &str = "bot";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredChatSession {
    pub id: String,
    pub title: String,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub source: ChatSessionSource,
    /// Deprecated, like `node_agent`: a chat's runner is picked for each session of its agent.
    pub node: Option<String>,
    pub visibility: ChatVisibility,
    pub access: ChatAccess,
    pub role_prompt: Option<String>,
    pub avatar: Option<String>,
    pub memory: String,
    pub memory_through_seq: i64,
    pub replied_through_seq: i64,
    pub parent_session_id: Option<String>,
    pub thread_root_seq: Option<i64>,
    pub node_agent: Option<String>,
    pub managed_by: Option<String>,
    pub archived: bool,
    pub space_id: String,
}

impl StoredChatSession {
    pub const COLUMNS: &'static str = "id, title, created_by, created_at, updated_at, source, node, visibility, access, role_prompt, avatar, memory, memory_through_seq, replied_through_seq, parent_session_id, thread_root_seq, node_agent, managed_by, archived";
    const COLUMN_COUNT: usize = 19;

    fn columns_of(alias: &str) -> String {
        Self::COLUMNS
            .split(", ")
            .map(|c| format!("{alias}.{c}"))
            .collect::<Vec<_>>()
            .join(", ")
    }

    pub fn from_row(r: &Row, space_id: &str) -> Result<Self> {
        Ok(StoredChatSession {
            id: r.string(0)?,
            title: r.string(1)?,
            created_by: r.string(2)?,
            created_at: r.ts(3)? * 1000,
            updated_at: r.ts(4)? * 1000,
            source: ChatSessionSource::parse(&r.string(5)?)?,
            node: r.opt_string(6)?,
            visibility: ChatVisibility::parse(&r.string(7)?)?,
            access: ChatAccess::parse(&r.string(8)?)?,
            role_prompt: r.opt_string(9)?,
            avatar: r.opt_string(10)?,
            memory: r.string(11)?,
            memory_through_seq: r.i64(12)?,
            replied_through_seq: r.i64(13)?,
            parent_session_id: r.opt_string(14)?,
            thread_root_seq: r.opt_i64(15)?,
            node_agent: r.opt_string(16)?,
            managed_by: r.opt_string(17)?,
            archived: r.bool(18)?,
            space_id: space_id.to_owned(),
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelListing {
    #[serde(flatten)]
    pub session: StoredChatSession,
    pub thread_count: i64,
    pub unread_count: i64,
    pub last_message_seq: Option<i64>,
    pub last_message_at: Option<i64>,
    pub last_message_preview: Option<String>,
    pub last_message_author_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadListing {
    #[serde(flatten)]
    pub session: StoredChatSession,
    pub message_count: i64,
}

#[derive(Debug, Clone)]
pub struct NewChatSession {
    pub title: String,
    pub source: ChatSessionSource,
    pub visibility: ChatVisibility,
    pub access: ChatAccess,
    pub role_prompt: Option<String>,
    pub avatar: Option<String>,
    pub node: Option<String>,
    pub node_agent: Option<String>,
    pub managed_by: Option<String>,
    pub parent_session_id: Option<String>,
    pub thread_root_seq: Option<i64>,
}

#[derive(Debug, Clone, Default)]
pub struct ChannelPatch {
    pub title: Option<String>,
    pub role_prompt: Option<Option<String>>,
    pub avatar: Option<Option<String>>,
    pub visibility: Option<ChatVisibility>,
    pub access: Option<ChatAccess>,
    pub archived: Option<bool>,
}

#[derive(Debug, Clone, Default)]
pub struct ChatSessionState {
    pub replied_through_seq: Option<i64>,
    pub memory: Option<String>,
    pub memory_through_seq: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatToolCallFunction {
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatToolCall {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub function: ChatToolCallFunction,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachment {
    pub key: String,
    pub url: String,
    pub name: String,
    #[serde(rename = "type")]
    pub mime_type: String,
    pub size: f64,
    pub is_image: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatEvent {
    pub source: String,
    pub sent_by: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRoleApplied {
    pub call_id: String,
}

fn present<'de, D, T>(d: D) -> std::result::Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(d).map(Some)
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageMetadata {
    #[serde(rename = "tool_calls", default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ChatToolCall>>,
    #[serde(rename = "tool_call_id", default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub thinking: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_attachments: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<ChatAttachment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event: Option<ChatEvent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_bot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quiet: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_applied: Option<ChatRoleApplied>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interrupted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restart: Option<bool>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl ChatMessageMetadata {
    fn to_json(&self) -> Result<String> {
        Ok(wire::stringify(&serde_json::to_value(self)?))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredChatMessage {
    pub seq: i64,
    pub session_id: String,
    pub role: ChatRole,
    pub author_id: Option<String>,
    pub content: String,
    pub visible: bool,
    pub metadata: ChatMessageMetadata,
    pub created_at: i64,
}

impl StoredChatMessage {
    pub const COLUMNS: &'static str =
        "seq, session_id, role, author_id, content, visible, metadata, created_at";

    pub fn from_row(r: &Row) -> Result<Self> {
        Ok(StoredChatMessage {
            seq: r.i64(0)?,
            session_id: r.string(1)?,
            role: ChatRole::parse(&r.string(2)?)?,
            author_id: r.opt_string(3)?,
            content: r.string(4)?,
            visible: r.bool(5)?,
            metadata: serde_json::from_str(&r.string(6)?)?,
            created_at: r.ts(7)? * 1000,
        })
    }
}

#[derive(Debug, Clone)]
pub struct NewChatMessage {
    pub role: ChatRole,
    pub author_id: Option<String>,
    pub content: String,
    pub visible: bool,
    pub metadata: ChatMessageMetadata,
    pub pending: bool,
}

impl NewChatMessage {
    pub fn new(role: ChatRole, content: impl Into<String>) -> Self {
        NewChatMessage {
            role,
            author_id: None,
            content: content.into(),
            visible: true,
            metadata: ChatMessageMetadata::default(),
            pending: false,
        }
    }
}

const LIVE_ROW: &str = "chat_message.reverted = 0 AND chat_message.pending = 0";

const ANSWERABLE_ROW: &str = "chat_message.reverted = 0 AND chat_message.pending = 0 AND chat_message.role = 'user' AND chat_message.author_id IS NOT NULL AND coalesce(json_extract(chat_message.metadata, '$.quiet'), 0) = 0";

fn root_not_reverted(alias: &str) -> String {
    format!(
        "NOT EXISTS (SELECT 1 FROM chat_message root WHERE root.seq = {alias}.thread_root_seq AND root.reverted = 1)"
    )
}

pub(crate) async fn get_chat_session(s: &SpaceStore, session_id: &str) -> Result<Option<StoredChatSession>> {
    let space_id = s.space_id.clone();
    s.db.query_opt(
        &format!("SELECT {} FROM chat_session WHERE id = ?", StoredChatSession::COLUMNS),
        params![session_id],
        |r| StoredChatSession::from_row(r, &space_id),
    )
    .await
}

pub(crate) async fn is_chat_session_archived(
    s: &SpaceStore,
    archived: bool,
    parent_session_id: Option<&str>,
) -> Result<bool> {
    if archived {
        return Ok(true);
    }
    let Some(parent) = parent_session_id else { return Ok(false) };
    let parent_archived = s
        .db
        .query_opt("SELECT archived FROM chat_session WHERE id = ?", params![parent], |r| r.bool(0))
        .await?;
    Ok(parent_archived.unwrap_or(false))
}

pub const MAX_CONSECUTIVE_BOT_MESSAGES: usize = 6;

pub(crate) async fn count_consecutive_bot_messages(s: &SpaceStore, session_id: &str) -> Result<usize> {
    let rows = s
        .db
        .query_all(
            &format!(
                "SELECT metadata FROM chat_message WHERE chat_message.session_id = ? AND {ANSWERABLE_ROW} ORDER BY seq DESC LIMIT ?"
            ),
            params![session_id, MAX_CONSECUTIVE_BOT_MESSAGES],
            |r| r.string(0),
        )
        .await?;
    let mut count = 0;
    for metadata in rows {
        let metadata: ChatMessageMetadata = serde_json::from_str(&metadata)?;
        if metadata.from_bot.as_deref().is_none_or(str::is_empty) {
            break;
        }
        count += 1;
    }
    Ok(count)
}

pub(crate) async fn count_managed_bots(s: &SpaceStore, parent_id: &str) -> Result<i64> {
    Ok(s.db
        .query_scalar_i64(
            "SELECT count(*) FROM chat_session WHERE managed_by = ? AND archived = 0",
            params![parent_id],
        )
        .await?
        .unwrap_or(0))
}

pub(crate) async fn count_channels_created_by(s: &SpaceStore, created_by: &str) -> Result<i64> {
    Ok(s.db
        .query_scalar_i64(
            "SELECT count(*) FROM chat_session WHERE created_by = ? AND visibility = 'space' AND archived = 0 AND parent_session_id IS NULL",
            params![created_by],
        )
        .await?
        .unwrap_or(0))
}

pub(crate) async fn list_channels(
    s: &SpaceStore,
    viewer_id: &str,
) -> Result<Vec<ChannelListing>> {
    let space_id = s.space_id.clone();
    s.db.query_all(
        &format!(
            "SELECT {}, threads.thread_count, \
             COALESCE((SELECT COUNT(*) FROM chat_message m WHERE m.session_id = cs.id AND m.reverted = 0 AND m.pending = 0 AND m.visible = 1 AND m.seq > COALESCE(rs.last_read_seq, 0) AND (m.author_id IS NULL OR m.author_id <> ?)), 0) AS unread_count, \
             last.seq, last.created_at, substr(last.content, 1, 240), last.author_id \
             FROM chat_session cs \
             LEFT JOIN chat_read_state rs ON rs.session_id = cs.id AND rs.user_id = ? \
             LEFT JOIN chat_message last ON last.seq = (SELECT MAX(m.seq) FROM chat_message m WHERE m.session_id = cs.id AND m.reverted = 0 AND m.pending = 0 AND m.visible = 1) \
             LEFT JOIN (SELECT parent_session_id AS parent_id, count(*) AS thread_count FROM chat_session WHERE {} GROUP BY parent_session_id) threads \
             ON threads.parent_id = cs.id \
             WHERE cs.parent_session_id IS NULL \
               AND (cs.visibility = 'space' OR (cs.visibility = 'private' AND cs.created_by = ? AND cs.source = 'chat' AND cs.title <> 'Canvas comment reply')) \
             ORDER BY cs.title ASC",
            StoredChatSession::columns_of("cs"),
            root_not_reverted("chat_session"),
        ),
        params![viewer_id, viewer_id, viewer_id],
        |r| {
            Ok(ChannelListing {
                session: StoredChatSession::from_row(r, &space_id)?,
                thread_count: r.opt_i64(StoredChatSession::COLUMN_COUNT)?.unwrap_or(0),
                unread_count: r.opt_i64(StoredChatSession::COLUMN_COUNT + 1)?.unwrap_or(0),
                last_message_seq: r.opt_i64(StoredChatSession::COLUMN_COUNT + 2)?,
                last_message_at: r
                    .opt_ts(StoredChatSession::COLUMN_COUNT + 3)?
                    .map(|secs| secs * 1000),
                last_message_preview: r.opt_string(StoredChatSession::COLUMN_COUNT + 4)?,
                last_message_author_id: r.opt_string(StoredChatSession::COLUMN_COUNT + 5)?,
            })
        },
    )
    .await
}

pub(crate) async fn mark_chat_read(
    s: &SpaceStore,
    session_id: &str,
    viewer_id: &str,
    through_seq: Option<i64>,
) -> Result<i64> {
    let seq = match through_seq {
        Some(seq) => seq,
        None => s
            .db
            .query_scalar_i64(
                "SELECT COALESCE(MAX(seq), 0) FROM chat_message WHERE session_id = ? AND reverted = 0 AND pending = 0 AND visible = 1",
                params![session_id],
            )
            .await?
            .unwrap_or(0),
    };
    s.db.execute(
        "INSERT INTO chat_read_state (user_id, session_id, last_read_seq, updated_at) VALUES (?, ?, ?, ?) \
         ON CONFLICT(user_id, session_id) DO UPDATE SET last_read_seq = MAX(last_read_seq, excluded.last_read_seq), updated_at = excluded.updated_at",
        params![viewer_id, session_id, seq, s.now_secs()],
    )
    .await?;
    Ok(seq)
}

pub(crate) async fn list_threads(s: &SpaceStore, parent_session_id: &str) -> Result<Vec<ThreadListing>> {
    let space_id = s.space_id.clone();
    s.db.query_all(
        &format!(
            "SELECT {}, counts.message_count FROM chat_session cs \
             LEFT JOIN (SELECT session_id, count(*) AS message_count FROM chat_message \
               WHERE {LIVE_ROW} AND visible = 1 AND (role = 'user' OR (role = 'assistant' AND content != '')) \
               GROUP BY session_id) counts \
             ON counts.session_id = cs.id \
             WHERE cs.parent_session_id = ? AND {} ORDER BY cs.updated_at DESC",
            StoredChatSession::columns_of("cs"),
            root_not_reverted("cs"),
        ),
        params![parent_session_id],
        |r| {
            Ok(ThreadListing {
                session: StoredChatSession::from_row(r, &space_id)?,
                message_count: r.opt_i64(StoredChatSession::COLUMN_COUNT)?.unwrap_or(0),
            })
        },
    )
    .await
}

pub(crate) async fn create_chat_session(s: &SpaceStore, session: NewChatSession) -> Result<StoredChatSession> {
    s.tx(|tx| async move {
        let now = s.now_secs();
        let id = create_id(IdType::ChatSession);
        let space_id = tx.space_id.clone();
        let created = tx
            .db
            .query_opt(
                &format!(
                    "INSERT INTO chat_session (id, title, created_by, created_at, updated_at, source, node, visibility, access, role_prompt, avatar, parent_session_id, thread_root_seq, node_agent, managed_by) \
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING {}",
                    StoredChatSession::COLUMNS
                ),
                params![
                    id.clone(),
                    session.title.clone(),
                    tx.actor().creator()?,
                    now,
                    now,
                    session.source.as_str(),
                    session.node.clone(),
                    session.visibility.as_str(),
                    session.access.as_str(),
                    session.role_prompt.clone(),
                    session.avatar.clone(),
                    session.parent_session_id.clone(),
                    session.thread_root_seq,
                    session.node_agent.clone(),
                    session.managed_by.clone()
                ],
                |r| StoredChatSession::from_row(r, &space_id),
            )
            .await?
            .ok_or_else(|| Error::other("Failed to create chat session"))?;

        if session.visibility == ChatVisibility::Space && session.parent_session_id.is_none() {
            tx.db
                .execute(
                    "INSERT OR IGNORE INTO chat_read_state (user_id, session_id, last_read_seq, updated_at) \
                     SELECT DISTINCT user_id, ?, 0, ? FROM acl WHERE resource_type = 'space' AND resource_id = ? AND user_id IS NOT NULL AND revoked_at IS NULL AND coalesce(kind, '') NOT IN ('bot', 'token', 'link')",
                    params![created.id.clone(), now, space_id.clone()],
                )
                .await?;
            tx.db
                .execute(
                    "INSERT OR IGNORE INTO chat_read_state (user_id, session_id, last_read_seq, updated_at) VALUES (?, ?, 0, ?)",
                    params![created.created_by.clone(), created.id.clone(), now],
                )
                .await?;
            let principal = bot_principal(&created.id);
            tx.db
                .execute(
                    "INSERT INTO acl (resource_type, resource_id, user_id, group_id, permission, created_at, updated_at, name, kind) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)",
                    params![
                        resource_type::SPACE,
                        space_id.clone(),
                        principal.clone(),
                        session.access.as_str(),
                        now,
                        now,
                        session.title.clone(),
                        BOT_ACL_KIND
                    ],
                )
                .await?;
            log_acl_change(
                &tx,
                &AclChangeLog {
                    event: AclEvent::Grant,
                    resource_type: resource_type::SPACE.to_owned(),
                    resource_id: space_id,
                    user_id: Some(principal),
                    permission: Some(session.access.as_str().to_owned()),
                    kind: Some(BOT_ACL_KIND.to_owned()),
                    ..Default::default()
                },
            )
            .await?;
        }
        Ok(created)
    })
    .await
}

pub(crate) async fn update_channel(
    s: &SpaceStore,
    channel_id: &str,
    patch: ChannelPatch,
) -> Result<()> {
    let channel_id = channel_id.to_owned();
    s.tx(|tx| async move {
        let now = s.now_secs();
        let mut sets = vec!["updated_at = ?"];
        let mut p: Params = params![now];
        if let Some(title) = &patch.title {
            sets.push("title = ?");
            p.push(title.clone().into_value());
        }
        if let Some(role_prompt) = &patch.role_prompt {
            sets.push("role_prompt = ?");
            p.push(role_prompt.clone().into_value());
        }
        if let Some(avatar) = &patch.avatar {
            sets.push("avatar = ?");
            p.push(avatar.clone().into_value());
        }
        if let Some(visibility) = patch.visibility {
            sets.push("visibility = ?");
            p.push(visibility.as_str().into_value());
        }
        if let Some(access) = patch.access {
            sets.push("access = ?");
            p.push(access.as_str().into_value());
        }
        if let Some(archived) = patch.archived {
            sets.push("archived = ?");
            p.push(archived.into_value());
        }
        p.push(channel_id.clone().into_value());
        tx.db.execute(&format!("UPDATE chat_session SET {} WHERE id = ?", sets.join(", ")), p).await?;

        let principal = bot_principal(&channel_id);
        let grant = "user_id = ? AND kind = ?";
        if let Some(visibility) = patch.visibility {
            tx.db
                .execute(
                    "UPDATE chat_session SET visibility = ?, updated_at = ? WHERE parent_session_id = ?",
                    params![visibility.as_str(), now, channel_id.clone()],
                )
                .await?;
            match visibility {
                ChatVisibility::Space => {
                    let existing = tx
                        .db
                        .query_opt(
                            &format!("SELECT {} FROM acl WHERE {grant}", AclRow::COLUMNS),
                            params![principal.clone(), BOT_ACL_KIND],
                            AclRow::from_row,
                        )
                        .await?;
                    if existing.is_none() {
                        let title = match &patch.title {
                            Some(t) => t.clone(),
                            None => tx
                                .db
                                .query_opt(
                                    "SELECT title FROM chat_session WHERE id = ?",
                                    params![channel_id.clone()],
                                    |r| r.string(0),
                                )
                                .await?
                                .unwrap_or_default(),
                        };
                        let perm = patch.access.unwrap_or(ChatAccess::Editor).as_str();
                        tx.db
                            .execute(
                                "INSERT INTO acl (resource_type, resource_id, user_id, group_id, permission, created_at, updated_at, name, kind) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)",
                                params![
                                    resource_type::SPACE,
                                    tx.space_id.clone(),
                                    principal.clone(),
                                    perm,
                                    now,
                                    now,
                                    title,
                                    BOT_ACL_KIND
                                ],
                            )
                            .await?;
                        log_acl_change(
                            &tx,
                            &AclChangeLog {
                                event: AclEvent::Grant,
                                resource_type: resource_type::SPACE.to_owned(),
                                resource_id: tx.space_id.clone(),
                                user_id: Some(principal.clone()),
                                permission: Some(perm.to_owned()),
                                kind: Some(BOT_ACL_KIND.to_owned()),
                                ..Default::default()
                            },
                        )
                        .await?;
                    }
                    tx.db
                        .execute(
                            "INSERT OR IGNORE INTO chat_read_state (user_id, session_id, last_read_seq, updated_at) \
                             SELECT DISTINCT user_id, ?, 0, ? FROM acl WHERE resource_type = 'space' AND resource_id = ? AND user_id IS NOT NULL AND revoked_at IS NULL AND coalesce(kind, '') NOT IN ('bot', 'token', 'link')",
                            params![channel_id.clone(), now, tx.space_id.clone()],
                        )
                        .await?;
                }
                ChatVisibility::Private => {
                    let removed = tx
                        .db
                        .query_all(
                            &format!("DELETE FROM acl WHERE {grant} RETURNING {}", AclRow::COLUMNS),
                            params![principal.clone(), BOT_ACL_KIND],
                            AclRow::from_row,
                        )
                        .await?;
                    for grant_row in removed {
                        log_acl_change(
                            &tx,
                            &AclChangeLog {
                                event: AclEvent::Revoke,
                                resource_type: resource_type::SPACE.to_owned(),
                                resource_id: tx.space_id.clone(),
                                user_id: grant_row.user_id,
                                previous_permission: Some(grant_row.permission),
                                kind: Some(BOT_ACL_KIND.to_owned()),
                                ..Default::default()
                            },
                        )
                        .await?;
                    }
                }
            }
        }
        if let Some(title) = &patch.title {
            tx.db
                .execute(
                    &format!("UPDATE acl SET name = ? WHERE {grant}"),
                    params![title.clone(), principal.clone(), BOT_ACL_KIND],
                )
                .await?;
        }
        if let Some(access) = patch.access {
            if let Some(previous) = tx
                .db
                .query_opt(
                    &format!("SELECT {} FROM acl WHERE {grant}", AclRow::COLUMNS),
                    params![principal.clone(), BOT_ACL_KIND],
                    AclRow::from_row,
                )
                .await?
            {
                if previous.permission == access.as_str() {
                    return Ok(());
                }
                tx.db
                    .execute(
                        &format!("UPDATE acl SET permission = ?, updated_at = ? WHERE {grant}"),
                        params![access.as_str(), now, principal.clone(), BOT_ACL_KIND],
                    )
                    .await?;
                log_acl_change(
                    &tx,
                    &AclChangeLog {
                        event: AclEvent::Grant,
                        resource_type: resource_type::SPACE.to_owned(),
                        resource_id: tx.space_id.clone(),
                        user_id: Some(principal),
                        permission: Some(access.as_str().to_owned()),
                        previous_permission: Some(previous.permission),
                        kind: Some(BOT_ACL_KIND.to_owned()),
                        ..Default::default()
                    },
                )
                .await?;
            }
        }
        Ok(())
    })
    .await
}

fn shell_snapshot_key(session_id: &str) -> String {
    format!("shell-snapshots/{session_id}.gz")
}

/// The files the session's agent left behind, as last saved; opaque to the core.
pub(crate) async fn read_shell_snapshot(s: &SpaceStore, session_id: &str) -> Result<Option<Vec<u8>>> {
    let data = s.blobs.read(&s.space_id, &shell_snapshot_key(session_id)).await?;
    Ok(data.map(|data| data.to_vec()))
}

pub(crate) async fn save_shell_snapshot(s: &SpaceStore, session_id: &str, snapshot: Vec<u8>) -> Result<()> {
    if get_chat_session(s, session_id).await?.is_none() {
        return Err(Error::NotFound(format!("chat session {session_id}")));
    }
    s.blobs.put(&s.space_id, &shell_snapshot_key(session_id), snapshot.into()).await
}

/// Deletes the session with its threads, managed bots, shell snapshots and attached files; returns the deleted ids.
pub(crate) async fn delete_chat_session(s: &SpaceStore, session_id: &str) -> Result<Vec<String>> {
    let (deleted, stored_files) = delete_session_rows(s, session_id).await?;
    for id in &deleted {
        s.blobs.delete(&s.space_id, &shell_snapshot_key(id)).await?;
    }
    for path in stored_files {
        if let Err(error) = crate::files::ingest::delete_upload(s, &path).await {
            eprintln!("warn: failed to delete upload {path} of session {session_id}: {error}");
        }
    }
    Ok(deleted)
}

async fn delete_session_rows(s: &SpaceStore, session_id: &str) -> Result<(Vec<String>, Vec<String>)> {
    let session_id = session_id.to_owned();
    s.tx(|tx| async move {
        let mut all: Vec<String> = Vec::new();
        let mut stack = vec![session_id];
        while let Some(id) = stack.pop() {
            if all.contains(&id) {
                continue;
            }
            let mut children = tx
                .db
                .query_all(
                    "SELECT id FROM chat_session WHERE parent_session_id = ?",
                    params![id.clone()],
                    |r| r.string(0),
                )
                .await?;
            children.extend(
                tx.db
                    .query_all(
                        "SELECT id FROM chat_session WHERE managed_by = ?",
                        params![id.clone()],
                        |r| r.string(0),
                    )
                    .await?,
            );
            all.push(id);
            stack.extend(children.into_iter().rev());
        }

        let principals: Vec<String> = all.iter().map(|id| bot_principal(id)).collect();
        let p = params![json_list(&all)];
        let stored_files = crate::files::store::delete_files_for_references_tx(&tx, &all).await?;
        tx.db.execute(&format!("DELETE FROM chat_read_state WHERE session_id IN ({LISTED})"), p.clone()).await?;
        tx.db.execute(&format!("DELETE FROM chat_message WHERE session_id IN ({LISTED})"), p.clone()).await?;
        tx.db.execute(&format!("DELETE FROM chat_session WHERE id IN ({LISTED})"), p).await?;

        tx.db
            .execute(
                &format!(
                    "DELETE FROM workflow_schedule WHERE session_id IN ({LISTED}) OR created_by IN ({LISTED})"
                ),
                params![json_list(&all), json_list(&principals)],
            )
            .await?;

        let removed = tx
            .db
            .query_all(
                &format!(
                    "DELETE FROM acl WHERE user_id IN ({LISTED}) AND kind = ? RETURNING {}",
                    AclRow::COLUMNS
                ),
                params![json_list(&principals), BOT_ACL_KIND],
                AclRow::from_row,
            )
            .await?;
        for grant in removed {
            log_acl_change(
                &tx,
                &AclChangeLog {
                    event: AclEvent::Revoke,
                    resource_type: resource_type::SPACE.to_owned(),
                    resource_id: tx.space_id.clone(),
                    user_id: grant.user_id,
                    previous_permission: Some(grant.permission),
                    kind: Some(BOT_ACL_KIND.to_owned()),
                    ..Default::default()
                },
            )
            .await?;
        }
        Ok((all, stored_files))
    })
    .await
}

pub(crate) async fn update_chat_session_state(
    s: &SpaceStore,
    session_id: &str,
    state: &ChatSessionState,
) -> Result<()> {
    let mut sets: Vec<&str> = Vec::new();
    let mut p: Params = Vec::new();
    if let Some(seq) = state.replied_through_seq {
        sets.push("replied_through_seq = ?");
        p.push(seq.into_value());
    }
    if let Some(memory) = &state.memory {
        sets.push("memory = ?");
        p.push(memory.clone().into_value());
    }
    if let Some(seq) = state.memory_through_seq {
        sets.push("memory_through_seq = ?");
        p.push(seq.into_value());
    }
    if sets.is_empty() {
        return Ok(());
    }
    p.push(session_id.into_value());
    s.db.execute(&format!("UPDATE chat_session SET {} WHERE id = ?", sets.join(", ")), p).await?;
    Ok(())
}

pub(crate) async fn append_chat_messages(
    s: &SpaceStore,
    session_id: &str,
    messages: Vec<NewChatMessage>,
) -> Result<Vec<i64>> {
    if messages.is_empty() {
        return Ok(Vec::new());
    }
    let session_id = session_id.to_owned();
    s.tx(|tx| async move {
        let now = s.now_secs();
        let touched = tx
            .db
            .execute("UPDATE chat_session SET updated_at = ? WHERE id = ?", params![now, session_id.clone()])
            .await?;
        if touched == 0 {
            return Err(Error::NotFound(format!("Chat session {session_id} was deleted")));
        }
        let mut seqs = Vec::with_capacity(messages.len());
        for message in messages {
            let seq = tx
                .db
                .query_one(
                    "INSERT INTO chat_message (session_id, role, author_id, content, visible, pending, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
                    params![
                        session_id.clone(),
                        message.role.as_str(),
                        message.author_id,
                        message.content,
                        message.visible,
                        message.pending,
                        message.metadata.to_json()?,
                        now
                    ],
                    |r| r.i64(0),
                )
                .await?;
            seqs.push(seq);
        }
        Ok(seqs)
    })
    .await
}

pub(crate) async fn list_visible_chat_messages(
    s: &SpaceStore,
    session_id: &str,
    before_seq: Option<i64>,
    limit: usize,
) -> Result<Vec<StoredChatMessage>> {
    let mut sql = format!(
        "SELECT {} FROM chat_message WHERE session_id = ? AND {LIVE_ROW} AND visible = 1",
        StoredChatMessage::COLUMNS
    );
    let mut p: Params = params![session_id];
    if let Some(before) = before_seq {
        sql.push_str(" AND seq < ?");
        p.push(before.into_value());
    }
    sql.push_str(" ORDER BY seq DESC LIMIT ?");
    p.push(limit.into_value());
    let mut rows = s.db.query_all(&sql, p, StoredChatMessage::from_row).await?;
    rows.reverse();
    Ok(rows)
}

pub(crate) async fn list_chat_messages_after(
    s: &SpaceStore,
    session_id: &str,
    after_seq: i64,
) -> Result<Vec<StoredChatMessage>> {
    s.db.query_all(
        &format!(
            "SELECT {} FROM chat_message WHERE session_id = ? AND {LIVE_ROW} AND seq > ? ORDER BY seq ASC",
            StoredChatMessage::COLUMNS
        ),
        params![session_id, after_seq],
        StoredChatMessage::from_row,
    )
    .await
}

pub(crate) async fn list_chat_messages_for_tool_call(
    s: &SpaceStore,
    session_id: &str,
    call_id: &str,
) -> Result<Vec<StoredChatMessage>> {
    let needle = wire::stringify(&Value::String(call_id.to_owned()));
    s.db.query_all(
        &format!(
            "SELECT {} FROM chat_message WHERE session_id = ? AND {LIVE_ROW} AND instr(metadata, ?) > 0 ORDER BY seq ASC",
            StoredChatMessage::COLUMNS
        ),
        params![session_id, needle],
        StoredChatMessage::from_row,
    )
    .await
}

pub(crate) async fn get_chat_message(
    s: &SpaceStore,
    session_id: &str,
    seq: i64,
) -> Result<Option<StoredChatMessage>> {
    s.db.query_opt(
        &format!(
            "SELECT {} FROM chat_message WHERE session_id = ? AND {LIVE_ROW} AND seq = ?",
            StoredChatMessage::COLUMNS
        ),
        params![session_id, seq],
        StoredChatMessage::from_row,
    )
    .await
}

pub(crate) async fn revert_chat_messages(s: &SpaceStore, session_id: &str, seq: i64) -> Result<()> {
    let session_id = session_id.to_owned();
    s.tx(|tx| async move {
        tx.db
            .execute(
                "UPDATE chat_message SET reverted = 1 WHERE session_id = ? AND seq >= ?",
                params![session_id.clone(), seq],
            )
            .await?;
        tx.db
            .execute(
                "UPDATE chat_session SET updated_at = ? WHERE id = ?",
                params![s.now_secs(), session_id],
            )
            .await?;
        Ok(())
    })
    .await
}

pub(crate) async fn settle_pending_chat_messages(s: &SpaceStore, session_id: &str) -> Result<()> {
    s.db.execute(
        "UPDATE chat_message SET pending = 0 WHERE session_id = ? AND pending = 1",
        params![session_id],
    )
    .await?;
    Ok(())
}

pub(crate) async fn last_user_seq(s: &SpaceStore, session_id: &str) -> Result<i64> {
    Ok(s.db
        .query_scalar_i64(
            &format!("SELECT max(seq) FROM chat_message WHERE chat_message.session_id = ? AND {ANSWERABLE_ROW}"),
            params![session_id],
        )
        .await?
        .unwrap_or(0))
}

const MAX_ROUND_RESUMES: i64 = 2;

pub(crate) async fn restore_interrupted_chat_turns(s: &SpaceStore, note: &str) -> Result<Vec<String>> {
    let rounds = s
        .db
        .query_all(
            &format!(
                "SELECT chat_session.id, max(chat_message.seq) FROM chat_session \
                 INNER JOIN chat_message ON chat_message.session_id = chat_session.id \
                 WHERE {ANSWERABLE_ROW} AND chat_message.seq > chat_session.replied_through_seq \
                 GROUP BY chat_session.id"
            ),
            params![],
            |r| Ok((r.string(0)?, r.opt_i64(1)?)),
        )
        .await?;

    let mut resumable = Vec::new();
    for (id, target) in rounds {
        let Some(target) = target else { continue };
        let restarts = s
            .db
            .query_scalar_i64(
                &format!(
                    "SELECT count(*) FROM chat_message WHERE session_id = ? AND {LIVE_ROW} AND seq > ? AND json_extract(metadata, '$.restart') = 1"
                ),
                params![id.clone(), target],
            )
            .await?
            .unwrap_or(0);
        let exhausted = restarts >= MAX_ROUND_RESUMES;
        let session_id = id.clone();
        let note = note.to_owned();
        s.tx(|tx| async move {
            tx.db
                .execute(
                    "UPDATE chat_message SET pending = 0, metadata = json_set(metadata, '$.interrupted', json('true')) WHERE session_id = ? AND pending = 1",
                    params![session_id.clone()],
                )
                .await?;
            if exhausted {
                let mut closing = NewChatMessage::new(
                    ChatRole::Assistant,
                    "Sorry, this response was interrupted by server restarts.",
                );
                closing.metadata.is_error = Some(true);
                append_chat_messages(&tx, &session_id, vec![closing]).await?;
                update_chat_session_state(
                    &tx,
                    &session_id,
                    &ChatSessionState { replied_through_seq: Some(target), ..Default::default() },
                )
                .await?;
            } else {
                let mut restart = NewChatMessage::new(ChatRole::User, note);
                restart.visible = false;
                restart.metadata.restart = Some(true);
                append_chat_messages(&tx, &session_id, vec![restart]).await?;
            }
            Ok(())
        })
        .await?;
        if !exhausted {
            resumable.push(id);
        }
    }
    Ok(resumable)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn metadata_round_trips_known_and_unknown_keys() {
        let stored = json!({
            "tool_calls": [{ "id": "call_1", "type": "function", "function": { "name": "f", "arguments": "{}" } }],
            "thinking": null,
            "fromBot": "chat_2",
            "event": { "source": "github", "sentBy": "event:github" },
            "somethingNew": { "a": 1 }
        });
        let metadata: ChatMessageMetadata = serde_json::from_value(stored.clone()).unwrap();
        assert_eq!(metadata.thinking, Some(None));
        assert_eq!(metadata.from_bot.as_deref(), Some("chat_2"));
        assert_eq!(metadata.tool_calls.as_ref().unwrap()[0].kind, "function");
        assert_eq!(metadata.extra.get("somethingNew"), Some(&json!({ "a": 1 })));
        let back: Value = serde_json::from_str(&metadata.to_json().unwrap()).unwrap();
        assert_eq!(back, stored);
        assert_eq!(ChatMessageMetadata::default().to_json().unwrap(), "{}");
    }

    #[test]
    fn enums_and_principals() {
        assert_eq!(ChatVisibility::parse("space").unwrap(), ChatVisibility::Space);
        assert_eq!(ChatAccess::Viewer.as_str(), "viewer");
        assert!(ChatRole::parse("system").is_err());
        assert_eq!(BOT_ACL_KIND, crate::acl::permissions::AclKind::Bot.as_str());
        assert_eq!(
            StoredChatSession::columns_of("cs").split(", ").count(),
            StoredChatSession::COLUMN_COUNT
        );
    }
}
