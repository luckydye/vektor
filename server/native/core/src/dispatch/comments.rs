use serde_json::Value;

use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let comments = || space.comments();
    let value = match method {
        "comments.list" => to_value(
            comments()
                .list(args.str("resourceType")?, args.str("resourceId")?)
                .await?,
        )?,
        "comments.get" => {
            let resource = match (args.opt_str("resourceType"), args.opt_str("resourceId")) {
                (Some(resource_type), Some(resource_id)) => Some((resource_type, resource_id)),
                _ => None,
            };
            match comments().get(args.str("id")?, resource).await? {
                Some(comment) => to_value(comment)?,
                None => Value::Null,
            }
        }
        "comments.create" => to_value(
            comments()
                .create(
                    args.str("resourceType")?,
                    args.str("resourceId")?,
                    args.str("content")?,
                    args.opt_str("parentId"),
                    args.opt_str("type").unwrap_or("comment"),
                    args.opt_str("reference"),
                )
                .await?,
        )?,
        "comments.archive" => {
            comments().archive(args.str("id")?).await?;
            Value::Null
        }
        "comments.updateReferences" => {
            vektor_core::documents::comments::update_comment_references(
                space.store(),
                &args.strings("ids")?,
                args.str("reference")?,
            )
            .await?;
            Value::Null
        }
        "comments.archiveMany" => {
            vektor_core::documents::comments::archive_comments(
                space.store(),
                &args.strings("ids")?,
            )
            .await?;
            Value::Null
        }
        "comments.threadParticipants" => to_value(
            vektor_core::documents::comments::list_thread_participant_ids(
                space.store(),
                args.str("documentId")?,
                args.opt_str("reference"),
                args.opt_str("parentId"),
            )
            .await?,
        )?,
        _ => return Ok(None),
    };
    Ok(Some(value))
}
