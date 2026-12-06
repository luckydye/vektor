//! What the agent has worked out about a member: port of
//! `server/src/db/space/userProfiles.ts`.
//!
//! Stored in the `ai:user_profile` preference of the row carrying the member's `user_id`.

use crate::db::SpaceStore;
use crate::space::preferences::{get_preference, set_preference};
use crate::time;
use crate::Result;

const PROFILE_KEY: &str = "ai:user_profile";

pub async fn get_user_profile(s: &SpaceStore, user_id: &str) -> Result<Option<String>> {
    get_preference(s, PROFILE_KEY, Some(user_id)).await
}

pub async fn set_user_profile(s: &SpaceStore, user_id: &str, profile: &str) -> Result<()> {
    set_preference(s, PROFILE_KEY, Some(user_id), profile, time::now_secs()).await
}
