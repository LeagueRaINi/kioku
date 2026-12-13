//! Public share endpoints (no login). Every handler first resolves the share through
//! [`load_valid_share`]; protected content additionally requires [`require_unlocked`], and every
//! file/folder id supplied by the client is confined to the shared target.

use axum::Json;
use axum::extract::rejection::{JsonRejection, PathRejection, QueryRejection};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum_extra::extract::CookieJar;
use serde::{Deserialize, Serialize};

use crate::auth::ClientIp;
use crate::error::{AppError, AppResult};
use crate::models::{FileRow, FolderRow, ShareRow};
use crate::state::AppState;
use crate::util;
use crate::zip::{ZipFilter, folder_zip_response};

/// Lifetime of the unlock cookie.
const UNLOCK_COOKIE_SECS: i64 = 24 * 60 * 60;
/// Upper bound on folder nesting walked when confining ids to a shared subtree.
const MAX_FOLDER_DEPTH: i64 = 4096;

fn share_not_found() -> AppError {
    AppError::not_found("This share does not exist or is no longer available")
}

fn share_locked() -> AppError {
    AppError::new(StatusCode::UNAUTHORIZED, "share_locked", "This share is password protected")
}

/// Resolves `token` to a usable share: exists, not expired, download limit not exhausted, public
/// shares enabled, owner still active. Anything else is 404 `not_found`.
pub(super) async fn load_valid_share(state: &AppState, token: &str) -> AppResult<ShareRow> {
    if !state.settings().public_shares_enabled {
        return Err(share_not_found());
    }
    let share = sqlx::query_as::<_, ShareRow>(
        "SELECT s.* FROM shares s JOIN users u ON u.id = s.owner_id \
         WHERE s.token = ?1 AND u.status = 'active'",
    )
    .bind(token)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(share_not_found)?;

    if share.expires_at.is_some_and(|at| at <= util::now()) {
        return Err(share_not_found());
    }
    if share.max_downloads.is_some_and(|max| share.download_count >= max) {
        return Err(share_not_found());
    }
    Ok(share)
}

fn cookie_name(share: &ShareRow) -> String {
    format!("kioku_share_{}", share.id)
}

fn unlock_digest(state: &AppState, share_id: &str, password_hash: &str) -> blake3::Hash {
    blake3::keyed_hash(&state.secret, format!("{share_id}:{password_hash}").as_bytes())
}

/// True when the share has no password or the request carries a valid unlock cookie.
fn is_unlocked(state: &AppState, share: &ShareRow, jar: &CookieJar) -> bool {
    let Some(password_hash) = share.password_hash.as_deref() else {
        return true;
    };
    let Some(cookie) = jar.get(&cookie_name(share)) else {
        return false;
    };
    match blake3::Hash::from_hex(cookie.value()) {
        // `blake3::Hash` equality is constant-time.
        Ok(presented) => presented == unlock_digest(state, &share.id, password_hash),
        Err(_) => false,
    }
}

fn require_unlocked(state: &AppState, share: &ShareRow, jar: &CookieJar) -> AppResult<()> {
    if is_unlocked(state, share, jar) { Ok(()) } else { Err(share_locked()) }
}

/// A folder as share visitors see it.
#[derive(sqlx::FromRow, Serialize)]
pub(super) struct Crumb {
    id: String,
    name: String,
}

/// Chain of folders from the shared root down to `folder_id` (inclusive), or 404 when
/// `folder_id` is not the shared root or one of its descendants.
async fn chain_within(state: &AppState, root_id: &str, folder_id: &str) -> AppResult<Vec<Crumb>> {
    // Walk up from the requested folder, stopping at the shared root; the folder lies inside the
    // share exactly when the topmost row reached is the shared root.
    let chain = sqlx::query_as::<_, Crumb>(
        "WITH RECURSIVE chain(id, parent_id, name, depth) AS ( \
             SELECT id, parent_id, name, 0 FROM folders WHERE id = ?1 \
             UNION ALL \
             SELECT f.id, f.parent_id, f.name, chain.depth + 1 \
             FROM folders f JOIN chain ON f.id = chain.parent_id \
             WHERE chain.id <> ?2 AND chain.depth < ?3 \
         ) \
         SELECT id, name FROM chain ORDER BY depth DESC",
    )
    .bind(folder_id)
    .bind(root_id)
    .bind(MAX_FOLDER_DEPTH)
    .fetch_all(&state.db)
    .await?;
    match chain.first() {
        Some(top) if top.id == root_id => Ok(chain),
        _ => Err(AppError::not_found("Folder not found")),
    }
}

/// Root folder of a folder share; file shares have no folder content.
fn shared_root(share: &ShareRow) -> AppResult<&str> {
    share.folder_id.as_deref().ok_or_else(|| AppError::not_found("Folder not found"))
}

