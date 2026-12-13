//! Direct browser → bucket uploads (presign / commit) and the object-store assembly checks that
//! replace the automatic read-back when the bucket vouches for every part's MD5.

use std::collections::HashMap;

use axum::Json;
use axum::extract::rejection::{JsonRejection, PathRejection};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use md5::{Digest, Md5};
use serde::Deserialize;

use super::{UploadRow, chunk_index, chunk_len, invalid_chunk, load_upload};
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;
use crate::storage::{FinishedPart, PartInfo};
use crate::util::now;

/// Longest accepted part ETag.
const MAX_ETAG_LEN: usize = 512;

/// A received chunk as recorded in `upload_chunks`.
#[derive(sqlx::FromRow)]
pub(super) struct ChunkRow {
    pub idx: i64,
    pub hash: String,
    pub md5: Option<String>,
    pub part_id: Option<String>,
}

/// How an object-store upload is verified after `CompleteMultipartUpload`.
pub(super) enum BucketVerdict {
    /// Every part MD5 and the object ETag matched: `verified` by the bucket.
    Verified,
    /// The provider's ETags are not MD5s (or could not be read): fall back to the read-back pass.
    ReadBack,
}

/// 32-byte digest from 64 hex characters.
pub(super) fn parse_sha256(hex_digest: &str) -> Option<[u8; 32]> {
    let mut out = [0u8; 32];
    hex::decode_to_slice(hex_digest.trim(), &mut out).ok()?;
    Some(out)
}

/// 16-byte digest from 32 hex characters.
pub(super) fn parse_md5(hex_digest: &str) -> Option<[u8; 16]> {
    let mut out = [0u8; 16];
    hex::decode_to_slice(hex_digest.trim(), &mut out).ok()?;
    Some(out)
}

pub(super) fn md5_of(data: &[u8]) -> [u8; 16] {
    let mut out = [0u8; 16];
    out.copy_from_slice(&Md5::digest(data));
    out
}

#[derive(Deserialize)]
pub(super) struct PresignBody {
    blake3: String,
    md5: String,
}

fn not_direct() -> AppError {
    AppError::conflict("not_direct", "This upload cannot be sent directly to the bucket")
}

/// `POST /api/uploads/{id}/chunks/{index}/presign`: records the chunk's declared hashes and returns
/// a presigned part URL that only accepts exactly those bytes.
pub(super) async fn presign(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<(String, String)>, PathRejection>,
    body: Result<Json<PresignBody>, JsonRejection>,
) -> AppResult<Json<serde_json::Value>> {
    let Path((id, index)) = path?;
    let Json(req) = body?;
    state.transfer.presign_limiter.check_key(&user.id).map_err(|_| {
        AppError::new(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "Too many presign requests, slow down")
    })?;
    let blake3 = blake3::Hash::from_hex(req.blake3.trim()).map_err(|_| invalid_chunk("Malformed blake3 hash"))?;
    let md5 = parse_md5(&req.md5).ok_or_else(|| invalid_chunk("Malformed md5 hash"))?;
    let upload = load_upload(&state.db, &id, &user.id).await?;
    let index = chunk_index(&upload, &index)?;

    let _lock = state.transfer.read_lock(&id).await;
    let upload = load_upload(&state.db, &id, &user.id).await?;
    let session = upload.backend_upload_id.as_deref().ok_or_else(not_direct)?;
    let part = state
        .storage
        .presign_part(&upload.backend, &upload.id, session, index, chunk_len(&upload, index), &md5)
        .await?
        .ok_or_else(not_direct)?;

    // Recorded but not received until the client commits the bucket's ETag.
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "INSERT INTO upload_chunks (upload_id, idx, hash, md5, part_id) VALUES (?, ?, ?, ?, NULL) \
         ON CONFLICT (upload_id, idx) DO UPDATE SET hash = excluded.hash, md5 = excluded.md5, part_id = NULL",
    )
    .bind(&upload.id)
    .bind(i64::from(index))
    .bind(blake3.to_hex().to_string())
    .bind(hex::encode(md5))
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE uploads SET updated_at = ? WHERE id = ?").bind(now()).bind(&upload.id).execute(&mut *tx).await?;
    tx.commit().await?;

    let headers: serde_json::Map<String, serde_json::Value> =
        part.headers.into_iter().map(|(name, value)| (name, serde_json::Value::String(value))).collect();
    Ok(Json(serde_json::json!({
        "url": part.url,
        "method": "PUT",
        "headers": headers,
        "expires_at": part.expires_at,
    })))
}

#[derive(Deserialize)]
pub(super) struct CommitBody {
    etag: String,
}

