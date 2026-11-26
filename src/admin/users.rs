use axum::Json;
use axum::extract::rejection::{JsonRejection, PathRejection, QueryRejection};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::auth::{AdminUser, hash_password, validate_password};
use crate::error::{AppError, AppResult};
use crate::models::UserRow;
use crate::state::AppState;

#[derive(Deserialize)]
pub struct ListQuery {
    q: Option<String>,
    status: Option<String>,
}

#[derive(sqlx::FromRow, Serialize)]
struct UserWithUsage {
    #[sqlx(flatten)]
    #[serde(flatten)]
    user: UserRow,
    used_bytes: i64,
    file_count: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UserPatch {
    status: Option<String>,
    role: Option<String>,
    #[serde(default, deserialize_with = "crate::util::double_option")]
    quota_bytes: Option<Option<i64>>,
    password: Option<String>,
}

const STATUSES: [&str; 3] = ["pending", "active", "disabled"];
const ROLES: [&str; 2] = ["admin", "user"];

fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('%');
    for c in input.chars() {
        if matches!(c, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

pub async fn list(
    State(state): State<AppState>,
    _admin: AdminUser,
    query: Result<Query<ListQuery>, QueryRejection>,
) -> AppResult<Json<Value>> {
    let Query(query) = query?;
    let pattern = query.q.as_deref().map(str::trim).filter(|q| !q.is_empty()).map(escape_like);
    let status = query.status.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    if let Some(status) = &status {
        if !STATUSES.contains(&status.as_str()) {
            return Err(AppError::bad_request("invalid_status", "status must be pending, active or disabled"));
        }
    }
    let items: Vec<UserWithUsage> = sqlx::query_as(
        "SELECT u.*, \
                COALESCE((SELECT SUM(f.size) FROM files f WHERE f.owner_id = u.id), 0) AS used_bytes, \
                (SELECT COUNT(*) FROM files f WHERE f.owner_id = u.id) AS file_count \
         FROM users u \
         WHERE (? IS NULL OR u.username LIKE ? ESCAPE '\\') \
           AND (? IS NULL OR u.status = ?) \
         ORDER BY u.created_at DESC, u.id DESC",
    )
    .bind(&pattern)
    .bind(&pattern)
    .bind(&status)
    .bind(&status)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(json!({ "items": items })))
}

async fn find_user(state: &AppState, id: &str) -> AppResult<UserRow> {
    sqlx::query_as("SELECT * FROM users WHERE id = ?")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| AppError::not_found("User not found"))
}

fn is_active_admin(role: &str, status: &str) -> bool {
    role == "admin" && status == "active"
}

/// Number of active admins other than `except_id`.
async fn other_active_admins<'e, E>(executor: E, except_id: &str) -> AppResult<i64>
where
    E: sqlx::SqliteExecutor<'e>,
{
    Ok(sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'active' AND id <> ?")
        .bind(except_id)
        .fetch_one(executor)
        .await?)
}

fn last_admin() -> AppError {
    AppError::conflict("last_admin", "This would leave no active administrator")
}

fn self_modification(message: &str) -> AppError {
    AppError::conflict("self_modification", message.to_owned())
}

pub async fn update(
    State(state): State<AppState>,
    AdminUser(admin): AdminUser,
    path: Result<Path<String>, PathRejection>,
    payload: Result<Json<UserPatch>, JsonRejection>,
) -> AppResult<Json<Value>> {
    let Path(id) = path?;
    let Json(patch) = payload?;

    if let Some(status) = &patch.status {
        if !STATUSES.contains(&status.as_str()) {
            return Err(AppError::bad_request("invalid_status", "status must be pending, active or disabled"));
        }
    }
    if let Some(role) = &patch.role {
        if !ROLES.contains(&role.as_str()) {
            return Err(AppError::bad_request("invalid_role", "role must be admin or user"));
        }
    }
    if let Some(Some(quota)) = patch.quota_bytes {
        if quota < 0 {
            return Err(AppError::bad_request("invalid_quota", "quota_bytes must be >= 0 (0 = unlimited) or null"));
        }
    }
    let new_hash = match patch.password {
        Some(password) => {
            validate_password(&password)?;
            Some(hash_password(password).await?)
        }
        None => None,
    };

    // IMMEDIATE takes the write lock up front, so the last-admin check and the update are atomic.
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let target: UserRow = sqlx::query_as("SELECT * FROM users WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| AppError::not_found("User not found"))?;

    let new_status = patch.status.clone().unwrap_or_else(|| target.status.clone());
    let new_role = patch.role.clone().unwrap_or_else(|| target.role.clone());
    if target.id == admin.id && (new_status != target.status || new_role != target.role) {
        return Err(self_modification("You cannot change your own role or status"));
    }
    if is_active_admin(&target.role, &target.status)
        && !is_active_admin(&new_role, &new_status)
        && other_active_admins(&mut *tx, &target.id).await? == 0
    {
        return Err(last_admin());
    }

    if new_status != target.status {
        sqlx::query("UPDATE users SET status = ? WHERE id = ?").bind(&new_status).bind(&id).execute(&mut *tx).await?;
    }
    if new_role != target.role {
        sqlx::query("UPDATE users SET role = ? WHERE id = ?").bind(&new_role).bind(&id).execute(&mut *tx).await?;
    }
    if let Some(quota) = patch.quota_bytes {
        sqlx::query("UPDATE users SET quota_bytes = ? WHERE id = ?").bind(quota).bind(&id).execute(&mut *tx).await?;
    }
    if let Some(hash) = &new_hash {
        sqlx::query("UPDATE users SET password_hash = ? WHERE id = ?").bind(hash).bind(&id).execute(&mut *tx).await?;
    }
    if new_hash.is_some() || (new_status != "active" && new_status != target.status) {
        sqlx::query("DELETE FROM sessions WHERE user_id = ?").bind(&id).execute(&mut *tx).await?;
    }
    tx.commit().await?;

    let user = find_user(&state, &id).await?;
    tracing::info!(admin = %admin.username, user = %user.username, "user updated");
    Ok(Json(json!({ "user": user })))
}

pub async fn delete(
    State(state): State<AppState>,
    AdminUser(admin): AdminUser,
    path: Result<Path<String>, PathRejection>,
) -> AppResult<StatusCode> {
    let Path(id) = path?;
    // Guard check and lock-out happen atomically under the write lock taken by BEGIN IMMEDIATE.
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let target: UserRow = sqlx::query_as("SELECT * FROM users WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| AppError::not_found("User not found"))?;
    if target.id == admin.id {
        return Err(self_modification("You cannot delete your own account"));
    }
    if is_active_admin(&target.role, &target.status) && other_active_admins(&mut *tx, &target.id).await? == 0 {
        return Err(last_admin());
    }
    // Lock the account out first so no new uploads or sessions appear while its data is purged.
    sqlx::query("UPDATE users SET status = 'disabled' WHERE id = ?").bind(&id).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM sessions WHERE user_id = ?").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;

    crate::files::purge_user_data(&state, &id).await?;
    sqlx::query("DELETE FROM users WHERE id = ?").bind(&id).execute(&state.db).await?;
    tracing::info!(admin = %admin.username, user = %target.username, "user deleted");
    Ok(StatusCode::NO_CONTENT)
}
