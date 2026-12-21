use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnBehalfOf {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attribution {
    pub app: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_behalf_of: Option<OnBehalfOf>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attribution_json_shape() {
        let a = Attribution {
            app: "agent".into(),
            on_behalf_of: Some(OnBehalfOf { user_id: None, name: "Ann".into() }),
        };
        assert_eq!(
            serde_json::to_string(&a).unwrap(),
            r#"{"app":"agent","onBehalfOf":{"name":"Ann"}}"#
        );
    }
}
