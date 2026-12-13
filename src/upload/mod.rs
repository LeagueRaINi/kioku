//! Chunked, resumable, integrity-verified uploads (contract §6) and the background jobs that keep
//! them healthy: at-rest verification of finished files and purging of abandoned uploads.

mod direct;
mod sharex;
mod verify;

use std::collections::HashMap;
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use axum::body::Body;
use axum::extract::rejection::{JsonRejection, PathRejection};
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use bytes::{Bytes, BytesMut};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use governor::{DefaultKeyedRateLimiter, Quota};
use sqlx::SqliteConnection;
use tokio::sync::{OwnedRwLockReadGuard, OwnedRwLockWriteGuard, OwnedSemaphorePermit, RwLock, Semaphore, mpsc};

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::files;
use crate::models::FileRow;
use crate::storage::FinishedPart;
use crate::settings::{MAX_CHUNK_SIZE, MIN_CHUNK_SIZE, effective_quota};
use crate::state::AppState;
use crate::util::{new_id, now};

const MIB: usize = 1024 * 1024;
/// Upper bound for chunk bodies buffered in memory at once, in MiB.
const MEMORY_BUDGET_MIB: usize = 512;
/// S3 / R2 multipart part limit.
const MAX_CHUNKS: u64 = 10_000;
const PURGE_INTERVAL: Duration = Duration::from_secs(600);
/// Concurrent chunk requests per user; more get 429 and are retried by the client.
const MAX_CHUNK_REQUESTS_PER_USER: usize = 8;
/// A chunk body that sends nothing for this long is dropped, releasing its memory budget.
const CHUNK_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
/// Longest wait for chunk memory budget before answering 503.
const BUDGET_WAIT: Duration = Duration::from_secs(60);
/// Longest accepted upload `path`, in bytes.
const MAX_PATH_BYTES: usize = 4096;
/// Presign calls per user and second (also the burst).
const PRESIGN_PER_SECOND: NonZeroU32 = NonZeroU32::MIN.saturating_add(63);

/// Per-upload locks, verification queue, chunk memory budget, per-user chunk request slots,
/// per-user presign rate.
pub struct TransferState {
    locks: Mutex<HashMap<String, Arc<RwLock<()>>>>,
    memory: Arc<Semaphore>,
    chunk_slots: Mutex<HashMap<String, usize>>,
    presign_limiter: DefaultKeyedRateLimiter<String>,
    verify_tx: mpsc::UnboundedSender<String>,
    recheck_tx: mpsc::UnboundedSender<String>,
    verify_rx: Mutex<Option<(mpsc::UnboundedReceiver<String>, mpsc::UnboundedReceiver<String>)>>,
    verify_jobs: Mutex<HashMap<String, VerifyJob>>,
}

/// Who asked for a verification pass.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum VerifyClass {
    /// A new upload, or one still pending after a restart: served first.
    Upload,
    /// A user-requested re-check of a stored file: queued behind uploads, never on every worker.
    Recheck,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum VerifyJob {
    Queued,
    Running,
    /// Re-requested while a pass was running: run once more afterwards.
    RunningRerun(VerifyClass),
}

impl Default for TransferState {
    fn default() -> Self {
        Self::new()
    }
}

impl TransferState {
    pub fn new() -> Self {
        let (verify_tx, verify_rx) = mpsc::unbounded_channel();
        let (recheck_tx, recheck_rx) = mpsc::unbounded_channel();
        Self {
            locks: Mutex::new(HashMap::new()),
            memory: Arc::new(Semaphore::new(MEMORY_BUDGET_MIB)),
            chunk_slots: Mutex::new(HashMap::new()),
            presign_limiter: DefaultKeyedRateLimiter::keyed(
                Quota::per_second(PRESIGN_PER_SECOND).allow_burst(PRESIGN_PER_SECOND),
            ),
            verify_tx,
            recheck_tx,
            verify_rx: Mutex::new(Some((verify_rx, recheck_rx))),
            verify_jobs: Mutex::new(HashMap::new()),
        }
    }

    fn verify_queue(&self, class: VerifyClass) -> &mpsc::UnboundedSender<String> {
        match class {
            VerifyClass::Upload => &self.verify_tx,
            VerifyClass::Recheck => &self.recheck_tx,
        }
    }

    /// Queue an at-rest verification pass for file `id`. Duplicate requests coalesce; a request
    /// arriving while a pass is running schedules one more pass after it.
    pub(crate) fn enqueue_verify(&self, id: &str, class: VerifyClass) {
        let mut jobs = lock(&self.verify_jobs);
        match jobs.get(id).copied() {
            None => {
                if self.verify_queue(class).send(id.to_owned()).is_ok() {
                    jobs.insert(id.to_owned(), VerifyJob::Queued);
                }
            }
            Some(VerifyJob::Running) => {
                jobs.insert(id.to_owned(), VerifyJob::RunningRerun(class));
            }
            Some(VerifyJob::Queued | VerifyJob::RunningRerun(_)) => {}
        }
    }

