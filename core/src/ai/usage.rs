//! Weekly AI token accounting: port of `server/src/db/space/aiUsage.ts`.
//!
//! Estimated tokens are charged to the space per UTC week (Monday to Monday).
//! Token estimates are `ceil(JSON length / 4)`, counting UTF-16 code units like
//! JS `String.length`.

use serde::Serialize;
use serde_json::{json, Value};

use crate::ai::config::max_weekly_ai_tokens;
use crate::db::SpaceStore;
use crate::{params, Error, Result};
use crate::wire;
use crate::time;

const LIMIT_KEY: &str = "aiWeeklyTokenLimit";
const IMAGE_TOKENS: i64 = 1024;
const RESERVE_HEADROOM: i64 = 4096;

fn ceil_div4(n: i64) -> i64 {
    (n + 3) / 4
}

/// `Math.ceil(JSON.stringify(value ?? "").length / 4)`.
pub fn estimate_tokens(value: &Value) -> i64 {
    let text = match value {
        Value::Null => "\"\"".to_owned(),
        other => wire::stringify(other),
    };
    ceil_div4(wire::utf16_len(&text) as i64)
}

/// OpenAI-shaped proxy requests can carry image data URLs inside nested content.
pub fn estimate_proxy_input(body: &Value) -> i64 {
    let json = match body {
        Value::Null => "{}".to_owned(),
        other => wire::stringify(other),
    };
    let re = crate::static_regex!(r"data:image/(?:jpeg|png|gif|webp);base64,[A-Za-z0-9+/=]+");
    let images = re.find_iter(&json).count() as i64;
    let without = re.replace_all(&json, "[image]");
    ceil_div4(wire::utf16_len(&without) as i64) + images * IMAGE_TOKENS
}

/// Avoid charging base64 image bytes as though they were prompt text.
/// `messages` are `ChatMessage` JSON objects; their `images` arrays are counted, not serialized.
pub fn estimate_model_input(messages: &[Value], tools: &[Value]) -> i64 {
    let mut image_count: i64 = 0;
    let without_images: Vec<Value> = messages
        .iter()
        .map(|message| {
            let mut message = message.clone();
            if let Value::Object(map) = &mut message {
                if let Some(Value::Array(images)) = map.get("images") {
                    image_count += images.len() as i64;
                }
                map.remove("images");
            }
            message
        })
        .collect();
    estimate_tokens(&json!({ "messages": without_images, "tools": tools })) + image_count * IMAGE_TOKENS
}

/// The Monday (UTC) of the week containing `now_secs`, as `YYYY-MM-DD`.
pub fn week_start(now_secs: i64) -> String {
    let days = now_secs.div_euclid(86_400);
    // 1970-01-01 was a Thursday; `dow` is JS `getUTCDay` (0 = Sunday).
    let dow = (days + 4).rem_euclid(7);
    let monday = days - (dow + 6) % 7;
    let (y, m, d) = time::civil_from_days(monday);
    format!("{y:04}-{m:02}-{d:02}")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUsage {
    pub week_start: String,
    pub used: i64,
    pub limit: Option<i64>,
    pub max_limit: Option<i64>,
}

pub(crate) async fn get_ai_usage(store: &SpaceStore) -> Result<AiUsage> {
    let max_limit = max_weekly_ai_tokens()?;
    let configured = crate::space::preferences::get_preference(store, LIMIT_KEY, None)
        .await?
        .and_then(|v| wire::parse_positive_safe_integer(&v));
    let limit = match configured {
        Some(c) => Some(match max_limit {
            None => c,
            Some(m) => c.min(m),
        }),
        None => max_limit,
    };
    let week = week_start(store.now_secs());
    let used = store
        .db
        .query_opt(
            "SELECT tokens FROM ai_weekly_usage WHERE week_start = ? LIMIT 1",
            params![week.clone()],
            |r| r.i64(0),
        )
        .await?
        .unwrap_or(0);
    Ok(AiUsage { week_start: week, used, limit, max_limit })
}

/// Store the space's weekly token budget (`setAIWeeklyTokenLimit`). The caller
/// checks it against [`max_weekly_ai_tokens`].
pub(crate) async fn set_ai_weekly_token_limit(store: &SpaceStore, limit: i64) -> Result<()> {
    let value = limit.to_string();
    store
        .tx(move |tx| async move {
            crate::space::preferences::set_preference(&tx, LIMIT_KEY, None, &value)
                .await
        })
        .await
}

/// `AIWeeklyLimitError`. [`reserve_ai_tokens`] reports it as `Error::Conflict(message)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiWeeklyLimitError {
    pub limit: i64,
    pub used: i64,
}

