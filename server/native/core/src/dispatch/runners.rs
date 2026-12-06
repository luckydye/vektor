use serde_json::Value;

use vektor_core::jobs::runners::{self, NewSpaceRunner};
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let runners = || space.runners();
    let value = match method {
        "runners.list" => to_value(runners().list().await?)?,
        "runners.listWithSecrets" => {
            to_value(runners::list_space_runners_with_secrets(space.store()).await?)?
        }
        "runners.setDescription" => {
            runners::set_space_runner_description(
                space.store(),
                args.str("id")?,
                &args.get("description").cloned().unwrap_or(Value::Null),
            )
            .await?;
            Value::Null
        }
        "runners.create" => to_value(
            runners()
                .create(NewSpaceRunner {
                    name: args.string("name")?,
                    url: args.string("url")?,
                })
                .await?,
        )?,
        "runners.delete" => to_value(runners().delete(args.str("id")?).await?)?,
        _ => return Ok(None),
    };
    Ok(Some(value))
}