    fn verify_started(&self, id: &str) {
        lock(&self.verify_jobs).insert(id.to_owned(), VerifyJob::Running);
    }

    fn verify_finished(&self, id: &str) {
        let mut jobs = lock(&self.verify_jobs);
        if let Some(VerifyJob::RunningRerun(class)) = jobs.remove(id)
            && self.verify_queue(class).send(id.to_owned()).is_ok()
        {
            jobs.insert(id.to_owned(), VerifyJob::Queued);
        }
    }

    /// One of the user's concurrent chunk request slots, or None when all are in use.
    fn try_chunk_slot(&self, user_id: &str) -> Option<ChunkSlot<'_>> {
        let mut slots = lock(&self.chunk_slots);
        let used = slots.entry(user_id.to_owned()).or_insert(0);
        if *used >= MAX_CHUNK_REQUESTS_PER_USER {
            return None;
        }
        *used += 1;
        Some(ChunkSlot { transfer: self, user_id: user_id.to_owned() })
    }

    fn lock_entry(&self, id: &str) -> Arc<RwLock<()>> {
        lock(&self.locks).entry(id.to_owned()).or_insert_with(|| Arc::new(RwLock::new(()))).clone()
    }

    /// Shared lock on upload `id` (chunk writes).
    pub(crate) async fn read_lock(&self, id: &str) -> UploadLock<'_, OwnedRwLockReadGuard<()>> {
        let mut handle = UploadLock { transfer: self, id: id.to_owned(), entry: Some(self.lock_entry(id)), guard: None };
        if let Some(entry) = handle.entry.clone() {
            handle.guard = Some(entry.read_owned().await);
        }
        handle
    }

    /// Exclusive lock on upload `id` (complete, abort, purge).
    pub(crate) async fn write_lock(&self, id: &str) -> UploadLock<'_, OwnedRwLockWriteGuard<()>> {
        let mut handle = UploadLock { transfer: self, id: id.to_owned(), entry: Some(self.lock_entry(id)), guard: None };
        if let Some(entry) = handle.entry.clone() {
            handle.guard = Some(entry.write_owned().await);
        }
        handle
    }
}

/// Holds a per-upload lock; the map entry is removed once nobody uses it any more.
pub(crate) struct UploadLock<'a, G> {
    transfer: &'a TransferState,
    id: String,
    entry: Option<Arc<RwLock<()>>>,
    guard: Option<G>,
}

impl<G> Drop for UploadLock<'_, G> {
    fn drop(&mut self) {
        let mut map = lock(&self.transfer.locks);
        drop(self.guard.take());
        drop(self.entry.take());
        if map.get(&self.id).is_some_and(|entry| Arc::strong_count(entry) == 1) {
            map.remove(&self.id);
        }
    }
}

/// A held per-user chunk request slot; released on drop.
struct ChunkSlot<'a> {
    transfer: &'a TransferState,
    user_id: String,
}

impl Drop for ChunkSlot<'_> {
    fn drop(&mut self) {
        let mut slots = lock(&self.transfer.chunk_slots);
        if let Some(used) = slots.get_mut(&self.user_id) {
            *used = used.saturating_sub(1);
            if *used == 0 {
                slots.remove(&self.user_id);
            }
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Clone, Debug, sqlx::FromRow)]
pub(crate) struct UploadRow {
    pub id: String,
    pub owner_id: String,
    pub folder_id: Option<String>,
    pub name: String,
    pub size: i64,
    pub mime: String,
    pub backend: String,
    pub backend_upload_id: Option<String>,
    pub chunk_size: i64,
    pub chunk_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Serialize)]
struct UploadView {
    id: String,
    folder_id: Option<String>,
    name: String,
    size: i64,
    chunk_size: i64,
    chunk_count: i64,
    received: Vec<i64>,
    /// Chunks can be presigned and sent straight to the bucket.
    direct: bool,
    /// Object store that verifies parts by MD5 (whole-file SHA-256 required at completion).
    bucket_checksums: bool,
    created_at: i64,
    updated_at: i64,
}

