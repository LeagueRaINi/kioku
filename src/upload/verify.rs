//! At-rest verification (§6 layer 3): re-read a finished object from its backend, recompute the
//! chunk hashes → root, compare with `files.root_hash`, and compute the whole-file SHA-256.

use std::io::Read;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use bytes::Bytes;
use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};

use crate::models::FileRow;
use crate::state::AppState;
use crate::util::now;

const CONCURRENCY: usize = 2;
/// Workers a user-requested re-check may occupy: one always stays free for new uploads.
const RECHECK_CONCURRENCY: usize = CONCURRENCY - 1;
/// Backoff before each retry of a pass that failed with a transient error.
const RETRY_BACKOFF: [Duration; 3] = [Duration::from_secs(5), Duration::from_secs(30), Duration::from_secs(120)];
/// Streamed reads are hashed in batches of about this many bytes off the async threads.
const STREAM_BATCH: usize = 4 * 1024 * 1024;
/// Inputs at least this large are hashed with the multithreaded BLAKE3 path.
const RAYON_THRESHOLD: usize = 128 * 1024;

/// Runs the queued passes, `CONCURRENCY` at a time. New uploads go first; re-checks of stored
/// files take what is left, so a user re-verifying many large files cannot hold up uploads.
pub(super) async fn run_workers(
    state: AppState,
    mut uploads: mpsc::UnboundedReceiver<String>,
    mut rechecks: mpsc::UnboundedReceiver<String>,
) {
    let slots = Arc::new(Semaphore::new(CONCURRENCY));
    let recheck_slots = Arc::new(Semaphore::new(RECHECK_CONCURRENCY));
    loop {
        let Ok(permit) = slots.clone().acquire_owned().await else {
            break;
        };
        let (id, recheck_permit) = tokio::select! {
            biased;
            Some(id) = uploads.recv() => (id, None),
            Some(job) = next_recheck(&recheck_slots, &mut rechecks) => job,
            else => break,
        };
        let state = state.clone();
        tokio::spawn(async move {
            state.transfer.verify_started(&id);
            verify_with_retry(&state, &id).await;
            state.transfer.verify_finished(&id);
            drop(recheck_permit);
            drop(permit);
        });
    }
}

/// The next re-check, once one of its worker slots is free. Cancel-safe: dropping the future
/// returns the slot and leaves the queue untouched.
async fn next_recheck(
    slots: &Arc<Semaphore>,
    queue: &mut mpsc::UnboundedReceiver<String>,
) -> Option<(String, Option<OwnedSemaphorePermit>)> {
    let permit = slots.clone().acquire_owned().await.ok()?;
    queue.recv().await.map(|id| (id, Some(permit)))
}

async fn verify_with_retry(state: &AppState, id: &str) {
    let mut attempt = 0;
    loop {
        match verify_once(state, id).await {
            Ok(()) => return,
            Err(e) => match RETRY_BACKOFF.get(attempt) {
                Some(delay) => {
                    tracing::warn!(file = %id, attempt = attempt + 1, "verification failed, retrying: {e:#}");
                    tokio::time::sleep(*delay).await;
                    attempt += 1;
                }
                None => {
                    tracing::error!(file = %id, "verification failed, file left in 'verifying': {e:#}");
                    return;
                }
            },
        }
    }
}

/// Incremental chunk/root/SHA-256 computation over a byte stream of arbitrary piece sizes.
struct ChunkHasher {
    chunk_size: u64,
    in_chunk: u64,
    total: u64,
    chunk: blake3::Hasher,
    root: blake3::Hasher,
    sha: Sha256,
}

struct Digests {
    total: u64,
    root: blake3::Hash,
    sha256: String,
}

impl ChunkHasher {
    fn new(chunk_size: u64) -> Self {
        Self {
            chunk_size: chunk_size.max(1),
            in_chunk: 0,
            total: 0,
            chunk: blake3::Hasher::new(),
            root: blake3::Hasher::new(),
            sha: Sha256::new(),
        }
    }

    fn update(&mut self, mut data: &[u8]) {
        while !data.is_empty() {
            let room = usize::try_from(self.chunk_size - self.in_chunk).unwrap_or(usize::MAX);
            let (head, rest) = data.split_at(room.min(data.len()));
            if head.len() >= RAYON_THRESHOLD {
                self.chunk.update_rayon(head);
            } else {
                self.chunk.update(head);
            }
            self.sha.update(head);
            self.in_chunk += head.len() as u64;
            self.total += head.len() as u64;
            if self.in_chunk == self.chunk_size {
                self.finish_chunk();
            }
            data = rest;
        }
    }

    fn finish_chunk(&mut self) {
        let digest = self.chunk.finalize();
        self.root.update(digest.as_bytes());
        self.chunk.reset();
        self.in_chunk = 0;
    }

    fn finalize(mut self) -> Digests {
        if self.in_chunk > 0 {
            self.finish_chunk();
        }
        Digests { total: self.total, root: self.root.finalize(), sha256: hex::encode(self.sha.finalize()) }
    }
}

