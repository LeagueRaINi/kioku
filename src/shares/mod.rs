//! Share links: owner management, admin overview, the public (logged-out) share endpoints, raw
//! links, ShareX deletion links, and custom link embeds.

mod embed;
mod public;
mod sharex;
mod unfurl;

pub use unfurl::{LinkPreview, PreviewMedia, link_preview};

use axum::Json;
use axum::Router;
use axum::extract::rejection::{JsonRejection, PathRejection, QueryRejection};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::Response;
use axum::routing::{delete, get, post};
use serde::{Deserialize, Serialize};

use crate::auth::{AdminUser, AuthUser};
use crate::error::{AppError, AppResult};
use crate::models::{FolderRow, ShareRow};
use crate::settings::Settings;
use crate::state::AppState;
use crate::util;
use crate::zip::{ZipFilter, folder_zip_response};

/// Longest accepted share password (characters).
const MAX_PASSWORD_CHARS: usize = 256;
const SECONDS_PER_DAY: i64 = 86_400;
/// Characters of a share code (base62, ≈ 59.5 bits): `/s/<code>`, `/r/<code>.<ext>`. Links made
/// before codes existed carry 32 hex characters and keep working.
const SHARE_CODE_LEN: usize = 10;
/// Random bytes of a ShareX deletion token.
const DELETE_TOKEN_BYTES: usize = 24;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/shares", post(create_share).get(list_own_shares))
        .route("/api/shares/{id}", delete(delete_share))
        .route("/api/admin/shares", get(list_all_shares))
        .route("/api/folders/{id}/zip", get(owner_folder_zip))
        .route("/api/public/shares/{token}", get(public::metadata))
        .route("/api/public/shares/{token}/unlock", post(public::unlock))
        .route("/api/public/shares/{token}/fs", get(public::listing))
        .route("/api/public/shares/{token}/files/{file_id}/download", get(public::download))
        .route("/api/public/shares/{token}/files/{file_id}/preview", get(public::preview))
        .route("/api/public/shares/{token}/zip", get(public::zip))
        .route("/r/{token}", get(public::raw))
        .route("/r/{token}/{filename}", get(public::raw_named))
        .route("/api/sharex/delete/{delete_token}", get(sharex::confirm_page).post(sharex::delete_file))
        .route(
            "/api/embed-settings",
            get(embed::get_settings).put(embed::put_settings).delete(embed::delete_settings),
        )
        .route("/api/embed-settings/render", post(embed::render_preview))
        .route("/api/oembed", get(embed::oembed))
}

/// Site-relative raw link of a file share: `/r/<token>` plus the file's extension (`.png`) when it
/// is short and alphanumeric. The extension is cosmetic; chat apps and ShareX like seeing it.
pub fn raw_path(token: &str, file_name: &str) -> String {
    let ext = std::path::Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| (1..=16).contains(&e.len()) && e.bytes().all(|b| b.is_ascii_alphanumeric()));
    match ext {
        Some(ext) => format!("/r/{token}.{ext}"),
        None => format!("/r/{token}"),
    }
}

/// Stored form (`shares.delete_token_hash`) of a ShareX deletion token.
fn delete_token_hash(delete_token: &str) -> String {
    blake3::hash(delete_token.as_bytes()).to_hex().to_string()
}

/// Latest allowed expiry for a share created at `now`, when `max_share_days` is set.
fn max_expiry(settings: &Settings, now: i64) -> Option<i64> {
    (settings.max_share_days > 0).then(|| now.saturating_add(settings.max_share_days.saturating_mul(SECONDS_PER_DAY)))
}

/// Expiry for a new share: rejects past dates and dates beyond `max_share_days`; without a
/// requested date the maximum applies when one is configured.
fn resolve_expiry(settings: &Settings, now: i64, requested: Option<i64>) -> AppResult<Option<i64>> {
    match (requested, max_expiry(settings, now)) {
        (Some(at), _) if at <= now => Err(AppError::bad_request("invalid_expiry", "The expiry date is in the past")),
        (Some(at), Some(max)) if at > max => Err(AppError::bad_request(
            "invalid_expiry",
            format!("Shares may expire at most {} days from now", settings.max_share_days),
        )),
        (Some(at), _) => Ok(Some(at)),
        (None, max) => Ok(max),
    }
}

