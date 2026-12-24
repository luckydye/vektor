use serde_json::{json, Value};

use vektor_core::acl::access_tokens::CreateAccessTokenOptions;
use vektor_core::acl::share_links::CreateShareLinkOptions;
use vektor_core::acl::store::AclRow;
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

fn acl_row_value(row: &AclRow) -> Result<Value> {
    let mut value = to_value(row.clone())?;
    if let (Value::Object(map), Some(secret)) = (&mut value, &row.secret) {
        map.insert("secret".into(), Value::String(secret.clone()));
    }
    Ok(value)
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let access = || space.access();
    let value = match method {
        "access.list" => to_value(
            access()
                .list(
                    args.str("resourceType")?,
                    args.str("resourceId")?,
                )
                .await?,
        )?,
        "access.document" => to_value(access().document(args.str("documentId")?).await?)?,
        "access.shareLinks" => {
            let types: Option<Vec<String>> = args.opt_json("resourceTypes")?;
            let resource = args.opt_str("resourceId").zip(types.as_deref());
            to_value(
                access()
                    .share_links(resource)
                    .await?,
            )?
        }
        "access.createShareLink" => {
            let options = CreateShareLinkOptions {
                name: args.str("name")?.to_owned(),
                resource_type: args.string("resourceType")?,
                resource_id: args.string("resourceId")?,
                permission: args.string("permission")?,
                expires_at: args.i64("expiresAt")?,
                password: args.opt_string("password"),
            };
            to_value(
                access()
                    .create_share_link(&options)
                    .await?,
            )?
        }
        "access.revokeShareLink" => {
            to_value(access().revoke_share_link(args.str("linkId")?).await?)?
        }
        "access.tokens" => to_value(access().tokens().await?)?,
        "access.createToken" => {
            let options = CreateAccessTokenOptions {
                name: args.str("name")?.to_owned(),
                resource_type: args.string("resourceType")?,
                resource_id: args.string("resourceId")?,
                permission: args.string("permission")?,
                expires_at: args.opt_i64("expiresAt"),
            };
            to_value(access().create_token(&options).await?)?
        }
        "access.revokeToken" => to_value(access().revoke_token(args.str("tokenId")?).await?)?,
        "access.getToken" => {
            match space.access().token(args.str("tokenId")?).await? {
                Some(token) => to_value(token)?,
                None => Value::Null,
            }
        }
        "access.listTokenResources" => to_value(
            space.access().token_resources(args.str("tokenId")?,
                args.opt_str("resourceType"),
            )
            .await?,
        )?,
        "access.validateToken" => {
            match space.access().validate_token(args.str("token")?).await? {
                Some(validated) => json!({
                    "token": acl_row_value(&validated.token)?,
                    "tokenId": validated.token_id,
                }),
                None => Value::Null,
            }
        }
        "access.touchToken" => {
            to_value(space.access().touch_token(args.str("tokenId")?).await?)?
        }
        "access.hasCredentialGrant" => to_value(
            space.access().has_credential_grant(args.str("principalId")?).await?,
        )?,
        "access.tokensCreatedBy" => to_value(
            space.access().tokens_created_by(args.str("userId")?)
                .await?,
        )?,
        "access.deleteToken" => to_value(
            space.access().delete_token(args.str("tokenId")?).await?,
        )?,
        "access.validateShareLink" => {
            match space.access().validate_share_link(args.str("linkId")?).await? {
                Some(row) => acl_row_value(&row)?,
                None => Value::Null,
            }
        }
        "access.checkShareLinkPassword" => to_value(
            space
                .access()
                .check_share_link_password(args.str("linkId")?, args.opt_str("password"))
                .await?,
        )?,
        "access.markShareLinkUsed" => {
            to_value(space.access().touch_share_link(args.str("linkId")?).await?)?
        }
        "access.getShareLink" => {
            match space.access().share_link(args.str("linkId")?).await? {
                Some(link) => to_value(link)?,
                None => Value::Null,
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
