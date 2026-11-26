//! Browsing, folder/file management, downloads and previews.

mod preview;
mod serve;

pub use preview::preview_file;
pub use serve::{head_file, serve_file};

use std::collections::HashSet;

use axum::extract::rejection::{JsonRejection, PathRejection, QueryRejection};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, SqlitePool};

use crate::auth::{AdminUser, AuthUser};
use crate::error::{AppError, AppResult};
use crate::models::{FileRow, FolderRow};
use crate::state::AppState;
use crate::util::{double_option, new_id, now};

const SEARCH_LIMIT: i64 = 200;
/// Highest `name (n).ext` suffix tried before giving up.
const MAX_NAME_SUFFIX: u32 = 10_000;
/// Deepest allowed folder nesting (a root-level folder has depth 1).
pub(crate) const MAX_DEPTH: i64 = 64;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/fs", get(listing))
        .route("/api/fs/search", get(search))
        .route("/api/fs/delete", post(bulk_delete))
        .route("/api/folders", post(create_folder))
        .route("/api/folders/{id}", patch(update_folder).delete(delete_folder))
        .route("/api/files/{id}", get(get_file).patch(update_file).delete(delete_file))
        .route("/api/files/{id}/verify", post(verify_file))
        .route("/api/files/{id}/download", get(download_file).head(head_download))
        .route("/api/files/{id}/preview", get(preview_handler))
        .route("/api/preview/theme.css", get(preview::theme_css))
        .route("/api/admin/files", get(admin_files))
}

// ---------------------------------------------------------------------------------------------
// Shared helpers (also used by the upload module)

/// Names: 1–255 chars, no `/`, `\`, control chars, not `.`/`..`.
pub(crate) fn valid_name(name: &str) -> bool {
    let len = name.chars().count();
    (1..=255).contains(&len)
        && name != "."
        && name != ".."
        && !name.chars().any(|c| c == '/' || c == '\\' || c.is_control())
}

fn check_name(name: &str) -> AppResult<()> {
    if valid_name(name) {
        Ok(())
    } else {
        Err(AppError::bad_request(
            "invalid_name",
            "Names must be 1-255 characters without '/', '\\' or control characters, and not '.' or '..'",
        ))
    }
}

/// Content type derived from the file name.
pub(crate) fn mime_for(name: &str) -> String {
    mime_guess::from_path(name).first_or_octet_stream().to_string()
}

pub(crate) fn is_unique_violation(err: &sqlx::Error) -> bool {
    err.as_database_error().is_some_and(|e| e.is_unique_violation())
}

fn name_conflict(name: &str) -> AppError {
    AppError::conflict("name_conflict", format!("An item named \"{name}\" already exists here"))
}

pub(crate) async fn owned_folder_exists(conn: &mut SqliteConnection, owner_id: &str, folder_id: &str) -> AppResult<bool> {
    let found = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM folders WHERE id = ? AND owner_id = ?")
        .bind(folder_id)
        .bind(owner_id)
        .fetch_one(&mut *conn)
        .await?;
    Ok(found > 0)
}

pub(crate) async fn find_folder(
    conn: &mut SqliteConnection,
    owner_id: &str,
    parent_id: Option<&str>,
    name: &str,
) -> AppResult<Option<String>> {
    Ok(sqlx::query_scalar::<_, String>("SELECT id FROM folders WHERE owner_id = ? AND parent_id IS ? AND name = ?")
        .bind(owner_id)
        .bind(parent_id)
        .bind(name)
        .fetch_optional(&mut *conn)
        .await?)
}

