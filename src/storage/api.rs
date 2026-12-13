//! Admin API for storage backends (`/api/admin/storage/...`).

use std::collections::HashMap;

use axum::extract::rejection::{JsonRejection, PathRejection};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::probe::{self, TestResult};
use super::{BackendRow, CorsApply, KINDS, Kind, Live, Storage, build, build_row, kind};
use crate::auth::{AdminUser, public_base_url};
use crate::error::{AppError, AppResult};
use crate::state::AppState;

const MAX_NAME_CHARS: usize = 64;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/admin/storage/kinds", get(kinds))
        .route("/api/admin/storage/backends", get(list).post(create))
        .route("/api/admin/storage/backends/{id}", patch(update).delete(remove))
        .route("/api/admin/storage/backends/{id}/default", post(make_default))
        .route("/api/admin/storage/backends/{id}/test", post(test_saved))
        .route("/api/admin/storage/backends/{id}/cors", post(apply_cors))
        .route("/api/admin/storage/test", post(test_unsaved))
}

#[derive(Deserialize)]
struct CreateBody {
    kind: String,
    name: String,
    #[serde(default)]
    config: Option<Map<String, Value>>,
}

#[derive(Deserialize)]
struct PatchBody {
    name: Option<String>,
    config: Option<Map<String, Value>>,
    enabled: Option<bool>,
}

#[derive(Deserialize)]
struct TestBody {
    kind: String,
    #[serde(default)]
    config: Option<Map<String, Value>>,
    id: Option<String>,
}

#[derive(Clone, Copy, Default)]
struct Usage {
    file_count: i64,
    total_bytes: i64,
    uploads_in_progress: i64,
}

async fn kinds(_admin: AdminUser) -> Json<Value> {
    let items: Vec<Value> = KINDS.iter().copied().map(kind::schema).collect();
    Json(json!({ "items": items }))
}

async fn list(State(state): State<AppState>, _admin: AdminUser) -> AppResult<Json<Value>> {
    // Built-in backend ('local' = BUILTIN_ID) first, then by name.
    let rows: Vec<BackendRow> =
        sqlx::query_as("SELECT * FROM storage_backends ORDER BY (id = 'local') DESC, name COLLATE NOCASE")
            .fetch_all(&state.db)
            .await?;
    let usage = usage(&state.db).await?;
    let items: Vec<Value> = rows.iter().map(|row| info(&state.storage, row, &usage)).collect();
    Ok(Json(json!({ "items": items })))
}

async fn create(
    State(state): State<AppState>,
    AdminUser(admin): AdminUser,
    payload: Result<Json<CreateBody>, JsonRejection>,
) -> AppResult<(StatusCode, Json<Value>)> {
    let Json(body) = payload?;
    let kind = kind::find(&body.kind).ok_or_else(|| unknown_kind(&body.kind))?;
    let name = valid_name(&body.name)?;
    let config = kind::validate(kind, &body.config.unwrap_or_default()).map_err(invalid_config)?;

    let _serialized = state.storage.admin.lock().await;
    ensure_name_free(&state, &name, "").await?;
    let instance = build(kind, config.clone(), state.storage.ctx.clone()).await.map_err(invalid_config)?;
    let id = crate::util::new_id();
    let sealed = kind::seal_secrets(kind, &id, &config, &[], &Map::new(), &state.storage.key);
    let row = BackendRow {
        id,
        kind: kind.id.to_owned(),
        name,
        config: Value::Object(sealed).to_string(),
        enabled: true,
        is_default: false,
        created_at: crate::util::now(),
    };
    let inserted = sqlx::query(
        "INSERT INTO storage_backends (id, kind, name, config, enabled, is_default, created_at) \
         VALUES (?, ?, ?, ?, 1, 0, ?)",
    )
    .bind(&row.id)
    .bind(&row.kind)
    .bind(&row.name)
    .bind(&row.config)
    .bind(row.created_at)
    .execute(&state.db)
    .await;
    match inserted {
        Ok(_) => {}
        Err(err) if is_unique_violation(&err) => return Err(name_taken(&row.name)),
        Err(err) => return Err(err.into()),
    }
    state.storage.set_live(&row.id, Some(Ok(instance)));
    tracing::info!(admin = %admin.username, backend = %row.id, kind = kind.id, name = %row.name, "storage backend created");
    let usage = usage(&state.db).await?;
    Ok((StatusCode::CREATED, Json(info(&state.storage, &row, &usage))))
}

