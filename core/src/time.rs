//! Time: the clock, calendar arithmetic and the ISO-8601 forms stored data
//! uses. Unix seconds are the unit of row timestamps; milliseconds are the
//! unit of runs, jobs, series and dates parsed from text.

/// Milliseconds in a day.
pub const DAY_MS: i64 = 86_400_000;

fn since_epoch() -> std::time::Duration {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default()
}

/// Unix seconds now, from the system clock. Code with a store reads
/// [`SpaceStore::now_secs`](crate::db::SpaceStore::now_secs), so a replaced
/// [`Clock`] reaches it.
pub fn now_secs() -> i64 {
    since_epoch().as_secs() as i64
}

/// Unix milliseconds now, from the system clock; see [`now_secs`].
pub fn now_ms() -> i64 {
    since_epoch().as_millis() as i64
}

/// Where a platform reads the current time. Every store of the platform reads
/// the same one (`SpaceStore::now_ms`); tests replace it with
/// `Platform::set_clock`.
pub trait Clock: Send + Sync {
    /// Unix milliseconds now.
    fn now_ms(&self) -> i64;
}

/// The system clock, the default.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> i64 {
        now_ms()
    }
}

/// Days since 1970-01-01 of a proleptic Gregorian date.
pub fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// `(year, month, day)` of a day count since 1970-01-01.
pub fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { y + 1 } else { y }, month, day)
}

pub fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
    }
}

/// `YYYY-MM-DD` of an epoch-millisecond instant, in UTC.
pub fn iso_day(epoch_ms: i64) -> String {
    let (year, month, day) = civil_from_days(epoch_ms.div_euclid(DAY_MS));
    format!("{year:04}-{month:02}-{day:02}")
}

/// Epoch milliseconds of an ISO-8601 date or date-time (`YYYY`, `YYYY-MM`,
/// `YYYY-MM-DD`, optionally followed by `T`/space `HH:MM[:SS[.fff]]` and `Z` or
/// `+HH:MM`). `None` for anything else or an impossible date.
pub fn parse_iso_ms(text: &str) -> Option<i64> {
    let text = text.trim();
    let bytes = text.as_bytes();
    let mut pos = 0usize;

    fn digits(bytes: &[u8], pos: &mut usize, count: usize) -> Option<i64> {
        if *pos + count > bytes.len() {
            return None;
        }
        let mut value = 0i64;
        for offset in 0..count {
            let byte = bytes[*pos + offset];
            if !byte.is_ascii_digit() {
                return None;
            }
            value = value * 10 + (byte - b'0') as i64;
        }
        *pos += count;
        Some(value)
    }

    let mut sign = 1i64;
    let year = if bytes.first() == Some(&b'+') || bytes.first() == Some(&b'-') {
        if bytes[0] == b'-' {
            sign = -1;
        }
        pos = 1;
        sign * digits(bytes, &mut pos, 6)?
    } else {
        digits(bytes, &mut pos, 4)?
    };
    let mut month = 1i64;
    let mut day = 1i64;
    if bytes.get(pos) == Some(&b'-') {
        pos += 1;
        month = digits(bytes, &mut pos, 2)?;
        if bytes.get(pos) == Some(&b'-') {
            pos += 1;
            day = digits(bytes, &mut pos, 2)?;
        }
    }
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }

    let mut millis = days_from_civil(year, month, day) * DAY_MS;
    if pos == bytes.len() {
        return Some(millis);
    }

    if bytes[pos] != b'T' && bytes[pos] != b't' && bytes[pos] != b' ' {
        return None;
    }
    pos += 1;
    let hour = digits(bytes, &mut pos, 2)?;
    if bytes.get(pos) != Some(&b':') {
        return None;
    }
    pos += 1;
    let minute = digits(bytes, &mut pos, 2)?;
    let mut second = 0i64;
    let mut fraction_ms = 0i64;
    if bytes.get(pos) == Some(&b':') {
        pos += 1;
        second = digits(bytes, &mut pos, 2)?;
        if bytes.get(pos) == Some(&b'.') {
            pos += 1;
            let start = pos;
            while pos < bytes.len() && bytes[pos].is_ascii_digit() {
                pos += 1;
            }
            if pos == start {
                return None;
            }
            let mut fraction = text[start..pos].to_owned();
            fraction.truncate(3);
            while fraction.len() < 3 {
                fraction.push('0');
            }
            fraction_ms = fraction.parse::<i64>().ok()?;
        }
    }
    if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute > 0 || second > 0)) {
        return None;
    }
    millis += ((hour * 60 + minute) * 60 + second) * 1000 + fraction_ms;

    if pos == bytes.len() {
        return Some(millis);
    }
    match bytes[pos] {
        b'Z' | b'z' => {
            if pos + 1 == bytes.len() {
                Some(millis)
            } else {
                None
            }
        }
        b'+' | b'-' => {
            let offset_sign = if bytes[pos] == b'-' { -1 } else { 1 };
            pos += 1;
            let offset_hours = digits(bytes, &mut pos, 2)?;
            if bytes.get(pos) == Some(&b':') {
                pos += 1;
            }
            let offset_minutes = digits(bytes, &mut pos, 2)?;
            if pos != bytes.len() {
                return None;
            }
            Some(millis - offset_sign * (offset_hours * 60 + offset_minutes) * 60_000)
        }
        _ => None,
    }
}

/// An epoch-millisecond instant as an ISO-8601 UTC date-time, e.g. `2024-01-02T03:04:05.006Z`.
pub fn iso_from_ms(ms: i64) -> String {
    let days = ms.div_euclid(DAY_MS);
    let rem = ms.rem_euclid(DAY_MS);
    let (y, m, d) = civil_from_days(days);
    let year = if (0..=9999).contains(&y) {
        format!("{y:04}")
    } else if y < 0 {
        format!("-{:06}", -y)
    } else {
        format!("+{y:06}")
    };
    format!(
        "{year}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3_600_000,
        rem / 60_000 % 60,
        rem / 1000 % 60,
        rem % 1000
    )
}

/// Today's UTC date as `YYYY-MM-DD`.
pub fn today_iso() -> String {
    iso_day(now_ms())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_round_trips() {
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(days_from_civil(2024, 2, 29)), (2024, 2, 29));
        assert_eq!(civil_from_days(days_from_civil(1600, 3, 1)), (1600, 3, 1));
        assert_eq!(iso_day(DAY_MS), "1970-01-02");
    }

    #[test]
    fn iso_text() {
        assert_eq!(iso_from_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_from_ms(1_704_164_645_006), "2024-01-02T03:04:05.006Z");
        assert_eq!(iso_from_ms(-2_209_161_600_000), "1899-12-30T00:00:00.000Z");
        assert_eq!(parse_iso_ms("2024-01-02T03:04:05.006Z"), Some(1_704_164_645_006));
        assert_eq!(parse_iso_ms("2024-01-02"), Some(1_704_153_600_000));
        assert_eq!(parse_iso_ms("2024-01-02T03:04:05+01:00"), Some(1_704_161_045_000));
        assert_eq!(parse_iso_ms("1970-01-01T01:00:00+0100"), Some(0));
        assert_eq!(parse_iso_ms("2024-02-30"), None);
        assert_eq!(parse_iso_ms("garbage"), None);
    }
}