use serde_json::{json, Value};

use vektor_core::acl::directory;
use vektor_core::acl::permissions::{Feature, ResourceType};
use vektor_core::acl::store::{self, AclGrantee};
use vektor_core::space::SpaceHandle;
use vektor_core::{Error, Result};

use super::{to_value, Args};

fn resource_type(value: Option<&str>) -> Result<ResourceType> {
    value
        .and_then(ResourceType::parse)
        .ok_or_else(|| Error::invalid("unknown resource type"))
}

fn feature(value: Option<&str>) -> Result<Feature> {
    value
        .and_then(Feature::parse)
        .ok_or_else(|| Error::invalid("unknown feature"))
}

fn grantee(args: &Args) -> Result<AclGrantee> {
    Ok(AclGrantee {
        user_id: args.opt_string("userId"),
        group_id: args.opt_string("groupId"),
        target_name: args.opt_string("targetName"),
    })
}

pub async fn dispatch(space: &SpaceHandle, method: &str, args: &Args) -> Result<Option<Value>> {
    let groups = || args.opt_strings("groups").unwrap_or_default();
    let sorted = |values: Vec<String>| {
        let mut values = values;
        values.sort();
        values
    };
    let value = match method {
        "acl.grant" => to_value(
            store::grant_permission(
                space.store(),
                resource_type(args.opt_str("resourceType"))?,
                args.str("resourceId")?,
                &grantee(args)?,
                args.str("permission")?,
            )
            .await?,
        )?,
        "acl.revoke" => to_value(
            store::revoke_permission(
                space.store(),
                resource_type(args.opt_str("resourceType"))?,
                args.str("resourceId")?,
                &grantee(args)?,
            )
            .await?,
        )?,
        "acl.revokeAllUserGrants" => to_value(
            store::revoke_all_user_grants(
                space.store(),
                args.str("userId")?,
                args.opt_str("targetName"),
            )
            .await?,
        )?,
        "acl.listLiveGrantsOn" => to_value(
            store::list_live_grants_on(
                space.store(),
                resource_type(args.opt_str("resourceType"))?,
                args.str("resourceId")?,
                args.str("userId")?,
                &groups(),
            )
            .await?,
        )?,
        "acl.listLiveGrants" => {
            let resource_ids = args.strings("resourceIds")?;
            to_value(
                store::list_live_grants(
                    space.store(),
                    resource_type(args.opt_str("resourceType"))?,
                    &resource_ids,
                    args.str("userId")?,
                    &groups(),
                )
                .await?,
            )?
        }
        "acl.listAllRolePermissions" => {
            to_value(store::list_all_role_permissions(space.store()).await?)?
        }
        "acl.listFeaturePermissions" => {
            to_value(store::list_feature_permissions(space.store()).await?)?
        }
        "acl.listUserPermissions" => to_value(
            store::list_user_permissions(
                space.store(),
                args.str("userId")?,
                &groups(),
                args.opt_str("resourceType")
                    .map(|value| resource_type(Some(value)))
                    .transpose()?,
            )
            .await?,
        )?,
        "acl.listGrantLevels" => {
            let levels = store::list_grant_levels(
                space.store(),
                resource_type(args.opt_str("resourceType"))?,
                args.str("userId")?,
                &groups(),
            )
            .await?;
            Value::Array(
                levels
                    .into_iter()
                    .map(|(resource_id, permission)| {
                        json!({ "resourceId": resource_id, "permission": permission })
                    })
                    .collect(),
            )
        }
        "acl.findResourceScopedGrant" => {
            match store::find_resource_scoped_grant(space.store(), args.str("userId")?, &groups())
                .await?
            {
                Some((resource_type, resource_id)) => {
                    json!({ "resourceType": resource_type, "resourceId": resource_id })
                }
                None => Value::Null,
            }
        }
        "acl.documentAncestorIds" => to_value(
            store::get_document_ancestor_ids(space.store(), args.str("documentId")?).await?,
        )?,
        "acl.documentDescendantIds" => {
            let ids = store::get_document_descendant_ids(
                space.store(),
                &args.strings("rootIds")?,
            )
            .await?;
            to_value(sorted(ids.into_iter().collect()))?
        }
        "acl.categoryIdsForDocumentIds" => to_value(
            store::get_category_ids_for_document_ids(
                space.store(),
                &args.strings("documentIds")?,
            )
            .await?,
        )?,
        "acl.documentIdsForCategoryRoots" => {
            let ids = store::get_document_ids_for_category_roots(
                space.store(),
                &args.strings("categoryIds")?,
            )
            .await?;
            to_value(sorted(ids.into_iter().collect()))?
        }
        "acl.documentParentMap" => to_value(store::document_parent_map(space.store()).await?)?,
        "acl.tokenIssuerId" => to_value(
            store::token_issuer_id(space.store(), args.str("principalId")?).await?,
        )?,
        "acl.listLiveFeatureGrants" => {
            let grants = store::list_live_feature_grants(
                space.store(),
                feature(args.opt_str("feature"))?,
                args.str("userId")?,
                &groups(),
            )
            .await?;
            json!({
                "user": to_value(grants.user)?,
                "group": to_value(grants.group)?,
            })
        }
        "acl.getResourceScopedGrantees" => {
            let (user_ids, group_ids) =
                store::get_resource_scoped_grantees(space.store()).await?;
            json!({
                "userIds": sorted(user_ids.into_iter().collect()),
                "groupIds": sorted(group_ids.into_iter().collect()),
            })
        }
        "acl.grantFeature" => to_value(
            store::grant_feature(
                space.store(),
                feature(args.opt_str("feature"))?,
                &grantee(args)?,
            )
            .await?,
        )?,
        "acl.denyFeature" => to_value(
            store::deny_feature(
                space.store(),
                feature(args.opt_str("feature"))?,
                &grantee(args)?,
            )
            .await?,
        )?,
        "acl.revokeFeature" => to_value(
            store::revoke_feature(
                space.store(),
                feature(args.opt_str("feature"))?,
                &grantee(args)?,
            )
            .await?,
        )?,
        "acl.spaceGrantees" => {
            let grantees = directory::space_grantees(space.store()).await?;
            json!({
                "userIds": sorted(grantees.user_ids.into_iter().collect()),
                "groupIds": sorted(grantees.group_ids),
            })
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