async fn update(
    State(state): State<AppState>,
    AdminUser(admin): AdminUser,
    path: Result<Path<String>, PathRejection>,
    payload: Result<Json<PatchBody>, JsonRejection>,
) -> AppResult<Json<Value>> {
    let Path(id) = path?;
    let Json(patch) = payload?;

    let _serialized = state.storage.admin.lock().await;
    let mut row = find_row(&state, &id).await?;
    let was_enabled = row.enabled;

    if let Some(name) = &patch.name {
        let name = valid_name(name)?;
        ensure_name_free(&state, &name, &row.id).await?;
        row.name = name;
    }

    let mut rebuilt: Option<Live> = None;
    if let Some(mut input) = patch.config {
        if row.builtin() {
            return Err(AppError::bad_request(
                "backend_builtin",
                "The configuration of the built-in backend cannot be changed",
            ));
        }
        let kind = kind::find(&row.kind).ok_or_else(|| unknown_kind(&row.kind))?;
        // Unreadable stored config: secrets must be entered again.
        let stored = row.config_map().unwrap_or_default();
        let carried =
            kind::carry_secrets(kind, &mut input, &row.id, &stored, &state.storage.key).map_err(invalid_config)?;
        let config = kind::validate(kind, &input).map_err(invalid_config)?;
        let instance = build(kind, config.clone(), state.storage.ctx.clone()).await.map_err(invalid_config)?;
        let sealed = kind::seal_secrets(kind, &row.id, &config, &carried, &stored, &state.storage.key);
        row.config = Value::Object(sealed).to_string();
        rebuilt = Some(Ok(instance));
    }

    if let Some(enabled) = patch.enabled {
        if !enabled && row.is_default {
            return Err(AppError::conflict(
                "backend_is_default",
                "The default backend cannot be disabled; choose another default first",
            ));
        }
        row.enabled = enabled;
    }

    let updated = sqlx::query("UPDATE storage_backends SET name = ?, config = ?, enabled = ? WHERE id = ?")
        .bind(&row.name)
        .bind(&row.config)
        .bind(row.enabled)
        .bind(&row.id)
        .execute(&state.db)
        .await;
    match updated {
        Ok(_) => {}
        Err(err) if is_unique_violation(&err) => return Err(name_taken(&row.name)),
        Err(err) => return Err(err.into()),
    }

    if !row.enabled {
        state.storage.set_live(&row.id, None);
    } else if let Some(live) = rebuilt {
        state.storage.set_live(&row.id, Some(live));
    } else if !was_enabled || patch.enabled == Some(true) {
        // Newly enabled, or re-enabled to retry a backend that failed to build.
        let live = build_row(&row, &state.storage.ctx, &state.storage.key).await;
        if let Err(err) = &live {
            tracing::warn!(backend = %row.id, name = %row.name, "storage backend unavailable: {err}");
        }
        state.storage.set_live(&row.id, Some(live));
    }
    tracing::info!(admin = %admin.username, backend = %row.id, name = %row.name, "storage backend updated");
    let usage = usage(&state.db).await?;
    Ok(Json(info(&state.storage, &row, &usage)))
}

