use axum::Json;
use axum::extract::rejection::{JsonRejection, PathRejection};
use axum::extract::{FromRequestParts, Path, State};
use axum::http::request::Parts;
use axum::http::uri::Authority;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::extract::AuthUser;
use crate::error::{AppError, AppResult};
use crate::models::ApiTokenRow;
use crate::state::AppState;

/// Upload tokens a single user may hold.
const MAX_TOKENS_PER_USER: i64 = 20;
const SECRET_PREFIX: &str = "kioku_";
/// Random bytes behind the prefix (40 hex characters).
const SECRET_BYTES: usize = 20;

/// `Authorization: Bearer kioku_<40 hex>`; 401 `unauthorized` when missing/unknown or the user is not active.
/// Updates `last_used_at` at most once a minute. Tokens authenticate ONLY the ShareX upload endpoint.
pub struct TokenUser {
    pub user: AuthUser,
    pub token: ApiTokenRow,
}

#[derive(sqlx::FromRow)]
struct TokenWithUser {
    #[sqlx(flatten)]
    token: ApiTokenRow,
    user_username: String,
    user_role: String,
    user_status: String,
    user_quota_bytes: Option<i64>,
}

/// `Token` JSON: the token row plus the name of its target folder.
#[derive(sqlx::FromRow, Serialize)]
struct TokenView {
    #[sqlx(flatten)]
    #[serde(flatten)]
    token: ApiTokenRow,
    folder_name: Option<String>,
}

fn secret_hash(secret: &str) -> String {
    blake3::hash(secret.as_bytes()).to_hex().to_string()
}

/// The bearer secret, when present and shaped like `kioku_<40 hex>` (normalized to lowercase hex).
fn bearer_secret(headers: &HeaderMap) -> Option<String> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    let (scheme, credentials) = value.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let hex_part = credentials.trim().strip_prefix(SECRET_PREFIX)?;
    (hex_part.len() == SECRET_BYTES * 2 && hex_part.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| format!("{SECRET_PREFIX}{}", hex_part.to_ascii_lowercase()))
}

impl FromRequestParts<AppState> for TokenUser {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let secret = bearer_secret(&parts.headers).ok_or_else(AppError::unauthorized)?;
        let row: Option<TokenWithUser> = sqlx::query_as(
            "SELECT t.*, u.username AS user_username, u.role AS user_role, u.status AS user_status, \
                    u.quota_bytes AS user_quota_bytes \
             FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?",
        )
        .bind(secret_hash(&secret))
        .fetch_optional(&state.db)
        .await?;
        let row = row.ok_or_else(AppError::unauthorized)?;
        if row.user_status != "active" {
            return Err(AppError::unauthorized());
        }
        let mut token = row.token;
        let now = crate::util::now();
        if token.last_used_at.is_none_or(|last| now - last >= 60) {
            sqlx::query("UPDATE api_tokens SET last_used_at = ? WHERE id = ?")
                .bind(now)
                .bind(&token.id)
                .execute(&state.db)
                .await?;
            token.last_used_at = Some(now);
        }
        let user = AuthUser {
            id: token.user_id.clone(),
            username: row.user_username,
            role: row.user_role,
            quota_bytes: row.user_quota_bytes,
        };
        Ok(TokenUser { user, token })
    }
}

/// Absolute base URL without trailing slash: `settings.public_base_url` when set, else derived from the
/// request (scheme: `X-Forwarded-Proto` when trust_proxy, else https if secure_cookies else http; host:
/// `X-Forwarded-Host` when trust_proxy, else `Host`).
pub fn public_base_url(state: &AppState, headers: &HeaderMap) -> String {
    let settings = state.settings();
    if !settings.public_base_url.is_empty() {
        return settings.public_base_url.clone();
    }
    let trust_proxy = state.config.trust_proxy;
    let forwarded_proto = trust_proxy
        .then(|| headers.get("x-forwarded-proto"))
        .flatten()
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|v| v == "http" || v == "https");
    let scheme = forwarded_proto.unwrap_or_else(|| {
        if state.config.secure_cookies { "https".to_owned() } else { "http".to_owned() }
    });
    let host = crate::web::request_host(headers, trust_proxy)
        .filter(|host| !host.contains('@') && host.parse::<Authority>().is_ok())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            let bind = state.config.bind;
            if bind.ip().is_unspecified() { format!("localhost:{}", bind.port()) } else { bind.to_string() }
        });
    format!("{scheme}://{host}")
}

