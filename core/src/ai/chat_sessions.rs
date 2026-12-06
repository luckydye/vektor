//! Chat sessions and their message logs: port of `server/src/db/space/chatSessions.ts`
//! (tables `chat_session` and `chat_message`).
//!
//! A `space` session without a parent is a bot's channel, one with a parent a
//! thread in it; a `private` session belongs to its creator. Nothing here
//! decides who may read or post: `created_by`, `access` and `archived` are data
//! the consumer decides on. No sync events are sent (the TS module sends none);
//! the ACL audit entries a channel's grant writes emit `SpaceChange::Audit`.
//!
//! Session `created_at` / `updated_at` and message `created_at` are returned in
//! **milliseconds** like the TS `Date.getTime()`, while the columns hold seconds.

use regex::Captures;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

use crate::acl::permissions::{bot_principal, ResourceType};
use crate::acl::store::{log_acl_change, AclChangeLog, AclEvent, AclRow};
use crate::db::{create_id, placeholders, IdType, IntoValue, Params, Row, SpaceStore};
use crate::{params, wire, Error, Result};

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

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

/// The `acl.kind` of a bot's own grant on the space (`AclKind.BOT`).
const BOT_ACL_KIND: &str = "bot";

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/// A `chat_session` row (`StoredChatSession`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredChatSession {
    pub id: String,
    pub title: String,
    /// The creator; a channel's owner, whose provider and nodes its bot uses.
    pub created_by: String,
    /// Milliseconds.
    pub created_at: i64,
    /// Milliseconds.
    pub updated_at: i64,
    pub shell_snapshot: Option<String>,
    pub source: ChatSessionSource,
    /// The node the agent runs on, by name; `None` runs it on the server.
    pub node: Option<String>,
    pub visibility: ChatVisibility,
    /// The minimum space role to post.
    pub access: ChatAccess,
    pub role_prompt: Option<String>,
    pub avatar: Option<String>,
    /// What the bot remembers of the rows up to `memory_through_seq`.
    pub memory: String,
    pub memory_through_seq: i64,
    /// The last user row a round answered.
    pub replied_through_seq: i64,
    pub parent_session_id: Option<String>,
    pub thread_root_seq: Option<i64>,
    pub node_agent: Option<String>,
    /// The bot channel that spawned and manages this one.
    pub managed_by: Option<String>,
    /// Retired but kept: hidden from the sidebar, and takes no new messages.
    pub archived: bool,
    pub space_id: String,
}

impl StoredChatSession {
    pub const COLUMNS: &'static str = "id, title, created_by, created_at, updated_at, shell_snapshot, source, node, visibility, access, role_prompt, avatar, memory, memory_through_seq, replied_through_seq, parent_session_id, thread_root_seq, node_agent, managed_by, archived";
    const COLUMN_COUNT: usize = 20;

    /// [`Self::COLUMNS`] qualified with a table alias, for joins.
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
            shell_snapshot: r.opt_string(5)?,
            source: ChatSessionSource::parse(&r.string(6)?)?,
            node: r.opt_string(7)?,
            visibility: ChatVisibility::parse(&r.string(8)?)?,
            access: ChatAccess::parse(&r.string(9)?)?,
            role_prompt: r.opt_string(10)?,
            avatar: r.opt_string(11)?,
            memory: r.string(12)?,
            memory_through_seq: r.i64(13)?,
            replied_through_seq: r.i64(14)?,
            parent_session_id: r.opt_string(15)?,
            thread_root_seq: r.opt_i64(16)?,
            node_agent: r.opt_string(17)?,
            managed_by: r.opt_string(18)?,
            archived: r.bool(19)?,
            space_id: space_id.to_owned(),
        })
    }
}

/// A session as clients list it; never its shell or memory.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSessionSummary {
    pub id: String,
    pub title: String,
    pub space_id: String,
    pub source: ChatSessionSource,
    pub visibility: ChatVisibility,
    pub access: ChatAccess,
    pub role_prompt: Option<String>,
    pub avatar: Option<String>,
    pub node: Option<String>,
    pub node_agent: Option<String>,
    pub managed_by: Option<String>,
    pub archived: bool,
    pub created_by: String,
    pub parent_session_id: Option<String>,
    pub thread_root_seq: Option<i64>,
    /// Milliseconds.
    pub created_at: i64,
    /// Milliseconds.
    pub updated_at: i64,
}

