
use crate::{Error, Result};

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
}