fn shares_disabled() -> AppError {
    AppError::forbidden("shares_disabled", "Public shares are disabled")
}

/// A share created for an API (ShareX) upload, with its deletion token in clear (returned once).
pub struct UploadShare {
    pub share: ShareRow,
    pub delete_token: String,
}

/// Password-less file share for an API upload, plus a deletion token (returned once, stored hashed
/// in `shares.delete_token_hash`). Same expiry rules as `POST /api/shares`; 403 `shares_disabled`
/// when public shares are off.
pub async fn create_upload_share(
    state: &AppState,
    owner_id: &str,
    file_id: &str,
    expires_at: Option<i64>,
) -> AppResult<UploadShare> {
    let settings = state.settings();
    if !settings.public_shares_enabled {
        return Err(shares_disabled());
    }
    let owned = sqlx::query_scalar::<_, i64>("SELECT 1 FROM files WHERE id = ?1 AND owner_id = ?2")
        .bind(file_id)
        .bind(owner_id)
        .fetch_optional(&state.db)
        .await?;
    if owned.is_none() {
        return Err(AppError::not_found("File not found"));
    }

    let now = util::now();
    // Clamped rather than rejected: lowering `max_share_days` must not break existing API tokens.
    let requested = match (expires_at, max_expiry(&settings, now)) {
        (Some(at), Some(max)) => Some(at.min(max)),
        (at, _) => at,
    };
    let expires_at = resolve_expiry(&settings, now, requested)?;
    let id = util::new_id();
    let token = util::new_code(SHARE_CODE_LEN);
    let delete_token = util::new_token(DELETE_TOKEN_BYTES);
    sqlx::query(
        "INSERT INTO shares (id, token, owner_id, file_id, folder_id, password_hash, expires_at, max_downloads, \
                             download_count, created_at, delete_token_hash) \
         VALUES (?1, ?2, ?3, ?4, NULL, NULL, ?5, NULL, 0, ?6, ?7)",
    )
    .bind(&id)
    .bind(&token)
    .bind(owner_id)
    .bind(file_id)
    .bind(expires_at)
    .bind(now)
    .bind(delete_token_hash(&delete_token))
    .execute(&state.db)
    .await?;

    let share = sqlx::query_as::<_, ShareRow>("SELECT * FROM shares WHERE id = ?1")
        .bind(&id)
        .fetch_one(&state.db)
        .await?;
    Ok(UploadShare { share, delete_token })
}

/// Builds a `SELECT` over shares joined with their owner and target; `$tail` adds WHERE/ORDER BY.
macro_rules! share_view_query {
    ($tail:literal) => {
        concat!(
            "SELECT s.id, s.token, s.file_id, s.folder_id, s.password_hash, s.expires_at, \
                    s.max_downloads, s.download_count, s.created_at, \
                    COALESCE(fi.name, fo.name) AS target_name, fi.size AS target_size, \
                    u.username AS owner_username \
             FROM shares s \
             JOIN users u ON u.id = s.owner_id \
             LEFT JOIN files fi ON fi.id = s.file_id \
             LEFT JOIN folders fo ON fo.id = s.folder_id ",
            $tail
        )
    };
}

#[derive(sqlx::FromRow)]
struct ShareViewRow {
    id: String,
    token: String,
    file_id: Option<String>,
    folder_id: Option<String>,
    password_hash: Option<String>,
    expires_at: Option<i64>,
    max_downloads: Option<i64>,
    download_count: i64,
    created_at: i64,
    target_name: Option<String>,
    target_size: Option<i64>,
    owner_username: String,
}

/// `Share` object of the API (§7); `owner_username` only in the admin listing.
#[derive(Serialize)]
struct ShareJson {
    id: String,
    token: String,
    url: String,
    /// Raw link for file shares without password, else null.
    raw_url: Option<String>,
    kind: &'static str,
    file_id: Option<String>,
    folder_id: Option<String>,
    name: String,
    size: Option<i64>,
    has_password: bool,
    expires_at: Option<i64>,
    max_downloads: Option<i64>,
    download_count: i64,
    created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    owner_username: Option<String>,
}

