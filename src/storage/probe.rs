//! Generic connection test, written once against [`Backend`]: upload a small object through the
//! same calls real uploads use, check the bucket's part listing and ETags (backends with bucket
//! checksums), read it back (whole and ranged), compare, delete; then the CORS preflight for
//! direct browser uploads.

use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::TryStreamExt;
use md5::{Digest, Md5};
use serde::Serialize;

use super::{Backend, ByteStream, CorsCheck, FinishedPart, PartInfo, wire};
use crate::error::AppResult;

const PROBE_SIZE: usize = 4096;
/// Whole-probe deadline: unreachable endpoints fail fast instead of retrying for minutes.
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(5);
const CORS_TIMEOUT: Duration = Duration::from_secs(10);
const NO_MD5_ETAGS: &str = "this provider does not expose MD5 ETags; uploads are verified by reading them back once";

#[derive(Debug, Serialize)]
pub(super) struct TestResult {
    ok: bool,
    latency_ms: u64,
    step: Option<&'static str>,
    error: Option<String>,
    /// `ok`, `missing`, `not_applicable` or `unknown`.
    cors: &'static str,
    cors_detail: Option<String>,
    /// Not a failure: the backend works, but something degrades (e.g. no MD5 ETags, so uploads
    /// fall back to a read-back after completing).
    warning: Option<String>,
}

impl TestResult {
    /// A failure before any storage call (configuration invalid or not buildable).
    pub(super) fn failed(step: &'static str, error: String) -> Self {
        Self { ok: false, latency_ms: 0, step: Some(step), error: Some(error), cors: "unknown", cors_detail: None, warning: None }
    }
}

/// `origin` = public base URL browsers upload from (for the CORS preflight).
pub(super) async fn run(backend: Arc<dyn Backend>, origin: &str) -> TestResult {
    let started = Instant::now();
    let deadline = tokio::time::Instant::now() + PROBE_TIMEOUT;
    let id = crate::util::new_id();
    let data = Bytes::from(probe_data(&id));
    let md5: [u8; 16] = Md5::digest(&data).into();
    let checksums = backend.bucket_checksums();
    let mut begun: Option<Option<String>> = None;
    let mut warning: Option<String> = None;

    let outcome = async {
        let session = step("begin_upload", deadline, backend.begin_upload(&id, data.len() as u64)).await?;
        begun = Some(session.clone());
        let part_id = step(
            "put_chunk",
            deadline,
            backend.put_chunk(&id, session.as_deref(), 0, 0, data.clone(), Some(md5)),
        )
        .await?;
        let mut part_md5_etags = false;
        if checksums && let Some(session) = session.as_deref() {
            let parts = step("list_parts", deadline, backend.list_parts(&id, session)).await?;
            part_md5_etags =
                check_listing(&parts, part_id.as_deref(), data.len() as u64, &md5).map_err(|error| ("list_parts", error))?;
            if !part_md5_etags {
                warning = Some(NO_MD5_ETAGS.to_owned());
            }
        }
        let reported = step("finish_upload", deadline, backend.finish_upload(&id, session.as_deref(), vec![FinishedPart { part_id }])).await?;
        if checksums {
            let object = step("object_checksum", deadline, backend.object_checksum(&id)).await?;
            if object.size != data.len() as u64 {
                return Err(("object_checksum", format!("the bucket reports {} bytes, {} were written", object.size, data.len())));
            }
            let etag = if object.etag.is_empty() { reported.unwrap_or_default() } else { object.etag };
            let part_digest: [u8; 16] = Md5::digest(md5).into();
            let expected = format!("{}-1", hex::encode(part_digest));
            if part_md5_etags && !etag.trim().trim_matches('"').eq_ignore_ascii_case(&expected) {
                warning = Some(format!(
                    "the bucket reports the object ETag {etag} instead of the expected multipart MD5 \"{expected}\"; \
                     uploads are verified by reading them back once"
                ));
            }
        }

        let whole = step("read", deadline, collect(backend.read(&id, None))).await?;
        if whole[..] != data[..] {
            return Err(("read", format!("read back {} bytes that differ from the {} bytes written", whole.len(), data.len())));
        }
        let range = 1000..3000u64;
        let part = step("read_range", deadline, collect(backend.read(&id, Some(range.clone())))).await?;
        if part[..] != data[1000..3000] {
            return Err(("read_range", format!("ranged read {}..{} returned wrong bytes", range.start, range.end)));
        }
        step("delete", deadline, backend.delete(&id)).await
    }
    .await;

    let latency_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let mut result = match outcome {
        Ok(()) => TestResult { ok: true, latency_ms, step: None, error: None, cors: "unknown", cors_detail: None, warning },
        Err((failed, error)) => {
            if let Some(session) = begun {
                cleanup(backend.as_ref(), &id, session.as_deref()).await;
            }
            TestResult { ok: false, latency_ms, step: Some(failed), error: Some(error), cors: "unknown", cors_detail: None, warning }
        }
    };
    let cors = tokio::time::timeout(CORS_TIMEOUT, backend.check_cors(origin)).await.unwrap_or_else(|_| CorsCheck {
        status: "unknown",
        detail: Some(format!("the CORS preflight timed out after {} s", CORS_TIMEOUT.as_secs())),
    });
    result.cors = cors.status;
    result.cors_detail = cors.detail;
    result
}

