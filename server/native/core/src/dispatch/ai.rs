use serde_json::Value;

use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let ai = || space.ai();
    let value = match method {
        "ai.usage" => to_value(ai().usage().await?)?,
        "ai.setWeeklyTokenLimit" => {
            ai().set_weekly_token_limit(args.i64("limit")?).await?;
            Value::Null
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