impl UploadView {
    fn new(state: &AppState, row: UploadRow, received: Vec<i64>) -> Self {
        Self {
            direct: state.storage.direct_uploads(&row.backend),
            bucket_checksums: state.storage.bucket_checksums(&row.backend),
            id: row.id,
            folder_id: row.folder_id,
            name: row.name,
            size: row.size,
            chunk_size: row.chunk_size,
            chunk_count: row.chunk_count,
            received,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

/// Requeue files stuck in `verifying`, start the verification workers and the stale-upload purge.
pub fn spawn_background(state: AppState) {
    if let Some((uploads, rechecks)) = lock(&state.transfer.verify_rx).take() {
        tokio::spawn(verify::run_workers(state.clone(), uploads, rechecks));
    }
    let requeue_state = state.clone();
    tokio::spawn(async move {
        if let Err(e) = requeue(&requeue_state).await {
            tracing::error!("failed to requeue files awaiting verification: {e}");
        }
    });
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(PURGE_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            state.transfer.presign_limiter.retain_recent();
            state.transfer.presign_limiter.shrink_to_fit();
            if let Err(e) = purge_stale(&state).await {
                tracing::error!("stale upload purge failed: {e}");
            }
        }
    });
}

/// Files left in `verifying` by a restart: read-back passes resume only where the backend has no
/// bucket checksums (or the bucket never vouched for the file); an interrupted deep verify of a
/// bucket-verified file returns it to `verified`.
async fn requeue(state: &AppState) -> AppResult<()> {
    let pending = sqlx::query_as::<_, (String, String, Option<String>)>(
        "SELECT id, backend, verify_method FROM files WHERE status = 'verifying' ORDER BY created_at",
    )
    .fetch_all(&state.db)
    .await?;
    let mut requeued = 0usize;
    for (id, backend, verify_method) in pending {
        if state.storage.bucket_checksums(&backend) && verify_method.is_some() {
            sqlx::query("UPDATE files SET status = 'verified' WHERE id = ? AND status = 'verifying'")
                .bind(&id)
                .execute(&state.db)
                .await?;
        } else {
            state.transfer.enqueue_verify(&id, VerifyClass::Upload);
            requeued += 1;
        }
    }
    if requeued > 0 {
        tracing::info!(count = requeued, "requeued files awaiting verification");
    }
    Ok(())
}

async fn purge_stale(state: &AppState) -> AppResult<()> {
    let ttl_secs = state.settings().upload_ttl_hours.max(1).saturating_mul(3600);
    let cutoff = now().saturating_sub(ttl_secs);
    let ids = sqlx::query_scalar::<_, String>("SELECT id FROM uploads WHERE updated_at < ?")
        .bind(cutoff)
        .fetch_all(&state.db)
        .await?;
    for id in ids {
        let _lock = state.transfer.write_lock(&id).await;
        let Some(upload) = sqlx::query_as::<_, UploadRow>("SELECT * FROM uploads WHERE id = ? AND updated_at < ?")
            .bind(&id)
            .bind(cutoff)
            .fetch_optional(&state.db)
            .await?
        else {
            continue;
        };
        if let Err(e) = discard_stored(state, &upload.backend, &upload.id, upload.backend_upload_id.as_deref()).await {
            tracing::warn!(upload = %upload.id, "failed to discard stale upload: {e}");
            continue;
        }
        sqlx::query("DELETE FROM uploads WHERE id = ?").bind(&upload.id).execute(&state.db).await?;
        tracing::info!(upload = %upload.id, name = %upload.name, "purged abandoned upload");
    }
    Ok(())
}

/// Drop everything stored for upload `id`: the unfinished upload and, in case it was finalized in
/// storage just before a crash or abort, the completed object. Skipped when `id` has become a
/// file. Callers hold the upload's write lock.
async fn discard_stored(state: &AppState, backend: &str, id: &str, session: Option<&str>) -> AppResult<()> {
    let is_file = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM files WHERE id = ?")
        .bind(id)
        .fetch_one(&state.db)
        .await?
        > 0;
    if is_file {
        return Ok(());
    }
    state.storage.abort_upload(backend, id, session).await?;
    state.storage.delete(backend, id).await
}

/// Discard the stored data of an upload whose row was already deleted (folder/user deletion).
/// Waits for in-flight chunk writes so nothing lands after the abort.
pub(crate) async fn abort_orphaned(state: &AppState, backend: &str, id: &str, session: Option<&str>) -> AppResult<()> {
    let _lock = state.transfer.write_lock(id).await;
    discard_stored(state, backend, id, session).await
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/uploads", get(list_uploads).post(create_upload))
        .route("/api/uploads/{id}", get(get_upload).delete(delete_upload))
        .route("/api/uploads/{id}/chunks/{index}", put(put_chunk).layer(DefaultBodyLimit::disable()))
        .route("/api/uploads/{id}/chunks/{index}/presign", post(direct::presign))
        .route("/api/uploads/{id}/chunks/{index}/commit", post(direct::commit))
        .route("/api/uploads/{id}/complete", post(complete_upload))
        .route("/api/sharex/upload", post(sharex::sharex_upload).layer(DefaultBodyLimit::disable()))
}

async fn load_upload(db: &sqlx::SqlitePool, id: &str, owner_id: &str) -> AppResult<UploadRow> {
    sqlx::query_as::<_, UploadRow>("SELECT * FROM uploads WHERE id = ? AND owner_id = ?")
        .bind(id)
        .bind(owner_id)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| AppError::not_found("Upload not found"))
}

