use serde_json::{json, Value};

use vektor_core::space::oauth_integrations::{
    OAuthIntegrationTokenSet, DEFAULT_STATE_TTL_SECS,
};
use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

use super::{to_value, Args};

fn token_set(args: &Args) -> Result<OAuthIntegrationTokenSet> {
    let value = args
        .get("tokenSet")
        .ok_or_else(|| Error::invalid("missing argument: tokenSet"))?;
    Ok(OAuthIntegrationTokenSet {
        access_token: value
            .get("accessToken")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::invalid("missing tokenSet.accessToken"))?
            .to_owned(),
        refresh_token: value
            .get("refreshToken")
            .and_then(Value::as_str)
            .map(str::to_owned),
        expires_at: value.get("expiresAt").and_then(Value::as_i64),
        scope: value
            .get("scope")
            .and_then(Value::as_str)
            .map(str::to_owned),
    })
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let value = match method {
        "oauth.list" => to_value(
            space.integrations().list(args.str("userId")?,
            )
            .await?,
        )?,
        "oauth.get" => match space.integrations().get(args.str("userId")?,
            args.str("provider")?,
        )
        .await?
        {
            Some(connection) => to_value(connection)?,
            None => Value::Null,
        },
        "oauth.getByExternalAccount" => {
            match space.integrations().by_external_account(args.str("provider")?,
                args.str("externalAccountId")?,
            )
            .await?
            {
                Some(connection) => to_value(connection)?,
                None => Value::Null,
            }
        }
        "oauth.credential" => match space.integrations().credential(args.str("userId")?,
            args.str("provider")?,
        )
        .await?
        {
            Some(credential) => to_value(credential)?,
            None => Value::Null,
        },
        "oauth.upsert" => to_value(
            space.integrations().upsert(args.str("userId")?,
                args.str("provider")?,
                args.str("externalAccountId")?,
                args.opt_str("externalUsername"),
                args.opt_str("instanceUrl"),
                args.opt_str("clientId"),
                &token_set(args)?,
            )
            .await?,
        )?,
        "oauth.updateTokens" => {
            space.integrations().update_tokens(args.str("integrationId")?,
                &token_set(args)?,
            )
            .await?;
            Value::Null
        }
        "oauth.setAiModel" => {
            space.integrations().set_ai_model(args.str("userId")?,
                args.str("provider")?,
                args.opt_str("aiModel"),
            )
            .await?;
            Value::Null
        }
        "oauth.delete" => json!(
            space.integrations().delete(args.str("userId")?,
                args.str("provider")?,
            )
            .await?
        ),
        "oauth.createState" => {
            space.integrations().create_state(args.str("userId")?,
                args.str("provider")?,
                args.str("state")?,
                args.str("codeVerifier")?,
                args.opt_str("redirectTo"),
                args.opt_str("instanceUrl"),
                args.opt_i64("ttlSecs").unwrap_or(DEFAULT_STATE_TTL_SECS),
            )
            .await?;
            Value::Null
        }
        "oauth.consumeState" => {
            match space.integrations().consume_state(args.str("userId")?,
                args.str("provider")?,
                args.str("state")?,
            )
            .await?
            {
                Some(data) => json!({
                    "codeVerifier": data.code_verifier,
                    "redirectTo": data.redirect_to,
                    "instanceUrl": data.instance_url,
                }),
                None => Value::Null,
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
