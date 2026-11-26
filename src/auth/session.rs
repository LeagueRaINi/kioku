use std::time::Duration;

use axum_extra::extract::cookie::{Cookie, SameSite};

use crate::error::AppResult;
use crate::state::AppState;

pub const SESSION_COOKIE: &str = "kioku_session";

/// blake3 hex of a session cookie token (what the `sessions` table stores).
pub fn token_hash(token: &str) -> String {
    blake3::hash(token.as_bytes()).to_hex().to_string()
}

/// `Path=/; HttpOnly; SameSite=Lax` (+ `Secure` when configured). max_age_secs <= 0 builds a removal cookie.
pub fn make_cookie(
    state: &AppState,
    name: impl Into<String>,
    value: impl Into<String>,
    max_age_secs: i64,
) -> Cookie<'static> {
    let name = name.into();
    let value = value.into();
    let secure = state.config.secure_cookies;
    if max_age_secs > 0 {
        let raw = format!(
            "{name}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age_secs}{}",
            if secure { "; Secure" } else { "" }
        );
        if let Ok(cookie) = Cookie::parse(raw) {
            return cookie;
        }
        tracing::warn!("cookie `{name}` could not carry a Max-Age; issuing a session cookie");
        return Cookie::build((name, value))
            .path("/")
            .http_only(true)
            .same_site(SameSite::Lax)
            .secure(secure)
            .build();
    }
    Cookie::build((name, String::new()))
        .path("/")
        .http_only(true)
        .same_site(SameSite::Lax)
        .secure(secure)
        .removal()
        .build()
}

/// Creates a session row for `user_id` and returns the cookie token.
pub(crate) async fn create_session(
    state: &AppState,
    user_id: &str,
    ip: Option<String>,
    user_agent: Option<String>,
) -> AppResult<(String, i64)> {
    let token = crate::util::new_token(32);
    let now = crate::util::now();
    let ttl_secs = state.settings().session_ttl_hours.saturating_mul(3600);
    sqlx::query(
        "INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, ip, user_agent) \
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(token_hash(&token))
    .bind(user_id)
    .bind(now)
    .bind(now.saturating_add(ttl_secs))
    .bind(now)
    .bind(ip)
    .bind(user_agent)
    .execute(&state.db)
    .await?;
    Ok((token, ttl_secs))
}

/// Purges expired sessions hourly, prunes the rate limiter, and precomputes the dummy login hash.
pub fn spawn_background(state: AppState) {
    tokio::spawn(super::password::warm_up());

    let sessions_state = state.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(3600));
        loop {
            interval.tick().await;
            match sqlx::query("DELETE FROM sessions WHERE expires_at <= ?")
                .bind(crate::util::now())
                .execute(&sessions_state.db)
                .await
            {
                Ok(done) if done.rows_affected() > 0 => {
                    tracing::debug!("purged {} expired sessions", done.rows_affected());
                }
                Ok(_) => {}
                Err(e) => tracing::warn!("purging expired sessions failed: {e}"),
            }
        }
    });

    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(300));
        interval.tick().await;
        loop {
            interval.tick().await;
            state.limiter.retain_recent();
        }
    });
}
