use serde_json::Value;

use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

fn user_preferences(args: &Args) -> Result<Vec<(String, String)>> {
    let value = args.get("preferences").and_then(Value::as_object);
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    Ok(value
        .iter()
        .filter_map(|(key, value)| value.as_str().map(|value| (key.clone(), value.to_owned())))
        .collect())
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let preferences = || space.preferences();
    let value = match method {
        "preferences.get" => match preferences()
            .get(args.str("key")?, args.opt_str("userId"))
            .await?
        {
            Some(value) => Value::String(value),
            None => Value::Null,
        },
        "preferences.set" => {
            preferences()
                .set(args.str("key")?, args.opt_str("userId"), args.str("value")?)
                .await?;
            Value::Null
        }
        "preferences.user" => to_value(preferences().user(args.str("userId")?).await?)?,
        "preferences.setUser" => {
            preferences()
                .set_user(args.str("userId")?, &user_preferences(args)?)
                .await?;
            Value::Null
        }
        "preferences.profile" => match preferences().profile(args.str("userId")?).await? {
            Some(profile) => Value::String(profile),
            None => Value::Null,
        },
        "preferences.setProfile" => {
            preferences()
                .set_profile(args.str("userId")?, args.str("profile")?)
                .await?;
            Value::Null
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
