//! Blob storage. Backends are configured instances of a [`Kind`] (local directory, Cloudflare R2,
//! S3-compatible, …) stored in `storage_backends` and managed by admins at runtime. Every
//! file/upload row names the backend id it lives on and is always served from it.
//!
//! Adding a backend type = one module implementing [`Backend`] + one [`Kind`] + one entry in
//! [`KINDS`]; validation, secret masking, the connection probe and the admin form are generic.

mod api;
mod kind;
mod local;
mod probe;
mod s3;

use std::collections::HashMap;
use std::ops::Range;
use std::path::PathBuf;
use std::sync::{Arc, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard};

use anyhow::Context;
use axum::http::StatusCode;
use bytes::Bytes;
use serde_json::{Map, Value};

use crate::config::Config;
use crate::crypto::MasterKey;
use crate::error::{AppError, AppResult};

pub use self::api::router;
pub use self::kind::{KINDS, Kind};

pub type ByteStream = futures_util::stream::BoxStream<'static, std::io::Result<bytes::Bytes>>;

/// Id and name of the built-in backend (`<data_dir>/uploads` + `<data_dir>/blobs`).
const BUILTIN_ID: &str = "local";
const BUILTIN_NAME: &str = "Local disk";

/// Error code of backend failures whose message is meant for admins (probe results, logs) only.
const STORAGE_ERROR: &str = "storage_error";

/// One backend type's implementation. Methods receive validated object ids.
#[async_trait::async_trait]
pub trait Backend: Send + Sync + 'static {
    /// Start receiving object `id`; returns a session token to persist, if any.
    ///
    /// `size` is a hint, not a promise: the exact size when known, otherwise a lower bound of the
    /// final size (> 0 means the object is not empty). Implementations must accept chunks beyond
    /// `size` and must not truncate the object to it.
    async fn begin_upload(&self, id: &str, size: u64) -> AppResult<Option<String>>;
    /// Store one chunk (`offset = index * chunk_size`); returns a part id to persist, if any.
    async fn put_chunk(&self, id: &str, session: Option<&str>, index: u32, offset: u64, data: Bytes) -> AppResult<Option<String>>;
    /// Make the object durable and readable; idempotent. Zero-byte objects have no parts.
    async fn finish_upload(&self, id: &str, session: Option<&str>, parts: Vec<Option<String>>) -> AppResult<()>;
    /// Drop an unfinished upload; a missing upload is Ok.
    async fn abort_upload(&self, id: &str, session: Option<&str>) -> AppResult<()>;
    /// Stream exactly `range` (None = everything); a missing object is `AppError::not_found`.
    async fn read(&self, id: &str, range: Option<Range<u64>>) -> AppResult<ByteStream>;
    /// Delete a completed object; missing is Ok.
    async fn delete(&self, id: &str) -> AppResult<()>;
    /// Filesystem path of a completed object, for backends that have one.
    fn local_path(&self, _id: &str) -> Option<PathBuf> {
        None
    }
    /// Short-lived URL from which the client downloads the object directly (no request to the
    /// backend; pure computation). `None` = downloads are streamed through the server.
    async fn direct_url(&self, _id: &str, _opts: DirectOpts<'_>) -> AppResult<Option<String>> {
        Ok(None)
    }
    /// Origin (`scheme://host[:port]`) of the URLs `direct_url` returns, for the CSP.
    fn direct_origin(&self) -> Option<String> {
        None
    }
}

/// Response metadata a direct download URL makes the backend answer with.
#[derive(Clone, Copy, Debug)]
pub struct DirectOpts<'a> {
    pub filename: &'a str,
    pub mime: &'a str,
    /// `Content-Disposition: inline` (else `attachment`).
    pub inline: bool,
}

/// Server context available to [`Kind::build`].
#[derive(Clone, Debug)]
pub struct BuildCtx {
    /// Directories of the built-in local backend (`<data_dir>/uploads`, `<data_dir>/blobs`).
    pub uploads_dir: PathBuf,
    pub blobs_dir: PathBuf,
    /// Instance only serves a connection test: backends should fail fast instead of retrying.
    pub probe: bool,
}

/// A backend failure, described with its whole `source()` chain. [`Storage`] logs it and answers
/// clients with a generic 500; the connection probe and backend status show it to admins.
pub fn backend_error(err: impl std::error::Error + 'static) -> AppError {
    backend_message(error_chain(&err))
}

