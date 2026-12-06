//! The wire format of loosely typed values: how numbers and JSON values become
//! text, how text becomes numbers, the canonical JSON that cache keys hash,
//! text lengths and offsets counted in UTF-16 units, and base64.
//!
//! Stored property values, editor attributes, hashed keys and the offsets the
//! frontend receives all follow these rules, so they live here once and the rest
//! of the crate calls them by name.

use std::cmp::Ordering;

use base64::alphabet;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig};
use base64::engine::DecodePaddingMode;
use base64::Engine;
use serde_json::Value;

/// Whitespace of the wire format: Unicode spaces and line breaks plus U+FEFF,
/// without U+0085 (unlike `char::is_whitespace`).
pub fn is_whitespace(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n'
            | '\u{000B}'
            | '\u{000C}'
            | '\r'
            | ' '
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

/// `s` without leading and trailing [`is_whitespace`].
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_whitespace)
}

/// `s` without leading [`is_whitespace`].
pub fn trim_start(s: &str) -> &str {
    s.trim_start_matches(is_whitespace)
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

/// A number as text: the shortest round-trip digits, exponent form below 1e-6
/// and from 1e21 (`1e-7`, `1e+21`), `NaN` / `Infinity` by name, `-0` as `0`.
pub fn number_to_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_owned();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity".to_owned() } else { "-Infinity".to_owned() };
    }
    if n == 0.0 {
        return "0".to_owned();
    }
    let sci = format!("{:e}", n.abs());
    let (mantissa, exp) = sci.split_once('e').expect("exponent form");
    let exp: i32 = exp.parse().expect("exponent");
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let point = exp + 1;

    let body = if k <= point && point <= 21 {
        format!("{digits}{}", "0".repeat((point - k) as usize))
    } else if 0 < point && point <= 21 {
        format!("{}.{}", &digits[..point as usize], &digits[point as usize..])
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat((-point) as usize))
    } else {
        let e = point - 1;
        let sign = if e < 0 { '-' } else { '+' };
        if k == 1 {
            format!("{digits}e{sign}{}", e.abs())
        } else {
            format!("{}.{}e{sign}{}", &digits[..1], &digits[1..], e.abs())
        }
    };
    if n < 0.0 {
        format!("-{body}")
    } else {
        body
    }
}

/// The largest integer every reader of the format holds exactly (2^53 - 1).
pub const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// `n` as an integer when it is integral and within [`MAX_SAFE_INTEGER`].
pub fn safe_integer(n: f64) -> Option<i64> {
    (n.is_finite() && n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER as f64).then_some(n as i64)
}

/// [`safe_integer`] of a JSON number; `None` for anything else.
pub fn value_safe_integer(v: Option<&Value>) -> Option<i64> {
    let n = v?.as_number()?;
    match n.as_i64() {
        Some(i) => (i.abs() <= MAX_SAFE_INTEGER).then_some(i),
        None => safe_integer(n.as_f64()?),
    }
}

/// Text read by [`parse_number`], kept when it is a safe integer of at least 1.
pub fn parse_positive_safe_integer(text: &str) -> Option<i64> {
    safe_integer(parse_number(text)).filter(|n| *n >= 1)
}

/// A number as a JSON value: integral values within 2^53 as integers (so they
/// print `1`, never `1.0`), non-finite as `null`.
pub fn number_value(n: f64) -> Value {
    match safe_integer(n) {
        Some(i) => Value::from(i),
        None => serde_json::Number::from_f64(n).map(Value::Number).unwrap_or(Value::Null),
    }
}

/// Text as a number: whitespace-trimmed, `""` is 0, `0x`/`0o`/`0b` prefixes,
/// decimal and exponent forms, `Infinity`; anything else NaN.
pub fn parse_number(s: &str) -> f64 {
    let s = trim(s);
    if s.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = s.strip_prefix(prefix) {
            if digits.is_empty() {
                return f64::NAN;
            }
            return digits
                .chars()
                .try_fold(0f64, |acc, c| c.to_digit(radix).map(|d| acc * radix as f64 + d as f64))
                .unwrap_or(f64::NAN);
        }
    }
    match s {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    // `str::parse` also accepts "inf", "nan" and "infinity"; the format does not.
    let body = s.strip_prefix(['+', '-']).unwrap_or(s);
    if !body.starts_with(|c: char| c.is_ascii_digit() || c == '.') {
        return f64::NAN;
    }
    s.parse::<f64>().unwrap_or(f64::NAN)
}

/// A JSON value as a number: `null` 0, booleans 0/1, text by [`parse_number`],
/// a one-item array by its item, anything else NaN.
pub fn value_to_number(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => parse_number(s),
        Value::Array(items) => match items.as_slice() {
            [] => 0.0,
            [only] => value_to_number(only),
            _ => f64::NAN,
        },
        Value::Object(_) => f64::NAN,
    }
}

