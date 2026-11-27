//! `POST /api/sharex/upload`: one-request multipart uploads for ShareX and other API clients.
//! The client cannot hash chunks, so the server cuts the stream into chunks, hashes and stores
//! them under the shared memory budget, then completes it exactly like a browser upload.

use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use axum::Json;
use axum::body::{Body, BodyDataStream};
use axum::extract::multipart::{Field, MultipartError};
use axum::extract::{FromRequest, Multipart, Request, State};
use axum::http::{StatusCode, header};
use bytes::{Bytes, BytesMut};
use futures_util::{Stream, StreamExt};
use sha2::{Digest, Sha256};
use tokio::sync::OwnedSemaphorePermit;
use tokio::time::Instant;

use super::direct::sha256_of;
use super::{
    CHUNK_IDLE_TIMEOUT, MAX_CHUNKS, acquire_budget, blake3_rayon, choose_chunk_size, complete_inner, discard_stored,
    drop_upload_row, ensure_folders, lock, quota_exceeded,
};
use crate::auth::{AuthUser, TokenUser, public_base_url};
use crate::error::{AppError, AppResult};
use crate::files;
use crate::models::{ApiTokenRow, FileRow};
use crate::settings::{MAX_CHUNK_SIZE, MIN_CHUNK_SIZE, effective_quota};
use crate::state::AppState;
use crate::util::{new_id, now};

/// Default target folder (in the user's root) when the token has none.
const SHAREX_FOLDER: &str = "ShareX";
/// How long the response waits for the at-rest verification of the new file.
const VERIFY_WAIT: Duration = Duration::from_secs(20);
const VERIFY_POLL: Duration = Duration::from_millis(250);
/// Multipart framing allowance: a `Content-Length` exceeding a limit by more than this is
/// rejected before reading the body.
const MULTIPART_SLACK: u64 = 64 * 1024;
/// Longest kept file extension when a long name must be shortened.
const MAX_EXT_CHARS: usize = 16;
/// Bounds for reading away an unconsumed request body before answering.
const DRAIN_MAX_BYTES: u64 = 512 * 1024 * 1024;
const DRAIN_MAX_TIME: Duration = Duration::from_secs(30);

/// Everything the ingest needs, owned so it can run detached from the connection.
struct Job {
    user: AuthUser,
    token: ApiTokenRow,
    multipart: Multipart,
    chunk_size: i64,
    max_size: i64,
    quota: i64,
    base_url: String,
}

/// The request body behind a handle that stays usable after the multipart parser is gone, so
/// whatever the client still sends can be read away.
#[derive(Clone)]
struct SharedBody(Arc<Mutex<BodyDataStream>>);

impl Stream for SharedBody {
    type Item = Result<Bytes, axum::Error>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        Pin::new(&mut *lock(&self.0)).poll_next(cx)
    }
}

impl SharedBody {
    /// Discards the rest of the body (bounded in bytes and time, constant memory), so the client
    /// gets to read the response instead of a connection reset.
    async fn drain(mut self) {
        let deadline = Instant::now() + DRAIN_MAX_TIME;
        let mut left = DRAIN_MAX_BYTES;
        while let Ok(Some(Ok(piece))) = tokio::time::timeout_at(deadline, self.next()).await {
            match left.checked_sub(piece.len() as u64) {
                Some(rest) => left = rest,
                None => break,
            }
        }
    }
}

pub(super) async fn sharex_upload(
    State(state): State<AppState>,
    token_user: Result<TokenUser, AppError>,
    request: Request,
) -> AppResult<(StatusCode, Json<serde_json::Value>)> {
    let (parts, body) = request.into_parts();
    let shared = SharedBody(Arc::new(Mutex::new(body.into_data_stream())));
    let request = Request::from_parts(parts, Body::from_stream(shared.clone()));
    let result = accept(state, token_user, request).await;
    // Early and mid-stream rejections leave body bytes unread; read them away before answering.
    shared.drain().await;
    result
}

