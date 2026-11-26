use axum::Json;
use axum::extract::State;
use serde_json::{Value, json};

use crate::auth::AdminUser;
use crate::error::AppResult;
use crate::state::AppState;

pub async fn stats(State(state): State<AppState>, _admin: AdminUser) -> AppResult<Json<Value>> {
    let db = &state.db;

    let (users_total, users_pending, users_active, users_disabled): (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT COUNT(*), \
                COALESCE(SUM(status = 'pending'), 0), \
                COALESCE(SUM(status = 'active'), 0), \
                COALESCE(SUM(status = 'disabled'), 0) \
         FROM users",
    )
    .fetch_one(db)
    .await?;

    let (files_count, files_bytes, files_verifying, files_verified, files_corrupt): (i64, i64, i64, i64, i64) =
        sqlx::query_as(
            "SELECT COUNT(*), \
                    COALESCE(SUM(size), 0), \
                    COALESCE(SUM(status = 'verifying'), 0), \
                    COALESCE(SUM(status = 'verified'), 0), \
                    COALESCE(SUM(status = 'corrupt'), 0) \
             FROM files",
        )
        .fetch_one(db)
        .await?;

    let shares_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM shares").fetch_one(db).await?;

    let (uploads_count, uploads_bytes): (i64, i64) =
        sqlx::query_as("SELECT COUNT(*), COALESCE(SUM(size), 0) FROM uploads").fetch_one(db).await?;

    let data_dir = state.config.data_dir.clone();
    let disk = tokio::task::spawn_blocking(move || fs4::statvfs(&data_dir)).await?;
    let (free_bytes, total_bytes) = match disk {
        Ok(stats) => (stats.available_space(), stats.total_space()),
        Err(e) => {
            tracing::warn!("reading disk statistics failed: {e}");
            (0, 0)
        }
    };

    Ok(Json(json!({
        "users": {
            "total": users_total,
            "pending": users_pending,
            "active": users_active,
            "disabled": users_disabled,
        },
        "files": {
            "count": files_count,
            "total_bytes": files_bytes,
            "verifying": files_verifying,
            "verified": files_verified,
            "corrupt": files_corrupt,
        },
        "shares": { "count": shares_count },
        "uploads": { "count": uploads_count, "total_bytes": uploads_bytes },
        "storage": { "default_backend": state.storage.default_backend() },
        "disk": { "free_bytes": free_bytes, "total_bytes": total_bytes },
    })))
}
