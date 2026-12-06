use serde_json::Value;

use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let secrets = || space.secrets();
    let value = match method {
        "secrets.list" => to_value(secrets().list().await?)?,
        "secrets.get" => match secrets().get(args.str("name")?).await? {
            Some(secret) => to_value(secret)?,
            None => Value::Null,
        },
        "secrets.value" => match secrets().value(args.str("name")?).await? {
            Some(secret) => Value::String(secret),
            None => Value::Null,
        },
        "secrets.set" => to_value(
            secrets()
                .set(
                    args.str("name")?,
                    args.str("value")?,
                    args.opt_str("description"),
                )
                .await?,
        )?,
        "secrets.has" => {
            serde_json::json!(
                vektor_core::space::space_secrets::has_space_secret(
                    space.store(),
                    args.str("name")?,
                )
                .await?
            )
        }
        "secrets.delete" => serde_json::json!(secrets().delete(args.str("name")?).await?),
        _ => return Ok(None),
    };
    Ok(Some(value))
}