/// The listing of a one-part session holds exactly that part, as uploaded. Returns whether its
/// ETag is MD5-shaped (then it must be the part's MD5).
fn check_listing(parts: &[PartInfo], part_id: Option<&str>, size: u64, md5: &[u8; 16]) -> Result<bool, String> {
    let [part] = parts else {
        return Err(format!("the bucket lists {} parts for a session with 1 uploaded part", parts.len()));
    };
    if part.index != 0 || part.size != size {
        return Err(format!("the bucket lists part {} with {} bytes, expected part 1 with {size}", part.index + 1, part.size));
    }
    if part_id.is_some_and(|id| id.trim_matches('"') != part.etag.trim_matches('"')) {
        return Err(format!("the bucket lists ETag {}, the upload returned {}", part.etag, part_id.unwrap_or_default()));
    }
    match wire::md5_etag(&part.etag) {
        Some(listed) if listed != hex::encode(md5) => {
            Err(format!("the bucket lists ETag {} for a part whose MD5 is {}", part.etag, hex::encode(md5)))
        }
        Some(_) => Ok(true),
        None => Ok(false),
    }
}

/// Best effort: leave no probe object or multipart upload behind.
async fn cleanup(backend: &dyn Backend, id: &str, session: Option<&str>) {
    let _ = tokio::time::timeout(CLEANUP_TIMEOUT, backend.abort_upload(id, session)).await;
    let _ = tokio::time::timeout(CLEANUP_TIMEOUT, backend.delete(id)).await;
}

async fn step<T>(
    name: &'static str,
    deadline: tokio::time::Instant,
    call: impl Future<Output = AppResult<T>>,
) -> Result<T, (&'static str, String)> {
    match tokio::time::timeout_at(deadline, call).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(err)) => Err((name, err.message)),
        Err(_) => Err((name, format!("timed out after {} s", PROBE_TIMEOUT.as_secs()))),
    }
}

async fn collect(stream: impl Future<Output = AppResult<ByteStream>>) -> AppResult<Vec<u8>> {
    let stream = stream.await?;
    stream
        .try_fold(Vec::with_capacity(PROBE_SIZE), |mut all, chunk| async move {
            all.extend_from_slice(&chunk);
            Ok(all)
        })
        .await
        .map_err(super::backend_error)
}

/// Deterministic, non-repeating-looking bytes (catches offset and truncation bugs).
fn probe_data(id: &str) -> Vec<u8> {
    let seed = id.as_bytes();
    (0..PROBE_SIZE)
        .map(|i| (i as u8).wrapping_mul(31) ^ seed[i % seed.len()] ^ (i >> 8) as u8)
        .collect()
}