enum Checked {
    Missing,
    WrongLength(u64),
    Digests(Digests),
}

async fn verify_once(state: &AppState, id: &str) -> anyhow::Result<()> {
    let Some(file) = sqlx::query_as::<_, FileRow>("SELECT * FROM files WHERE id = ?")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
    else {
        return Ok(()); // deleted meanwhile
    };
    let size = file.size.unsigned_abs();
    let chunk_size = file.chunk_size.unsigned_abs();
    let checked = match state.storage.local_path(&file.backend, &file.id) {
        Some(path) => tokio::task::spawn_blocking(move || verify_local(&path, size, chunk_size)).await??,
        None => verify_stream(state, &file, size, chunk_size).await?,
    };

    let problem = match checked {
        Checked::Missing => "stored object is missing".to_owned(),
        Checked::WrongLength(len) => format!("stored object has {len} bytes, expected {size}"),
        Checked::Digests(d) if d.total != size => format!("stored object has {} bytes, expected {size}", d.total),
        Checked::Digests(d) if d.root.to_hex().as_str() != file.root_hash => {
            format!("root hash {} does not match {}", d.root.to_hex(), file.root_hash)
        }
        // The uploader's whole-file SHA-256 (or the one from an earlier pass) must match too.
        Checked::Digests(d) if file.sha256.as_deref().is_some_and(|known| !known.eq_ignore_ascii_case(&d.sha256)) => {
            format!("SHA-256 {} does not match {}", d.sha256, file.sha256.as_deref().unwrap_or_default())
        }
        Checked::Digests(d) => {
            sqlx::query(
                "UPDATE files SET status = 'verified', sha256 = ?, verified_at = ?, verify_method = 'read_back' WHERE id = ?",
            )
            .bind(&d.sha256)
            .bind(now())
            .bind(&file.id)
            .execute(&state.db)
            .await?;
            tracing::debug!(file = %file.id, "file verified");
            return Ok(());
        }
    };
    // Nothing vouches for a corrupt file: clearing the method makes a restart during a later
    // re-verification re-queue the read-back (see `requeue`) instead of restoring `verified`.
    let updated = sqlx::query("UPDATE files SET status = 'corrupt', verified_at = ?, verify_method = NULL WHERE id = ?")
        .bind(now())
        .bind(&file.id)
        .execute(&state.db)
        .await?;
    if updated.rows_affected() > 0 {
        tracing::error!(file = %file.id, name = %file.name, "file is corrupt: {problem}");
    }
    Ok(())
}

/// Local backend: positional chunk-by-chunk read on a blocking thread with one reused buffer.
fn verify_local(path: &Path, size: u64, chunk_size: u64) -> std::io::Result<Checked> {
    let mut file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Checked::Missing),
        Err(e) => return Err(e),
    };
    let len = file.metadata()?.len();
    if len != size {
        return Ok(Checked::WrongLength(len));
    }
    let chunk_size = chunk_size.max(1);
    let mut buf = vec![0u8; usize::try_from(chunk_size.min(size)).map_err(std::io::Error::other)?];
    let mut hasher = ChunkHasher::new(chunk_size);
    let mut remaining = size;
    while remaining > 0 {
        let n = usize::try_from(remaining.min(chunk_size)).map_err(std::io::Error::other)?;
        let piece = &mut buf[..n];
        match file.read_exact(piece) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                return Ok(Checked::WrongLength(size - remaining));
            }
            Err(e) => return Err(e),
        }
        hasher.update(piece);
        remaining -= n as u64;
    }
    Ok(Checked::Digests(hasher.finalize()))
}

/// Remote backend: stream the object and hash it in bounded batches on blocking threads.
async fn verify_stream(state: &AppState, file: &FileRow, size: u64, chunk_size: u64) -> anyhow::Result<Checked> {
    let mut stream = match state.storage.read(&file.backend, &file.id, None).await {
        Ok(s) => s,
        Err(e) if e.status == StatusCode::NOT_FOUND => return Ok(Checked::Missing),
        Err(e) => return Err(e.into()),
    };
    let mut hasher = ChunkHasher::new(chunk_size);
    let mut batch: Vec<Bytes> = Vec::new();
    let mut batch_len = 0usize;
    let mut received = 0u64;
    while let Some(piece) = stream.next().await {
        let piece = piece?;
        received += piece.len() as u64;
        if received > size {
            return Ok(Checked::WrongLength(received));
        }
        batch_len += piece.len();
        batch.push(piece);
        if batch_len >= STREAM_BATCH {
            hasher = hash_batch(hasher, std::mem::take(&mut batch)).await?;
            batch_len = 0;
        }
    }
    if !batch.is_empty() {
        hasher = hash_batch(hasher, batch).await?;
    }
    Ok(Checked::Digests(hasher.finalize()))
}

async fn hash_batch(mut hasher: ChunkHasher, batch: Vec<Bytes>) -> anyhow::Result<ChunkHasher> {
    Ok(tokio::task::spawn_blocking(move || {
        for piece in &batch {
            hasher.update(piece);
        }
        hasher
    })
    .await?)
}