/// Loads `file_id` if it is the shared file or lies inside the shared folder subtree, and is
/// verified.
async fn shared_file(state: &AppState, share: &ShareRow, file_id: &str) -> AppResult<FileRow> {
    let not_found = || AppError::not_found("File not found");
    let file = sqlx::query_as::<_, FileRow>("SELECT * FROM files WHERE id = ?1")
        .bind(file_id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(not_found)?;

    if file.owner_id != share.owner_id {
        return Err(not_found());
    }
    match (share.file_id.as_deref(), share.folder_id.as_deref()) {
        (Some(shared_id), _) => {
            if shared_id != file.id {
                return Err(not_found());
            }
        }
        (None, Some(root_id)) => {
            let folder_id = file.folder_id.as_deref().ok_or_else(not_found)?;
            chain_within(state, root_id, folder_id)
                .await
                .map_err(|err| if err.status == StatusCode::NOT_FOUND { not_found() } else { err })?;
        }
        (None, None) => return Err(not_found()),
    }

    if file.status != "verified" {
        return Err(AppError::conflict("file_not_verified", "This file has not been verified yet"));
    }
    Ok(file)
}

/// Counts one download against the share. With a download limit the increment is conditional,
/// so concurrent requests can never exceed it.
async fn record_download(state: &AppState, share: &ShareRow) -> AppResult<()> {
    let query = if share.max_downloads.is_some() {
        sqlx::query::<sqlx::Sqlite>(
            "UPDATE shares SET download_count = download_count + 1 \
             WHERE id = ?1 AND download_count < max_downloads",
        )
    } else {
        sqlx::query::<sqlx::Sqlite>("UPDATE shares SET download_count = download_count + 1 WHERE id = ?1")
    };
    let updated = query
        .bind(&share.id)
        .execute(&state.db)
        .await?
        .rows_affected();
    if updated == 0 {
        return Err(share_not_found());
    }
    Ok(())
}

/// Gives back a download counted for a response that could not be produced.
async fn revert_download(state: &AppState, share: &ShareRow) {
    let result = sqlx::query("UPDATE shares SET download_count = download_count - 1 WHERE id = ?1 AND download_count > 0")
        .bind(&share.id)
        .execute(&state.db)
        .await;
    if let Err(err) = result {
        tracing::warn!("reverting download count of share {}: {err}", share.id);
    }
}

/// A request counts as a download unless it asks for exactly one satisfiable range that starts
/// after the first byte (resumptions and media seeking).
fn counts_as_download(headers: &HeaderMap, size: i64) -> bool {
    let Some(value) = headers.get(header::RANGE) else {
        return true;
    };
    let Ok(value) = value.to_str() else {
        return true;
    };
    let Ok(parsed) = http_range_header::parse_range_header(value) else {
        return true;
    };
    match parsed.validate(u64::try_from(size).unwrap_or(0)) {
        Ok(ranges) => !(ranges.len() == 1 && *ranges[0].start() > 0),
        Err(_) => true,
    }
}

/// A file as share visitors see it: no owner, backend or internal hashes.
#[derive(sqlx::FromRow, Serialize)]
pub(super) struct PublicFile {
    id: String,
    name: String,
    size: i64,
    mime: String,
    sha256: Option<String>,
    status: String,
}

#[derive(Serialize)]
pub(super) struct PublicShare {
    kind: &'static str,
    /// Target name and owner; null until a password-protected share is unlocked.
    name: Option<String>,
    owner: Option<String>,
    requires_password: bool,
    unlocked: bool,
    /// Share has a download limit: every download counts and previews are unavailable.
    limited: bool,
    expires_at: Option<i64>,
    file: Option<PublicFile>,
    folder_id: Option<String>,
}

pub(super) async fn metadata(
    State(state): State<AppState>,
    path: Result<Path<String>, PathRejection>,
    jar: CookieJar,
) -> AppResult<Json<PublicShare>> {
    let Path(token) = path?;
    let share = load_valid_share(&state, &token).await?;
    let unlocked = is_unlocked(&state, &share, &jar);
    let owner = sqlx::query_scalar::<_, String>("SELECT username FROM users WHERE id = ?1")
        .bind(&share.owner_id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(share_not_found)?;

    let (kind, name, file, folder_id) = match (share.file_id.as_deref(), share.folder_id.as_deref()) {
        (Some(file_id), _) => {
            let file = sqlx::query_as::<_, FileRow>("SELECT * FROM files WHERE id = ?1")
                .bind(file_id)
                .fetch_optional(&state.db)
                .await?
                .ok_or_else(share_not_found)?;
            let name = file.name.clone();
            let public = unlocked.then(|| PublicFile {
                id: file.id,
                name: file.name,
                size: file.size,
                mime: file.mime,
                sha256: file.sha256,
                status: file.status,
            });
            ("file", name, public, None)
        }
        (None, Some(folder_id)) => {
            let name = sqlx::query_scalar::<_, String>("SELECT name FROM folders WHERE id = ?1")
                .bind(folder_id)
                .fetch_optional(&state.db)
                .await?
                .ok_or_else(share_not_found)?;
            ("folder", name, None, unlocked.then(|| folder_id.to_owned()))
        }
        (None, None) => return Err(share_not_found()),
    };

    Ok(Json(PublicShare {
        kind,
        name: unlocked.then_some(name),
        owner: unlocked.then_some(owner),
        requires_password: share.password_hash.is_some(),
        unlocked,
        limited: share.max_downloads.is_some(),
        expires_at: share.expires_at,
        file,
        folder_id,
    }))
}

#[derive(Deserialize)]
pub(super) struct UnlockBody {
    password: String,
}

pub(super) async fn unlock(
    State(state): State<AppState>,
    path: Result<Path<String>, PathRejection>,
    client_ip: ClientIp,
    jar: CookieJar,
    body: Result<Json<UnlockBody>, JsonRejection>,
) -> AppResult<(CookieJar, StatusCode)> {
    let Path(token) = path?;
    let Json(body) = body?;
    let share = load_valid_share(&state, &token).await?;
    let Some(password_hash) = share.password_hash.clone() else {
        return Ok((jar, StatusCode::NO_CONTENT));
    };
    state.limiter.hit(&format!("share:{token}:{}", client_ip.rate_key()))?;
    if !crate::auth::verify_password(body.password, password_hash.clone()).await {
        return Err(AppError::forbidden("wrong_password", "Wrong password"));
    }
    let value = unlock_digest(&state, &share.id, &password_hash).to_hex().to_string();
    let cookie = crate::auth::make_cookie(&state, cookie_name(&share), value, UNLOCK_COOKIE_SECS);
    Ok((jar.add(cookie), StatusCode::NO_CONTENT))
}

#[derive(Deserialize)]
pub(super) struct FolderQuery {
    folder_id: Option<String>,
}

#[derive(Serialize)]
pub(super) struct Listing {
    folder: Crumb,
    breadcrumbs: Vec<Crumb>,
    folders: Vec<Crumb>,
    files: Vec<PublicFile>,
}

/// Resolves the requested folder (default: the shared root) inside a folder share.
async fn requested_folder(
    state: &AppState,
    share: &ShareRow,
    folder_id: Option<String>,
) -> AppResult<(FolderRow, Vec<Crumb>)> {
    let root_id = shared_root(share)?;
    let folder_id = folder_id.filter(|id| !id.is_empty()).unwrap_or_else(|| root_id.to_owned());
    let breadcrumbs = chain_within(state, root_id, &folder_id).await?;
    let folder = sqlx::query_as::<_, FolderRow>("SELECT * FROM folders WHERE id = ?1")
        .bind(&folder_id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| AppError::not_found("Folder not found"))?;
    Ok((folder, breadcrumbs))
}

pub(super) async fn listing(
    State(state): State<AppState>,
    path: Result<Path<String>, PathRejection>,
    query: Result<Query<FolderQuery>, QueryRejection>,
    jar: CookieJar,
) -> AppResult<Json<Listing>> {
    let Path(token) = path?;
    let Query(query) = query?;
    let share = load_valid_share(&state, &token).await?;
    require_unlocked(&state, &share, &jar)?;
    let (folder, breadcrumbs) = requested_folder(&state, &share, query.folder_id).await?;

    let folders = sqlx::query_as::<_, Crumb>(
        "SELECT id, name FROM folders WHERE parent_id = ?1 ORDER BY name COLLATE NOCASE, id",
    )
    .bind(&folder.id)
    .fetch_all(&state.db)
    .await?;
    let files = sqlx::query_as::<_, PublicFile>(
        "SELECT id, name, size, mime, sha256, status FROM files WHERE folder_id = ?1 ORDER BY name COLLATE NOCASE, id",
    )
    .bind(&folder.id)
    .fetch_all(&state.db)
    .await?;

    Ok(Json(Listing { folder: Crumb { id: folder.id, name: folder.name }, breadcrumbs, folders, files }))
}

#[derive(Deserialize)]
pub(super) struct DownloadQuery {
    inline: Option<String>,
}

pub(super) async fn download(
    State(state): State<AppState>,
    path: Result<Path<(String, String)>, PathRejection>,
    query: Result<Query<DownloadQuery>, QueryRejection>,
    method: Method,
    jar: CookieJar,
    headers: HeaderMap,
) -> AppResult<Response> {
    let Path((token, file_id)) = path?;
    let Query(query) = query?;
    let share = load_valid_share(&state, &token).await?;
    require_unlocked(&state, &share, &jar)?;
    let file = shared_file(&state, &share, &file_id).await?;
    let inline = matches!(query.inline.as_deref(), Some("1" | "true"));
    serve_shared_file(&state, &share, &file, &method, headers, inline, true).await
}

/// Serves a file of a valid, unlocked share with download accounting. Limited shares: every
/// request counts and is proxied whole, so partial requests cannot fetch the content without
/// consuming downloads. Unlimited shares may be answered by the storage backend directly when
/// `allow_direct` is set. `HEAD` (routed here by axum's GET routes) answers the proxied response's
/// headers without a body, never counts, and never redirects (presigned URLs are signed for GET only).
async fn serve_shared_file(
    state: &AppState,
    share: &ShareRow,
    file: &FileRow,
    method: &Method,
    mut headers: HeaderMap,
    inline: bool,
    allow_direct: bool,
) -> AppResult<Response> {
    let limited = share.max_downloads.is_some();
    if limited {
        headers.remove(header::RANGE);
        headers.remove(header::IF_RANGE);
    }
    if *method == Method::HEAD {
        return crate::files::head_file(state, file, &headers, inline).await;
    }
    if limited {
        return counted(state, share, crate::files::serve_file(state, file, &headers, inline, false)).await;
    }
    if !counts_as_download(&headers, file.size) {
        return crate::files::serve_file(state, file, &headers, inline, allow_direct).await;
    }
    counted(state, share, crate::files::serve_file(state, file, &headers, inline, allow_direct)).await
}

/// `GET`/`HEAD /r/{token}` and `/r/{token}.{ext}`: raw link of a file share (the extension is
/// cosmetic; tokens never contain a dot).
pub(super) async fn raw(
    State(state): State<AppState>,
    path: Result<Path<String>, PathRejection>,
    method: Method,
    headers: HeaderMap,
) -> AppResult<Response> {
    let Path(token) = path?;
    let token = token.split_once('.').map_or(token.as_str(), |(token, _ext)| token);
    serve_raw(&state, token, &method, headers).await
}

/// `GET`/`HEAD /r/{token}/{filename}`: raw link with a cosmetic file name (links made before
/// short codes).
pub(super) async fn raw_named(
    State(state): State<AppState>,
    path: Result<Path<(String, String)>, PathRejection>,
    method: Method,
    headers: HeaderMap,
) -> AppResult<Response> {
    let Path((token, _filename)) = path?;
    serve_raw(&state, &token, &method, headers).await
}

/// Answers browsers and crawlers alike (no user-agent sniffing).
async fn serve_raw(state: &AppState, token: &str, method: &Method, headers: HeaderMap) -> AppResult<Response> {
    let share = load_valid_share(state, token).await?;
    let Some(file_id) = share.file_id.as_deref() else {
        return Err(AppError::not_found("File not found"));
    };
    if share.password_hash.is_some() {
        return Ok((
            StatusCode::FOUND,
            [(header::LOCATION, format!("/s/{}", share.token)), (header::CACHE_CONTROL, "no-store".to_owned())],
        )
            .into_response());
    }
    let file = shared_file(state, &share, file_id).await?;
    let allow_direct = !state.settings().stream_raw_links;
    serve_shared_file(state, &share, &file, method, headers, true, allow_direct).await
}

/// Records a download, then produces the response; the download is given back if that fails.
async fn counted(
    state: &AppState,
    share: &ShareRow,
    respond: impl Future<Output = AppResult<Response>>,
) -> AppResult<Response> {
    record_download(state, share).await?;
    let response = respond.await;
    if response.is_err() {
        revert_download(state, share).await;
    }
    response
}

pub(super) async fn preview(
    State(state): State<AppState>,
    path: Result<Path<(String, String)>, PathRejection>,
    jar: CookieJar,
) -> AppResult<Response> {
    let Path((token, file_id)) = path?;
    let share = load_valid_share(&state, &token).await?;
    require_unlocked(&state, &share, &jar)?;
    if share.max_downloads.is_some() {
        return Err(AppError::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "no_preview",
            "Previews are not available for shares with a download limit",
        ));
    }
    let file = shared_file(&state, &share, &file_id).await?;
    crate::files::preview_file(&state, &file).await
}

pub(super) async fn zip(
    State(state): State<AppState>,
    path: Result<Path<String>, PathRejection>,
    query: Result<Query<FolderQuery>, QueryRejection>,
    jar: CookieJar,
) -> AppResult<Response> {
    let Path(token) = path?;
    let Query(query) = query?;
    let share = load_valid_share(&state, &token).await?;
    require_unlocked(&state, &share, &jar)?;
    let (folder, _) = requested_folder(&state, &share, query.folder_id).await?;

    counted(&state, &share, folder_zip_response(&state, &folder, ZipFilter::VerifiedOnly)).await
}