async fn make_default(
    State(state): State<AppState>,
    AdminUser(admin): AdminUser,
    path: Result<Path<String>, PathRejection>,
) -> AppResult<Json<Value>> {
    let Path(id) = path?;
    let _serialized = state.storage.admin.lock().await;
    let mut row = find_row(&state, &id).await?;
    if state.storage.status(&row).0 != "ok" {
        return Err(AppError::conflict(
            "backend_unavailable",
            format!("Backend \"{}\" must be enabled and working to become the default", row.name),
        ));
    }
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query("UPDATE storage_backends SET is_default = 0 WHERE is_default = 1 AND id <> ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE storage_backends SET is_default = 1 WHERE id = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    state.storage.set_default(&id);
    row.is_default = true;
    tracing::info!(admin = %admin.username, backend = %row.id, name = %row.name, "default storage backend changed");
    let usage = usage(&state.db).await?;
    Ok(Json(info(&state.storage, &row, &usage)))
}

async fn remove(
    State(state): State<AppState>,
    AdminUser(admin): AdminUser,
    path: Result<Path<String>, PathRejection>,
) -> AppResult<StatusCode> {
    let Path(id) = path?;
    let _serialized = state.storage.admin.lock().await;
    // The usage check and the delete happen under one write lock: no row can start using it in between.
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let row: BackendRow = sqlx::query_as("SELECT * FROM storage_backends WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(backend_not_found)?;
    if row.builtin() {
        return Err(AppError::conflict("backend_builtin", "The built-in backend cannot be deleted"));
    }
    if row.is_default {
        return Err(AppError::conflict(
            "backend_is_default",
            "The default backend cannot be deleted; choose another default first",
        ));
    }
    let files: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM files WHERE backend = ?")
        .bind(&id)
        .fetch_one(&mut *tx)
        .await?;
    let uploads: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM uploads WHERE backend = ?")
        .bind(&id)
        .fetch_one(&mut *tx)
        .await?;
    if files > 0 || uploads > 0 {
        return Err(AppError::conflict(
            "backend_in_use",
            format!(
                "Backend \"{}\" still holds {files} file(s) and {uploads} upload(s) in progress; delete them first",
                row.name
            ),
        ));
    }
    // Deletions still journaled for this backend can no longer be carried out without it.
    sqlx::query("DELETE FROM pending_deletes WHERE backend = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM storage_backends WHERE id = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    state.storage.set_live(&id, None);
    tracing::info!(admin = %admin.username, backend = %id, name = %row.name, "storage backend deleted");
    Ok(StatusCode::NO_CONTENT)
}

/// Probe against the saved configuration (built fresh, so disabled or failing backends can be tested too).
async fn test_saved(
    State(state): State<AppState>,
    _admin: AdminUser,
    path: Result<Path<String>, PathRejection>,
    headers: HeaderMap,
) -> AppResult<Json<TestResult>> {
    let Path(id) = path?;
    let row = find_row(&state, &id).await?;
    let Some(kind) = kind::find(&row.kind) else {
        return Ok(Json(TestResult::failed("config", format!("Unknown storage kind \"{}\"", row.kind))));
    };
    let opened = row
        .config_map()
        .and_then(|stored| kind::open_secrets(kind, &row.id, &stored, &state.storage.key));
    let config = match opened {
        Ok(config) => config,
        Err(err) => return Ok(Json(TestResult::failed("config", err))),
    };
    let origin = public_base_url(&state, &headers);
    Ok(Json(probe_config(kind, config, &state.storage, &origin).await))
}

/// Probe an unsaved configuration; `id` names an existing backend whose stored secrets fill omitted secret fields.
async fn test_unsaved(
    State(state): State<AppState>,
    _admin: AdminUser,
    headers: HeaderMap,
    payload: Result<Json<TestBody>, JsonRejection>,
) -> AppResult<Json<TestResult>> {
    let Json(body) = payload?;
    let kind = kind::find(&body.kind).ok_or_else(|| unknown_kind(&body.kind))?;
    let mut input = body.config.unwrap_or_default();
    if let Some(id) = &body.id {
        let row = find_row(&state, id).await?;
        if row.kind == kind.id {
            let stored = row.config_map().unwrap_or_default();
            if let Err(err) = kind::carry_secrets(kind, &mut input, &row.id, &stored, &state.storage.key) {
                return Ok(Json(TestResult::failed("config", err)));
            }
        }
    }
    let config = match kind::validate(kind, &input) {
        Ok(config) => config,
        Err(err) => return Ok(Json(TestResult::failed("config", err))),
    };
    let origin = public_base_url(&state, &headers);
    Ok(Json(probe_config(kind, config, &state.storage, &origin).await))
}

async fn probe_config(kind: &'static Kind, config: Map<String, Value>, storage: &Storage, origin: &str) -> TestResult {
    let ctx = super::BuildCtx { probe: true, ..storage.ctx.clone() };
    match build(kind, config, ctx).await {
        Ok(instance) => probe::run(instance, origin).await,
        Err(err) => TestResult::failed("build", err),
    }
}

/// Adds a CORS rule for the public origin to the bucket of a saved backend, keeping every existing
/// rule. `applied: false` carries the error and the rule to paste into the provider's dashboard.
async fn apply_cors(
    State(state): State<AppState>,
    AdminUser(admin): AdminUser,
    path: Result<Path<String>, PathRejection>,
    headers: HeaderMap,
) -> AppResult<Json<CorsApply>> {
    let Path(id) = path?;
    let row = find_row(&state, &id).await?;
    let kind = kind::find(&row.kind).ok_or_else(|| unknown_kind(&row.kind))?;
    let unavailable = |err: String| AppError::conflict("backend_unavailable", err);
    let config = row
        .config_map()
        .and_then(|stored| kind::open_secrets(kind, &row.id, &stored, &state.storage.key))
        .map_err(unavailable)?;
    let instance = build(kind, config, state.storage.ctx.clone()).await.map_err(unavailable)?;
    let origin = public_base_url(&state, &headers);
    let result = instance.apply_cors(&origin).await.ok_or_else(|| {
        AppError::conflict("cors_not_applicable", "This backend has no direct browser uploads, so it needs no CORS rule")
    })?;
    tracing::info!(
        admin = %admin.username,
        backend = %row.id,
        origin = %origin,
        applied = result.applied,
        "storage backend CORS rule requested"
    );
    Ok(Json(result))
}

/// `BackendInfo` of the admin API.
fn info(storage: &Storage, row: &BackendRow, usage: &HashMap<String, Usage>) -> Value {
    let kind = kind::find(&row.kind);
    let (config, secrets_set) = match row.config_map() {
        Ok(config) => kind::masked(kind, &config),
        Err(_) => (Value::Object(Map::new()), Vec::new()),
    };
    let (status, error) = storage.status(row);
    let usage = usage.get(&row.id).copied().unwrap_or_default();
    json!({
        "id": row.id,
        "kind": row.kind,
        "kind_label": kind.map_or(row.kind.as_str(), |kind| kind.label),
        "name": row.name,
        "enabled": row.enabled,
        "is_default": row.is_default,
        "builtin": row.builtin(),
        "status": status,
        "error": error,
        "config": config,
        "secrets_set": secrets_set,
        "usage": {
            "file_count": usage.file_count,
            "total_bytes": usage.total_bytes,
            "uploads_in_progress": usage.uploads_in_progress,
        },
        "created_at": row.created_at,
    })
}

/// Files and in-progress uploads per backend id.
async fn usage(db: &sqlx::SqlitePool) -> AppResult<HashMap<String, Usage>> {
    let mut usage: HashMap<String, Usage> = HashMap::new();
    let files = sqlx::query_as::<_, (String, i64, i64)>(
        "SELECT backend, COUNT(*), COALESCE(SUM(size), 0) FROM files GROUP BY backend",
    )
    .fetch_all(db)
    .await?;
    for (backend, file_count, total_bytes) in files {
        let entry = usage.entry(backend).or_default();
        entry.file_count = file_count;
        entry.total_bytes = total_bytes;
    }
    let uploads = sqlx::query_as::<_, (String, i64)>("SELECT backend, COUNT(*) FROM uploads GROUP BY backend")
        .fetch_all(db)
        .await?;
    for (backend, count) in uploads {
        usage.entry(backend).or_default().uploads_in_progress = count;
    }
    Ok(usage)
}

async fn find_row(state: &AppState, id: &str) -> AppResult<BackendRow> {
    sqlx::query_as("SELECT * FROM storage_backends WHERE id = ?")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(backend_not_found)
}

async fn ensure_name_free(state: &AppState, name: &str, except_id: &str) -> AppResult<()> {
    let taken: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM storage_backends WHERE name = ? COLLATE NOCASE AND id <> ?")
        .bind(name)
        .bind(except_id)
        .fetch_one(&state.db)
        .await?;
    if taken > 0 { Err(name_taken(name)) } else { Ok(()) }
}

fn valid_name(name: &str) -> AppResult<String> {
    let name = name.trim();
    let chars = name.chars().count();
    if chars == 0 || chars > MAX_NAME_CHARS || name.chars().any(char::is_control) {
        return Err(AppError::bad_request(
            "invalid_name",
            format!("Name must be 1–{MAX_NAME_CHARS} characters without control characters"),
        ));
    }
    Ok(name.to_owned())
}

fn is_unique_violation(err: &sqlx::Error) -> bool {
    err.as_database_error().is_some_and(|e| e.is_unique_violation())
}

fn name_taken(name: &str) -> AppError {
    AppError::conflict("name_taken", format!("A storage backend named \"{name}\" already exists"))
}

fn unknown_kind(kind: &str) -> AppError {
    AppError::bad_request("unknown_kind", format!("Unknown storage kind \"{kind}\""))
}

fn invalid_config(message: String) -> AppError {
    AppError::bad_request("invalid_config", message)
}

fn backend_not_found() -> AppError {
    AppError::not_found("Storage backend not found")
}
