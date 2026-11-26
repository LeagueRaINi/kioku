use std::net::{IpAddr, SocketAddr};

use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::request::Parts;
use axum_extra::extract::CookieJar;

use super::session::{SESSION_COOKIE, token_hash};
use crate::error::{AppError, AppResult};
use crate::state::AppState;

#[derive(Clone, Debug)]
pub struct AuthUser {
    pub id: String,
    pub username: String,
    pub role: String,
    pub quota_bytes: Option<i64>,
}

impl AuthUser {
    pub fn is_admin(&self) -> bool {
        self.role == "admin"
    }
}

/// 403 "forbidden" for non-admins.
pub struct AdminUser(pub AuthUser);

/// Peer address, or the `X-Forwarded-For` entry `proxy_hops` positions from the right.
pub struct ClientIp(pub IpAddr);

impl ClientIp {
    /// Rate-limit key: IPv4 as-is, IPv6 masked to its /64 (one subscriber allocation).
    pub fn rate_key(&self) -> String {
        match self.0 {
            IpAddr::V4(v4) => v4.to_string(),
            IpAddr::V6(v6) => {
                let masked = u128::from(v6) & !((1u128 << 64) - 1);
                format!("{}/64", std::net::Ipv6Addr::from(masked))
            }
        }
    }
}

#[derive(sqlx::FromRow)]
struct SessionUser {
    id: String,
    username: String,
    role: String,
    status: String,
    quota_bytes: Option<i64>,
    expires_at: i64,
    last_seen_at: i64,
}

/// The `kioku_session` cookie token, when present and well-formed (64 hex chars).
pub(crate) fn session_token(parts_headers: &axum::http::HeaderMap) -> Option<String> {
    let jar = CookieJar::from_headers(parts_headers);
    let token = jar.get(SESSION_COOKIE)?.value();
    (token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit())).then(|| token.to_ascii_lowercase())
}

async fn authenticate(parts: &Parts, state: &AppState) -> AppResult<AuthUser> {
    let token = session_token(&parts.headers).ok_or_else(AppError::unauthorized)?;
    let hash = token_hash(&token);
    let row: Option<SessionUser> = sqlx::query_as(
        "SELECT u.id, u.username, u.role, u.status, u.quota_bytes, s.expires_at, s.last_seen_at \
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?",
    )
    .bind(&hash)
    .fetch_optional(&state.db)
    .await?;
    let row = row.ok_or_else(AppError::unauthorized)?;
    let now = crate::util::now();
    if row.expires_at <= now {
        sqlx::query("DELETE FROM sessions WHERE token_hash = ?").bind(&hash).execute(&state.db).await?;
        return Err(AppError::unauthorized());
    }
    if row.status != "active" {
        return Err(AppError::unauthorized());
    }
    if now - row.last_seen_at >= 60 {
        sqlx::query("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?")
            .bind(now)
            .bind(&hash)
            .execute(&state.db)
            .await?;
    }
    Ok(AuthUser { id: row.id, username: row.username, role: row.role, quota_bytes: row.quota_bytes })
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        if let Some(user) = parts.extensions.get::<AuthUser>() {
            return Ok(user.clone());
        }
        let user = authenticate(parts, state).await?;
        parts.extensions.insert(user.clone());
        Ok(user)
    }
}

impl FromRequestParts<AppState> for AdminUser {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let user = AuthUser::from_request_parts(parts, state).await?;
        if !user.is_admin() {
            return Err(AppError::forbidden("forbidden", "Administrator access required"));
        }
        Ok(AdminUser(user))
    }
}

/// Client address: with `proxy_hops > 0` the entry `proxy_hops` positions from the right of the
/// combined `X-Forwarded-For` list (1 = rightmost, appended by the nearest proxy); otherwise, or
/// when the list is too short or the entry is unparsable, the TCP peer.
pub(crate) fn client_ip(parts: &Parts, proxy_hops: u8) -> Option<IpAddr> {
    if proxy_hops > 0 {
        let entries: Vec<&str> = parts
            .headers
            .get_all("x-forwarded-for")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .map(str::trim)
            .collect();
        let forwarded = entries
            .len()
            .checked_sub(usize::from(proxy_hops))
            .and_then(|index| entries.get(index))
            .and_then(|entry| {
                entry
                    .parse::<IpAddr>()
                    .ok()
                    .or_else(|| entry.parse::<SocketAddr>().ok().map(|addr| addr.ip()))
            });
        if let Some(ip) = forwarded {
            return Some(ip.to_canonical());
        }
    }
    parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|ConnectInfo(addr)| addr.ip().to_canonical())
}

impl FromRequestParts<AppState> for ClientIp {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        client_ip(parts, state.config.proxy_hops)
            .map(ClientIp)
            .ok_or_else(|| AppError::internal("request has no peer address (ConnectInfo missing)"))
    }
}
