use serde_json::Value;

use vektor_core::ai::chat_sessions::{
    ChatAccess, ChatMessageMetadata, ChatRole, ChatSessionSource, ChatVisibility, NewChatMessage,
    NewChatSession,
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

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let chat = || space.chat();
    let value = match method {
        "chat.get" => match chat().get(args.str("sessionId")?).await? {
            Some(session) => to_value(session)?,
            None => Value::Null,
        },
        "chat.channels" => to_value(chat().channels().await?)?,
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
        _ => return Ok(None),
    };
    Ok(Some(value))
}
