//! Generic connection test, written once against [`Backend`]: upload a small object through the
//! same calls real uploads use, read it back (whole and ranged), compare, delete.

use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::TryStreamExt;
use serde::Serialize;

use super::{Backend, ByteStream};
use crate::error::AppResult;

const PROBE_SIZE: usize = 4096;
/// Whole-probe deadline: unreachable endpoints fail fast instead of retrying for minutes.
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Serialize)]
pub(super) struct TestResult {
    ok: bool,
    latency_ms: u64,
    step: Option<&'static str>,
    error: Option<String>,
}

impl TestResult {
    /// A failure before any storage call (configuration invalid or not buildable).
    pub(super) fn failed(step: &'static str, error: String) -> Self {
        Self { ok: false, latency_ms: 0, step: Some(step), error: Some(error) }
    }
}

pub(super) async fn run(backend: Arc<dyn Backend>) -> TestResult {
    let started = Instant::now();
    let deadline = tokio::time::Instant::now() + PROBE_TIMEOUT;
    let id = crate::util::new_id();
    let data = Bytes::from(probe_data(&id));
    let mut begun: Option<Option<String>> = None;

    let outcome = async {
        let session = step("begin_upload", deadline, backend.begin_upload(&id, data.len() as u64)).await?;
        begun = Some(session.clone());
        let part = step(
            "put_chunk",
            deadline,
            backend.put_chunk(&id, session.as_deref(), 0, 0, data.clone()),
        )
        .await?;
        step("finish_upload", deadline, backend.finish_upload(&id, session.as_deref(), vec![part])).await?;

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
    match outcome {
        Ok(()) => TestResult { ok: true, latency_ms, step: None, error: None },
        Err((failed, error)) => {
            if let Some(session) = begun {
                cleanup(backend.as_ref(), &id, session.as_deref()).await;
            }
            TestResult { ok: false, latency_ms, step: Some(failed), error: Some(error) }
        }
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
