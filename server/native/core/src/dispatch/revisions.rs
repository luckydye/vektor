use serde_json::Value;

use vektor_core::documents::revisions::CreateRevisionOptions;
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let revisions = || space.revisions();
    let value = match method {
        "revisions.list" => to_value(revisions().list(args.str("documentId")?).await?)?,
        "revisions.get" => match revisions()
            .get(args.str("documentId")?, args.i64("rev")?)
            .await?
        {
            Some(revision) => to_value(revision)?,
            None => Value::Null,
        },
        "revisions.create" => {
            let options: CreateRevisionOptions = args.opt_json("options")?.unwrap_or_default();
            to_value(
                revisions()
                    .create(args.str("documentId")?, args.str("content")?, options)
                    .await?,
            )?
        }
        "revisions.restore" => match revisions()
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