/// Received chunk indices. A presigned chunk (`md5` recorded, no part id yet) only counts once
/// committed; relayed chunks on the local backend have neither.
async fn received_chunks(db: &sqlx::SqlitePool, id: &str) -> AppResult<Vec<i64>> {
    Ok(sqlx::query_scalar::<_, i64>(
        "SELECT idx FROM upload_chunks WHERE upload_id = ? AND (part_id IS NOT NULL OR md5 IS NULL) ORDER BY idx",
    )
    .bind(id)
    .fetch_all(db)
    .await?)
}

async fn list_uploads(State(state): State<AppState>, user: AuthUser) -> AppResult<Json<serde_json::Value>> {
    let rows = sqlx::query_as::<_, UploadRow>("SELECT * FROM uploads WHERE owner_id = ? ORDER BY created_at DESC")
        .bind(&user.id)
        .fetch_all(&state.db)
        .await?;
    let chunks = sqlx::query_as::<_, (String, i64)>(
        "SELECT c.upload_id, c.idx FROM upload_chunks c JOIN uploads u ON u.id = c.upload_id \
         WHERE u.owner_id = ? AND (c.part_id IS NOT NULL OR c.md5 IS NULL) ORDER BY c.upload_id, c.idx",
    )
    .bind(&user.id)
    .fetch_all(&state.db)
    .await?;
    let mut received: HashMap<String, Vec<i64>> = HashMap::new();
    for (upload_id, idx) in chunks {
        received.entry(upload_id).or_default().push(idx);
    }
    let items: Vec<UploadView> = rows
        .into_iter()
        .map(|row| {
            let got = received.remove(&row.id).unwrap_or_default();
            UploadView::new(&state, row, got)
        })
        .collect();
    Ok(Json(serde_json::json!({ "items": items })))
}

async fn get_upload(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
) -> AppResult<Json<UploadView>> {
    let Path(id) = path?;
    let row = load_upload(&state.db, &id, &user.id).await?;
    let received = received_chunks(&state.db, &id).await?;
    Ok(Json(UploadView::new(&state, row, received)))
}

#[derive(Deserialize)]
struct CreateUpload {
    #[serde(default)]
    folder_id: Option<String>,
    path: String,
    size: i64,
}

/// Server-chosen chunk size (§6): the configured size, doubled until the part count fits.
fn choose_chunk_size(size: u64, configured: i64) -> AppResult<(i64, i64)> {
    let mut chunk_size = configured.clamp(MIN_CHUNK_SIZE, MAX_CHUNK_SIZE);
    loop {
        let count = size.div_ceil(chunk_size.unsigned_abs());
        if count <= MAX_CHUNKS {
            return Ok((chunk_size, count as i64));
        }
        if chunk_size >= MAX_CHUNK_SIZE {
            return Err(AppError::new(StatusCode::PAYLOAD_TOO_LARGE, "file_too_large", "File is too large"));
        }
        chunk_size = (chunk_size * 2).min(MAX_CHUNK_SIZE);
    }
}

fn quota_exceeded() -> AppError {
    AppError::new(StatusCode::PAYLOAD_TOO_LARGE, "quota_exceeded", "Not enough storage quota left for this file")
}

async fn ensure_quota(conn: &mut SqliteConnection, user_id: &str, size: i64, quota: i64) -> AppResult<()> {
    if quota > 0 {
        let used = files::used_bytes_conn(conn, user_id).await?;
        if used.saturating_add(size) > quota {
            return Err(quota_exceeded());
        }
    }
    Ok(())
}

/// Reserve chunk memory for `bytes` buffered bytes; 503 `server_busy` when none frees up in time.
async fn acquire_budget(transfer: &TransferState, bytes: usize) -> AppResult<OwnedSemaphorePermit> {
    let permits = u32::try_from(bytes.div_ceil(MIB).clamp(1, MEMORY_BUDGET_MIB)).map_err(AppError::internal)?;
    tokio::time::timeout(BUDGET_WAIT, transfer.memory.clone().acquire_many_owned(permits))
        .await
        .map_err(|_| AppError::new(StatusCode::SERVICE_UNAVAILABLE, "server_busy", "Server is busy, retry shortly"))?
        .map_err(AppError::internal)
}