impl ShareViewRow {
    fn into_json(self, with_owner: bool) -> ShareJson {
        let kind = if self.file_id.is_some() { "file" } else { "folder" };
        let name = self.target_name.unwrap_or_default();
        ShareJson {
            url: format!("/s/{}", self.token),
            raw_url: (self.file_id.is_some() && self.password_hash.is_none()).then(|| raw_path(&self.token, &name)),
            id: self.id,
            token: self.token,
            kind,
            size: if self.file_id.is_some() { self.target_size } else { None },
            file_id: self.file_id,
            folder_id: self.folder_id,
            name,
            has_password: self.password_hash.is_some(),
            expires_at: self.expires_at,
            max_downloads: self.max_downloads,
            download_count: self.download_count,
            created_at: self.created_at,
            owner_username: with_owner.then_some(self.owner_username),
        }
    }
}

#[derive(Serialize)]
struct ShareList {
    items: Vec<ShareJson>,
    /// Shares matching the request, across all pages.
    total: i64,
}

#[derive(Deserialize)]
struct ShareListQuery {
    /// Admin listing only: substring of the target name or the owner's username.
    q: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

impl ShareListQuery {
    /// `(limit, offset)`: 100 per page unless given, at most 500.
    fn page(&self) -> (i64, i64) {
        (self.limit.unwrap_or(100).clamp(1, 500), self.offset.unwrap_or(0).max(0))
    }
}

#[derive(Deserialize)]
struct CreateShareBody {
    file_id: Option<String>,
    folder_id: Option<String>,
    password: Option<String>,
    expires_at: Option<i64>,
    max_downloads: Option<i64>,
}

async fn create_share(
    State(state): State<AppState>,
    user: AuthUser,
    body: Result<Json<CreateShareBody>, JsonRejection>,
) -> AppResult<(StatusCode, Json<ShareJson>)> {
    let Json(body) = body?;
    let settings = state.settings();
    if !settings.public_shares_enabled {
        return Err(shares_disabled());
    }

    let file_id = body.file_id.filter(|id| !id.is_empty());
    let folder_id = body.folder_id.filter(|id| !id.is_empty());
    match (&file_id, &folder_id) {
        (Some(id), None) => {
            let owned = sqlx::query_scalar::<_, i64>("SELECT 1 FROM files WHERE id = ?1 AND owner_id = ?2")
                .bind(id)
                .bind(&user.id)
                .fetch_optional(&state.db)
                .await?;
            if owned.is_none() {
                return Err(AppError::not_found("File not found"));
            }
        }
        (None, Some(id)) => {
            let owned = sqlx::query_scalar::<_, i64>("SELECT 1 FROM folders WHERE id = ?1 AND owner_id = ?2")
                .bind(id)
                .bind(&user.id)
                .fetch_optional(&state.db)
                .await?;
            if owned.is_none() {
                return Err(AppError::not_found("Folder not found"));
            }
            if body.max_downloads.is_some() {
                return Err(AppError::bad_request(
                    "invalid_max_downloads",
                    "A download limit is only available for file shares",
                ));
            }
        }
        _ => {
            return Err(AppError::bad_request("invalid_target", "Specify exactly one of file_id or folder_id"));
        }
    }

    if body.max_downloads.is_some_and(|max| max < 1) {
        return Err(AppError::bad_request("invalid_max_downloads", "The download limit must be at least 1"));
    }

    let now = util::now();
    let expires_at = resolve_expiry(&settings, now, body.expires_at)?;

    let password_hash = match body.password.filter(|p| !p.is_empty()) {
        Some(password) if password.chars().count() > MAX_PASSWORD_CHARS => {
            return Err(AppError::bad_request(
                "invalid_password",
                format!("Share passwords may be at most {MAX_PASSWORD_CHARS} characters"),
            ));
        }
        Some(password) => Some(crate::auth::hash_password(password).await?),
        None => None,
    };

    let id = util::new_id();
    let token = util::new_code(SHARE_CODE_LEN);
    sqlx::query(
        "INSERT INTO shares (id, token, owner_id, file_id, folder_id, password_hash, expires_at, max_downloads, \
                             download_count, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9)",
    )
    .bind(&id)
    .bind(&token)
    .bind(&user.id)
    .bind(&file_id)
    .bind(&folder_id)
    .bind(&password_hash)
    .bind(expires_at)
    .bind(body.max_downloads)
    .bind(now)
    .execute(&state.db)
    .await?;

    let row = sqlx::query_as::<_, ShareViewRow>(share_view_query!("WHERE s.id = ?1"))
        .bind(&id)
        .fetch_one(&state.db)
        .await?;
    Ok((StatusCode::CREATED, Json(row.into_json(false))))
}

async fn list_own_shares(
    State(state): State<AppState>,
    user: AuthUser,
    query: Result<Query<ShareListQuery>, QueryRejection>,
) -> AppResult<Json<ShareList>> {
    let Query(query) = query?;
    let (limit, offset) = query.page();
    let rows = sqlx::query_as::<_, ShareViewRow>(share_view_query!(
        "WHERE s.owner_id = ?1 ORDER BY s.created_at DESC, s.id DESC LIMIT ?2 OFFSET ?3"
    ))
    .bind(&user.id)
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.db)
    .await?;
    let total = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM shares WHERE owner_id = ?1")
        .bind(&user.id)
        .fetch_one(&state.db)
        .await?;
    Ok(Json(ShareList { items: rows.into_iter().map(|row| row.into_json(false)).collect(), total }))
}

