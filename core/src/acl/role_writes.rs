//! Writing a role grant as one transactional operation. Port of
//! `server/src/acl/roleWrites.ts`.
//!
//! # Data vs decision
//!
//! The TS decides inside the transaction whether the *actor* may hand out the
//! role (`needs-owner`). This crate never checks a principal, so that decision is
//! split in two:
//!
//! * [`required_role_for_role_write`] is the rule as a query: given the grantee,
//!   the role to leave behind and the current state of the resource, which role
//!   must the actor hold? (`requiredRoleForRoleWrite`.) It compares nothing.
//! * [`write_role_permission`] reads that required role inside the transaction
//!   and hands it to a `gate` closure supplied by the consumer. The closure sees
//!   the displaced state the write sees (so a check cannot go stale between read
//!   and write); if it returns `false` nothing is written and
//!   [`RoleWriteResult::GateRefused`] comes back. Pass `|_| true` for no gate.
//!
//! "A space must keep an owner" is a data invariant, not a claim about who is
//! asking, so [`RoleWriteResult::LastOwner`] stays in the writer.
//!
//! [`leave_space`] keeps its business outcomes (owner / group member / not a
//! member) because they describe grant state; `groups` and `target_name` are
//! resolved by the caller (`acl::user_groups`, `acl::directory`).

use super::permissions::{
    highest_permission, meets_permission_level, permission_level, Permission, ResourceType,
    PUBLIC_GROUP,
};
use super::store::{
    grant_permission, list_permissions, list_user_permissions, revoke_all_user_grants,
    revoke_permission, AclEntry, AclGrantee,
};
use crate::db::SpaceStore;
use crate::Result;

/// Who a role is being written for: exactly one of the two.
#[derive(Debug, Clone, Default)]
pub struct RoleGrantee {
    pub user_id: Option<String>,
    pub group_id: Option<String>,
}

/// What [`write_role_permission`] is asked to do. `actor_user_id` is audit data.
#[derive(Debug, Clone)]
pub struct RoleWrite {
    pub resource_type: ResourceType,
    pub resource_id: String,
    pub grantee: RoleGrantee,
    /// The role to leave behind, or `None` to revoke.
    pub role: Option<Permission>,
    pub actor_user_id: String,
    /// Display name of the grantee for the audit trail (`resolveGranteeName`),
    /// resolved by the caller ahead of the transaction.
    pub target_name: Option<String>,
}

/// The outcome of a role write.
#[derive(Debug, Clone)]
pub enum RoleWriteResult {
    Granted(AclEntry),
    Revoked,
    /// The consumer's gate said no for the role this write required. Nothing was written.
    GateRefused { required: Permission },
    /// The write would leave the space without an owner. Nothing was written.
    LastOwner,
}

// Space scope is absent on purpose: who the space admits is space-wide
// configuration, next to renaming and deletion, so it stays owner-only.
const EDITOR_DELEGABLE_SCOPES: [ResourceType; 3] =
    [ResourceType::Document, ResourceType::DocumentTree, ResourceType::Category];

const EDITOR_WITHDRAWABLE_SCOPES: [ResourceType; 2] =
    [ResourceType::Document, ResourceType::DocumentTree];

/// The role the grantee holds directly on the resource, if any.
pub async fn current_role_on_resource(
    s: &SpaceStore,
    resource_type: ResourceType,
    resource_id: &str,
    grantee: &RoleGrantee,
) -> Result<Option<Permission>> {
    let entries = list_permissions(s, resource_type, resource_id).await?;
    let user = grantee.user_id.as_deref().filter(|u| !u.is_empty());
    let group = grantee.group_id.as_deref().filter(|g| !g.is_empty());
    Ok(highest_permission(
        entries
            .iter()
            .filter(|entry| {
                (user.is_some() && entry.user_id.as_deref() == user && entry.group_id.is_none())
                    || (group.is_some()
                        && entry.group_id.as_deref() == group
                        && entry.user_id.is_none())
            })
            .map(|entry| entry.permission.as_str()),
    ))
}