async fn accept(
    state: AppState,
    token_user: Result<TokenUser, AppError>,
    request: Request,
) -> AppResult<(StatusCode, Json<serde_json::Value>)> {
    let TokenUser { user, token } = token_user?;
    let headers = request.headers().clone();
    let multipart = Multipart::from_request(request, &state)
        .await
        .map_err(|e| AppError::bad_request("invalid_multipart", e.body_text()))?;
    let settings = state.settings();
    if !settings.public_shares_enabled {
        return Err(AppError::forbidden("shares_disabled", "Public shares are disabled"));
    }
    let max_size = settings.max_file_size_bytes;
    let quota = effective_quota(&settings, user.quota_bytes);

    let declared = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok());
    let chunk_size = match declared {
        Some(len) => {
            let at_least = i64::try_from(len.saturating_sub(MULTIPART_SLACK)).unwrap_or(i64::MAX);
            if max_size > 0 && at_least > max_size {
                return Err(file_too_large(max_size));
            }
            if quota > 0 && files::used_bytes(&state.db, &user.id).await?.saturating_add(at_least) > quota {
                return Err(quota_exceeded());
            }
            // The body bounds the file size, so the chunk size can be chosen as for browser uploads.
            choose_chunk_size(len, settings.chunk_size_bytes)?.0
        }
        None => settings.chunk_size_bytes.clamp(MIN_CHUNK_SIZE, MAX_CHUNK_SIZE),
    };

    let job = Job {
        user,
        token,
        multipart,
        chunk_size,
        max_size,
        quota,
        base_url: public_base_url(&state, &headers),
    };
    // Detached: a dropped connection ends the body stream with an error and the cleanup still runs.
    let body = tokio::spawn(async move { handle(&state, job).await }).await??;
    Ok((StatusCode::CREATED, Json(body)))
}

async fn handle(state: &AppState, job: Job) -> AppResult<serde_json::Value> {
    let Job { user, token, mut multipart, chunk_size, max_size, quota, base_url } = job;
    let slot = state.transfer.try_chunk_slot(&user.id).ok_or_else(|| {
        AppError::new(StatusCode::TOO_MANY_REQUESTS, "too_many_requests", "Too many concurrent uploads")
    })?;

    let mut file = None;
    loop {
        let next = tokio::time::timeout(CHUNK_IDLE_TIMEOUT, multipart.next_field())
            .await
            .map_err(|_| stalled())?
            .map_err(multipart_error)?;
        let Some(field) = next else { break };
        if field.name() == Some("file") || field.file_name().is_some() {
            file = Some(ingest(state, &user, &token, field, chunk_size, max_size, quota).await?);
            break;
        }
    }
    drop(slot);
    let Some(file) = file else {
        return Err(AppError::bad_request("missing_file", "The request contains no file part"));
    };

    let expires_at = token.share_expiry_days.map(|days| now().saturating_add(days.saturating_mul(86_400)));
    let share = match crate::shares::create_upload_share(state, &user.id, &file.id, expires_at).await {
        Ok(share) => share,
        Err(e) => {
            // No link means the upload is useless to the client: do not leave it behind.
            if let Err(delete_err) = files::delete_file_row(state, &file).await {
                tracing::warn!(file = %file.id, "failed to remove API upload after share failure: {delete_err}");
            }
            return Err(e);
        }
    };
    let file = wait_for_verification(state, file).await?;

    let token_part = &share.share.token;
    let raw_url = format!("{base_url}{}", crate::shares::raw_path(token_part, &file.name));
    let page_url = format!("{base_url}/s/{token_part}");
    let deletion_url = format!("{base_url}/api/sharex/delete/{}", share.delete_token);
    let url = if token.link_kind == "page" { page_url.clone() } else { raw_url.clone() };
    Ok(serde_json::json!({
        "url": url,
        "raw_url": raw_url,
        "page_url": page_url,
        "deletion_url": deletion_url,
        "file": file,
    }))
}