/// `POST /api/uploads/{id}/chunks/{index}/commit`: marks a presigned chunk as received.
pub(super) async fn commit(
    State(state): State<AppState>,
    user: AuthUser,
    path: Result<Path<(String, String)>, PathRejection>,
    body: Result<Json<CommitBody>, JsonRejection>,
) -> AppResult<StatusCode> {
    let Path((id, index)) = path?;
    let Json(req) = body?;
    let etag = req.etag.trim();
    if etag.trim_matches('"').is_empty() || etag.len() > MAX_ETAG_LEN || etag.chars().any(char::is_control) {
        return Err(invalid_chunk("Malformed ETag"));
    }
    let upload = load_upload(&state.db, &id, &user.id).await?;
    let index = chunk_index(&upload, &index)?;

    let _lock = state.transfer.read_lock(&id).await;
    let upload = load_upload(&state.db, &id, &user.id).await?;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let marked = sqlx::query("UPDATE upload_chunks SET part_id = ? WHERE upload_id = ? AND idx = ? AND md5 IS NOT NULL")
        .bind(etag)
        .bind(&upload.id)
        .bind(i64::from(index))
        .execute(&mut *tx)
        .await?;
    if marked.rows_affected() == 0 {
        return Err(AppError::conflict("not_presigned", format!("Chunk {index} was not presigned")));
    }
    sqlx::query("UPDATE uploads SET updated_at = ? WHERE id = ?").bind(now()).bind(&upload.id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// An ETag without surrounding whitespace and quotes, lowercased.
fn bare_etag(etag: &str) -> String {
    etag.trim().trim_matches('"').to_ascii_lowercase()
}

/// Assembly checks for object-store backends, run under the upload's write lock after the chunk
/// count and root hash were checked: `ListParts` before completing (missing, mis-sized or
/// unexpected-ETag parts are un-received, 409), `CompleteMultipartUpload`, then the object's size
/// (mismatch: object and upload dropped, 422) and its ETag against the part MD5s.
///
/// A retry after a completion whose database step never happened finds the session consumed and
/// the object assembled: the part listing is skipped and the size and ETag checks decide.
pub(super) async fn finish_object_store(
    state: &AppState,
    upload: &UploadRow,
    chunks: &[ChunkRow],
) -> AppResult<BucketVerdict> {
    let mut md5s = Vec::with_capacity(chunks.len());
    let mut bad = Vec::new();
    for chunk in chunks {
        match chunk.md5.as_deref().and_then(parse_md5) {
            Some(md5) => md5s.push(md5),
            None => bad.push(chunk.idx),
        }
    }
    if bad.is_empty() && !chunks.is_empty() {
        let session = upload
            .backend_upload_id
            .as_deref()
            .ok_or_else(|| AppError::internal(format!("object-store upload {} has no multipart session", upload.id)))?;
        let listed: Option<HashMap<u32, PartInfo>> =
            match state.storage.list_parts(&upload.backend, &upload.id, session).await {
                Ok(parts) => Some(parts.into_iter().map(|part| (part.index, part)).collect()),
                // The bucket forgets a session once its object is assembled.
                Err(gone) if gone.status == StatusCode::NOT_FOUND => {
                    if state.storage.object_checksum(&upload.backend, &upload.id).await.is_err() {
                        return Err(gone);
                    }
                    None
                }
                Err(e) => return Err(e),
            };
        if let Some(listed) = &listed {
            for chunk in chunks {
                let index = u32::try_from(chunk.idx).map_err(AppError::internal)?;
                let intact = listed.get(&index).is_some_and(|part| {
                    part.size == chunk_len(upload, index)
                        && chunk
                            .part_id
                            .as_deref()
                            .is_some_and(|committed| bare_etag(committed) == bare_etag(&part.etag))
                });
                if !intact {
                    bad.push(chunk.idx);
                }
            }
        }
    }
    if !bad.is_empty() {
        let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
        for idx in &bad {
            sqlx::query("DELETE FROM upload_chunks WHERE upload_id = ? AND idx = ?")
                .bind(&upload.id)
                .bind(idx)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        return Err(AppError::conflict(
            "incomplete_upload",
            format!("{} chunks failed the bucket's checks and must be uploaded again", bad.len()),
        ));
    }
    // The bucket vouches for the bytes only when every part's ETag is the MD5 recorded for it.
    let parts_are_md5 = chunks
        .iter()
        .zip(&md5s)
        .all(|(chunk, md5)| chunk.part_id.as_deref().is_some_and(|etag| bare_etag(etag) == hex::encode(md5)));

    let parts = chunks.iter().map(|chunk| FinishedPart { part_id: chunk.part_id.clone() }).collect();
    let reported = state
        .storage
        .finish_upload(&upload.backend, &upload.id, upload.backend_upload_id.as_deref(), parts)
        .await?;
    let object = match state.storage.object_checksum(&upload.backend, &upload.id).await {
        Ok(object) => object,
        Err(e) => {
            tracing::warn!(upload = %upload.id, "object metadata unavailable, falling back to read-back: {e}");
            return Ok(BucketVerdict::ReadBack);
        }
    };
    if object.size != upload.size.unsigned_abs() {
        let problem = format!("the stored object has {} bytes, expected {}", object.size, upload.size);
        tracing::error!(upload = %upload.id, "upload failed bucket verification: {problem}");
        if let Err(e) = state.storage.delete(&upload.backend, &upload.id).await {
            tracing::warn!(upload = %upload.id, "failed to delete mismatching object: {e}");
        }
        sqlx::query("DELETE FROM uploads WHERE id = ?").bind(&upload.id).execute(&state.db).await?;
        return Err(AppError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "checksum_mismatch",
            format!("Upload discarded: {problem}"),
        ));
    }
    if !parts_are_md5 {
        tracing::info!(upload = %upload.id, "part ETags are not MD5s, verifying by read-back");
        return Ok(BucketVerdict::ReadBack);
    }
    let expected = expected_object_etag(&md5s);
    if bare_etag(&object.etag) == expected || reported.as_deref().is_some_and(|etag| bare_etag(etag) == expected) {
        return Ok(BucketVerdict::Verified);
    }
    tracing::warn!(
        upload = %upload.id,
        etag = %object.etag,
        expected = %expected,
        "object ETag has an unexpected format, verifying by read-back",
    );
    Ok(BucketVerdict::ReadBack)
}

/// ETag of the completed object: `md5(concat(part md5s))-N`, or the plain MD5 of the empty body
/// for a zero-byte object (single `PutObject`).
fn expected_object_etag(part_md5s: &[[u8; 16]]) -> String {
    if part_md5s.is_empty() {
        return hex::encode(md5_of(b""));
    }
    let mut hasher = Md5::new();
    for md5 in part_md5s {
        hasher.update(md5);
    }
    format!("{}-{}", hex::encode(hasher.finalize()), part_md5s.len())
}
