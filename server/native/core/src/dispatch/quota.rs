use serde_json::Value;

use vektor_core::quota::QuotaKey;
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let value = match method {
        "quota.usage" => {
            let key = QuotaKey::parse(args.str("key")?)?;
            to_value(space.quota().usage(key).await?)?
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
