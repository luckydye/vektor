use serde_json::{json, Value};

use vektor_core::acl::access_tokens::{self, CreateAccessTokenOptions};
use vektor_core::acl::permissions::ResourceType;
use vektor_core::acl::share_links::{self, CreateShareLinkOptions};
use vektor_core::acl::store::{AclGrantee, AclRow};
use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

use super::{to_value, Args};

fn resource_type(value: Option<&str>) -> Result<ResourceType> {
    value
        .and_then(ResourceType::parse)
        .ok_or_else(|| Error::invalid("unknown resource type"))
}

/**
 * An ACL row as the credential endpoints see it. `AclRow` skips the secret on
 * serialisation, but a validated token or link hands its verifier to the caller
 * so it can check proofs in TS.
 */
fn acl_row_value(row: &AclRow) -> Result<Value> {
    let mut value = to_value(row.clone())?;
    if let (Value::Object(map), Some(secret)) = (&mut value, &row.secret) {
        map.insert("secret".into(), Value::String(secret.clone()));
    }
    Ok(value)
}

fn grantee(args: &Args) -> Result<AclGrantee> {
    Ok(AclGrantee {
        user_id: args.opt_string("userId"),
        group_id: args.opt_string("groupId"),
        target_name: args.opt_string("targetName"),
    })
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let access = || space.access();
    let value = match method {
        "access.list" => to_value(
            access()
                .list(
                    resource_type(args.opt_str("resourceType"))?,
                    args.str("resourceId")?,
                )
                .await?,
        )?,
        "access.document" => to_value(access().document(args.str("documentId")?).await?)?,
        "access.grant" => to_value(
            access()
                .grant(
                    resource_type(args.opt_str("resourceType"))?,
                    args.str("resourceId")?,
                    &grantee(args)?,
                    args.str("permission")?,
                )
                .await?,
        )?,
        "access.revoke" => to_value(
            access()
                .revoke(
                    resource_type(args.opt_str("resourceType"))?,
                    args.str("resourceId")?,
                    &grantee(args)?,
                )
                .await?,
        )?,
        "access.shareLinks" => {
            let resource = match (
                args.opt_str("resourceId"),
                args.opt_strings("resourceTypes"),
            ) {
                (Some(id), Some(types)) => {
                    let types: Vec<ResourceType> = types
                        .iter()
                        .map(|value| resource_type(Some(value)))
                        .collect::<Result<_>>()?;
                    Some((id, types))
                }
                _ => None,
            };
            to_value(
                access()
                    .share_links(resource.as_ref().map(|(id, types)| (*id, types.as_slice())))
                    .await?,
            )?
        }
        "access.createShareLink" => {
            let options = CreateShareLinkOptions {
                name: args.str("name")?.to_owned(),
                resource_type: resource_type(args.opt_str("resourceType"))?,
                resource_id: args.string("resourceId")?,
                expires_at: args.i64("expiresAt")?,
                password: args.opt_string("password"),
            };
            to_value(
                access()
                    .create_share_link(&options, args.str("spaceSlug")?)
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
                resource_type: resource_type(args.opt_str("resourceType"))?,
                resource_id: args.string("resourceId")?,
                permission: args.string("permission")?,
                expires_at: args.opt_i64("expiresAt"),
            };
            to_value(access().create_token(&options).await?)?
        }
        "access.revokeToken" => to_value(access().revoke_token(args.str("tokenId")?).await?)?,
        "access.getToken" => {
            match access_tokens::get_access_token(space.store(), args.str("tokenId")?).await? {
                Some(token) => to_value(token)?,
                None => Value::Null,
            }
        }
        "access.grantTokenAccess" => to_value(
            access_tokens::grant_token_access(
                space.store(),
                args.str("tokenId")?,
                resource_type(args.opt_str("resourceType"))?,
                args.str("resourceId")?,
                args.str("permission")?,
            )
            .await?,
        )?,
        "access.listTokenResources" => to_value(
            access_tokens::list_token_resources(
                space.store(),
                args.str("tokenId")?,
                args.opt_str("resourceType")
                    .map(|value| resource_type(Some(value)))
                    .transpose()?,
            )
            .await?,
        )?,
        "access.validateToken" => {
            match access_tokens::lookup_access_token(space.store(), args.str("token")?).await? {
                Some(validated) => json!({
                    "token": acl_row_value(&validated.token)?,
                    "tokenId": validated.token_id,
                }),
                None => Value::Null,
            }
        }
        "access.touchToken" => {
            to_value(access_tokens::touch_access_token(space.store(), args.str("tokenId")?).await?)?
        }
        "access.hasCredentialGrant" => to_value(
            access_tokens::has_credential_grant(space.store(), args.str("principalId")?).await?,
        )?,
        "access.tokensCreatedBy" => to_value(
            access_tokens::list_access_tokens_created_by(space.store(), args.str("userId")?)
                .await?,
        )?,
        "access.deleteToken" => to_value(
            access_tokens::delete_access_token(space.store(), args.str("tokenId")?).await?,
        )?,
        "access.validateShareLink" => {
            match share_links::validate_share_link(space.store(), args.str("linkId")?).await? {
                Some(row) => acl_row_value(&row)?,
                None => Value::Null,
            }
        }
        "access.markShareLinkUsed" => {
            to_value(share_links::mark_share_link_used(space.store(), args.str("linkId")?).await?)?
        }
        "access.getShareLink" => {
            match share_links::get_share_link(space.store(), args.str("linkId")?).await? {
                Some(link) => to_value(link)?,
                None => Value::Null,
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