/// mkdir -p `dirs` under `parent`; returns the deepest folder id.
async fn ensure_folders(
    conn: &mut SqliteConnection,
    owner_id: &str,
    mut parent: Option<String>,
    dirs: &[&str],
) -> AppResult<Option<String>> {
    if let Some(folder_id) = parent.as_deref() {
        if !files::owned_folder_exists(conn, owner_id, folder_id).await? {
            return Err(AppError::not_found("Folder not found"));
        }
    }
    for name in dirs {
        if let Some(id) = files::find_folder(conn, owner_id, parent.as_deref(), name).await? {
            parent = Some(id);
            continue;
        }
        if files::name_taken(conn, owner_id, parent.as_deref(), name, None).await? {
            return Err(AppError::conflict("name_conflict", format!("A file named \"{name}\" already exists")));
        }
        let id = new_id();
        let inserted = sqlx::query("INSERT INTO folders (id, owner_id, parent_id, name, created_at) VALUES (?, ?, ?, ?, ?)")
            .bind(&id)
            .bind(owner_id)
            .bind(parent.as_deref())
            .bind(*name)
            .bind(now())
            .execute(&mut *conn)
            .await;
        match inserted {
            Ok(_) => parent = Some(id),
            Err(e) if files::is_unique_violation(&e) => {
                // Created concurrently by a sibling upload of the same directory.
                match files::find_folder(conn, owner_id, parent.as_deref(), name).await? {
                    Some(existing) => parent = Some(existing),
                    None => {
                        return Err(AppError::conflict("name_conflict", format!("Folder \"{name}\" could not be created")));
                    }
                }
            }
            Err(e) => return Err(e.into()),
        }
    }
    Ok(parent)
}

fn invalid_path(message: impl Into<String>) -> AppError {
    AppError::bad_request("invalid_path", message)
}

/// A validated upload request, ready to be registered.
struct NewUpload {
    id: String,
    owner_id: String,
    folder_id: Option<String>,
    dirs: Vec<String>,
    name: String,
    size: i64,
    mime: String,
    backend: String,
    chunk_size: i64,
    chunk_count: i64,
    quota: i64,
    created_at: i64,
}

async fn create_upload(
    State(state): State<AppState>,
    user: AuthUser,
    body: Result<Json<CreateUpload>, JsonRejection>,
) -> AppResult<(StatusCode, Json<UploadView>)> {
    let Json(req) = body?;
    if req.path.len() > MAX_PATH_BYTES {
        return Err(invalid_path(format!("Path is longer than {MAX_PATH_BYTES} bytes")));
    }
    let mut dirs: Vec<String> = req.path.split('/').map(str::to_owned).collect();
    if dirs.iter().any(|c| !files::valid_name(c)) {
        return Err(invalid_path("Invalid path: every component must be a valid name"));
    }
    let Some(name) = dirs.pop() else {
        return Err(invalid_path("Path is empty"));
    };
    if i64::try_from(dirs.len()).unwrap_or(i64::MAX) > files::MAX_DEPTH {
        return Err(invalid_path("folder nesting too deep"));
    }
    let size = u64::try_from(req.size).map_err(|_| AppError::bad_request("invalid_size", "Size must not be negative"))?;
    let folder_id = req.folder_id.filter(|f| !f.is_empty());

    let settings = state.settings();
    if settings.max_file_size_bytes > 0 && req.size > settings.max_file_size_bytes {
        return Err(AppError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "file_too_large",
            format!("Files may be at most {} bytes", settings.max_file_size_bytes),
        ));
    }
    let (chunk_size, chunk_count) = choose_chunk_size(size, settings.chunk_size_bytes)?;
    let quota = effective_quota(&settings, user.quota_bytes);
    {
        let mut conn = state.db.acquire().await?;
        ensure_quota(&mut conn, &user.id, req.size, quota).await?;
    }

    let new = NewUpload {
        id: new_id(),
        owner_id: user.id.clone(),
        folder_id,
        dirs,
        mime: files::mime_for(&name),
        name,
        size: req.size,
        backend: state.storage.default_backend(),
        chunk_size,
        chunk_count,
        quota,
        created_at: now(),
    };
    // Detached: a dropped connection must not cancel between the storage and the DB step.
    let task_state = state.clone();
    let view = tokio::spawn(async move { init_upload(&task_state, new).await }).await??;
    Ok((StatusCode::CREATED, Json(view)))
}

