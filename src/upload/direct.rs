//! Direct browser → bucket uploads (presign / commit) and the object-store assembly checks that
//! replace the automatic read-back for backends with bucket-side SHA-256 checksums.

use std::collections::HashMap;

use axum::Json;
use axum::extract::rejection::{JsonRejection, PathRejection};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use sha2::{Digest, Sha256};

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
    pub sha256: Option<String>,
    pub part_id: Option<String>,
}

/// How an object-store upload is verified after `CompleteMultipartUpload`.
pub(super) enum BucketVerdict {
    /// Every part and the composite checksum matched: `verified` by the bucket.
    Verified,
    /// The bucket reported no checksum to compare against: fall back to the read-back pass.
    ReadBack,
}

/// 32-byte digest from 64 hex characters.
pub(super) fn parse_sha256(hex_digest: &str) -> Option<[u8; 32]> {
    let mut out = [0u8; 32];
    hex::decode_to_slice(hex_digest.trim(), &mut out).ok()?;
    Some(out)
}

pub(super) fn sha256_of(data: &[u8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    out.copy_from_slice(&Sha256::digest(data));
    out
}

#[derive(Deserialize)]
pub(super) struct PresignBody {
    blake3: String,
    sha256: String,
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
    let sha256 = parse_sha256(&req.sha256).ok_or_else(|| invalid_chunk("Malformed sha256 hash"))?;
    let upload = load_upload(&state.db, &id, &user.id).await?;
    let index = chunk_index(&upload, &index)?;

    let _lock = state.transfer.read_lock(&id).await;
    let upload = load_upload(&state.db, &id, &user.id).await?;
    let session = upload.backend_upload_id.as_deref().ok_or_else(not_direct)?;
    let part = state
        .storage
        .presign_part(&upload.backend, &upload.id, session, index, chunk_len(&upload, index), &sha256)
        .await?
        .ok_or_else(not_direct)?;

    // Recorded but not received until the client commits the bucket's ETag.
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "INSERT INTO upload_chunks (upload_id, idx, hash, sha256, part_id) VALUES (?, ?, ?, ?, NULL) \
         ON CONFLICT (upload_id, idx) DO UPDATE SET hash = excluded.hash, sha256 = excluded.sha256, part_id = NULL",
    )
    .bind(&upload.id)
    .bind(i64::from(index))
    .bind(blake3.to_hex().to_string())
    .bind(hex::encode(sha256))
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
    let marked = sqlx::query("UPDATE upload_chunks SET part_id = ? WHERE upload_id = ? AND idx = ? AND sha256 IS NOT NULL")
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

fn same_etag(listed: &str, committed: Option<&str>) -> bool {
    let normalize = |etag: &str| etag.trim().trim_matches('"').to_owned();
    committed.is_some_and(|committed| normalize(committed) == normalize(listed))
}

/// Assembly checks for object-store backends (§1), run under the upload's write lock after the
/// chunk count and root hash were checked: `ListParts` before completing (bad parts are
/// un-received, 409), `CompleteMultipartUpload` with every part's SHA-256, then the object's
/// size and checksum (mismatch: object and upload dropped, 422). Buckets report either the
/// composite SHA-256 (`base64-N`, as R2) or a full-object SHA-256 they computed over the stored
/// bytes; the latter is compared with the uploader's whole-file SHA-256.
pub(super) async fn finish_object_store(
    state: &AppState,
    upload: &UploadRow,
    chunks: &[ChunkRow],
    whole_sha256: Option<&[u8; 32]>,
) -> AppResult<BucketVerdict> {
    let mut digests = Vec::with_capacity(chunks.len());
    let mut bad = Vec::new();
    for chunk in chunks {
        match chunk.sha256.as_deref().and_then(parse_sha256) {
            Some(digest) => digests.push(digest),
            None => bad.push(chunk.idx),
        }
    }
    if bad.is_empty() && !chunks.is_empty() {
        let session = upload
            .backend_upload_id
            .as_deref()
            .ok_or_else(|| AppError::internal(format!("object-store upload {} has no multipart session", upload.id)))?;
        let listed: HashMap<u32, PartInfo> = state
            .storage
            .list_parts(&upload.backend, &upload.id, session)
            .await?
            .into_iter()
            .map(|part| (part.index, part))
            .collect();
        for (chunk, digest) in chunks.iter().zip(&digests) {
            let index = u32::try_from(chunk.idx).map_err(AppError::internal)?;
            let intact = listed.get(&index).is_some_and(|part| {
                part.size == chunk_len(upload, index)
                    && same_etag(&part.etag, chunk.part_id.as_deref())
                    && part.sha256.is_none_or(|sha| sha == *digest)
            });
            if !intact {
                bad.push(chunk.idx);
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

    let parts = chunks
        .iter()
        .zip(&digests)
        .map(|(chunk, digest)| FinishedPart { part_id: chunk.part_id.clone(), sha256: Some(*digest) })
        .collect();
    let reported = state
        .storage
        .finish_upload(&upload.backend, &upload.id, upload.backend_upload_id.as_deref(), parts)
        .await?;
    let object = match state.storage.object_checksum(&upload.backend, &upload.id).await {
        Ok(object) => object,
        Err(e) => {
            tracing::warn!(upload = %upload.id, "bucket checksum unavailable, falling back to read-back: {e}");
            return Ok(BucketVerdict::ReadBack);
        }
    };
    let problem = if object.size != upload.size.unsigned_abs() {
        format!("the stored object has {} bytes, expected {}", object.size, upload.size)
    } else {
        match reported.or(object.composite_sha256) {
            Some(composite) if composite_matches(&composite, &digests, whole_sha256) => return Ok(BucketVerdict::Verified),
            Some(composite) => format!("the bucket's checksum {composite} does not match the uploaded parts"),
            None => {
                tracing::warn!(upload = %upload.id, "bucket reported no checksum, falling back to read-back");
                return Ok(BucketVerdict::ReadBack);
            }
        }
    };

    tracing::error!(upload = %upload.id, "upload failed bucket verification: {problem}");
    if let Err(e) = state.storage.delete(&upload.backend, &upload.id).await {
        tracing::warn!(upload = %upload.id, "failed to delete mismatching object: {e}");
    }
    sqlx::query("DELETE FROM uploads WHERE id = ?").bind(&upload.id).execute(&state.db).await?;
    Err(AppError::new(
        StatusCode::UNPROCESSABLE_ENTITY,
        "checksum_mismatch",
        format!("Upload discarded: {problem}"),
    ))
}

/// Compares a bucket checksum with the uploaded parts: `base64-N` is the composite SHA-256 (SHA-256
/// over the concatenated part digests); a bare `base64` is either that composite or a full-object
/// SHA-256 of the stored bytes, which must then equal the uploader's whole-file SHA-256. A zero-byte
/// object carries the plain SHA-256 of the empty input.
fn composite_matches(reported: &str, parts: &[[u8; 32]], whole_sha256: Option<&[u8; 32]>) -> bool {
    let reported = reported.trim();
    let (encoded, count) = match reported.rsplit_once('-') {
        Some((encoded, count)) => (encoded, Some(count)),
        None => (reported, None),
    };
    if count.is_some_and(|count| count.parse::<usize>().ok() != Some(parts.len())) {
        return false;
    }
    if count.is_none() && whole_sha256.is_some_and(|whole| base64(whole).trim_end_matches('=') == encoded.trim_end_matches('=')) {
        return true;
    }
    let digest = if parts.is_empty() {
        sha256_of(b"")
    } else {
        let mut hasher = Sha256::new();
        for part in parts {
            hasher.update(part);
        }
        let mut out = [0u8; 32];
        out.copy_from_slice(&hasher.finalize());
        out
    };
    base64(&digest).trim_end_matches('=') == encoded.trim_end_matches('=')
}

/// Standard base64 with padding.
fn base64(data: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for group in data.chunks(3) {
        let b0 = group.first().copied().unwrap_or(0);
        let b1 = group.get(1).copied().unwrap_or(0);
        let b2 = group.get(2).copied().unwrap_or(0);
        let n = (u32::from(b0) << 16) | (u32::from(b1) << 8) | u32::from(b2);
        let sextet = |shift: u32| char::from(ALPHABET[((n >> shift) & 63) as usize]);
        out.push(sextet(18));
        out.push(sextet(12));
        out.push(if group.len() > 1 { sextet(6) } else { '=' });
        out.push(if group.len() > 2 { sextet(0) } else { '=' });
    }
    out
}