/// Polls until the at-rest pass has decided, at most `VERIFY_WAIT`.
async fn wait_for_verification(state: &AppState, mut file: FileRow) -> AppResult<FileRow> {
    let deadline = Instant::now() + VERIFY_WAIT;
    while file.status == "verifying" && Instant::now() < deadline {
        tokio::time::sleep(VERIFY_POLL).await;
        match sqlx::query_as::<_, FileRow>("SELECT * FROM files WHERE id = ?")
            .bind(&file.id)
            .fetch_optional(&state.db)
            .await?
        {
            Some(current) => file = current,
            None => break,
        }
    }
    Ok(file)
}

/// Streams one multipart file part into a new upload and completes it.
async fn ingest(
    state: &AppState,
    user: &AuthUser,
    token: &ApiTokenRow,
    field: Field<'_>,
    chunk_size: i64,
    max_size: i64,
    quota: i64,
) -> AppResult<FileRow> {
    let id = new_id();
    let name = sanitize_name(field.file_name()).unwrap_or_else(|| format!("upload-{id}"));
    let chunk_len = usize::try_from(chunk_size).map_err(AppError::internal)?;
    let mut reader = PartReader { field, pending: Bytes::new(), done: false };

    // The first chunk decides the size hint: exact when the part already ended, else a lower bound.
    let memory = acquire_budget(&state.transfer, chunk_len).await?;
    let mut first = BytesMut::with_capacity(chunk_len);
    reader.fill(&mut first, chunk_len).await?;
    let ended = reader.at_end().await?;
    let read = first.len() as u64;
    if max_size > 0 && read > max_size.unsigned_abs() {
        return Err(file_too_large(max_size));
    }
    let size_hint = if ended { read } else { read + 1 };

    let backend = state.storage.default_backend();
    register(state, user, token, &id, &name, &backend, chunk_size).await?;
    let session = match state.storage.begin_upload(&backend, &id, size_hint).await {
        Ok(session) => session,
        Err(e) => {
            drop_upload_row(state, &id).await;
            return Err(e);
        }
    };

    let upload = Upload {
        bucket: state.storage.bucket_checksums(&backend),
        state,
        owner_id: &user.id,
        id: &id,
        backend: &backend,
        session: session.as_deref(),
        chunk_size,
        max_size,
        quota,
    };
    let outcome = async {
        let stored = sqlx::query("UPDATE uploads SET backend_upload_id = ? WHERE id = ?")
            .bind(upload.session)
            .bind(&id)
            .execute(&state.db)
            .await?;
        if stored.rows_affected() == 0 {
            return Err(AppError::not_found("The upload was cancelled"));
        }
        let (root, sha256) = upload.stream(&mut reader, first, ended, memory).await?;
        complete_inner(state, &id, &user.id, root, Some(sha256), false).await
    }
    .await;
    if outcome.is_err() {
        abandon(state, &backend, &id, session.as_deref()).await;
    }
    outcome
}

