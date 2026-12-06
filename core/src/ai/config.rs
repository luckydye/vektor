//! Instance-level AI configuration: port of `server/src/db/space/aiConfig.ts`.
//!
//! Provider credentials are supplied once by the instance operator through the
//! `VEKTOR_AI_*` environment variables.

use serde::Serialize;

use crate::{Error, Result};

/// The configured provider (`InstanceAIProvider`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "provider", rename_all = "kebab-case")]
pub enum InstanceAiProvider {
    #[serde(rename_all = "camelCase")]
    Ollama { model: String, base_url: String },
    #[serde(rename_all = "camelCase")]
    Anthropic { model: String, api_key: String },
    #[serde(rename_all = "camelCase")]
    Openai { model: String, api_key: String },
    #[serde(rename_all = "camelCase")]
    Openrouter { model: String, api_key: String },
    #[serde(rename = "opencode-zen", rename_all = "camelCase")]
    OpencodeZen { model: String, api_key: String },
    #[serde(rename = "opencode-go", rename_all = "camelCase")]
    OpencodeGo { model: String, api_key: String },
}

fn env_trimmed(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_owned())
}

/// Resolve the provider from the given lookup (the process environment in [`get_ai_provider`]).
pub fn ai_provider_from(lookup: impl Fn(&str) -> Option<String>) -> Result<InstanceAiProvider> {
    let get = |name: &str| lookup(name).map(|v| v.trim().to_owned());
    let provider = get("VEKTOR_AI_PROVIDER").filter(|v| !v.is_empty());
    let model = get("VEKTOR_AI_MODEL").filter(|v| !v.is_empty());
    let (provider, model) = match (provider, model) {
        (Some(p), Some(m)) => (p, m),
        _ => return Err(Error::invalid("AI provider is not configured for this instance.")),
    };

    if provider == "ollama" {
        let base_url = get("VEKTOR_AI_BASE_URL")
            .map(|u| u.trim_end_matches('/').to_owned())
            .filter(|u| !u.is_empty())
            .ok_or_else(|| Error::invalid("VEKTOR_AI_BASE_URL is required for Ollama."))?;
        return Ok(InstanceAiProvider::Ollama { model, base_url });
    }

    let key_provider = matches!(
        provider.as_str(),
        "anthropic" | "openai" | "openrouter" | "opencode-zen" | "opencode-go"
    );
    if !key_provider {
        return Err(Error::invalid(format!("Unknown VEKTOR_AI_PROVIDER: {provider}")));
    }
    let api_key = get("VEKTOR_AI_API_KEY")
        .filter(|k| !k.is_empty())
        .ok_or_else(|| Error::invalid("VEKTOR_AI_API_KEY is required for this AI provider."))?;
    Ok(match provider.as_str() {
        "anthropic" => InstanceAiProvider::Anthropic { model, api_key },
        "openai" => InstanceAiProvider::Openai { model, api_key },
        "openrouter" => InstanceAiProvider::Openrouter { model, api_key },
        "opencode-zen" => InstanceAiProvider::OpencodeZen { model, api_key },
        _ => InstanceAiProvider::OpencodeGo { model, api_key },
    })
}

/// Provider credentials are supplied once by the instance operator.
pub fn get_ai_provider() -> Result<InstanceAiProvider> {
    ai_provider_from(|name| env_trimmed(name))
}

/// A missing cap means unlimited (`None`): estimated tokens per space per week.
pub fn max_weekly_ai_tokens_from(raw: Option<&str>) -> Result<Option<i64>> {
    let raw = match raw {
        None => return Ok(None),
        Some("") => return Ok(None),
        Some(r) => r,
    };
    crate::wire::parse_positive_safe_integer(raw)
        .map(Some)
        .ok_or_else(|| Error::invalid("VEKTOR_AI_WEEKLY_MAX_TOKENS must be a positive integer."))
}

pub fn max_weekly_ai_tokens() -> Result<Option<i64>> {
    let raw = std::env::var("VEKTOR_AI_WEEKLY_MAX_TOKENS").ok();
    max_weekly_ai_tokens_from(raw.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weekly_cap() {
        assert_eq!(max_weekly_ai_tokens_from(None).unwrap(), None);
        assert_eq!(max_weekly_ai_tokens_from(Some("")).unwrap(), None);
        assert_eq!(max_weekly_ai_tokens_from(Some("1000")).unwrap(), Some(1000));
        assert!(max_weekly_ai_tokens_from(Some("0")).is_err());
        assert!(max_weekly_ai_tokens_from(Some("1.5")).is_err());
        assert!(max_weekly_ai_tokens_from(Some("abc")).is_err());
    }

    #[test]
    fn provider() {
        let env = |name: &str| match name {
            "VEKTOR_AI_PROVIDER" => Some("ollama".to_owned()),
            "VEKTOR_AI_MODEL" => Some("m".to_owned()),
            "VEKTOR_AI_BASE_URL" => Some("http://h:1//".to_owned()),
            _ => None,
        };
        assert_eq!(
            ai_provider_from(env).unwrap(),
            InstanceAiProvider::Ollama { model: "m".into(), base_url: "http://h:1".into() }
        );
        assert!(ai_provider_from(|_| None).is_err());
    }
}