/// Reserve the upload row (quota, folders) first, then open the storage session.
async fn init_upload(state: &AppState, new: NewUpload) -> AppResult<UploadView> {
    let _lock = state.transfer.write_lock(&new.id).await;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    ensure_quota(&mut tx, &new.owner_id, new.size, new.quota).await?;
    let depth = files::folder_depth(&mut tx, new.folder_id.as_deref()).await?;
    if depth.saturating_add(i64::try_from(new.dirs.len()).unwrap_or(i64::MAX)) > files::MAX_DEPTH {
        return Err(invalid_path("folder nesting too deep"));
    }
    let dirs: Vec<&str> = new.dirs.iter().map(String::as_str).collect();
    let target = ensure_folders(&mut tx, &new.owner_id, new.folder_id.clone(), &dirs).await?;
    sqlx::query(
        "INSERT INTO uploads (id, owner_id, folder_id, name, size, mime, backend, backend_upload_id, \
         chunk_size, chunk_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)",
    )
    .bind(&new.id)
    .bind(&new.owner_id)
    .bind(target.as_deref())
    .bind(&new.name)
    .bind(new.size)
    .bind(&new.mime)
    .bind(&new.backend)
    .bind(new.chunk_size)
    .bind(new.chunk_count)
    .bind(new.created_at)
    .bind(new.created_at)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    let session = match state.storage.begin_upload(&new.backend, &new.id, new.size.unsigned_abs()).await {
        Ok(session) => session,
        Err(e) => {
            drop_upload_row(state, &new.id).await;
            return Err(e);
        }
    };
    let stored = sqlx::query("UPDATE uploads SET backend_upload_id = ? WHERE id = ?")
        .bind(session.as_deref())
        .bind(&new.id)
        .execute(&state.db)
        .await;
    match stored {
        Ok(done) if done.rows_affected() > 0 => {}
        outcome => {
            if let Err(e) = state.storage.abort_upload(&new.backend, &new.id, session.as_deref()).await {
                tracing::warn!(upload = %new.id, "failed to abort upload after init failure: {e}");
            }
            return Err(match outcome {
                // The row vanished meanwhile (its folder was deleted).
                Ok(_) => AppError::not_found("Target folder no longer exists"),
                Err(e) => {
                    drop_upload_row(state, &new.id).await;
                    e.into()
                }
            });
        }
    }
    Ok(UploadView {
        direct: state.storage.direct_uploads(&new.backend),
        bucket_checksums: state.storage.bucket_checksums(&new.backend),
        id: new.id,
        folder_id: target,
        name: new.name,
        size: new.size,
        chunk_size: new.chunk_size,
        chunk_count: new.chunk_count,
        received: Vec::new(),
        created_at: new.created_at,
        updated_at: new.created_at,
    })
}

async fn drop_upload_row(state: &AppState, id: &str) {
    if let Err(e) = sqlx::query("DELETE FROM uploads WHERE id = ?").bind(id).execute(&state.db).await {
        tracing::warn!(upload = %id, "failed to remove upload row after init failure: {e}");
    }
}

fn invalid_chunk(message: impl Into<String>) -> AppError {
    AppError::bad_request("invalid_chunk", message)
}

/// Exact byte length of chunk `index`.
fn chunk_len(upload: &UploadRow, index: u32) -> u64 {
    let size = upload.size.unsigned_abs();
    let chunk_size = upload.chunk_size.unsigned_abs();
    let offset = u64::from(index) * chunk_size;
    size.saturating_sub(offset).min(chunk_size)
}

/// Parses and range-checks a chunk index from the path.
fn chunk_index(upload: &UploadRow, raw: &str) -> AppResult<u32> {
    let index: u32 = raw.parse().map_err(|_| invalid_chunk("Invalid chunk index"))?;
    if i64::from(index) >= upload.chunk_count {
        return Err(invalid_chunk(format!("Chunk index {index} out of range (0..{})", upload.chunk_count)));
    }
    Ok(index)
}

/// Buffers exactly `expected` bytes, aborting as soon as the body is longer or stalls.
async fn read_chunk_body(body: Body, expected: usize) -> AppResult<Bytes> {
    let mut buf = BytesMut::with_capacity(expected);
    let mut stream = body.into_data_stream();
    loop {
        let frame = match tokio::time::timeout(CHUNK_IDLE_TIMEOUT, stream.next()).await {
            Ok(Some(frame)) => frame,
            Ok(None) => break,
            Err(_) => {
                return Err(AppError::new(StatusCode::REQUEST_TIMEOUT, "chunk_timeout", "Chunk upload stalled"));
            }
        };
        let bytes = frame.map_err(|e| invalid_chunk(format!("Failed to read chunk body: {e}")))?;
        if buf.len() + bytes.len() > expected {
            return Err(invalid_chunk(format!("Chunk is longer than the expected {expected} bytes")));
        }
        buf.extend_from_slice(&bytes);
    }
    if buf.len() != expected {
        return Err(invalid_chunk(format!("Chunk has {} bytes, expected {expected}", buf.len())));
    }
    Ok(buf.freeze())
}

fn blake3_rayon(data: &[u8]) -> blake3::Hash {
    let mut hasher = blake3::Hasher::new();
    hasher.update_rayon(data);
    hasher.finalize()
}

