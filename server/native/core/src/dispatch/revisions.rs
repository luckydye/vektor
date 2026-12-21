use serde_json::Value;

use vektor_core::documents::revisions::CreateRevisionOptions;
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let handle = || space.revisions();
    let value = match method {
        "revisions.list" => to_value(handle().list(args.str("documentId")?).await?)?,
        "revisions.getMetadata" => {
            match space.revisions().metadata(args.str("documentId")?,
                args.i64("rev")?,
            )
            .await?
            {
                Some(metadata) => to_value(metadata)?,
                None => Value::Null,
            }
        }
        "revisions.getContent" => {
            match space.revisions().content(args.str("documentId")?,
                args.i64("rev")?,
            )
            .await?
            {
                Some(content) => Value::String(content),
                None => Value::Null,
            }
        }
        "revisions.canvasBaseKey" => {
            match space.revisions().canvas_base_key(args.str("documentId")?,
                args.i64("rev")?,
            )
            .await?
            {
                Some(key) => Value::String(key),
                None => Value::Null,
            }
        }
        "revisions.latestCreatedAt" => {
            match space.revisions().latest_created_at(args.str("documentId")?)
                .await?
            {
                Some(created_at) => Value::from(created_at),
                None => Value::Null,
            }
        }
        "revisions.create" => {
            let options: CreateRevisionOptions = args.opt_json("options")?.unwrap_or_default();
            let created = handle()
                .create(args.str("documentId")?, args.str("content")?, options)
                .await?;
            to_value(created)?
        }
        "revisions.restore" => match handle()
            .restore(
                args.str("documentId")?,
                args.i64("rev")?,
                args.opt_str("message"),
            )
            .await?
        {
            Some(restored) => to_value(restored)?,
            None => Value::Null,
        },
        _ => return Ok(None),
    };
    Ok(Some(value))
}
