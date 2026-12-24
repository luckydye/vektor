use serde_json::{json, Value};

use vektor_core::acl::store::AclGrantee;
use vektor_core::space::SpaceHandle;
use vektor_core::Result;

use super::{to_value, Args};

fn grantee(args: &Args) -> AclGrantee {
    AclGrantee {
        user_id: args.opt_string("userId"),
        group_id: args.opt_string("groupId"),
        target_name: args.opt_string("targetName"),
    }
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
            space.access().grant(args.str("resourceType")?,
                args.str("resourceId")?,
                &grantee(args),
                args.str("permission")?,
            )
            .await?,
        )?,
        "acl.revoke" => to_value(
            space.access().revoke(args.str("resourceType")?,
                args.str("resourceId")?,
                &grantee(args),
            )
            .await?,
        )?,
        "acl.revokeAllUserGrants" => to_value(
            space.access().revoke_all_from_user(args.str("userId")?,
                args.opt_str("targetName"),
            )
            .await?,
        )?,
        "acl.listLiveGrantsOn" => to_value(
            space.access().live_grants_on(args.str("resourceType")?,
                args.str("resourceId")?,
                args.str("userId")?,
                &groups(),
            )
            .await?,
        )?,
        "acl.listLiveGrants" => {
            let resource_ids = args.strings("resourceIds")?;
            to_value(
                space.access().live_grants(args.str("resourceType")?,
                    &resource_ids,
                    args.str("userId")?,
                    &groups(),
                )
                .await?,
            )?
        }
        "acl.listAllRolePermissions" => {
            to_value(space.access().all().await?)?
        }
        "acl.listFeaturePermissions" => {
            to_value(space.access().features().await?)?
        }
        "acl.listUserPermissions" => to_value(
            space.access().of_user(args.str("userId")?,
                &groups(),
                args.opt_str("resourceType"),
            )
            .await?,
        )?,
        "acl.listGrantLevels" => {
            let levels = space.access().levels(args.str("resourceType")?,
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
            match space.access().resource_scoped_grant(args.str("userId")?, &groups())
                .await?
            {
                Some((resource_type, resource_id)) => {
                    json!({ "resourceType": resource_type, "resourceId": resource_id })
                }
                None => Value::Null,
            }
        }
        "acl.documentAncestorIds" => to_value(
            space.documents().ancestor_ids(args.str("documentId")?).await?,
        )?,
        "acl.documentDescendantIds" => {
            let ids = space.documents().descendant_ids(&args.strings("rootIds")?,
            )
            .await?;
            to_value(sorted(ids.into_iter().collect()))?
        }
        "acl.categoryIdsForDocumentIds" => to_value(
            space.categories().ids_for_documents(&args.strings("documentIds")?,
            )
            .await?,
        )?,
        "acl.documentIdsForCategoryRoots" => {
            let ids = space.categories().document_ids(&args.strings("categoryIds")?,
            )
            .await?;
            to_value(sorted(ids.into_iter().collect()))?
        }
        "acl.documentParentMap" => to_value(space.documents().parents().await?)?,
        "acl.tokenIssuerId" => to_value(
            space.access().token_issuer(args.str("principalId")?).await?,
        )?,
        "acl.listLiveFeatureGrants" => {
            let grants = space.access().feature_grants(args.str("feature")?,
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
                space.access().resource_scoped_grantees().await?;
            json!({
                "userIds": sorted(user_ids.into_iter().collect()),
                "groupIds": sorted(group_ids.into_iter().collect()),
            })
        }
        "acl.logSpaceRole" => {
            space
                .access()
                .log_space_role(
                    &grantee(args),
                    args.opt_str("permission"),
                    args.opt_str("previousPermission"),
                )
                .await?;
            Value::Null
        }
        "acl.dropSpaceRoles" => {
            space.access().drop_space_roles().await?;
            Value::Null
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}