async fn put_chunk(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<(String, String)>, PathRejection>,
    headers: HeaderMap,
    body: Body,
) -> AppResult<StatusCode> {
    let Path((id, index)) = path?;
    let _slot = state.transfer.try_chunk_slot(&user.id).ok_or_else(|| {
        AppError::new(StatusCode::TOO_MANY_REQUESTS, "too_many_requests", "Too many concurrent chunk uploads")
    })?;
    let upload = load_upload(&state.db, &id, &user.id).await?;
    let index = chunk_index(&upload, &index)?;
    let expected = chunk_len(&upload, index);
    let expected_hash = headers
        .get("x-chunk-hash")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| blake3::Hash::from_hex(v.trim()).ok())
        .ok_or_else(|| invalid_chunk("Missing or malformed X-Chunk-Hash header"))?;
    if let Some(declared) = headers.get(header::CONTENT_LENGTH) {
        let declared = declared.to_str().ok().and_then(|v| v.trim().parse::<u64>().ok());
        if declared != Some(expected) {
            return Err(invalid_chunk(format!("Chunk {index} must be exactly {expected} bytes")));
        }
    }
    let expected = usize::try_from(expected).map_err(AppError::internal)?;
    // Object stores check every part against its MD5, so the relay computes it.
    let bucket = state.storage.bucket_checksums(&upload.backend);
    let declared_md5 = headers.get("x-chunk-md5").and_then(|v| v.to_str().ok()).and_then(direct::parse_md5);

    // Bound the RAM held by concurrently buffered chunks.
    let _memory = acquire_budget(&state.transfer, expected).await?;

    let data = read_chunk_body(body, expected).await?;
    let (data, actual, md5) = tokio::task::spawn_blocking(move || {
        let hash = blake3_rayon(&data);
        let md5 = bucket.then(|| direct::md5_of(&data));
        (data, hash, md5)
    })
    .await?;
    let md5_mismatch = matches!((declared_md5, md5), (Some(declared), Some(computed)) if declared != computed);
    if actual != expected_hash || md5_mismatch {
        return Err(AppError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "chunk_hash_mismatch",
            format!("Chunk {index} does not match its hash"),
        ));
    }

    let _lock = state.transfer.read_lock(&id).await;
    // Re-check under the lock: the upload may have been completed or aborted meanwhile.
    let upload = load_upload(&state.db, &id, &user.id).await?;
    let offset = u64::from(index) * upload.chunk_size.unsigned_abs();
    let part_id = state
        .storage
        .put_chunk(&upload.backend, &upload.id, upload.backend_upload_id.as_deref(), index, offset, data, md5)
        .await?;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "INSERT INTO upload_chunks (upload_id, idx, hash, md5, part_id) VALUES (?, ?, ?, ?, ?) \
         ON CONFLICT (upload_id, idx) DO UPDATE SET hash = excluded.hash, md5 = excluded.md5, \
         part_id = excluded.part_id",
    )
    .bind(&upload.id)
    .bind(i64::from(index))
    .bind(actual.to_hex().to_string())
    .bind(md5.map(hex::encode))
    .bind(part_id.as_deref())
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE uploads SET updated_at = ? WHERE id = ?")
        .bind(now())
        .bind(&upload.id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct CompleteUpload {
    root_hash: String,
    /// Whole-file SHA-256 (hex) computed by the uploader; required for object-store backends.
    #[serde(default)]
    sha256: Option<String>,
}

fn root_mismatch() -> AppError {
    AppError::new(StatusCode::UNPROCESSABLE_ENTITY, "root_hash_mismatch", "Root hash does not match the uploaded chunks")
}

async fn complete_upload(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
    body: Result<Json<CompleteUpload>, JsonRejection>,
) -> AppResult<Json<serde_json::Value>> {
    let Path(id) = path?;
    let Json(req) = body?;
    let claimed = blake3::Hash::from_hex(req.root_hash.trim()).map_err(|_| root_mismatch())?;
    let sha256 = match req.sha256.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(hex_digest) => Some(
            direct::parse_sha256(hex_digest)
                .ok_or_else(|| AppError::bad_request("invalid_sha256", "sha256 must be 64 hex characters"))?,
        ),
        None => None,
    };
    // Detached: a dropped connection must not cancel between the storage and the DB step.
    let task_state = state.clone();
    let owner_id = user.id;
    let file = tokio::spawn(async move { complete_inner(&task_state, &id, &owner_id, claimed, sha256, true).await })
        .await??;
    Ok(Json(serde_json::json!({ "file": file })))
}

