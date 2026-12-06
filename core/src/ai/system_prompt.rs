//! The instructions a space adds to every agent session's system prompt: port of
//! `server/src/db/space/aiSystemPrompt.ts`.

use crate::db::SpaceStore;
use crate::space::preferences::get_preference;
use crate::Result;

/// Core preference key `aiSystemPrompt`.
const AI_SYSTEM_PROMPT_KEY: &str = "aiSystemPrompt";

/// The trimmed space-wide prompt, or `None` when unset or blank.
pub async fn get_space_system_prompt(store: &SpaceStore) -> Result<Option<String>> {
    let value = get_preference(store, AI_SYSTEM_PROMPT_KEY, None).await?;
    Ok(value.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty()))
}
