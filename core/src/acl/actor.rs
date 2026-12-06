use serde::{Deserialize, Serialize};

use super::apps::Attribution;
use crate::{Error, Result};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Actor {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attribution: Option<Attribution>,
}

impl Actor {
    pub fn system() -> Self {
        Self::default()
    }

    pub fn user(user_id: impl Into<String>) -> Self {
        Self { user_id: Some(user_id.into()), attribution: None }
    }

    pub fn app(attribution: Attribution) -> Self {
        Self { user_id: None, attribution: Some(attribution) }
    }

    pub fn attributed(mut self, attribution: Attribution) -> Self {
        self.attribution = Some(attribution);
        self
    }

    pub fn user_id(&self) -> Option<&str> {
        self.user_id.as_deref().filter(|id| !id.is_empty())
    }

    pub fn creator(&self) -> Result<&str> {
        self.user_id().ok_or_else(|| Error::invalid("This write needs a user as its actor"))
    }

    pub fn attribution_json(&self) -> Result<Option<String>> {
        match &self.attribution {
            Some(attribution) => Ok(Some(serde_json::to_string(attribution)?)),
            None => Ok(None),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_has_no_creator() {
        assert!(Actor::system().creator().is_err());
        assert!(Actor::user("").creator().is_err());
        assert_eq!(Actor::user("u1").creator().unwrap(), "u1");
    }

    #[test]
    fn json_shape() {
        let actor = Actor::user("u1").attributed(Attribution { app: "mcp".into(), on_behalf_of: None });
        assert_eq!(serde_json::to_string(&actor).unwrap(), r#"{"userId":"u1","attribution":{"app":"mcp"}}"#);
        assert_eq!(serde_json::to_string(&Actor::system()).unwrap(), "{}");
    }
}