/// Whether a file or folder named `name` exists in `parent_id` (ignoring the item `exclude_id`).
pub(crate) async fn name_taken(
    conn: &mut SqliteConnection,
    owner_id: &str,
    parent_id: Option<&str>,
    name: &str,
    exclude_id: Option<&str>,
) -> AppResult<bool> {
    let taken = sqlx::query_scalar::<_, i64>(
        "SELECT EXISTS(SELECT 1 FROM files WHERE owner_id = ? AND folder_id IS ? AND name = ? AND id IS NOT ?) \
         OR EXISTS(SELECT 1 FROM folders WHERE owner_id = ? AND parent_id IS ? AND name = ? AND id IS NOT ?)",
    )
    .bind(owner_id)
    .bind(parent_id)
    .bind(name)
    .bind(exclude_id)
    .bind(owner_id)
    .bind(parent_id)
    .bind(name)
    .bind(exclude_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(taken != 0)
}

/// `name`, or the first free `stem (n).ext` in the folder.
pub(crate) async fn unique_name(
    conn: &mut SqliteConnection,
    owner_id: &str,
    parent_id: Option<&str>,
    name: &str,
) -> AppResult<String> {
    if !name_taken(conn, owner_id, parent_id, name, None).await? {
        return Ok(name.to_owned());
    }
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => name.split_at(dot),
        _ => (name, ""),
    };
    for n in 1..=MAX_NAME_SUFFIX {
        let candidate = format!("{stem} ({n}){ext}");
        if !name_taken(conn, owner_id, parent_id, &candidate, None).await? {
            return Ok(candidate);
        }
    }
    Err(name_conflict(name))
}

