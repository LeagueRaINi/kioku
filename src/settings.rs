use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::SqlitePool;

use crate::error::{AppError, AppResult};

const MIB: i64 = 1024 * 1024;
pub const MIN_CHUNK_SIZE: i64 = 5 * MIB;
pub const MAX_CHUNK_SIZE: i64 = 64 * MIB;

/// Persisted as key/value rows in `settings` (value JSON-encoded); cached in AppState.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    /// default "Kioku"
    pub site_name: String,
    /// true
    pub registration_enabled: bool,
    /// true  (new registrations start 'pending')
    pub require_approval: bool,
    /// true
    pub public_shares_enabled: bool,
    /// 53687091200 (50 GiB); 0 = unlimited
    pub default_quota_bytes: i64,
    /// 0 = unlimited
    pub max_file_size_bytes: i64,
    /// 8388608; valid 5 MiB..=64 MiB, multiple of 1 MiB
    pub chunk_size_bytes: i64,
    /// 48; abandoned uploads are purged after this
    pub upload_ttl_hours: i64,
    /// 720
    pub session_ttl_hours: i64,
    /// 0 = unlimited
    pub max_share_days: i64,
    /// "" = derive from the request; else an http(s) origin (no path/query), no trailing slash
    pub public_base_url: String,
    /// false: raw links `/r/…` redirect to the bucket like other downloads; true: streamed
    /// through Kioku so the address stays on this site (costs server bandwidth)
    pub stream_raw_links: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            site_name: "Kioku".to_owned(),
            registration_enabled: true,
            require_approval: true,
            public_shares_enabled: true,
            default_quota_bytes: 53_687_091_200,
            max_file_size_bytes: 0,
            chunk_size_bytes: 8 * MIB,
            upload_ttl_hours: 48,
            session_ttl_hours: 720,
            max_share_days: 0,
            public_base_url: String::new(),
            stream_raw_links: false,
        }
    }
}

/// 0 = unlimited.
pub fn effective_quota(settings: &Settings, user_quota: Option<i64>) -> i64 {
    match user_quota {
        Some(quota) => quota.max(0),
        None => settings.default_quota_bytes.max(0),
    }
}

impl Settings {
    /// Checks every field against its documented range. Error: 400 `invalid_setting`.
    pub fn validate(&self) -> AppResult<()> {
        let invalid = |message: &str| Err(AppError::bad_request("invalid_setting", message));
        let name = self.site_name.trim();
        if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
            return invalid("site_name must be 1-64 printable characters");
        }
        if self.default_quota_bytes < 0 {
            return invalid("default_quota_bytes must be >= 0 (0 = unlimited)");
        }
        if self.max_file_size_bytes < 0 {
            return invalid("max_file_size_bytes must be >= 0 (0 = unlimited)");
        }
        if !(MIN_CHUNK_SIZE..=MAX_CHUNK_SIZE).contains(&self.chunk_size_bytes) || self.chunk_size_bytes % MIB != 0 {
            return invalid("chunk_size_bytes must be a multiple of 1 MiB between 5 MiB and 64 MiB");
        }
        if !(1..=8760).contains(&self.upload_ttl_hours) {
            return invalid("upload_ttl_hours must be between 1 and 8760");
        }
        if !(1..=87_600).contains(&self.session_ttl_hours) {
            return invalid("session_ttl_hours must be between 1 and 87600");
        }
        if !(0..=36_500).contains(&self.max_share_days) {
            return invalid("max_share_days must be between 0 and 36500 (0 = unlimited)");
        }
        if !self.public_base_url.is_empty() && !valid_base_url(&self.public_base_url) {
            return invalid("public_base_url must be empty or an http(s) URL like https://files.example.com (no path or query)");
        }
        Ok(())
    }

    /// Applies a partial update (any subset of fields) and validates the result.
    pub fn merged(&self, patch: Map<String, Value>) -> AppResult<Settings> {
        let mut current = match serde_json::to_value(self) {
            Ok(Value::Object(map)) => map,
            Ok(_) => return Err(AppError::internal("settings did not serialize to an object")),
            Err(e) => return Err(AppError::internal(e)),
        };
        for (key, value) in patch {
            if !current.contains_key(&key) {
                return Err(AppError::bad_request("invalid_setting", format!("Unknown setting `{key}`")));
            }
            current.insert(key, value);
        }
        let mut merged: Settings = serde_json::from_value(Value::Object(current))
            .map_err(|e| AppError::bad_request("invalid_setting", e.to_string()))?;
        merged.site_name = merged.site_name.trim().to_owned();
        merged.public_base_url = merged.public_base_url.trim().trim_end_matches('/').to_owned();
        merged.validate()?;
        Ok(merged)
    }
}

/// `http(s)://host[:port]` with nothing after the authority (no userinfo, path, query or fragment).
fn valid_base_url(url: &str) -> bool {
    if url.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '?' | '#' | '@' | '\\')) {
        return false;
    }
    let Ok(uri) = url.parse::<axum::http::Uri>() else {
        return false;
    };
    matches!(uri.scheme_str(), Some("http" | "https"))
        && uri.authority().is_some_and(|a| !a.host().is_empty())
        && matches!(uri.path(), "" | "/")
        && uri.query().is_none()
}

/// Loads settings; a missing, unreadable or out-of-range key falls back to its default on its
/// own (validation has no cross-field rules), so one bad value never resets the others.
pub async fn load(db: &SqlitePool) -> AppResult<Settings> {
    let rows: Vec<(String, String)> = sqlx::query_as("SELECT key, value FROM settings").fetch_all(db).await?;
    let defaults = Settings::default();
    let mut map = match serde_json::to_value(&defaults) {
        Ok(Value::Object(map)) => map,
        Ok(_) => return Err(AppError::internal("settings did not serialize to an object")),
        Err(e) => return Err(AppError::internal(e)),
    };
    for (key, raw) in rows {
        if !map.contains_key(&key) {
            continue;
        }
        let value = match serde_json::from_str::<Value>(&raw) {
            Ok(value) => value,
            Err(e) => {
                tracing::warn!("ignoring unreadable setting `{key}`: {e}");
                continue;
            }
        };
        let mut candidate = map.clone();
        candidate.insert(key.clone(), value);
        let accepted = serde_json::from_value::<Settings>(Value::Object(candidate.clone()))
            .map_err(|e| e.to_string())
            .and_then(|settings| settings.validate().map_err(|e| e.message));
        match accepted {
            Ok(()) => map = candidate,
            Err(reason) => tracing::warn!("ignoring stored setting `{key}` ({reason}); using its default"),
        }
    }
    serde_json::from_value::<Settings>(Value::Object(map)).map_err(AppError::internal)
}

/// Persists every field as its own row (value JSON-encoded).
pub async fn save(db: &SqlitePool, settings: &Settings) -> AppResult<()> {
    let Value::Object(map) = serde_json::to_value(settings).map_err(AppError::internal)? else {
        return Err(AppError::internal("settings did not serialize to an object"));
    };
    let mut tx = db.begin().await?;
    for (key, value) in map {
        sqlx::query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .bind(key)
            .bind(value.to_string())
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}