async fn list_all_shares(
    State(state): State<AppState>,
    AdminUser(_): AdminUser,
    query: Result<Query<ShareListQuery>, QueryRejection>,
) -> AppResult<Json<ShareList>> {
    let Query(query) = query?;
    let (limit, offset) = query.page();
    let pattern = query.q.as_deref().map(str::trim).filter(|q| !q.is_empty()).map(util::like_pattern);
    let rows = sqlx::query_as::<_, ShareViewRow>(share_view_query!(
        "WHERE (?1 IS NULL OR COALESCE(fi.name, fo.name) LIKE ?1 ESCAPE '\\' OR u.username LIKE ?1 ESCAPE '\\') \
         ORDER BY s.created_at DESC, s.id DESC LIMIT ?2 OFFSET ?3"
    ))
    .bind(pattern.as_deref())
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.db)
    .await?;
    let total = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM shares s \
         JOIN users u ON u.id = s.owner_id \
         LEFT JOIN files fi ON fi.id = s.file_id \
         LEFT JOIN folders fo ON fo.id = s.folder_id \
         WHERE (?1 IS NULL OR COALESCE(fi.name, fo.name) LIKE ?1 ESCAPE '\\' OR u.username LIKE ?1 ESCAPE '\\')",
    )
    .bind(pattern.as_deref())
    .fetch_one(&state.db)
    .await?;
    Ok(Json(ShareList { items: rows.into_iter().map(|row| row.into_json(true)).collect(), total }))
}

async fn delete_share(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
) -> AppResult<StatusCode> {
    let Path(id) = path?;
    let deleted = sqlx::query("DELETE FROM shares WHERE id = ?1 AND (owner_id = ?2 OR ?3)")
        .bind(&id)
        .bind(&user.id)
        .bind(user.is_admin())
        .execute(&state.db)
        .await?
        .rows_affected();
    if deleted == 0 {
        return Err(AppError::not_found("Share not found"));
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn owner_folder_zip(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
) -> AppResult<Response> {
    let Path(id) = path?;
    let folder = sqlx::query_as::<_, FolderRow>("SELECT * FROM folders WHERE id = ?1")
        .bind(&id)
        .fetch_optional(&state.db)
        .await?
        .filter(|folder| folder.owner_id == user.id || user.is_admin())
        .ok_or_else(|| AppError::not_found("Folder not found"))?;
    folder_zip_response(&state, &folder, ZipFilter::SkipCorrupt).await
}