/// Creates the `uploads` row (size grows as chunks arrive) in the token's folder or `ShareX`.
async fn register(
    state: &AppState,
    user: &AuthUser,
    token: &ApiTokenRow,
    id: &str,
    name: &str,
    backend: &str,
    chunk_size: i64,
) -> AppResult<()> {
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let token_folder = match token.folder_id.as_deref() {
        Some(folder) => files::owned_folder_exists(&mut tx, &user.id, folder).await?.then(|| folder.to_owned()),
        None => None,
    };
    let folder_id = match token_folder {
        Some(folder) => Some(folder),
        None => ensure_folders(&mut tx, &user.id, None, &[SHAREX_FOLDER]).await?,
    };
    let created_at = now();
    sqlx::query(
        "INSERT INTO uploads (id, owner_id, folder_id, name, size, mime, backend, backend_upload_id, \
         chunk_size, chunk_count, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?, NULL, ?, 0, ?, ?)",
    )
    .bind(id)
    .bind(&user.id)
    .bind(folder_id.as_deref())
    .bind(name)
    .bind(files::mime_for(name))
    .bind(backend)
    .bind(chunk_size)
    .bind(created_at)
    .bind(created_at)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Removes a failed ingest: stored data (unless it already became a file) and its rows.
async fn abandon(state: &AppState, backend: &str, id: &str, session: Option<&str>) {
    let _lock = state.transfer.write_lock(id).await;
    if let Err(e) = discard_stored(state, backend, id, session).await {
        tracing::warn!(upload = %id, "failed to discard failed API upload: {e}");
    }
    drop_upload_row(state, id).await;
}

struct Upload<'a> {
    /// The backend checks part SHA-256s, so every part carries one.
    bucket: bool,
    state: &'a AppState,
    owner_id: &'a str,
    id: &'a str,
    backend: &'a str,
    session: Option<&'a str>,
    chunk_size: i64,
    max_size: i64,
    quota: i64,
}

impl Upload<'_> {
    /// Stores `first` and every following chunk; returns the root hash (§6) and the whole-file SHA-256.
    async fn stream(
        &self,
        reader: &mut PartReader<'_>,
        first: BytesMut,
        mut ended: bool,
        memory: OwnedSemaphorePermit,
    ) -> AppResult<(blake3::Hash, [u8; 32])> {
        let chunk_len = usize::try_from(self.chunk_size).map_err(AppError::internal)?;
        let mut root = blake3::Hasher::new();
        let mut whole = Sha256::new();
        let mut buf = first;
        let mut memory = Some(memory);
        let mut index: u32 = 0;
        let mut total: u64 = 0;
        loop {
            if !buf.is_empty() {
                let new_total = total + buf.len() as u64;
                if u64::from(index) >= MAX_CHUNKS || (self.max_size > 0 && new_total > self.max_size.unsigned_abs()) {
                    return Err(file_too_large(self.max_size));
                }
                let data = std::mem::take(&mut buf).freeze();
                let bucket = self.bucket;
                let (data, hash, part_sha256, hasher) = tokio::task::spawn_blocking(move || {
                    let hash = blake3_rayon(&data);
                    whole.update(&data);
                    let part_sha256 = bucket.then(|| sha256_of(&data));
                    (data, hash, part_sha256, whole)
                })
                .await?;
                whole = hasher;
                self.store_chunk(index, total, data, &hash, part_sha256, new_total).await?;
                drop(memory.take());
                root.update(hash.as_bytes());
                total = new_total;
                index += 1;
            }
            if ended {
                break;
            }
            memory = Some(acquire_budget(&self.state.transfer, chunk_len).await?);
            buf = BytesMut::with_capacity(chunk_len);
            reader.fill(&mut buf, chunk_len).await?;
            ended = reader.at_end().await?;
        }
        drop(memory);
        let mut sha256 = [0u8; 32];
        sha256.copy_from_slice(&whole.finalize());
        Ok((root.finalize(), sha256))
    }

    /// Reserves quota for the grown size, stores the verified chunk and records it.
    async fn store_chunk(
        &self,
        index: u32,
        offset: u64,
        data: Bytes,
        hash: &blake3::Hash,
        sha256: Option<[u8; 32]>,
        new_total: u64,
    ) -> AppResult<()> {
        let state = self.state;
        let new_size = i64::try_from(new_total).map_err(AppError::internal)?;
        let _lock = state.transfer.read_lock(self.id).await;
        let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
        let current = sqlx::query_scalar::<_, i64>("SELECT size FROM uploads WHERE id = ?")
            .bind(self.id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| AppError::not_found("The upload was cancelled"))?;
        if self.quota > 0 {
            let used = files::used_bytes_conn(&mut tx, self.owner_id).await?;
            if used.saturating_sub(current).saturating_add(new_size) > self.quota {
                return Err(quota_exceeded());
            }
        }
        sqlx::query("UPDATE uploads SET size = ?, chunk_count = ?, updated_at = ? WHERE id = ?")
            .bind(new_size)
            .bind(i64::from(index) + 1)
            .bind(now())
            .bind(self.id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;

        let part_id = state.storage.put_chunk(self.backend, self.id, self.session, index, offset, data, sha256).await?;
        sqlx::query(
            "INSERT INTO upload_chunks (upload_id, idx, hash, sha256, part_id) VALUES (?, ?, ?, ?, ?) \
             ON CONFLICT (upload_id, idx) DO UPDATE SET hash = excluded.hash, sha256 = excluded.sha256, \
             part_id = excluded.part_id",
        )
        .bind(self.id)
        .bind(i64::from(index))
        .bind(hash.to_hex().to_string())
        .bind(sha256.map(hex::encode))
        .bind(part_id.as_deref())
        .execute(&state.db)
        .await?;
        Ok(())
    }
}

