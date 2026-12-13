use axum::Json;
use axum::extract::State;
use axum::extract::rejection::JsonRejection;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use axum_extra::extract::CookieJar;
use serde::Deserialize;
use serde_json::json;

use super::extract::{AuthUser, ClientIp, session_token};
use super::password::{hash_password, valid_username, validate_password, verify_dummy, verify_password};
use super::session::{SESSION_COOKIE, create_session, make_cookie, token_hash};
use crate::error::{AppError, AppResult};
use crate::models::UserRow;
use crate::settings::effective_quota;
use crate::state::AppState;

#[derive(Deserialize)]
pub struct Credentials {
    username: String,
    password: String,
}

#[derive(Deserialize)]
pub struct PasswordChange {
    current_password: String,
    new_password: String,
}

pub async fn public_config(State(state): State<AppState>) -> AppResult<Json<serde_json::Value>> {
    let settings = state.settings();
    Ok(Json(json!({
        "site_name": settings.site_name,
        "registration_enabled": settings.registration_enabled,
        "public_shares_enabled": settings.public_shares_enabled,
        "max_share_days": settings.max_share_days,
    })))
}

pub async fn register(
    State(state): State<AppState>,
    client: ClientIp,
    payload: Result<Json<Credentials>, JsonRejection>,
) -> AppResult<impl IntoResponse> {
    state.limiter.hit(&format!("register:{}", client.rate_key()))?;
    let settings = state.settings();
    if !settings.registration_enabled {
        return Err(AppError::forbidden("registration_disabled", "Registration is disabled"));
    }
    let Json(body) = payload?;
    let username = body.username.trim().to_owned();
    if !valid_username(&username) {
        return Err(AppError::bad_request(
            "invalid_username",
            "Username must be 3 to 32 characters of letters, digits, '_', '.' or '-'",
        ));
    }
    validate_password(&body.password)?;

    let taken: Option<i64> = sqlx::query_scalar("SELECT 1 FROM users WHERE username = ?")
        .bind(&username)
        .fetch_optional(&state.db)
        .await?;
    if taken.is_some() {
        return Err(username_taken());
    }

    let password_hash = hash_password(body.password).await?;
    let status = if settings.require_approval { "pending" } else { "active" };
    let user = UserRow {
        id: crate::util::new_id(),
        username,
        password_hash,
        role: "user".to_owned(),
        status: status.to_owned(),
        quota_bytes: None,
        created_at: crate::util::now(),
        last_login_at: None,
    };
    let inserted = sqlx::query(
        "INSERT INTO users (id, username, password_hash, role, status, quota_bytes, created_at, last_login_at) \
         VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)",
    )
    .bind(&user.id)
    .bind(&user.username)
    .bind(&user.password_hash)
    .bind(&user.role)
    .bind(&user.status)
    .bind(user.created_at)
    .execute(&state.db)
    .await;
    match inserted {
        Ok(_) => {}
        Err(sqlx::Error::Database(e)) if e.is_unique_violation() => return Err(username_taken()),
        Err(e) => return Err(e.into()),
    }
    tracing::info!(username = %user.username, status = %user.status, "user registered");
    Ok((StatusCode::CREATED, Json(json!({ "user": user }))))
}

fn username_taken() -> AppError {
    AppError::conflict("username_taken", "This username is already taken")
}

pub async fn login(
    State(state): State<AppState>,
    client: ClientIp,
    headers: HeaderMap,
    jar: CookieJar,
    payload: Result<Json<Credentials>, JsonRejection>,
) -> AppResult<impl IntoResponse> {
    let Json(body) = payload?;
    let username = body.username.trim().to_owned();
    if !valid_username(&username) {
        return Err(invalid_credentials());
    }
    let rate_key = client.rate_key();
    state.limiter.hit_wide(&format!("login-ip:{rate_key}"))?;
    state.limiter.hit(&format!("login:{rate_key}:{}", username.to_lowercase()))?;

    let user: Option<UserRow> = sqlx::query_as("SELECT * FROM users WHERE username = ?")
        .bind(&username)
        .fetch_optional(&state.db)
        .await?;
    let Some(mut user) = user else {
        verify_dummy(body.password).await;
        return Err(invalid_credentials());
    };
    if !verify_password(body.password, user.password_hash.clone()).await {
        return Err(invalid_credentials());
    }
    match user.status.as_str() {
        "active" => {}
        "pending" => return Err(AppError::forbidden("account_pending", "Your account is awaiting administrator approval")),
        _ => return Err(AppError::forbidden("account_disabled", "Your account has been disabled")),
    }

    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(|ua| ua.chars().take(512).collect::<String>());
    let (token, ttl_secs) = create_session(&state, &user.id, Some(client.0.to_string()), user_agent).await?;
    let now = crate::util::now();
    sqlx::query("UPDATE users SET last_login_at = ? WHERE id = ?")
        .bind(now)
        .bind(&user.id)
        .execute(&state.db)
        .await?;
    user.last_login_at = Some(now);

    let jar = jar.add(make_cookie(&state, SESSION_COOKIE, token, ttl_secs));
    Ok((jar, Json(json!({ "user": user }))))
}

fn invalid_credentials() -> AppError {
    AppError::new(StatusCode::UNAUTHORIZED, "invalid_credentials", "Invalid username or password")
}

pub async fn logout(
    State(state): State<AppState>,
    _user: AuthUser,
    headers: HeaderMap,
    jar: CookieJar,
) -> AppResult<impl IntoResponse> {
    if let Some(token) = session_token(&headers) {
        sqlx::query("DELETE FROM sessions WHERE token_hash = ?")
            .bind(token_hash(&token))
            .execute(&state.db)
            .await?;
    }
    let jar = jar.add(make_cookie(&state, SESSION_COOKIE, "", 0));
    Ok((StatusCode::NO_CONTENT, jar))
}

pub async fn me(State(state): State<AppState>, user: AuthUser) -> AppResult<Json<serde_json::Value>> {
    let row: UserRow = sqlx::query_as("SELECT * FROM users WHERE id = ?")
        .bind(&user.id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(AppError::unauthorized)?;
    let used_bytes = crate::files::used_bytes(&state.db, &row.id).await?;
    let quota_bytes = effective_quota(&state.settings(), row.quota_bytes);
    Ok(Json(json!({
        "user": row,
        "usage": { "used_bytes": used_bytes, "quota_bytes": quota_bytes },
    })))
}

pub async fn change_password(
    State(state): State<AppState>,
    user: AuthUser,
    headers: HeaderMap,
    payload: Result<Json<PasswordChange>, JsonRejection>,
) -> AppResult<StatusCode> {
    let Json(body) = payload?;
    let current_hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = ?")
        .bind(&user.id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(AppError::unauthorized)?;
    if !verify_password(body.current_password, current_hash).await {
        return Err(AppError::forbidden("wrong_password", "The current password is incorrect"));
    }
    validate_password(&body.new_password)?;
    let new_hash = hash_password(body.new_password).await?;
    let keep = session_token(&headers).map(|t| token_hash(&t)).unwrap_or_default();

    let mut tx = state.db.begin().await?;
    sqlx::query("UPDATE users SET password_hash = ? WHERE id = ?")
        .bind(&new_hash)
        .bind(&user.id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?")
        .bind(&user.id)
        .bind(&keep)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
