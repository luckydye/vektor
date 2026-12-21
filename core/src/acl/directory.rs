use std::collections::HashSet;

use super::permissions::resource_type;
use super::store::list_permissions;
use crate::db::SpaceStore;
use crate::Result;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct SpaceGrantees {
    pub user_ids: HashSet<String>,
    pub group_ids: Vec<String>,
}

pub(crate) async fn space_grantees(s: &SpaceStore) -> Result<SpaceGrantees> {
    let mut grantees = SpaceGrantees::default();
    for entry in list_permissions(s, resource_type::SPACE, &s.space_id).await? {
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