#[derive(Deserialize)]
pub struct NewToken {
    name: String,
    folder_id: Option<String>,
    link_kind: Option<String>,
    share_expiry_days: Option<i64>,
}

async fn token_view(state: &AppState, user_id: &str, id: &str) -> AppResult<TokenView> {
    sqlx::query_as(
        "SELECT t.*, f.name AS folder_name FROM api_tokens t LEFT JOIN folders f ON f.id = t.folder_id \
         WHERE t.id = ? AND t.user_id = ?",
    )
    .bind(id)
    .bind(user_id)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(|| AppError::not_found("Token not found"))
}

pub async fn list(State(state): State<AppState>, user: AuthUser) -> AppResult<Json<serde_json::Value>> {
    let items: Vec<TokenView> = sqlx::query_as(
        "SELECT t.*, f.name AS folder_name FROM api_tokens t LEFT JOIN folders f ON f.id = t.folder_id \
         WHERE t.user_id = ? ORDER BY t.created_at DESC, t.id DESC",
    )
    .bind(&user.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(json!({ "items": items })))
}

pub async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    payload: Result<Json<NewToken>, JsonRejection>,
) -> AppResult<impl IntoResponse> {
    let Json(body) = payload?;
    let name = body.name.trim().to_owned();
    let name_len = name.chars().count();
    if !(1..=64).contains(&name_len) || name.chars().any(char::is_control) {
        return Err(AppError::bad_request("invalid_name", "Token name must be 1 to 64 printable characters"));
    }
    let link_kind = body.link_kind.unwrap_or_else(|| "raw".to_owned());
    if link_kind != "raw" && link_kind != "page" {
        return Err(AppError::bad_request("invalid_link_kind", "link_kind must be raw or page"));
    }
    if let Some(days) = body.share_expiry_days {
        if !(1..=36_500).contains(&days) {
            return Err(AppError::bad_request("invalid_expiry", "share_expiry_days must be between 1 and 36500, or null"));
        }
    }
    let folder_id = body.folder_id.filter(|id| !id.is_empty());

    let secret = format!("{SECRET_PREFIX}{}", crate::util::new_token(SECRET_BYTES));
    let id = crate::util::new_id();

    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(folder_id) = &folder_id {
        let owned: Option<i64> = sqlx::query_scalar("SELECT 1 FROM folders WHERE id = ? AND owner_id = ?")
            .bind(folder_id)
            .bind(&user.id)
            .fetch_optional(&mut *tx)
            .await?;
        if owned.is_none() {
            return Err(AppError::not_found("Folder not found"));
        }
    }
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM api_tokens WHERE user_id = ?")
        .bind(&user.id)
        .fetch_one(&mut *tx)
        .await?;
    if count >= MAX_TOKENS_PER_USER {
        return Err(AppError::conflict(
            "too_many_tokens",
            format!("You already have {MAX_TOKENS_PER_USER} upload tokens; revoke one first"),
        ));
    }
    sqlx::query(
        "INSERT INTO api_tokens (id, user_id, name, token_hash, folder_id, link_kind, share_expiry_days, created_at, last_used_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
    )
    .bind(&id)
    .bind(&user.id)
    .bind(&name)
    .bind(secret_hash(&secret))
    .bind(&folder_id)
    .bind(&link_kind)
    .bind(body.share_expiry_days)
    .bind(crate::util::now())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    let token = token_view(&state, &user.id, &id).await?;
    tracing::info!(user = %user.username, token = %token.token.name, "upload token created");
    Ok((StatusCode::CREATED, Json(json!({ "token": token, "secret": secret }))))
}

pub async fn remove(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
) -> AppResult<StatusCode> {
    let Path(id) = path?;
    let done = sqlx::query("DELETE FROM api_tokens WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&user.id)
        .execute(&state.db)
        .await?;
    if done.rows_affected() == 0 {
        return Err(AppError::not_found("Token not found"));
    }
    Ok(StatusCode::NO_CONTENT)
}
