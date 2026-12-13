//! Removal of stored objects whose rows are deleted. The objects are journaled in
//! `pending_deletes` inside the transaction that deletes their rows, so neither a crash nor a
//! failing backend leaks them: one background task works the journal off and retries failures.

use std::time::Duration;

use axum::http::StatusCode;
use futures_util::StreamExt;
use sqlx::SqliteConnection;
use tokio::sync::Notify;

use crate::error::AppResult;
use crate::state::AppState;
use crate::util::now;

/// Journal rows handled per pass.
const BATCH: i64 = 256;
/// Concurrent storage deletions.
const CONCURRENCY: usize = 8;
/// Delay before a failed deletion is tried again.
const RETRY_SECS: i64 = 3600;
/// The worker looks for due retries this often when nothing wakes it.
const RETRY_POLL: Duration = Duration::from_secs(600);

/// Wakes the journal worker.
#[derive(Default)]
pub struct Reaper(Notify);

impl Reaper {
    /// Call after committing a transaction that journaled objects.
    pub fn wake(&self) {
        self.0.notify_one();
    }
}

/// Journals one finished file. Call in the transaction that deletes its row.
pub async fn doom_file(conn: &mut SqliteConnection, backend: &str, id: &str) -> AppResult<()> {
    sqlx::query("INSERT OR REPLACE INTO pending_deletes (id, backend, is_upload, session) VALUES (?, ?, 0, NULL)")
        .bind(id)
        .bind(backend)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Journals every file and unfinished upload under the folder subtree rooted at `folder_id`.
/// Call in the transaction that deletes the folder.
pub async fn doom_subtree(conn: &mut SqliteConnection, folder_id: &str) -> AppResult<()> {
    sqlx::query(
        "WITH RECURSIVE sub(id) AS (SELECT ?1 UNION SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id) \
         INSERT OR REPLACE INTO pending_deletes (id, backend, is_upload, session) \
         SELECT id, backend, 0, NULL FROM files WHERE folder_id IN (SELECT id FROM sub) \
         UNION ALL \
         SELECT id, backend, 1, backend_upload_id FROM uploads WHERE folder_id IN (SELECT id FROM sub)",
    )
    .bind(folder_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Journals every file and unfinished upload of a user. Call in the transaction that deletes the user.
pub async fn doom_user(conn: &mut SqliteConnection, user_id: &str) -> AppResult<()> {
    sqlx::query(
        "INSERT OR REPLACE INTO pending_deletes (id, backend, is_upload, session) \
         SELECT id, backend, 0, NULL FROM files WHERE owner_id = ?1 \
         UNION ALL \
         SELECT id, backend, 1, backend_upload_id FROM uploads WHERE owner_id = ?1",
    )
    .bind(user_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

#[derive(sqlx::FromRow)]
struct Pending {
    id: String,
    backend: String,
    is_upload: bool,
    session: Option<String>,
}

/// Starts the journal worker: it runs at startup (entries left by a crash), whenever it is woken,
/// and periodically for retries.
pub fn spawn_background(state: AppState) {
    tokio::spawn(async move {
        loop {
            if let Err(e) = drain(&state).await {
                tracing::error!("reading the storage deletion journal failed: {e}");
            }
            let _ = tokio::time::timeout(RETRY_POLL, state.reaper.0.notified()).await;
        }
    });
}

/// Works off every due journal entry.
async fn drain(state: &AppState) -> AppResult<()> {
    loop {
        let batch: Vec<Pending> = sqlx::query_as(
            "SELECT id, backend, is_upload, session FROM pending_deletes WHERE retry_at <= ? LIMIT ?",
        )
        .bind(now())
        .bind(BATCH)
        .fetch_all(&state.db)
        .await?;
        if batch.is_empty() {
            return Ok(());
        }
        let settled = futures_util::stream::iter(batch)
            .map(|entry| remove(state, entry))
            .buffer_unordered(CONCURRENCY)
            .fold(true, |all, one| async move { all && one })
            .await;
        // An entry whose journal row could not be updated is still due: stop instead of spinning on it.
        if !settled {
            return Ok(());
        }
    }
}

/// Deletes one journaled object; returns whether its journal row was settled (removed or deferred).
async fn remove(state: &AppState, entry: Pending) -> bool {
    let removed = if entry.is_upload {
        crate::upload::abort_orphaned(state, &entry.backend, &entry.id, entry.session.as_deref()).await
    } else {
        state.storage.delete(&entry.backend, &entry.id).await
    };
    let recorded = match removed {
        Ok(()) => sqlx::query("DELETE FROM pending_deletes WHERE id = ?").bind(&entry.id).execute(&state.db).await,
        Err(e) => {
            // A disabled backend is an expected, lasting state: do not fill the log with it.
            if e.status == StatusCode::SERVICE_UNAVAILABLE {
                tracing::debug!(object = %entry.id, backend = %entry.backend, "stored object not deleted yet: {e}");
            } else {
                tracing::warn!(object = %entry.id, backend = %entry.backend, "failed to delete stored object, retrying later: {e}");
            }
            sqlx::query("UPDATE pending_deletes SET retry_at = ? WHERE id = ?")
                .bind(now().saturating_add(RETRY_SECS))
                .bind(&entry.id)
                .execute(&state.db)
                .await
        }
    };
    match recorded {
        Ok(_) => true,
        Err(e) => {
            tracing::error!(object = %entry.id, "updating the storage deletion journal failed: {e}");
            false
        }
    }
}