/// Round to an integer, halves up (`-2.5` -> `-2`).
pub fn round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// The longest decimal prefix of `input` (`4em` -> 4), NaN when there is none.
pub fn parse_float_prefix(input: &str) -> f64 {
    let s = trim_start(input);
    let b = s.as_bytes();
    let mut i = 0;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        i += 1;
    }
    if s[i..].starts_with("Infinity") {
        return if b.first() == Some(&b'-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    let digits_start = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let mut seen_digits = i > digits_start;
    if i < b.len() && b[i] == b'.' {
        let mut j = i + 1;
        let frac_start = j;
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
        }
        if j > frac_start || seen_digits {
            seen_digits = seen_digits || j > frac_start;
            i = j;
        }
    }
    if !seen_digits {
        return f64::NAN;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        let mut j = i + 1;
        if j < b.len() && (b[j] == b'+' || b[j] == b'-') {
            j += 1;
        }
        let exp_start = j;
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
        }
        if j > exp_start {
            i = j;
        }
    }
    s[..i].trim_end_matches('.').parse::<f64>().unwrap_or(f64::NAN)
}

/// The leading integer of `input` (`12abc` -> 12), NaN when there is none.
pub fn parse_int_prefix(input: &str) -> f64 {
    let s = trim_start(input);
    let b = s.as_bytes();
    let mut i = 0;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        i += 1;
    }
    let start = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    if i == start {
        return f64::NAN;
    }
    s[..i].parse::<f64>().unwrap_or(f64::NAN)
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

/// A JSON value as text: arrays comma-joined with `null` items empty, objects
/// as `[object Object]`, numbers by [`number_to_string`].
pub fn value_to_string(v: &Value) -> String {
    match v {
        Value::Null => "null".to_owned(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number_text(n),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| if item.is_null() { String::new() } else { value_to_string(item) })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

/// Whether a JSON value counts as set: not `null`, `false`, `0`, `NaN` or `"`.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn number_text(n: &serde_json::Number) -> String {
    if let Some(i) = n.as_i64() {
        return i.to_string();
    }
    if let Some(u) = n.as_u64() {
        return u.to_string();
    }
    number_to_string(n.as_f64().unwrap_or(f64::NAN))
}

/// `text` parsed as a JSON object; an empty map for nothing, invalid JSON or a non-object.
pub fn parse_object(text: Option<&str>) -> serde_json::Map<String, Value> {
    match text.filter(|t| !t.is_empty()).map(serde_json::from_str::<Value>) {
        Some(Ok(Value::Object(map))) => map,
        _ => serde_json::Map::new(),
    }
}

/// Compact JSON, key order kept, numbers by [`number_to_string`].
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write_json(value, false, &mut out);
    out
}

/// [`stringify`] with object keys sorted by UTF-16 units at every level: the
/// canonical form hashed into cache keys.
pub fn stringify_sorted(value: &Value) -> String {
    let mut out = String::new();
    write_json(value, true, &mut out);
    out
}

fn write_json(value: &Value, sorted: bool, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => match n.as_f64() {
            Some(f) if !f.is_finite() => out.push_str("null"),
            _ => out.push_str(&number_text(n)),
        },
        Value::String(s) => out.push_str(&serde_json::to_string(s).expect("string serializes")),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_json(item, sorted, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            if sorted {
                keys.sort_by(|a, b| cmp_utf16(a, b));
            }
            out.push('{');
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).expect("string serializes"));
                out.push(':');
                write_json(&map[key.as_str()], sorted, out);
            }
            out.push('}');
        }
    }
}

// ---------------------------------------------------------------------------
// Strings as UTF-16
// ---------------------------------------------------------------------------

/// Length in UTF-16 units.
pub fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// The UTF-16 offset of byte offset `byte` (a char boundary).
pub fn utf16_offset(s: &str, byte: usize) -> usize {
    utf16_len(&s[..byte])
}

/// The longest prefix of at most `units` UTF-16 units, never splitting a character.
pub fn slice_utf16(s: &str, units: usize) -> &str {
    let mut used = 0usize;
    for (index, ch) in s.char_indices() {
        used += ch.len_utf16();
        if used > units {
            return &s[..index];
        }
    }
    s
}

/// Text ordering by UTF-16 units (differs from byte order above the BMP).
pub fn cmp_utf16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn collation_rank(c: char) -> u8 {
    match c {
        c if c.is_whitespace() => 0,
        '_' => 1,
        '-' => 2,
        ',' | ';' | ':' | '!' | '?' => 3,
        '.' => 4,
        c if c.is_ascii_punctuation() => 5,
        c if c.is_ascii_digit() => 6,
        c if c.is_alphabetic() => 7,
        _ => 8,
    }
}

/// Locale-style text ordering:
/// punctuation, then digits, then letters; letters compare case-insensitively
/// first and lower case sorts before upper case on ties.
pub fn locale_compare(a: &str, b: &str) -> std::cmp::Ordering {
    let key = |s: &str| -> Vec<(u8, char)> {
        s.chars().map(|c| (collation_rank(c), c.to_lowercase().next().unwrap_or(c))).collect()
    };
    key(a).cmp(&key(b)).then_with(|| {
        for (x, y) in a.chars().zip(b.chars()) {
            if x != y {
                // lower case first
                return if x.is_lowercase() { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater };
            }
        }
        a.len().cmp(&b.len())
    })
}

