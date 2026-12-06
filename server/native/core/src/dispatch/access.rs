use serde_json::Value;

use vektor_core::acl::access_tokens::CreateAccessTokenOptions;
use vektor_core::acl::permissions::ResourceType;
use vektor_core::acl::share_links::CreateShareLinkOptions;
use vektor_core::acl::store::AclGrantee;
use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

use super::{to_value, Args};

fn resource_type(value: Option<&str>) -> Result<ResourceType> {
    value
        .and_then(ResourceType::parse)
        .ok_or_else(|| Error::invalid("unknown resource type"))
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
        _ => return Ok(None),
    };
    Ok(Some(value))
}
