use crate::db::SpaceStore;
use crate::space::preferences::{get_preference, set_preference};
use crate::Result;

const PROFILE_KEY: &str = "ai:user_profile";

pub(crate) async fn get_user_profile(s: &SpaceStore, user_id: &str) -> Result<Option<String>> {
    get_preference(s, PROFILE_KEY, Some(user_id)).await
}

pub(crate) async fn set_user_profile(s: &SpaceStore, user_id: &str, profile: &str) -> Result<()> {
    set_preference(s, PROFILE_KEY, Some(user_id), profile).await
}