/// The pure part of `requiredRoleForRoleWrite`, given the role the grantee
/// currently holds on the resource (`displaced`).
pub fn required_role_given_displaced(
    resource_type: ResourceType,
    grantee: &RoleGrantee,
    role: Option<Permission>,
    displaced: Option<Permission>,
) -> Permission {
    if meets_permission_level(role.map(Permission::as_str), Permission::Owner) {
        return Permission::Owner;
    }
    if !EDITOR_DELEGABLE_SCOPES.contains(&resource_type) {
        return Permission::Owner;
    }
    // A group is a class of people the space admits, not a per-resource share,
    // the synthetic `public` group most of all. Owners decide who is in reach.
    if grantee.group_id.as_deref().map(|g| !g.is_empty()).unwrap_or(false) {
        return Permission::Owner;
    }
    if meets_permission_level(displaced.map(Permission::as_str), Permission::Owner) {
        return Permission::Owner;
    }
    let withdraws = match (role, displaced) {
        (None, _) => true,
        (Some(r), Some(d)) => permission_level(r.as_str()) < permission_level(d.as_str()),
        (Some(_), None) => false,
    };
    if withdraws && !EDITOR_WITHDRAWABLE_SCOPES.contains(&resource_type) {
        return Permission::Owner;
    }
    Permission::Editor
}

/// Which role the actor must hold to write `role` for `grantee` on a resource
/// (`requiredRoleForRoleWrite`). Reads the current grants; decides nothing.
pub async fn required_role_for_role_write(
    s: &SpaceStore,
    resource_type: ResourceType,
    resource_id: &str,
    grantee: &RoleGrantee,
    role: Option<Permission>,
) -> Result<Permission> {
    // The displaced grant is only read when the answer can depend on it.
    let needs_displaced = !meets_permission_level(role.map(Permission::as_str), Permission::Owner)
        && EDITOR_DELEGABLE_SCOPES.contains(&resource_type)
        && !grantee.group_id.as_deref().map(|g| !g.is_empty()).unwrap_or(false);
    let displaced = if needs_displaced {
        current_role_on_resource(s, resource_type, resource_id, grantee).await?
    } else {
        None
    };
    Ok(required_role_given_displaced(resource_type, grantee, role, displaced))
}

/// Whether this write would leave the space without an owner.
pub async fn removes_last_owner(
    s: &SpaceStore,
    resource_type: ResourceType,
    resource_id: &str,
    grantee: &RoleGrantee,
    resulting_role: Option<Permission>,
) -> Result<bool> {
    if resource_type != ResourceType::Space
        || resource_id != s.space_id
        || resulting_role == Some(Permission::Owner)
    {
        return Ok(false);
    }

    let owner_entries: Vec<AclEntry> = list_permissions(s, ResourceType::Space, &s.space_id)
        .await?
        .into_iter()
        .filter(|entry| entry.permission == Permission::Owner.as_str() && entry.kind.is_none())
        .collect();

    let targets_owner = |entry: &AclEntry| -> bool {
        if resulting_role.is_none() {
            return (grantee.user_id.is_none() || entry.user_id == grantee.user_id)
                && (grantee.group_id.is_none() || entry.group_id == grantee.group_id);
        }
        if grantee.user_id.is_some() {
            return entry.user_id == grantee.user_id && entry.group_id.is_none();
        }
        entry.group_id == grantee.group_id && entry.user_id.is_none()
    };

    Ok(owner_entries.iter().any(|e| targets_owner(e)) && owner_entries.iter().all(|e| targets_owner(e)))
}

/// Grant or revoke a role in one transaction: compute the required role, offer
/// it to `gate`, refuse a write that would remove the last owner, then write.
/// A refusal returns before any write.
pub async fn write_role_permission<G>(
    s: &SpaceStore,
    write: RoleWrite,
    gate: G,
) -> Result<RoleWriteResult>
where
    G: FnOnce(Permission) -> bool,
{
    s.tx(|tx| async move {
        let required = required_role_for_role_write(
            &tx,
            write.resource_type,
            &write.resource_id,
            &write.grantee,
            write.role,
        )
        .await?;
        if !gate(required) {
            return Ok(RoleWriteResult::GateRefused { required });
        }

        if removes_last_owner(&tx, write.resource_type, &write.resource_id, &write.grantee, write.role)
            .await?
        {
            return Ok(RoleWriteResult::LastOwner);
        }

        let grantee = AclGrantee {
            user_id: write.grantee.user_id.clone(),
            group_id: write.grantee.group_id.clone(),
            target_name: write.target_name.clone(),
        };

        if let Some(role) = write.role {
            let entry = grant_permission(
                &tx,
                write.resource_type,
                &write.resource_id,
                &grantee,
                role.as_str(),
                Some(write.actor_user_id.as_str()),
            )
            .await?;
            return Ok(RoleWriteResult::Granted(entry));
        }

        revoke_permission(
            &tx,
            write.resource_type,
            &write.resource_id,
            &grantee,
            Some(write.actor_user_id.as_str()),
        )
        .await?;
        Ok(RoleWriteResult::Revoked)
    })
    .await
}