/// Completes an upload whose chunks are all received. `sha256` is the uploader's whole-file
/// SHA-256; `require_sha256` is false only for server-side ingests.
async fn complete_inner(
    state: &AppState,
    id: &str,
    owner_id: &str,
    claimed: blake3::Hash,
    sha256: Option<[u8; 32]>,
    require_sha256: bool,
) -> AppResult<FileRow> {
    let _lock = state.transfer.write_lock(id).await;
    let Some(upload) = sqlx::query_as::<_, UploadRow>("SELECT * FROM uploads WHERE id = ? AND owner_id = ?")
        .bind(id)
        .bind(owner_id)
        .fetch_optional(&state.db)
        .await?
    else {
        // Already completed (e.g. a retry after a lost response): answer with the file.
        let file = sqlx::query_as::<_, FileRow>("SELECT * FROM files WHERE id = ? AND owner_id = ?")
            .bind(id)
            .bind(owner_id)
            .fetch_optional(&state.db)
            .await?
            .ok_or_else(|| AppError::not_found("Upload not found"))?;
        if file.root_hash != claimed.to_hex().as_str() {
            return Err(root_mismatch());
        }
        return Ok(file);
    };
    let bucket = state.storage.bucket_checksums(&upload.backend);
    if bucket && require_sha256 && sha256.is_none() {
        return Err(AppError::bad_request("missing_sha256", "The whole-file sha256 is required for this storage"));
    }
    let chunks = sqlx::query_as::<_, direct::ChunkRow>(
        "SELECT idx, hash, md5, part_id FROM upload_chunks \
         WHERE upload_id = ? AND (part_id IS NOT NULL OR md5 IS NULL) ORDER BY idx",
    )
    .bind(&upload.id)
    .fetch_all(&state.db)
    .await?;
    let have = i64::try_from(chunks.len()).map_err(AppError::internal)?;
    if have != upload.chunk_count {
        return Err(AppError::conflict(
            "incomplete_upload",
            format!("{} of {} chunks missing", upload.chunk_count - have, upload.chunk_count),
        ));
    }
    let mut root = blake3::Hasher::new();
    for (position, chunk) in chunks.iter().enumerate() {
        let digest = blake3::Hash::from_hex(&chunk.hash).map_err(AppError::internal)?;
        if usize::try_from(chunk.idx).ok() != Some(position) {
            return Err(AppError::internal(format!("upload {} has a gap at chunk {position}", upload.id)));
        }
        root.update(digest.as_bytes());
    }
    let root = root.finalize();
    if root != claimed {
        return Err(root_mismatch());
    }
    let sha256_hex = sha256.map(hex::encode);

    let completion = if bucket {
        match direct::finish_object_store(state, &upload, &chunks).await? {
            direct::BucketVerdict::Verified => Completion::BucketVerified,
            direct::BucketVerdict::ReadBack => Completion::ReadBack,
        }
    } else {
        let parts = chunks.iter().map(|c| FinishedPart { part_id: c.part_id.clone() }).collect();
        state
            .storage
            .finish_upload(&upload.backend, &upload.id, upload.backend_upload_id.as_deref(), parts)
            .await?;
        Completion::ReadBack
    };
    // If this fails the assembled object stays: `finish_upload` is idempotent, so a retried
    // completion picks it up, and whatever removes the upload (cancel, purge, folder or user
    // deletion) removes the object with it.
    let file = finalize_upload(state, &upload, &root.to_hex(), sha256_hex.as_deref(), completion).await?;
    if file.status == "verifying" {
        state.transfer.enqueue_verify(&file.id, VerifyClass::Upload);
    }
    Ok(file)
}

/// How a completed upload's at-rest integrity is established.
#[derive(Clone, Copy)]
enum Completion {
    /// The bucket's checksums matched: `verified` now, no read-back.
    BucketVerified,
    /// `verifying` until the read-back pass has run.
    ReadBack,
}

async fn finalize_upload(
    state: &AppState,
    upload: &UploadRow,
    root_hash: &str,
    sha256: Option<&str>,
    completion: Completion,
) -> AppResult<FileRow> {
    let created_at = now();
    let (status, verified_at, verify_method) = match completion {
        Completion::BucketVerified => ("verified", Some(created_at), Some("bucket_checksum")),
        Completion::ReadBack => ("verifying", None, None),
    };
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let name = files::unique_name(&mut tx, &upload.owner_id, upload.folder_id.as_deref(), &upload.name).await?;
    sqlx::query(
        "INSERT INTO files (id, owner_id, folder_id, name, size, mime, backend, chunk_size, root_hash, sha256, \
         status, created_at, verified_at, download_count, verify_method) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)",
    )
    .bind(&upload.id)
    .bind(&upload.owner_id)
    .bind(upload.folder_id.as_deref())
    .bind(&name)
    .bind(upload.size)
    .bind(&upload.mime)
    .bind(&upload.backend)
    .bind(upload.chunk_size)
    .bind(root_hash)
    .bind(sha256)
    .bind(status)
    .bind(created_at)
    .bind(verified_at)
    .bind(verify_method)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM uploads WHERE id = ?").bind(&upload.id).execute(&mut *tx).await?;
    let file = sqlx::query_as::<_, FileRow>("SELECT * FROM files WHERE id = ?")
        .bind(&upload.id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(file)
}

async fn delete_upload(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<String>, PathRejection>,
) -> AppResult<StatusCode> {
    let Path(id) = path?;
    // Detached: a dropped connection must not cancel between the storage and the DB step.
    let owner_id = user.id;
    tokio::spawn(async move {
        let _lock = state.transfer.write_lock(&id).await;
        let upload = load_upload(&state.db, &id, &owner_id).await?;
        discard_stored(&state, &upload.backend, &upload.id, upload.backend_upload_id.as_deref()).await?;
        sqlx::query("DELETE FROM uploads WHERE id = ?").bind(&upload.id).execute(&state.db).await?;
        Ok::<_, AppError>(())
    })
    .await??;
    Ok(StatusCode::NO_CONTENT)
}
