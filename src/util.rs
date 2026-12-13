use std::time::{SystemTime, UNIX_EPOCH};

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use rand::TryRng;
use serde::{Deserialize, Deserializer};

/// RFC 5987 `attr-char`s stay literal in `filename*=`; everything else is percent-encoded.
const ATTR_CHAR: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'!')
    .remove(b'#')
    .remove(b'$')
    .remove(b'&')
    .remove(b'+')
    .remove(b'-')
    .remove(b'.')
    .remove(b'^')
    .remove(b'_')
    .remove(b'`')
    .remove(b'|')
    .remove(b'~');

/// Unix seconds.
pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

/// UUID v7, 32 hex (time-ordered).
pub fn new_id() -> String {
    uuid::Uuid::now_v7().simple().to_string()
}

/// Fills `buf` from the OS random source (thread CSPRNG if that fails).
fn fill_random(buf: &mut [u8]) {
    if let Err(e) = rand::rngs::SysRng.try_fill_bytes(buf) {
        tracing::warn!("OS random source failed ({e}); using the thread CSPRNG");
        rand::fill(buf);
    }
}

/// OS-random bytes, hex.
pub fn new_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    fill_random(&mut buf);
    hex::encode(buf)
}

const BASE62: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/// OS-random code of `len` characters from `[0-9A-Za-z]` (log2 62 ≈ 5.95 bits each), uniform:
/// bytes ≥ 248 (= 4 × 62) are rejected instead of being folded in with a bias.
pub fn new_code(len: usize) -> String {
    let mut out = String::with_capacity(len);
    let mut buf = [0u8; 32];
    while out.len() < len {
        fill_random(&mut buf);
        for &b in buf.iter().filter(|&&b| b < 248).take(len - out.len()) {
            out.push(char::from(BASE62[usize::from(b % 62)]));
        }
    }
    out
}

/// `Content-Disposition` value: `inline`/`attachment` with an ASCII `filename=` fallback and an
/// RFC 5987 `filename*=`. Control characters are dropped; in the fallback, quotes, backslashes,
/// `%` and non-ASCII become `_`.
pub fn content_disposition(filename: &str, inline: bool) -> String {
    let kind = if inline { "inline" } else { "attachment" };
    let name: String = filename.chars().filter(|c| !c.is_control()).collect();
    let fallback: String = name
        .chars()
        .map(|c| if (c.is_ascii_graphic() || c == ' ') && !matches!(c, '"' | '\\' | '%') { c } else { '_' })
        .collect();
    format!("{kind}; filename=\"{fallback}\"; filename*=UTF-8''{}", utf8_percent_encode(&name, ATTR_CHAR))
}

/// Escapes text for HTML element content and quoted attribute values.
pub fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + text.len() / 16);
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

/// `%q%` for `LIKE ? ESCAPE '\'`, with the wildcards in `q` escaped.
pub fn like_pattern(q: &str) -> String {
    let mut pattern = String::with_capacity(q.len() + 2);
    pattern.push('%');
    for c in q.chars() {
        if matches!(c, '%' | '_' | '\\') {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern.push('%');
    pattern
}

/// Serde helper distinguishing an absent field (`None`) from an explicit `null` (`Some(None)`).
/// Use with `#[serde(default, deserialize_with = "crate::util::double_option")]`.
pub fn double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}
