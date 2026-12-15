use serde_json::Value;

use vektor_core::ai::chat_sessions::{
    self, ChannelPatch, ChatAccess, ChatMessageMetadata, ChatRole, ChatSessionSource,
    ChatSessionState, ChatVisibility, NewChatMessage, NewChatSession,
};
use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

use super::{to_value, Args};

fn session(args: &Args) -> Result<NewChatSession> {
    let value = args.get("session").cloned().unwrap_or(Value::Null);
    let get = |key: &str| value.get(key).and_then(Value::as_str);
    Ok(NewChatSession {
        title: get("title").unwrap_or_default().to_owned(),
        source: get("source")
            .map(ChatSessionSource::parse)
            .transpose()?
            .unwrap_or(ChatSessionSource::Chat),
        visibility: get("visibility")
            .map(ChatVisibility::parse)
            .transpose()?
            .unwrap_or(ChatVisibility::Private),
        access: get("access")
            .map(ChatAccess::parse)
            .transpose()?
            .unwrap_or(ChatAccess::Viewer),
        role_prompt: get("rolePrompt").map(str::to_owned),
        avatar: get("avatar").map(str::to_owned),
        node: get("node").map(str::to_owned),
        node_agent: get("nodeAgent").map(str::to_owned),
        managed_by: get("managedBy").map(str::to_owned),
        parent_session_id: get("parentSessionId").map(str::to_owned),
        thread_root_seq: value.get("threadRootSeq").and_then(Value::as_i64),
    })
}

fn messages(args: &Args) -> Result<Vec<NewChatMessage>> {
    let items = match args.get("messages") {
        Some(Value::Array(items)) => items,
        _ => return Ok(Vec::new()),
    };
    items
        .iter()
        .map(|message| {
            let role = message
                .get("role")
                .and_then(Value::as_str)
                .ok_or_else(|| Error::invalid("message role is required"))?;
            let metadata: ChatMessageMetadata = message
                .get("metadata")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|error| Error::invalid(format!("metadata: {error}")))?
                .unwrap_or_default();
            Ok(NewChatMessage {
                role: ChatRole::parse(role)?,
                author_id: message
                    .get("authorId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                content: message
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                visible: message
                    .get("visible")
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
                metadata: metadata as ChatMessageMetadata,
                pending: message
                    .get("pending")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            })
        })
        .collect()
}

fn channel_patch(args: &Args) -> Result<ChannelPatch> {
    let mut patch = ChannelPatch::default();
    if let Some(title) = args.opt_string("title") {
        patch.title = Some(title);
    }
    if args.bool("rolePromptSet") {
        patch.role_prompt = Some(args.opt_string("rolePrompt"));
    }
    if args.bool("avatarSet") {
        patch.avatar = Some(args.opt_string("avatar"));
    }
    if let Some(access) = args.opt_str("access") {
        patch.access = Some(ChatAccess::parse(access)?);
    }
    if let Some(archived) = args.opt_bool("archived") {
        patch.archived = Some(archived);
    }
    Ok(patch)
}

fn session_state(args: &Args) -> ChatSessionState {
    ChatSessionState {
        replied_through_seq: args.opt_i64("repliedThroughSeq"),
        memory: args.opt_string("memory"),
        memory_through_seq: args.opt_i64("memoryThroughSeq"),
        shell_snapshot: if args.bool("shellSnapshotSet") {
            Some(args.opt_string("shellSnapshot"))
        } else {
            None
        },
    }
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let chat = || space.chat();
    let value = match method {
        "chat.get" => match chat().get(args.str("sessionId")?).await? {
            Some(session) => to_value(session)?,
            None => Value::Null,
        },
        "chat.channels" => to_value(chat().channels(args.str("viewerId")?).await?)?,
        "chat.markRead" => to_value(
            chat()
                .mark_read(
                    args.str("sessionId")?,
                    args.str("viewerId")?,
                    args.opt_i64("throughSeq"),
                )
                .await?,
        )?,
        "chat.threads" => to_value(chat().threads(args.str("parentSessionId")?).await?)?,
        "chat.create" => to_value(chat().create(session(args)?).await?)?,
        "chat.delete" => to_value(chat().delete(args.str("sessionId")?).await?)?,
        "chat.append" => {
            let messages = messages(args)?;
            to_value(chat().append(args.str("sessionId")?, messages).await?)?
        }
        "chat.messages" => to_value(
            chat()
                .messages(
                    args.str("sessionId")?,
                    args.opt_i64("beforeSeq"),
                    args.opt_usize("limit").unwrap_or(50),
                )
                .await?,
        )?,
        "chat.message" => match chat()
            .message(args.str("sessionId")?, args.i64("seq")?)
            .await?
        {
            Some(message) => to_value(message)?,
            None => Value::Null,
        },
        "chat.isArchived" => to_value(
            chat_sessions::is_chat_session_archived(
                space.store(),
                args.bool("archived"),
                args.opt_str("parentSessionId"),
            )
            .await?,
        )?,
        "chat.countConsecutiveBotMessages" => to_value(
            chat_sessions::count_consecutive_bot_messages(space.store(), args.str("sessionId")?)
                .await?,
        )?,
        "chat.countManagedBots" => to_value(
            chat_sessions::count_managed_bots(space.store(), args.str("parentId")?).await?,
        )?,
        "chat.countChannelsCreatedBy" => to_value(
            chat_sessions::count_channels_created_by(space.store(), args.str("createdBy")?).await?,
        )?,
        "chat.updateChannel" => to_value(
            chat_sessions::update_channel(
                space.store(),
                args.str("channelId")?,
                channel_patch(args)?,
            )
            .await?,
        )?,
        "chat.listAfter" => to_value(
            chat_sessions::list_chat_messages_after(
                space.store(),
                args.str("sessionId")?,
                args.i64("afterSeq")?,
            )
            .await?,
        )?,
        "chat.listForToolCall" => to_value(
            chat_sessions::list_chat_messages_for_tool_call(
                space.store(),
                args.str("sessionId")?,
                args.str("callId")?,
            )
            .await?,
        )?,
        "chat.revert" => to_value(
            chat_sessions::revert_chat_messages(
                space.store(),
                args.str("sessionId")?,
                args.i64("seq")?,
            )
            .await?,
        )?,
        "chat.settlePending" => to_value(
            chat_sessions::settle_pending_chat_messages(space.store(), args.str("sessionId")?)
                .await?,
        )?,
        "chat.lastUserSeq" => {
            to_value(chat_sessions::last_user_seq(space.store(), args.str("sessionId")?).await?)?
        }
        "chat.updateState" => to_value(
            chat_sessions::update_chat_session_state(
                space.store(),
                args.str("sessionId")?,
                &session_state(args),
            )
            .await?,
        )?,
        "chat.restoreInterrupted" => to_value(
            chat_sessions::restore_interrupted_chat_turns(space.store(), args.str("note")?).await?,
        )?,
        _ => return Ok(None),
    };
    Ok(Some(value))
}