/// `toChatSessionSummary`. Titles are flattened on read too: ones saved before
/// creation-time flattening still hold raw mentions.
pub fn to_chat_session_summary(session: &StoredChatSession) -> ChatSessionSummary {
    ChatSessionSummary {
        id: session.id.clone(),
        title: mentions_to_text(&session.title),
        space_id: session.space_id.clone(),
        source: session.source,
        visibility: session.visibility,
        access: session.access,
        role_prompt: session.role_prompt.clone(),
        avatar: session.avatar.clone(),
        node: session.node.clone(),
        node_agent: session.node_agent.clone(),
        managed_by: session.managed_by.clone(),
        archived: session.archived,
        created_by: session.created_by.clone(),
        parent_session_id: session.parent_session_id.clone(),
        thread_root_seq: session.thread_root_seq,
        created_at: session.created_at,
        updated_at: session.updated_at,
    }
}

/// A channel with how many threads it has (`listChannels`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelListing {
    #[serde(flatten)]
    pub session: StoredChatSession,
    pub thread_count: i64,
}

/// A thread with how many visible messages it holds (`listThreads`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadListing {
    #[serde(flatten)]
    pub session: StoredChatSession,
    pub message_count: i64,
}

/// What `createChatSession` takes; the id and timestamps are set there.
#[derive(Debug, Clone)]
pub struct NewChatSession {
    pub title: String,
    pub created_by: String,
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

/// A bot's edit (`updateChannel`); `None` leaves a field alone.
#[derive(Debug, Clone, Default)]
pub struct ChannelPatch {
    pub title: Option<String>,
    /// `Some(None)` clears it.
    pub role_prompt: Option<Option<String>>,
    /// `Some(None)` clears it.
    pub avatar: Option<Option<String>>,
    pub access: Option<ChatAccess>,
    pub archived: Option<bool>,
}

/// A round's bookkeeping (`updateChatSessionState`); `None` leaves a field alone.
#[derive(Debug, Clone, Default)]
pub struct ChatSessionState {
    pub replied_through_seq: Option<i64>,
    pub memory: Option<String>,
    pub memory_through_seq: Option<i64>,
    /// `Some(None)` clears it.
    pub shell_snapshot: Option<Option<String>>,
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatToolCallFunction {
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatToolCall {
    pub id: String,
    /// Always `"function"`.
    #[serde(rename = "type")]
    pub kind: String,
    pub function: ChatToolCallFunction,
}

/// A file a user attached to their message, as the UI shows it.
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

/// On an event row: where it came from, who posted it, and its payload.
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

/// What a row carries besides its role and content (`ChatMessageMetadata`).
/// Keys the core does not know are kept in `extra`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageMetadata {
    #[serde(rename = "tool_calls", default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ChatToolCall>>,
    #[serde(rename = "tool_call_id", default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// `Some(None)` is a stored `null`.
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub thinking: Option<Option<String>>,
    /// Images a tool produced, inline (provider `ChatImage`s).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<Value>>,
    /// Uploaded images (provider `ChatImageAttachment`s).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_attachments: Option<Vec<Value>>,
    /// On a tool row: the tool that produced it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<ChatAttachment>>,
    /// A failed, cancelled or interrupted round's closing row.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    /// A round the user stopped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped: Option<bool>,
    /// The document the poster had open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_id: Option<String>,
    /// The poster's IANA time zone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event: Option<ChatEvent>,
    /// The channel of the bot that posted this row, when one bot messaged another.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_bot: Option<String>,
    /// Read by the next round, but starts none and needs no answer of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quiet: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_applied: Option<ChatRoleApplied>,
    /// Work of a round a restart interrupted, kept for the round that resumes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interrupted: Option<bool>,
    /// On the model-only row telling a resumed round about the restart that interrupted it.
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

/// A `chat_message` row as the API returns it (`StoredChatMessage`): live rows
/// only, so `reverted` and `pending` are not carried.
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
    /// Milliseconds.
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

/// A row to append (`NewChatMessage`).
#[derive(Debug, Clone)]
pub struct NewChatMessage {
    pub role: ChatRole,
    pub author_id: Option<String>,
    pub content: String,
    pub visible: bool,
    pub metadata: ChatMessageMetadata,
    /// A step of the round still running; see the `pending` column.
    pub pending: bool,
}

impl NewChatMessage {
    /// A visible, settled row without author or metadata.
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

/// Rows in the session as everyone sees it: not rewound, and not the steps of
/// a round still running (`liveRow`).
const LIVE_ROW: &str = "chat_message.reverted = 0 AND chat_message.pending = 0";

/// Rows a round must answer: posted by someone, and not quiet (`answerableRow`).
/// Kept beside [`is_answered_row`] so the two cannot drift apart.
const ANSWERABLE_ROW: &str = "chat_message.reverted = 0 AND chat_message.pending = 0 AND chat_message.role = 'user' AND chat_message.author_id IS NOT NULL AND coalesce(json_extract(chat_message.metadata, '$.quiet'), 0) = 0";

/// Whether a round must answer `row`; see [`ANSWERABLE_ROW`].
pub fn is_answered_row(row: &StoredChatMessage) -> bool {
    row.role == ChatRole::User
        && row.author_id.as_deref().is_some_and(|a| !a.is_empty())
        && !row.metadata.quiet.unwrap_or(false)
}

/// A thread goes with the message it replies to when that is rewound.
fn root_not_reverted(alias: &str) -> String {
    format!(
        "NOT EXISTS (SELECT 1 FROM chat_message root WHERE root.seq = {alias}.thread_root_seq AND root.reverted = 1)"
    )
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

fn push_all(p: &mut Params, values: &[String]) {
    for v in values {
        p.push(v.clone().into_value());
    }
}

// ---------------------------------------------------------------------------
// Session reads
// ---------------------------------------------------------------------------

pub(crate) async fn get_chat_session(s: &SpaceStore, session_id: &str) -> Result<Option<StoredChatSession>> {
    let space_id = s.space_id.clone();
    s.db.query_opt(
        &format!("SELECT {} FROM chat_session WHERE id = ?", StoredChatSession::COLUMNS),
        params![session_id],
        |r| StoredChatSession::from_row(r, &space_id),
    )
    .await
}

/// Whether a session takes no new messages: it is archived, or it is a thread
/// of an archived channel (`isChatSessionArchived`).
pub async fn is_chat_session_archived(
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

/// How many bot messages one channel may take in a row before a person has to step in.
pub const MAX_CONSECUTIVE_BOT_MESSAGES: usize = 6;

/// The newest answerable rows, counting back while each came from another bot.
pub async fn count_consecutive_bot_messages(s: &SpaceStore, session_id: &str) -> Result<usize> {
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

/// How many bots a bot channel has spawned and still manages.
pub async fn count_managed_bots(s: &SpaceStore, parent_id: &str) -> Result<i64> {
    Ok(s.db
        .query_scalar_i64(
            "SELECT count(*) FROM chat_session WHERE managed_by = ? AND archived = 0",
            params![parent_id],
        )
        .await?
        .unwrap_or(0))
}

/// The bot channels a principal created; an app has no parent channel to count under.
pub async fn count_channels_created_by(s: &SpaceStore, created_by: &str) -> Result<i64> {
    Ok(s.db
        .query_scalar_i64(
            "SELECT count(*) FROM chat_session WHERE created_by = ? AND visibility = 'space' AND archived = 0 AND parent_session_id IS NULL",
            params![created_by],
        )
        .await?
        .unwrap_or(0))
}

/// Bot channels by title, with how many threads each has.
pub(crate) async fn list_channels(s: &SpaceStore) -> Result<Vec<ChannelListing>> {
    let space_id = s.space_id.clone();
    s.db.query_all(
        &format!(
            "SELECT {}, threads.thread_count FROM chat_session cs \
             LEFT JOIN (SELECT parent_session_id AS parent_id, count(*) AS thread_count FROM chat_session WHERE {} GROUP BY parent_session_id) threads \
             ON threads.parent_id = cs.id \
             WHERE cs.visibility = 'space' AND cs.parent_session_id IS NULL ORDER BY cs.title ASC",
            StoredChatSession::columns_of("cs"),
            root_not_reverted("chat_session"),
        ),
        params![],
        |r| {
            Ok(ChannelListing {
                session: StoredChatSession::from_row(r, &space_id)?,
                thread_count: r.opt_i64(StoredChatSession::COLUMN_COUNT)?.unwrap_or(0),
            })
        },
    )
    .await
}

/// A channel's threads, newest activity first, with how many visible messages each holds.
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

// ---------------------------------------------------------------------------
// Session writes
// ---------------------------------------------------------------------------

/// Open an empty session; the id is generated here. A channel (a `space`
/// session without a parent) gets its bot's grant on the space, logged with
/// `created_by` as the actor.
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
                    session.created_by.clone(),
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
            let principal = bot_principal(&created.id);
            tx.db
                .execute(
                    "INSERT INTO acl (resource_type, resource_id, user_id, group_id, permission, created_at, updated_at, name, kind) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)",
                    params![
                        ResourceType::Space.as_str(),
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
                    resource_type: ResourceType::Space.as_str().to_owned(),
                    resource_id: space_id,
                    user_id: Some(principal),
                    permission: Some(session.access.as_str().to_owned()),
                    actor_user_id: Some(session.created_by.clone()),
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

/// Edit a bot: its persona, and the access its grant carries (`updateChannel`).
/// Changing the access of a channel without a bot grant is an error.
pub async fn update_channel(
    s: &SpaceStore,
    channel_id: &str,
    patch: ChannelPatch,
    actor_user_id: &str,
) -> Result<()> {
    let channel_id = channel_id.to_owned();
    let actor_user_id = actor_user_id.to_owned();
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
        if let Some(title) = &patch.title {
            tx.db
                .execute(
                    &format!("UPDATE acl SET name = ? WHERE {grant}"),
                    params![title.clone(), principal.clone(), BOT_ACL_KIND],
                )
                .await?;
        }
        if let Some(access) = patch.access {
            let previous = tx
                .db
                .query_opt(
                    &format!("SELECT {} FROM acl WHERE {grant}", AclRow::COLUMNS),
                    params![principal.clone(), BOT_ACL_KIND],
                    AclRow::from_row,
                )
                .await?
                .ok_or_else(|| Error::NotFound(format!("Bot {channel_id} has no grant")))?;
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
                    resource_type: ResourceType::Space.as_str().to_owned(),
                    resource_id: tx.space_id.clone(),
                    user_id: Some(principal),
                    permission: Some(access.as_str().to_owned()),
                    previous_permission: Some(previous.permission),
                    actor_user_id: Some(actor_user_id),
                    kind: Some(BOT_ACL_KIND.to_owned()),
                    ..Default::default()
                },
            )
            .await?;
        }
        Ok(())
    })
    .await
}

/// Delete a session with its messages; a channel takes its threads, the bots
/// it manages (recursively), their schedules and their grants with it. Returns
/// every deleted session id, `session_id` first.
pub(crate) async fn delete_chat_session(
    s: &SpaceStore,
    session_id: &str,
    actor_user_id: &str,
) -> Result<Vec<String>> {
    let session_id = session_id.to_owned();
    let actor_user_id = actor_user_id.to_owned();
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
            // Reversed so the walk visits children in the order they were read.
            stack.extend(children.into_iter().rev());
        }

        let principals: Vec<String> = all.iter().map(|id| bot_principal(id)).collect();
        let ids_in = placeholders(all.len());
        let mut p: Params = Vec::new();
        push_all(&mut p, &all);
        tx.db.execute(&format!("DELETE FROM chat_message WHERE session_id IN ({ids_in})"), p.clone()).await?;
        tx.db.execute(&format!("DELETE FROM chat_session WHERE id IN ({ids_in})"), p.clone()).await?;

        // Schedules posting here, and the bots' own, would only fail from now on.
        let mut sp = p;
        push_all(&mut sp, &principals);
        tx.db
            .execute(
                &format!(
                    "DELETE FROM workflow_schedule WHERE session_id IN ({ids_in}) OR created_by IN ({ids_in})"
                ),
                sp,
            )
            .await?;

        let mut ap: Params = Vec::new();
        push_all(&mut ap, &principals);
        ap.push(BOT_ACL_KIND.into_value());
        let removed = tx
            .db
            .query_all(
                &format!(
                    "DELETE FROM acl WHERE user_id IN ({ids_in}) AND kind = ? RETURNING {}",
                    AclRow::COLUMNS
                ),
                ap,
                AclRow::from_row,
            )
            .await?;
        for grant in removed {
            log_acl_change(
                &tx,
                &AclChangeLog {
                    event: AclEvent::Revoke,
                    resource_type: ResourceType::Space.as_str().to_owned(),
                    resource_id: tx.space_id.clone(),
                    user_id: grant.user_id,
                    previous_permission: Some(grant.permission),
                    actor_user_id: Some(actor_user_id.clone()),
                    kind: Some(BOT_ACL_KIND.to_owned()),
                    ..Default::default()
                },
            )
            .await?;
        }
        Ok(all)
    })
    .await
}

/// `updateChatSessionState`: a round's watermarks, memory and shell snapshot.
pub async fn update_chat_session_state(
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
    if let Some(snapshot) = &state.shell_snapshot {
        sets.push("shell_snapshot = ?");
        p.push(snapshot.clone().into_value());
    }
    if sets.is_empty() {
        return Ok(());
    }
    p.push(session_id.into_value());
    s.db.execute(&format!("UPDATE chat_session SET {} WHERE id = ?", sets.join(", ")), p).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Message log
// ---------------------------------------------------------------------------

/// Append rows to a session's log, in order; returns their seqs. Fails when the
/// session is gone, so a deleted session takes no orphan rows.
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
        // One insert per row: a multi-row insert does not promise its ids in order.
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

/// One page of a session's visible rows, oldest first, ending before `before_seq`.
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

/// Every live row after `after_seq`, oldest first: what the model reads past the memory.
pub async fn list_chat_messages_after(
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

/// The live rows of a session whose metadata names a tool call: the call, its
/// result, and anything recorded about it since. Oldest first.
pub async fn list_chat_messages_for_tool_call(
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

/// One live row of a session.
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

/// Rewind a session to just before row `seq`: it and every row after it leave
/// the transcript and the model's context, but stay in the table. The caller
/// has stopped the session's round.
pub async fn revert_chat_messages(s: &SpaceStore, session_id: &str, seq: i64) -> Result<()> {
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

/// The round's pending steps join the session: called as the round ends, in
/// the transaction that writes its last rows.
pub async fn settle_pending_chat_messages(s: &SpaceStore, session_id: &str) -> Result<()> {
    s.db.execute(
        "UPDATE chat_message SET pending = 0 WHERE session_id = ? AND pending = 1",
        params![session_id],
    )
    .await?;
    Ok(())
}

/// The newest row a round must answer, or 0 when there is none.
pub async fn last_user_seq(s: &SpaceStore, session_id: &str) -> Result<i64> {
    Ok(s.db
        .query_scalar_i64(
            &format!("SELECT max(seq) FROM chat_message WHERE chat_message.session_id = ? AND {ANSWERABLE_ROW}"),
            params![session_id],
        )
        .await?
        .unwrap_or(0))
}

/// How often a round is resumed before a restart counts as its failure.
const MAX_ROUND_RESUMES: i64 = 2;

/// Prepare every round a previous process left running for resuming
/// (`restoreInterruptedChatTurns`). A user row past a session's
/// `replied_through_seq` has no agent behind it after a restart: the steps the
/// round had finished join the log marked `interrupted`, followed by `note` as
/// a row only the model reads, and the session is returned so the consumer
/// starts its loop again. Rounds already resumed [`MAX_ROUND_RESUMES`] times are
/// closed with an error row instead. Call before the space takes requests.
pub async fn restore_interrupted_chat_turns(s: &SpaceStore, note: &str) -> Result<Vec<String>> {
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

    fn message(role: ChatRole, author: Option<&str>, metadata: Value) -> StoredChatMessage {
        StoredChatMessage {
            seq: 1,
            session_id: "chat_1".into(),
            role,
            author_id: author.map(str::to_owned),
            content: "hi".into(),
            visible: true,
            metadata: serde_json::from_value(metadata).unwrap(),
            created_at: 0,
        }
    }

    #[test]
    fn mentions() {
        assert_eq!(mentions_to_text("hi @[Doc A](mention:doc_1) and [@B](doc:x)"), "hi @Doc A and @B");
        assert_eq!(mentions_to_text("plain"), "plain");
    }

    #[test]
    fn answered_rows() {
        assert!(is_answered_row(&message(ChatRole::User, Some("u1"), json!({}))));
        assert!(!is_answered_row(&message(ChatRole::User, None, json!({}))));
        assert!(!is_answered_row(&message(ChatRole::User, Some("u1"), json!({ "quiet": true }))));
        assert!(!is_answered_row(&message(ChatRole::Assistant, Some("u1"), json!({}))));
    }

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