/// What [`leave_space`] did, and why it did nothing when it did not.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeaveSpaceResult {
    Left,
    Owner,
    GroupMember,
    NotAMember,
}

/// Take `user_id` out of a space by revoking every grant that names them. A
/// group's grant is not theirs to leave, and ownership is not shed this way: an
/// owner transfers the space or deletes it. `groups` is the user's resolved
/// group set and `target_name` their display name, both from the caller.
pub async fn leave_space(
    s: &SpaceStore,
    user_id: &str,
    groups: &[String],
    target_name: Option<&str>,
) -> Result<LeaveSpaceResult> {
    let grants: Vec<AclEntry> = list_user_permissions(s, user_id, groups, None)
        .await?
        .into_iter()
        .filter(|entry| entry.resource_type != ResourceType::Feature.as_str())
        .collect();

    let space_role = highest_permission(
        grants
            .iter()
            .filter(|entry| {
                entry.resource_type == ResourceType::Space.as_str()
                    && entry.resource_id == s.space_id
            })
            .map(|entry| entry.permission.as_str()),
    );
    if space_role == Some(Permission::Owner) {
        return Ok(LeaveSpaceResult::Owner);
    }

    // The synthetic public group is every caller, not a membership: it neither
    // makes leaving impossible nor keeps the space in their list.
    if grants
        .iter()
        .any(|entry| entry.group_id.as_deref().map(|g| g != PUBLIC_GROUP).unwrap_or(false))
    {
        return Ok(LeaveSpaceResult::GroupMember);
    }

    if !grants
        .iter()
        .any(|entry| entry.user_id.as_deref() == Some(user_id) && entry.kind.is_none())
    {
        return Ok(LeaveSpaceResult::NotAMember);
    }

    s.tx(|tx| async move {
        revoke_all_user_grants(&tx, user_id, Some(user_id), target_name).await?;
        Ok(())
    })
    .await?;
    Ok(LeaveSpaceResult::Left)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(id: &str) -> RoleGrantee {
        RoleGrantee { user_id: Some(id.into()), group_id: None }
    }

    #[test]
    fn owner_role_or_space_scope_needs_owner() {
        let g = user("u");
        assert_eq!(
            required_role_given_displaced(ResourceType::Document, &g, Some(Permission::Owner), None),
            Permission::Owner
        );
        assert_eq!(
            required_role_given_displaced(ResourceType::Space, &g, Some(Permission::Viewer), None),
            Permission::Owner
        );
        assert_eq!(
            required_role_given_displaced(ResourceType::Extension, &g, Some(Permission::Viewer), None),
            Permission::Owner
        );
    }

    #[test]
    fn groups_need_owner() {
        let g = RoleGrantee { user_id: None, group_id: Some("public".into()) };
        assert_eq!(
            required_role_given_displaced(ResourceType::Document, &g, Some(Permission::Viewer), None),
            Permission::Owner
        );
    }

    #[test]
    fn editor_may_reshare_but_not_displace_owner() {
        let g = user("u");
        assert_eq!(
            required_role_given_displaced(ResourceType::Document, &g, Some(Permission::Editor), None),
            Permission::Editor
        );
        assert_eq!(
            required_role_given_displaced(
                ResourceType::Document,
                &g,
                Some(Permission::Viewer),
                Some(Permission::Owner)
            ),
            Permission::Owner
        );
    }

    #[test]
    fn withdrawing_from_a_category_needs_owner() {
        let g = user("u");
        assert_eq!(
            required_role_given_displaced(ResourceType::Category, &g, None, Some(Permission::Viewer)),
            Permission::Owner
        );
        assert_eq!(
            required_role_given_displaced(ResourceType::DocumentTree, &g, None, Some(Permission::Viewer)),
            Permission::Editor
        );
        // Downgrading counts as withdrawing.
        assert_eq!(
            required_role_given_displaced(
                ResourceType::Category,
                &g,
                Some(Permission::Viewer),
                Some(Permission::Editor)
            ),
            Permission::Owner
        );
    }
}