/// Reads a multipart part in exact-size pieces, with the idle timeout on every read.
struct PartReader<'a> {
    field: Field<'a>,
    pending: Bytes,
    done: bool,
}

impl PartReader<'_> {
    async fn next_piece(&mut self) -> AppResult<()> {
        match tokio::time::timeout(CHUNK_IDLE_TIMEOUT, self.field.chunk()).await {
            Err(_) => Err(stalled()),
            Ok(Err(e)) => Err(multipart_error(e)),
            Ok(Ok(None)) => {
                self.done = true;
                Ok(())
            }
            Ok(Ok(Some(piece))) => {
                self.pending = piece;
                Ok(())
            }
        }
    }

    /// Appends to `buf` until it holds `want` bytes or the part ends.
    async fn fill(&mut self, buf: &mut BytesMut, want: usize) -> AppResult<()> {
        while buf.len() < want {
            if self.pending.is_empty() {
                if self.done {
                    break;
                }
                self.next_piece().await?;
                continue;
            }
            let take = (want - buf.len()).min(self.pending.len());
            buf.extend_from_slice(&self.pending.split_to(take));
        }
        Ok(())
    }

    /// Whether the part has no more bytes (reads ahead when needed).
    async fn at_end(&mut self) -> AppResult<bool> {
        while self.pending.is_empty() && !self.done {
            self.next_piece().await?;
        }
        Ok(self.pending.is_empty())
    }
}

fn stalled() -> AppError {
    AppError::new(StatusCode::REQUEST_TIMEOUT, "chunk_timeout", "Upload stalled")
}

fn multipart_error(e: MultipartError) -> AppError {
    AppError::new(e.status(), "invalid_multipart", e.body_text())
}

fn file_too_large(max_size: i64) -> AppError {
    let message = if max_size > 0 { format!("Files may be at most {max_size} bytes") } else { "File is too large".to_owned() };
    AppError::new(StatusCode::PAYLOAD_TOO_LARGE, "file_too_large", message)
}

/// The client's file name reduced to a valid name (last path component, no control characters,
/// at most 255 characters keeping a short extension); None when nothing usable remains.
fn sanitize_name(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let last = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    let cleaned: String = last.chars().filter(|c| !c.is_control()).collect();
    let cleaned = cleaned.trim();
    let name = if cleaned.chars().count() > 255 {
        let ext = cleaned.rfind('.').map(|dot| &cleaned[dot..]).filter(|ext| ext.chars().count() <= MAX_EXT_CHARS);
        let ext = ext.unwrap_or("");
        let stem: String = cleaned.chars().take(255 - ext.chars().count()).collect();
        format!("{stem}{ext}")
    } else {
        cleaned.to_owned()
    };
    files::valid_name(&name).then_some(name)
}