/// A backend failure described by a message of its own (no underlying error value).
pub fn backend_message(message: impl Into<String>) -> AppError {
    AppError::new(StatusCode::INTERNAL_SERVER_ERROR, STORAGE_ERROR, message)
}

/// `"outer: inner: root cause"` over the `source()` chain. Error types that already print their
/// source get it cut from their own text, repeated parts are dropped, and object_store's retry
/// statistics are removed, so the root cause (DNS, refused connection, TLS, …) stays readable.
fn error_chain(err: &(dyn std::error::Error + 'static)) -> String {
    let mut levels = Vec::new();
    let mut current = Some(err);
    while let Some(level) = current {
        levels.push(level.to_string());
        current = level.source();
    }
    let mut parts: Vec<&str> = Vec::new();
    for (index, text) in levels.iter().enumerate() {
        let mut own = text.as_str();
        if let Some(next) = levels.get(index + 1).filter(|next| !next.is_empty())
            && let Some(at) = own.rfind(next.as_str())
        {
            own = &own[..at];
        }
        let own = without_retry_stats(own.trim_end_matches(|c: char| c == ':' || c == '-' || c.is_whitespace()));
        if !own.is_empty() && !parts.contains(&own) {
            parts.push(own);
        }
    }
    parts.join(": ")
}

/// `Error performing PUT <uri> in 180ms, after 1 retries, …` → `Error performing PUT <uri>`
/// (URIs contain no spaces, so the first `" in "` ends the request description).
fn without_retry_stats(text: &str) -> &str {
    match text.strip_prefix("Error performing ").and_then(|_| text.find(" in ")) {
        Some(end) => &text[..end],
        None => text,
    }
}

/// Live state of an enabled backend: built instance, or why it could not be built.
type Live = Result<Arc<dyn Backend>, String>;

struct Registry {
    backends: HashMap<String, Live>,
    default: String,
    /// `direct_origin` of every live backend; recomputed whenever `backends` changes.
    direct_origins: Vec<String>,
}

impl Registry {
    fn new(backends: HashMap<String, Live>, default: String) -> Self {
        let mut registry = Self { backends, default, direct_origins: Vec::new() };
        registry.refresh_origins();
        registry
    }

    fn refresh_origins(&mut self) {
        let mut origins: Vec<String> =
            self.backends.values().flatten().filter_map(|backend| backend.direct_origin()).collect();
        origins.sort_unstable();
        origins.dedup();
        self.direct_origins = origins;
    }
}

pub struct Storage {
    ctx: BuildCtx,
    /// Seals/opens `FieldKind::Secret` values of stored configs.
    key: MasterKey,
    live: RwLock<Registry>,
    /// Serializes admin mutations so the table and the live registry change together.
    admin: tokio::sync::Mutex<()>,
}

#[derive(Clone, Debug, sqlx::FromRow)]
struct BackendRow {
    id: String,
    kind: String,
    name: String,
    config: String,
    enabled: bool,
    is_default: bool,
    created_at: i64,
}

impl BackendRow {
    fn builtin(&self) -> bool {
        self.id == BUILTIN_ID
    }

    fn config_map(&self) -> Result<Map<String, Value>, String> {
        serde_json::from_str(&self.config).map_err(|e| format!("stored configuration is not a JSON object: {e}"))
    }
}

impl Storage {
    /// Ensures the built-in row exists, then builds every enabled backend from the table.
    /// A backend whose config fails to build (or whose secrets cannot be opened with `key`) is
    /// kept as "error" (logged), not a startup failure.
    pub async fn load(db: &sqlx::SqlitePool, config: &Config, key: MasterKey) -> anyhow::Result<Self> {
        let ctx = BuildCtx { uploads_dir: config.uploads_dir(), blobs_dir: config.blobs_dir(), probe: false };
        sqlx::query(
            "INSERT OR IGNORE INTO storage_backends (id, kind, name, config, enabled, is_default, created_at) \
             VALUES (?, ?, ?, '{}', 1, 0, ?)",
        )
        .bind(BUILTIN_ID)
        .bind(local::KIND.id)
        .bind(BUILTIN_NAME)
        .bind(crate::util::now())
        .execute(db)
        .await
        .context("creating the built-in storage backend")?;
        sqlx::query(
            "UPDATE storage_backends SET is_default = 1, enabled = 1 \
             WHERE id = ? AND NOT EXISTS (SELECT 1 FROM storage_backends WHERE is_default = 1)",
        )
        .bind(BUILTIN_ID)
        .execute(db)
        .await
        .context("selecting the default storage backend")?;

        let rows: Vec<BackendRow> = sqlx::query_as("SELECT * FROM storage_backends")
            .fetch_all(db)
            .await
            .context("loading storage backends")?;
        if !rows.iter().any(BackendRow::builtin) {
            anyhow::bail!(
                "the built-in storage backend could not be created: another backend is already named \"{BUILTIN_NAME}\""
            );
        }

        let mut backends = HashMap::new();
        let mut default = BUILTIN_ID.to_owned();
        for row in rows {
            if row.is_default {
                default.clone_from(&row.id);
            }
            if row.enabled {
                let live = build_row(&row, &ctx, &key).await;
                if let Err(err) = &live {
                    tracing::warn!(backend = %row.id, name = %row.name, "storage backend unavailable: {err}");
                }
                backends.insert(row.id, live);
            }
        }
        Ok(Self {
            ctx,
            key,
            live: RwLock::new(Registry::new(backends, default)),
            admin: tokio::sync::Mutex::new(()),
        })
    }

    /// Id of the backend for new uploads.
    pub fn default_backend(&self) -> String {
        self.read_registry().default.clone()
    }

    /// Start receiving object `id`. Returns a backend session token to persist
    /// (`uploads.backend_upload_id`), e.g. a multipart upload id; None when the backend needs none.
    /// `size` is the exact size when known, otherwise a lower bound of the final size (a hint:
    /// chunks may extend past it; > 0 means the object is not empty).
    pub async fn begin_upload(&self, backend: &str, id: &str, size: u64) -> AppResult<Option<String>> {
        check_id(id)?;
        self.get(backend)?.begin_upload(id, size).await.map_err(|e| outward(backend, e))
    }

    /// Store one already-verified chunk. `offset = index * chunk_size`. Safe to call concurrently for
    /// distinct indices and to repeat for the same index (last write wins). Returns a part id to
    /// persist (`upload_chunks.part_id`), e.g. a multipart part ETag; None when the backend needs none.
    pub async fn put_chunk(
        &self,
        backend: &str,
        id: &str,
        session: Option<&str>,
        index: u32,
        offset: u64,
        data: bytes::Bytes,
    ) -> AppResult<Option<String>> {
        check_id(id)?;
        self.get(backend)?
            .put_chunk(id, session, index, offset, data)
            .await
            .map_err(|e| outward(backend, e))
    }

    /// Finalize. `parts[i]` = part id returned for chunk i (all chunks, index order). Afterwards the
    /// object is durable and readable through `read`. Must work for zero-byte objects (no parts).
    pub async fn finish_upload(
        &self,
        backend: &str,
        id: &str,
        session: Option<&str>,
        parts: Vec<Option<String>>,
    ) -> AppResult<()> {
        check_id(id)?;
        self.get(backend)?
            .finish_upload(id, session, parts)
            .await
            .map_err(|e| outward(backend, e))
    }

    /// Drop an unfinished upload. Idempotent; a missing upload is Ok.
    pub async fn abort_upload(&self, backend: &str, id: &str, session: Option<&str>) -> AppResult<()> {
        check_id(id)?;
        self.get(backend)?.abort_upload(id, session).await.map_err(|e| outward(backend, e))
    }

    /// Stream a completed object; `range` is a half-open byte range, None = everything.
    pub async fn read(&self, backend: &str, id: &str, range: Option<Range<u64>>) -> AppResult<ByteStream> {
        if !valid_id(id) {
            return Err(AppError::not_found("Object not found"));
        }
        self.get(backend)?.read(id, range).await.map_err(|e| outward(backend, e))
    }

    /// Delete a completed object. Idempotent; missing is Ok.
    pub async fn delete(&self, backend: &str, id: &str) -> AppResult<()> {
        check_id(id)?;
        self.get(backend)?.delete(id).await.map_err(|e| outward(backend, e))
    }

    /// Filesystem path of a completed object on a local backend (enables mmap / positional-read fast paths); None otherwise.
    pub fn local_path(&self, backend: &str, id: &str) -> Option<PathBuf> {
        if !valid_id(id) {
            return None;
        }
        self.get(backend).ok()?.local_path(id)
    }

    /// Short-lived presigned GET URL when the backend delivers downloads itself; Ok(None) → caller proxies.
    pub async fn direct_url(&self, backend: &str, id: &str, opts: DirectOpts<'_>) -> AppResult<Option<String>> {
        check_id(id)?;
        self.get(backend)?.direct_url(id, opts).await.map_err(|e| outward(backend, e))
    }

    /// Origins (`scheme://host[:port]`) direct URLs can point to, for the CSP. Cheap (cached, refreshed on backend changes).
    pub fn direct_origins(&self) -> Vec<String> {
        self.read_registry().direct_origins.clone()
    }

    /// Hot path: clone the instance out of a short read lock.
    fn get(&self, backend: &str) -> AppResult<Arc<dyn Backend>> {
        match self.read_registry().backends.get(backend) {
            Some(Ok(instance)) => Ok(Arc::clone(instance)),
            Some(Err(_)) => Err(unavailable(backend, "failed to initialize")),
            None => Err(unavailable(backend, "is not configured or disabled")),
        }
    }

    /// `"ok"`, `"disabled"` or `"error"` plus the error text, for an admin view of `row`.
    fn status(&self, row: &BackendRow) -> (&'static str, Option<String>) {
        if !row.enabled {
            return ("disabled", None);
        }
        match self.read_registry().backends.get(&row.id) {
            Some(Ok(_)) => ("ok", None),
            Some(Err(err)) => ("error", Some(err.clone())),
            None => ("error", Some("Backend is not loaded".to_owned())),
        }
    }

    /// Installs (enabled) or removes (disabled) the live instance of a backend.
    fn set_live(&self, id: &str, live: Option<Live>) {
        let mut registry = self.write_registry();
        match live {
            Some(live) => {
                registry.backends.insert(id.to_owned(), live);
            }
            None => {
                registry.backends.remove(id);
            }
        }
        registry.refresh_origins();
    }

    fn set_default(&self, id: &str) {
        self.write_registry().default = id.to_owned();
    }

    fn read_registry(&self) -> RwLockReadGuard<'_, Registry> {
        self.live.read().unwrap_or_else(PoisonError::into_inner)
    }

    fn write_registry(&self) -> RwLockWriteGuard<'_, Registry> {
        self.live.write().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Builds the instance described by a stored row; its secrets are opened only for this build.
async fn build_row(row: &BackendRow, ctx: &BuildCtx, key: &MasterKey) -> Live {
    let kind = kind::find(&row.kind).ok_or_else(|| format!("Unknown storage kind \"{}\"", row.kind))?;
    let config = kind::open_secrets(kind, &row.id, &row.config_map()?, key)?;
    build(kind, config, ctx.clone()).await
}

/// Runs a kind's (synchronous, possibly filesystem-touching) constructor off the async workers.
async fn build(kind: &'static Kind, config: Map<String, Value>, ctx: BuildCtx) -> Live {
    match tokio::task::spawn_blocking(move || (kind.build)(&config, &ctx)).await {
        Ok(Ok(instance)) => Ok(instance),
        Ok(Err(err)) => Err(error_chain(&*err)),
        Err(err) => Err(format!("backend construction failed: {err}")),
    }
}

fn unavailable(backend: &str, reason: &str) -> AppError {
    AppError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "storage_unavailable",
        format!("Storage backend \"{backend}\" {reason}"),
    )
}

/// Backend detail stays in the log; clients get a generic 500.
fn outward(backend: &str, err: AppError) -> AppError {
    if err.code == STORAGE_ERROR {
        AppError::internal(format!("storage backend {backend}: {}", err.message))
    } else {
        err
    }
}

/// Object ids are generated server-side (32-hex UUIDs); anything else must never reach a
/// filesystem path or an object key.
fn valid_id(id: &str) -> bool {
    (2..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn check_id(id: &str) -> AppResult<()> {
    if valid_id(id) {
        Ok(())
    } else {
        Err(AppError::internal(format!("invalid storage object id {id:?}")))
    }
}

/// Empty stream for zero-length reads.
fn empty_stream() -> ByteStream {
    Box::pin(futures_util::stream::empty::<std::io::Result<Bytes>>())
}
