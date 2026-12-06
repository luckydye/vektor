use serde_json::Value;

use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let value = match method {
        "spaces.read" => match space.read().await? {
            Some(space) => to_value(space)?,
            None => Value::Null,
        },
        "spaces.update" => {
            let preferences: Vec<(String, String)> = match args.get("preferences") {
                Some(Value::Object(map)) => map
                    .iter()
                    .filter_map(|(key, value)| {
                        value.as_str().map(|value| (key.clone(), value.to_owned()))
                    })
                    .collect(),
                _ => Vec::new(),
            };
            match space
                .update(args.str("name")?, args.str("slug")?, Some(&preferences))
                .await?
            {
                Some(space) => to_value(space)?,
                None => Value::Null,
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