pub(crate) async fn used_bytes_conn(conn: &mut SqliteConnection, user_id: &str) -> AppResult<i64> {
    Ok(sqlx::query_scalar::<_, i64>(
        "SELECT (SELECT COALESCE(SUM(size), 0) FROM files WHERE owner_id = ?) \
         + (SELECT COALESCE(SUM(size), 0) FROM uploads WHERE owner_id = ?)",
    )
    .bind(user_id)
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// Sum of `files.size` plus `uploads.size` (in-progress reservations) for the user.
pub async fn used_bytes(db: &SqlitePool, user_id: &str) -> AppResult<i64> {
    let mut conn = db.acquire().await?;
    used_bytes_conn(&mut conn, user_id).await
}

fn like_pattern(q: &str) -> String {
    let mut pattern = String::with_capacity(q.len() + 2);
    pattern.push('%');
    for c in q.chars() {
        if matches!(c, '%' | '_' | '\\') {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern.push('%');
    pattern
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|v| !v.trim().is_empty())
}

/// Stored objects whose rows are being deleted; removed from storage after the commit.
#[derive(Default)]
struct Doomed {
    files: Vec<(String, String)>,
    uploads: Vec<(String, String, Option<String>)>,
}

impl Doomed {
    /// Collect everything stored under the folder subtree rooted at `folder_id`.
    async fn collect_subtree(&mut self, conn: &mut SqliteConnection, folder_id: &str) -> AppResult<()> {
        let files = sqlx::query_as::<_, (String, String)>(
            "WITH RECURSIVE sub(id) AS (SELECT ? UNION SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id) \
             SELECT backend, id FROM files WHERE folder_id IN (SELECT id FROM sub)",
        )
        .bind(folder_id)
        .fetch_all(&mut *conn)
        .await?;
        let uploads = sqlx::query_as::<_, (String, String, Option<String>)>(
            "WITH RECURSIVE sub(id) AS (SELECT ? UNION SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id) \
             SELECT backend, id, backend_upload_id FROM uploads WHERE folder_id IN (SELECT id FROM sub)",
        )
        .bind(folder_id)
        .fetch_all(&mut *conn)
        .await?;
        self.files.extend(files);
        self.uploads.extend(uploads);
        Ok(())
    }

    /// Removes the objects from storage; detached so a dropped connection cannot cut it short.
    async fn cleanup(self, state: &AppState) {
        let state = state.clone();
        if let Err(e) = tokio::spawn(async move { self.discard(&state).await }).await {
            tracing::error!("storage cleanup task failed: {e}");
        }
    }

    async fn discard(self, state: &AppState) {
        let mut seen = HashSet::new();
        for (backend, id) in self.files {
            if seen.insert(id.clone()) {
                if let Err(e) = state.storage.delete(&backend, &id).await {
                    tracing::warn!(file = %id, "failed to delete stored object: {e}");
                }
            }
        }
        for (backend, id, session) in self.uploads {
            if seen.insert(id.clone()) {
                crate::upload::abort_orphaned(state, &backend, &id, session.as_deref()).await;
            }
        }
    }
}

/// Removes all blobs, unfinished uploads, and files/uploads/folders/shares rows of the user.
/// The caller deletes the user row.
pub async fn purge_user_data(state: &AppState, user_id: &str) -> AppResult<()> {
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let doomed = Doomed {
        files: sqlx::query_as::<_, (String, String)>("SELECT backend, id FROM files WHERE owner_id = ?")
            .bind(user_id)
            .fetch_all(&mut *tx)
            .await?,
        uploads: sqlx::query_as::<_, (String, String, Option<String>)>(
            "SELECT backend, id, backend_upload_id FROM uploads WHERE owner_id = ?",
        )
        .bind(user_id)
        .fetch_all(&mut *tx)
        .await?,
    };
    for sql in [
        "DELETE FROM shares WHERE owner_id = ?",
        "DELETE FROM files WHERE owner_id = ?",
        "DELETE FROM uploads WHERE owner_id = ?",
        "DELETE FROM folders WHERE owner_id = ?",
    ] {
        sqlx::query(sql).bind(user_id).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    doomed.cleanup(state).await;
    Ok(())
}

/// File visible to `user`: own, or any when admin. Others get 404.
async fn visible_file(state: &AppState, user: &AuthUser, id: &str) -> AppResult<FileRow> {
    sqlx::query_as::<_, FileRow>("SELECT * FROM files WHERE id = ?")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .filter(|f| f.owner_id == user.id || user.is_admin())
        .ok_or_else(|| AppError::not_found("File not found"))
}

/// Number of folders on the chain from the root down to `folder_id` (0 for the root itself).
pub(crate) async fn folder_depth(conn: &mut SqliteConnection, folder_id: Option<&str>) -> AppResult<i64> {
    let Some(folder_id) = folder_id else {
        return Ok(0);
    };
    Ok(sqlx::query_scalar::<_, i64>(
        "WITH RECURSIVE chain(id, parent_id, depth) AS ( \
           SELECT id, parent_id, 1 FROM folders WHERE id = ? \
           UNION ALL \
           SELECT f.id, f.parent_id, c.depth + 1 FROM folders f JOIN chain c ON f.id = c.parent_id \
           WHERE c.depth < 10000) \
         SELECT COALESCE(MAX(depth), 0) FROM chain",
    )
    .bind(folder_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// Levels in the subtree rooted at `folder_id`, counting the folder itself.
async fn subtree_height(conn: &mut SqliteConnection, folder_id: &str) -> AppResult<i64> {
    Ok(sqlx::query_scalar::<_, i64>(
        "WITH RECURSIVE sub(id, level) AS ( \
           SELECT ?, 1 \
           UNION ALL \
           SELECT f.id, s.level + 1 FROM folders f JOIN sub s ON f.parent_id = s.id WHERE s.level < 10000) \
         SELECT COALESCE(MAX(level), 1) FROM sub",
    )
    .bind(folder_id)
    .fetch_one(&mut *conn)
    .await?)
}

async fn is_in_subtree(conn: &mut SqliteConnection, root_id: &str, candidate_id: &str) -> AppResult<bool> {
    let found = sqlx::query_scalar::<_, i64>(
        "WITH RECURSIVE sub(id) AS (SELECT ? UNION SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id) \
         SELECT COUNT(*) FROM sub WHERE id = ?",
    )
    .bind(root_id)
    .bind(candidate_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(found > 0)
}

// ---------------------------------------------------------------------------------------------
// Browse

#[derive(Deserialize)]
struct ListingQuery {
    folder_id: Option<String>,
}

#[derive(Serialize, sqlx::FromRow)]
struct Crumb {
    id: String,
    name: String,
}

#[derive(Serialize)]
struct Listing {
    folder: Option<FolderRow>,
    breadcrumbs: Vec<Crumb>,
    folders: Vec<FolderRow>,
    files: Vec<FileRow>,
}

async fn listing(
    State(state): State<AppState>,
    user: AuthUser,
    query: Result<Query<ListingQuery>, QueryRejection>,
) -> AppResult<Json<Listing>> {
    let Query(query) = query?;
    let folder_id = non_empty(query.folder_id);
    let (folder, breadcrumbs) = match folder_id.as_deref() {
        Some(id) => {
            let folder = sqlx::query_as::<_, FolderRow>("SELECT * FROM folders WHERE id = ? AND owner_id = ?")
                .bind(id)
                .bind(&user.id)
                .fetch_optional(&state.db)
                .await?
                .ok_or_else(|| AppError::not_found("Folder not found"))?;
            let crumbs = sqlx::query_as::<_, Crumb>(
                "WITH RECURSIVE chain(id, parent_id, name, depth) AS ( \
                   SELECT id, parent_id, name, 0 FROM folders WHERE id = ? \
                   UNION ALL \
                   SELECT f.id, f.parent_id, f.name, c.depth + 1 FROM folders f JOIN chain c ON f.id = c.parent_id \
                   WHERE c.depth < 10000) \
                 SELECT id, name FROM chain ORDER BY depth DESC",
            )
            .bind(id)
            .fetch_all(&state.db)
            .await?;
            (Some(folder), crumbs)
        }
        None => (None, Vec::new()),
    };
    let folders = sqlx::query_as::<_, FolderRow>(
        "SELECT * FROM folders WHERE owner_id = ? AND parent_id IS ? ORDER BY name COLLATE NOCASE, name",
    )
    .bind(&user.id)
    .bind(folder_id.as_deref())
    .fetch_all(&state.db)
    .await?;
    let files = sqlx::query_as::<_, FileRow>(
        "SELECT * FROM files WHERE owner_id = ? AND folder_id IS ? ORDER BY name COLLATE NOCASE, name",
    )
    .bind(&user.id)
    .bind(folder_id.as_deref())
    .fetch_all(&state.db)
    .await?;
    Ok(Json(Listing { folder, breadcrumbs, folders, files }))
}

#[derive(Deserialize)]
struct SearchQuery {
    #[serde(default)]
    q: String,
}

async fn search(
    State(state): State<AppState>,
    user: AuthUser,
    query: Result<Query<SearchQuery>, QueryRejection>,
) -> AppResult<Json<serde_json::Value>> {
    let Query(query) = query?;
    let q = query.q.trim();
    if q.is_empty() {
        return Ok(Json(serde_json::json!({ "folders": [], "files": [] })));
    }
    let pattern = like_pattern(q);
    let folders = sqlx::query_as::<_, FolderRow>(
        r"SELECT * FROM folders WHERE owner_id = ? AND name LIKE ? ESCAPE '\' ORDER BY name COLLATE NOCASE, name LIMIT ?",
    )
    .bind(&user.id)
    .bind(&pattern)
    .bind(SEARCH_LIMIT)
    .fetch_all(&state.db)
    .await?;
    let files = sqlx::query_as::<_, FileRow>(
        r"SELECT * FROM files WHERE owner_id = ? AND name LIKE ? ESCAPE '\' ORDER BY name COLLATE NOCASE, name LIMIT ?",
    )
    .bind(&user.id)
    .bind(&pattern)
    .bind(SEARCH_LIMIT)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(serde_json::json!({ "folders": folders, "files": files })))
}

#[derive(Deserialize)]
struct BulkDelete {
    #[serde(default)]
    file_ids: Vec<String>,
    #[serde(default)]
    folder_ids: Vec<String>,
}

async fn bulk_delete(
    State(state): State<AppState>,
    user: AuthUser,
    body: Result<Json<BulkDelete>, JsonRejection>,
) -> AppResult<StatusCode> {
    let Json(req) = body?;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let mut doomed = Doomed::default();
    for id in &req.file_ids {
        let backend = sqlx::query_scalar::<_, String>("SELECT backend FROM files WHERE id = ? AND owner_id = ?")
            .bind(id)
            .bind(&user.id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| AppError::not_found("File not found"))?;
        doomed.files.push((backend, id.clone()));
    }
    for id in &req.folder_ids {
        if !owned_folder_exists(&mut tx, &user.id, id).await? {
            return Err(AppError::not_found("Folder not found"));
        }
    }
    for id in &req.folder_ids {
        doomed.collect_subtree(&mut tx, id).await?;
        sqlx::query("DELETE FROM folders WHERE id = ?").bind(id).execute(&mut *tx).await?;
    }
    for id in &req.file_ids {
        sqlx::query("DELETE FROM files WHERE id = ?").bind(id).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    doomed.cleanup(&state).await;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------------------------
// Folders

#[derive(Deserialize)]
struct CreateFolder {
    #[serde(default)]
    parent_id: Option<String>,
    name: String,
}

async fn create_folder(
    State(state): State<AppState>,
    user: AuthUser,
    body: Result<Json<CreateFolder>, JsonRejection>,
) -> AppResult<(StatusCode, Json<FolderRow>)> {
    let Json(req) = body?;
    check_name(&req.name)?;
    let parent_id = non_empty(req.parent_id);
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(parent) = parent_id.as_deref() {
        if !owned_folder_exists(&mut tx, &user.id, parent).await? {
            return Err(AppError::not_found("Parent folder not found"));
        }
    }
    if folder_depth(&mut tx, parent_id.as_deref()).await? + 1 > MAX_DEPTH {
        return Err(AppError::bad_request("invalid_name", "folder nesting too deep"));
    }
    if name_taken(&mut tx, &user.id, parent_id.as_deref(), &req.name, None).await? {
        return Err(name_conflict(&req.name));
    }
    let folder = FolderRow { id: new_id(), owner_id: user.id.clone(), parent_id, name: req.name, created_at: now() };
    sqlx::query("INSERT INTO folders (id, owner_id, parent_id, name, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(&folder.id)
        .bind(&folder.owner_id)
        .bind(folder.parent_id.as_deref())
        .bind(&folder.name)
        .bind(folder.created_at)
        .execute(&mut *tx)
        .await
        .map_err(|e| if is_unique_violation(&e) { name_conflict(&folder.name) } else { e.into() })?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(folder)))
}

#[derive(Deserialize)]
struct UpdateFolder {
    #[serde(default)]
    name: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    parent_id: Option<Option<String>>,
}

async fn update_folder(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
    body: Result<Json<UpdateFolder>, JsonRejection>,
) -> AppResult<Json<FolderRow>> {
    let Path(id) = path?;
    let Json(req) = body?;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let folder = sqlx::query_as::<_, FolderRow>("SELECT * FROM folders WHERE id = ? AND owner_id = ?")
        .bind(&id)
        .bind(&user.id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| AppError::not_found("Folder not found"))?;
    let name = req.name.unwrap_or_else(|| folder.name.clone());
    check_name(&name)?;
    let parent_id = match req.parent_id {
        Some(target) => non_empty(target),
        None => folder.parent_id.clone(),
    };
    if let Some(parent) = parent_id.as_deref() {
        if !owned_folder_exists(&mut tx, &user.id, parent).await? {
            return Err(AppError::not_found("Target folder not found"));
        }
        if is_in_subtree(&mut tx, &folder.id, parent).await? {
            return Err(AppError::bad_request("invalid_move", "A folder cannot be moved into itself or a descendant"));
        }
    }
    if parent_id != folder.parent_id {
        let depth = folder_depth(&mut tx, parent_id.as_deref()).await?;
        let height = subtree_height(&mut tx, &folder.id).await?;
        if depth + height > MAX_DEPTH {
            return Err(AppError::bad_request("invalid_move", "folder nesting too deep"));
        }
    }
    if name_taken(&mut tx, &user.id, parent_id.as_deref(), &name, Some(&folder.id)).await? {
        return Err(name_conflict(&name));
    }
    sqlx::query("UPDATE folders SET name = ?, parent_id = ? WHERE id = ?")
        .bind(&name)
        .bind(parent_id.as_deref())
        .bind(&folder.id)
        .execute(&mut *tx)
        .await
        .map_err(|e| if is_unique_violation(&e) { name_conflict(&name) } else { e.into() })?;
    tx.commit().await?;
    Ok(Json(FolderRow { name, parent_id, ..folder }))
}

async fn delete_folder(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
) -> AppResult<StatusCode> {
    let Path(id) = path?;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    if !owned_folder_exists(&mut tx, &user.id, &id).await? {
        return Err(AppError::not_found("Folder not found"));
    }
    let mut doomed = Doomed::default();
    doomed.collect_subtree(&mut tx, &id).await?;
    sqlx::query("DELETE FROM folders WHERE id = ?").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    doomed.cleanup(&state).await;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------------------------
// Files

async fn get_file(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
) -> AppResult<Json<FileRow>> {
    let Path(id) = path?;
    Ok(Json(visible_file(&state, &user, &id).await?))
}

#[derive(Deserialize)]
struct UpdateFile {
    #[serde(default)]
    name: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    folder_id: Option<Option<String>>,
}

async fn update_file(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
    body: Result<Json<UpdateFile>, JsonRejection>,
) -> AppResult<Json<FileRow>> {
    let Path(id) = path?;
    let Json(req) = body?;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let file = sqlx::query_as::<_, FileRow>("SELECT * FROM files WHERE id = ? AND owner_id = ?")
        .bind(&id)
        .bind(&user.id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| AppError::not_found("File not found"))?;
    let name = req.name.unwrap_or_else(|| file.name.clone());
    check_name(&name)?;
    let folder_id = match req.folder_id {
        Some(target) => non_empty(target),
        None => file.folder_id.clone(),
    };
    if let Some(folder) = folder_id.as_deref() {
        if !owned_folder_exists(&mut tx, &user.id, folder).await? {
            return Err(AppError::not_found("Target folder not found"));
        }
    }
    if name_taken(&mut tx, &user.id, folder_id.as_deref(), &name, Some(&file.id)).await? {
        return Err(name_conflict(&name));
    }
    let mime = if name == file.name { file.mime.clone() } else { mime_for(&name) };
    sqlx::query("UPDATE files SET name = ?, folder_id = ?, mime = ? WHERE id = ?")
        .bind(&name)
        .bind(folder_id.as_deref())
        .bind(&mime)
        .bind(&file.id)
        .execute(&mut *tx)
        .await
        .map_err(|e| if is_unique_violation(&e) { name_conflict(&name) } else { e.into() })?;
    tx.commit().await?;
    Ok(Json(FileRow { name, folder_id, mime, ..file }))
}

async fn delete_file(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
) -> AppResult<StatusCode> {
    let Path(id) = path?;
    let file = visible_file(&state, &user, &id).await?;
    delete_file_row(&state, &file).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Deletes a file's row (its shares go with it) and then its stored object. No authorization check.
pub async fn delete_file_row(state: &AppState, file: &FileRow) -> AppResult<()> {
    let deleted = sqlx::query("DELETE FROM files WHERE id = ?").bind(&file.id).execute(&state.db).await?;
    if deleted.rows_affected() == 0 {
        return Err(AppError::not_found("File not found"));
    }
    if let Err(e) = state.storage.delete(&file.backend, &file.id).await {
        tracing::warn!(file = %file.id, "failed to delete stored object: {e}");
    }
    Ok(())
}

async fn verify_file(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
) -> AppResult<(StatusCode, Json<FileRow>)> {
    let Path(id) = path?;
    let file = visible_file(&state, &user, &id).await?;
    sqlx::query("UPDATE files SET status = 'verifying' WHERE id = ?").bind(&file.id).execute(&state.db).await?;
    state.transfer.enqueue_verify(&file.id);
    Ok((StatusCode::ACCEPTED, Json(FileRow { status: "verifying".to_owned(), ..file })))
}

#[derive(Deserialize)]
struct DownloadQuery {
    inline: Option<String>,
}

/// The file behind a download request plus its effective `inline` flag; 409 for corrupt files.
async fn downloadable(
    state: &AppState,
    user: &AuthUser,
    path: Result<Path<String>, PathRejection>,
    query: Result<Query<DownloadQuery>, QueryRejection>,
) -> AppResult<(FileRow, bool)> {
    let Path(id) = path?;
    let Query(query) = query?;
    let file = visible_file(state, user, &id).await?;
    if file.status == "corrupt" {
        return Err(AppError::conflict("file_corrupt", "This file failed integrity verification"));
    }
    let inline = matches!(query.inline.as_deref(), Some("1" | "true"));
    Ok((file, inline))
}

async fn download_file(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
    query: Result<Query<DownloadQuery>, QueryRejection>,
    headers: HeaderMap,
) -> AppResult<Response> {
    let (file, inline) = downloadable(&state, &user, path, query).await?;
    serve_file(&state, &file, &headers, inline, true).await
}

async fn head_download(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
    query: Result<Query<DownloadQuery>, QueryRejection>,
    headers: HeaderMap,
) -> AppResult<Response> {
    let (file, inline) = downloadable(&state, &user, path, query).await?;
    head_file(&state, &file, &headers, inline).await
}

async fn preview_handler(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
) -> AppResult<Response> {
    let Path(id) = path?;
    let file = visible_file(&state, &user, &id).await?;
    preview_file(&state, &file).await
}

// ---------------------------------------------------------------------------------------------
// Admin

#[derive(Deserialize)]
struct AdminFilesQuery {
    q: Option<String>,
    owner_id: Option<String>,
    status: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

#[derive(Serialize, sqlx::FromRow)]
struct AdminFile {
    #[sqlx(flatten)]
    #[serde(flatten)]
    file: FileRow,
    owner_username: String,
}

async fn admin_files(
    State(state): State<AppState>,
    AdminUser(_admin): AdminUser,
    query: Result<Query<AdminFilesQuery>, QueryRejection>,
) -> AppResult<Json<serde_json::Value>> {
    let Query(query) = query?;
    let pattern = non_empty(query.q).map(|q| like_pattern(q.trim()));
    let owner_id = non_empty(query.owner_id);
    let status = non_empty(query.status);
    let limit = query.limit.unwrap_or(100).clamp(1, 500);
    let offset = query.offset.unwrap_or(0).max(0);

    let items = sqlx::query_as::<_, AdminFile>(
        r"SELECT f.*, u.username AS owner_username FROM files f JOIN users u ON u.id = f.owner_id
          WHERE (? IS NULL OR f.owner_id = ?) AND (? IS NULL OR f.status = ?) AND (? IS NULL OR f.name LIKE ? ESCAPE '\')
          ORDER BY f.created_at DESC, f.id DESC LIMIT ? OFFSET ?",
    )
    .bind(owner_id.as_deref())
    .bind(owner_id.as_deref())
    .bind(status.as_deref())
    .bind(status.as_deref())
    .bind(pattern.as_deref())
    .bind(pattern.as_deref())
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.db)
    .await?;
    let total = sqlx::query_scalar::<_, i64>(
        r"SELECT COUNT(*) FROM files f
          WHERE (? IS NULL OR f.owner_id = ?) AND (? IS NULL OR f.status = ?) AND (? IS NULL OR f.name LIKE ? ESCAPE '\')",
    )
    .bind(owner_id.as_deref())
    .bind(owner_id.as_deref())
    .bind(status.as_deref())
    .bind(status.as_deref())
    .bind(pattern.as_deref())
    .bind(pattern.as_deref())
    .fetch_one(&state.db)
    .await?;
    Ok(Json(serde_json::json!({ "items": items, "total": total })))
}