fn group_thousands(n: i64) -> String {
    let digits = n.abs().to_string();
    let mut out = String::new();
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    if n < 0 {
        format!("-{out}")
    } else {
        out
    }
}

impl std::fmt::Display for AiWeeklyLimitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Weekly AI token limit reached ({} / {} estimated tokens).",
            group_thousands(self.used),
            group_thousands(self.limit)
        )
    }
}

impl std::error::Error for AiWeeklyLimitError {}

/// Tokens charged up front; [`AiTokenReservation::settle`] corrects them to the actual count.
#[derive(Debug)]
pub struct AiTokenReservation {
    week: String,
    amount: i64,
    settled: bool,
}

impl AiTokenReservation {
    /// Replace the reservation with `actual_tokens` (the reserved amount when `None`).
    /// Only the first call has an effect.
    pub async fn settle(&mut self, store: &SpaceStore, actual_tokens: Option<i64>) -> Result<()> {
        if self.settled {
            return Ok(());
        }
        self.settled = true;
        let actual = actual_tokens.unwrap_or(self.amount);
        let difference = actual.max(0) - self.amount;
        if difference != 0 {
            store
                .db
                .execute(
                    "UPDATE ai_weekly_usage SET tokens = MAX(0, tokens + ?) WHERE week_start = ?",
                    params![difference, self.week.clone()],
                )
                .await?;
        }
        Ok(())
    }
}

/// Reserve `input_tokens` plus output headroom. Fails with `Error::Conflict`
/// (an [`AiWeeklyLimitError`] message) when the weekly limit would be exceeded.
pub(crate) async fn reserve_ai_tokens(store: &SpaceStore, input_tokens: i64) -> Result<AiTokenReservation> {
    let input = input_tokens.max(1);
    let (week, amount) = store
        .tx(move |tx| async move {
            let usage = get_ai_usage(&tx).await?;
            let amount = match usage.limit {
                None => input + RESERVE_HEADROOM,
                Some(limit) => {
                    let remaining = limit - usage.used;
                    if input >= remaining {
                        return Err(Error::Conflict(
                            AiWeeklyLimitError { limit, used: usage.used }.to_string(),
                        ));
                    }
                    input + RESERVE_HEADROOM.min(remaining - input)
                }
            };
            tx.db
                .execute(
                    "INSERT INTO ai_weekly_usage (week_start, tokens) VALUES (?, ?) \
                     ON CONFLICT(week_start) DO UPDATE SET tokens = ai_weekly_usage.tokens + ?",
                    params![usage.week_start.clone(), amount, amount],
                )
                .await?;
            Ok((usage.week_start, amount))
        })
        .await?;
    Ok(AiTokenReservation { week, amount, settled: false })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn week_start_is_monday() {
        // 2026-12-05 is a Saturday; the Monday is 2026-11-30.
        assert_eq!(week_start(1_796_428_800 + 5), "2026-11-30");
        // Monday itself.
        assert_eq!(week_start(1_795_996_800), "2026-11-30");
        // The epoch (Thursday) belongs to the week of 1969-12-29.
        assert_eq!(week_start(0), "1969-12-29");
    }

    #[test]
    fn estimates() {
        assert_eq!(estimate_tokens(&Value::Null), 1);
        assert_eq!(estimate_tokens(&json!("abcdefgh")), 3);
        let body = json!({ "u": "data:image/png;base64,AAAA" });
        assert!(estimate_proxy_input(&body) >= 1024);
        assert_eq!(group_thousands(1234567), "1,234,567");
    }
}
