use std::time::{SystemTime, UNIX_EPOCH};

use rand::TryRng;
use serde::{Deserialize, Deserializer};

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

/// Serde helper distinguishing an absent field (`None`) from an explicit `null` (`Some(None)`).
/// Use with `#[serde(default, deserialize_with = "crate::util::double_option")]`.
pub fn double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}
