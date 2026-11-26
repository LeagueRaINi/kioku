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

/// OS-random bytes, hex.
pub fn new_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    if let Err(e) = rand::rngs::SysRng.try_fill_bytes(&mut buf) {
        tracing::warn!("OS random source failed ({e}); using the thread CSPRNG");
        rand::fill(&mut buf[..]);
    }
    hex::encode(buf)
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
