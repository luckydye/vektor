//! Who a space's grants name. People live in the consumer's user directory, so
//! this stops at ids: the consumer expands `group_ids` into users (and resolves
//! names, emails and avatars) itself.

use std::collections::HashSet;

use super::permissions::ResourceType;
use super::store::list_permissions;
use crate::db::SpaceStore;
use crate::Result;

/// The principals a space's own grants name.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SpaceGrantees {
    /// Users with a direct grant on the space. Credentials (rows with a `kind`)
    /// hold a grant but are not members, so they are left out.
    pub user_ids: HashSet<String>,
    /// Groups with a grant on the space, in grant order, without duplicates.
    pub group_ids: Vec<String>,
}

/// Everyone the space grants access to directly, and every group it grants to.
/// Members are `user_ids` plus whoever the consumer finds in `group_ids`.
pub async fn space_grantees(s: &SpaceStore) -> Result<SpaceGrantees> {
    let mut grantees = SpaceGrantees::default();
    for entry in list_permissions(s, ResourceType::Space, &s.space_id).await? {
        if let (Some(user_id), None) = (&entry.user_id, &entry.kind) {
            grantees.user_ids.insert(user_id.clone());
        }
        if let Some(group_id) = entry.group_id {
            if !grantees.group_ids.contains(&group_id) {
                grantees.group_ids.push(group_id);
            }
        }
    }
    Ok(grantees)
}