// ---------------------------------------------------------------------------
// URI components
// ---------------------------------------------------------------------------

/// Percent-encode every byte but `A-Z a-z 0-9 - _ . ! ~ * ' ( )`.
pub fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Undo percent-encoding; `None` for a malformed escape or bytes that are not UTF-8.
pub fn decode_uri_component(input: &str) -> Option<String> {
    let b = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hi = (*b.get(i + 1)? as char).to_digit(16)?;
            let lo = (*b.get(i + 2)? as char).to_digit(16)?;
            out.push((hi * 16 + lo) as u8);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

// ---------------------------------------------------------------------------
// Base64
// ---------------------------------------------------------------------------

const BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_padding_mode(DecodePaddingMode::Indifferent)
        .with_decode_allow_trailing_bits(true),
);

/// Base64 in either alphabet (standard or URL-safe), padding optional,
/// surrounding whitespace ignored. `None` for anything else.
pub fn decode_base64(s: &str) -> Option<Vec<u8>> {
    let normalized: String = trim(s)
        .chars()
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            other => other,
        })
        .collect();
    BASE64.decode(normalized).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_print() {
        assert_eq!(number_to_string(1.0), "1");
        assert_eq!(number_to_string(-0.0), "0");
        assert_eq!(number_to_string(0.1), "0.1");
        assert_eq!(number_to_string(-2.5), "-2.5");
        assert_eq!(number_to_string(123456.789), "123456.789");
        assert_eq!(number_to_string(0.000001), "0.000001");
        assert_eq!(number_to_string(1e-7), "1e-7");
        assert_eq!(number_to_string(1.2345e-7), "1.2345e-7");
        assert_eq!(number_to_string(1e20), "100000000000000000000");
        assert_eq!(number_to_string(1e21), "1e+21");
        assert_eq!(number_to_string(f64::NAN), "NaN");
    }

    #[test]
    fn numbers_parse() {
        assert_eq!(parse_number(" 12 "), 12.0);
        assert_eq!(parse_number("\u{feff}3"), 3.0);
        assert_eq!(parse_number("0x10"), 16.0);
        assert_eq!(parse_number("1e3"), 1000.0);
        assert_eq!(parse_number(".5"), 0.5);
        assert_eq!(parse_number(""), 0.0);
        assert_eq!(parse_number("-Infinity"), f64::NEG_INFINITY);
        for nan in ["inf", "nan", "1px", "0x", "-0x10"] {
            assert!(parse_number(nan).is_nan(), "{nan}");
        }
        assert_eq!(parse_float_prefix("4em"), 4.0);
        assert_eq!(parse_float_prefix(" -3.5px"), -3.5);
        assert!(parse_float_prefix("em").is_nan());
        assert_eq!(parse_int_prefix("12abc"), 12.0);
        assert!(parse_int_prefix("nope").is_nan());
    }

    #[test]
    fn values_convert() {
        let v: Value = serde_json::from_str(r#"[1, 2.5, null, "a", true, [3]]"#).unwrap();
        assert_eq!(value_to_string(&v), "1,2.5,,a,true,3");
        assert_eq!(value_to_string(&serde_json::json!({})), "[object Object]");
        assert_eq!(number_value(2.0), Value::from(2));
        assert!(truthy(&Value::from("x")) && !truthy(&Value::from(0)));
    }

    #[test]
    fn stringify_is_compact_and_canonical() {
        let value: Value =
            serde_json::from_str(r#"{"b":1.0,"a":[{"z":null,"y":"x\"y"}],"é":2,"c":0.5}"#).unwrap();
        assert_eq!(stringify(&value), r#"{"b":1,"a":[{"z":null,"y":"x\"y"}],"é":2,"c":0.5}"#);
        assert_eq!(stringify_sorted(&value), r#"{"a":[{"y":"x\"y","z":null}],"b":1,"c":0.5,"é":2}"#);
    }

    #[test]
    fn utf16_slicing_keeps_characters_whole() {
        assert_eq!(slice_utf16("abc", 2), "ab");
        assert_eq!(slice_utf16("a\u{1F600}b", 2), "a");
        assert_eq!(slice_utf16("a\u{1F600}b", 3), "a\u{1F600}");
        assert_eq!(slice_utf16("abc", 10), "abc");
        assert_eq!(utf16_len("a\u{1F600}"), 3);
    }

    #[test]
    fn uri_components_round_trip() {
        assert_eq!(encode_uri_component("a b&{}/é"), "a%20b%26%7B%7D%2F%C3%A9");
        assert_eq!(decode_uri_component("a%20b%2F%C3%A9").as_deref(), Some("a b/é"));
        assert_eq!(decode_uri_component("%+1"), None);
        assert_eq!(decode_uri_component("%4"), None);
        assert_eq!(decode_uri_component("%FF"), None);
    }

    #[test]
    fn base64_takes_either_alphabet() {
        assert_eq!(decode_base64("+/8=").unwrap(), vec![0xfb, 0xff]);
        assert_eq!(decode_base64("-_8").unwrap(), vec![0xfb, 0xff]);
        assert!(decode_base64("not base64!").is_none());
    }
}
