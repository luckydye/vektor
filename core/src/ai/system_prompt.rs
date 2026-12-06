use crate::db::SpaceStore;
use crate::space::preferences::get_preference;
use crate::Result;

const AI_SYSTEM_PROMPT_KEY: &str = "aiSystemPrompt";

pub async fn get_space_system_prompt(store: &SpaceStore) -> Result<Option<String>> {
    let value = get_preference(store, AI_SYSTEM_PROMPT_KEY, None).await?;
    Ok(value.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty()))
}
