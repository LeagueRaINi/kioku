//! Local directory backend: `<root>/uploads/<id>.part` while receiving (preallocated, positional
//! writes), renamed atomically to `<root>/blobs/<id[0..2]>/<id>` on completion. The built-in
//! instance (config `{}`) uses `<data_dir>/uploads` and `<data_dir>/blobs`.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{self, ErrorKind, Seek, SeekFrom};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use anyhow::Context;
use bytes::Bytes;
use futures_util::StreamExt;
use serde_json::{Map, Value};
use tokio::io::AsyncReadExt;
use tokio_util::io::ReaderStream;

use super::kind::{self, Field, FieldKind, Kind};
use super::{Backend, BuildCtx, ByteStream, FinishedPart, backend_error, empty_stream};
use crate::error::{AppError, AppResult};

pub static KIND: Kind = Kind {
    id: "local",
    label: "Local directory",
    description: "Files are stored in a directory on this server, e.g. an extra disk or a mounted network share.",
    fields: &[Field {
        key: "path",
        label: "Directory",
        kind: FieldKind::Text,
        required: true,
        default: None,
        placeholder: "/mnt/storage/kioku",
        help: "Absolute path on the server; created if missing. Uploads and finished files live in its \
               uploads/ and blobs/ subdirectories, which must be on the same volume.",
    }],
    build,
};

fn build(config: &Map<String, Value>, ctx: &BuildCtx) -> anyhow::Result<Arc<dyn Backend>> {
    let (uploads_dir, blobs_dir) = match kind::text(config, "path") {
        Some(path) => {
            let root = PathBuf::from(path);
            if !root.is_absolute() {
                anyhow::bail!("Directory (path) must be an absolute path, got \"{path}\"");
            }
            (root.join("uploads"), root.join("blobs"))
        }
        None => (ctx.uploads_dir.clone(), ctx.blobs_dir.clone()),
    };
    for dir in [&uploads_dir, &blobs_dir] {
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    Ok(Arc::new(LocalStore::new(uploads_dir, blobs_dir)))
}

/// Read buffer per download stream (also the size of each blocking read hop).
const READ_BUFFER: usize = 512 * 1024;
/// Upper bound of cached `.part` write handles (least recently used is closed first).
const MAX_OPEN_PARTS: usize = 64;

struct LocalStore {
    uploads_dir: PathBuf,
    blobs_dir: PathBuf,
    open_parts: Arc<Mutex<HandleCache>>,
}

impl LocalStore {
    fn new(uploads_dir: PathBuf, blobs_dir: PathBuf) -> Self {
        Self { uploads_dir, blobs_dir, open_parts: Arc::default() }
    }

    fn part_path(&self, id: &str) -> PathBuf {
        self.uploads_dir.join(format!("{id}.part"))
    }

    /// `id` is validated by `Storage` (ASCII, at least 2 chars).
    fn shard_dir(&self, id: &str) -> PathBuf {
        self.blobs_dir.join(&id[..2])
    }

    fn blob_path(&self, id: &str) -> PathBuf {
        self.shard_dir(id).join(id)
    }
}

#[async_trait::async_trait]
impl Backend for LocalStore {
    async fn begin_upload(&self, id: &str, size: u64) -> AppResult<Option<String>> {
        // Never write through a handle left over from an earlier attempt with this id.
        drop(lock(&self.open_parts).remove(id));
        let path = self.part_path(id);
        blocking(move || {
            let file = OpenOptions::new().write(true).create(true).truncate(true).open(&path)?;
            // Preallocates the hinted size (exact or a lower bound); positional writes past it
            // extend the file and `finish_upload` never truncates.
            file.set_len(size)
        })
        .await?;
        Ok(None)
    }

    async fn put_chunk(
        &self,
        id: &str,
        _session: Option<&str>,
        _index: u32,
        offset: u64,
        data: Bytes,
        _sha256: Option<[u8; 32]>,
    ) -> AppResult<Option<String>> {
        let path = self.part_path(id);
        let cache = Arc::clone(&self.open_parts);
        let id = id.to_owned();
        let result = tokio::task::spawn_blocking(move || {
            let cached = lock(&cache).get(&id);
            let file = match cached {
                Some(file) => file,
                None => {
                    let file = Arc::new(OpenOptions::new().write(true).open(&path)?);
                    lock(&cache).insert(&id, file)
                }
            };
            write_all_at(&file, &data, offset)
        })
        .await
        .map_err(backend_error)?;
        match result {
            Ok(()) => Ok(None),
            Err(err) if err.kind() == ErrorKind::NotFound => Err(AppError::not_found("Upload data not found")),
            Err(err) => Err(backend_error(err)),
        }
    }

    async fn finish_upload(&self, id: &str, _session: Option<&str>, _parts: Vec<FinishedPart>) -> AppResult<Option<String>> {
        let cached = lock(&self.open_parts).remove(id);
        let part = self.part_path(id);
        let shard = self.shard_dir(id);
        let blob = self.blob_path(id);
        blocking(move || {
            let file = match cached {
                Some(file) => file,
                None => match OpenOptions::new().write(true).open(&part) {
                    Ok(file) => Arc::new(file),
                    // Already finalized by an earlier attempt.
                    Err(err) if err.kind() == ErrorKind::NotFound && blob.is_file() => return Ok(()),
                    Err(err) => return Err(err),
                },
            };
            file.sync_all()?;
            drop(file);
            std::fs::create_dir_all(&shard)?;
            match std::fs::rename(&part, &blob) {
                Ok(()) => {}
                Err(err) if err.kind() == ErrorKind::NotFound && blob.is_file() => return Ok(()),
                Err(err) => return Err(err),
            }
            sync_dir(&shard)
        })
        .await?;
        Ok(None)
    }

    async fn abort_upload(&self, id: &str, _session: Option<&str>) -> AppResult<()> {
        drop(lock(&self.open_parts).remove(id));
        let part = self.part_path(id);
        blocking(move || remove_if_exists(&part)).await
    }

    async fn read(&self, id: &str, range: Option<Range<u64>>) -> AppResult<ByteStream> {
        let path = self.blob_path(id);
        let opened = tokio::task::spawn_blocking(move || open_range(&path, range))
            .await
            .map_err(backend_error)?;
        let (file, len) = match opened {
            Ok(opened) => opened,
            Err(err) if err.kind() == ErrorKind::NotFound => return Err(AppError::not_found("File data not found")),
            Err(err) => return Err(backend_error(err)),
        };
        if len == 0 {
            return Ok(empty_stream());
        }
        let reader = tokio::fs::File::from_std(file).take(len);
        Ok(ReaderStream::with_capacity(reader, READ_BUFFER).boxed())
    }

    async fn delete(&self, id: &str) -> AppResult<()> {
        let blob = self.blob_path(id);
        blocking(move || remove_if_exists(&blob)).await
    }

    fn local_path(&self, id: &str) -> Option<PathBuf> {
        Some(self.blob_path(id))
    }
}

/// Opens `path` positioned at the start of `range`; returns the file and the number of bytes to stream.
fn open_range(path: &Path, range: Option<Range<u64>>) -> io::Result<(File, u64)> {
    let mut file = File::open(path)?;
    let file_len = file.metadata()?.len();
    let range = range.unwrap_or(0..file_len);
    if range.start > range.end || range.end > file_len {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "range {}..{} outside of {} ({file_len} bytes)",
                range.start,
                range.end,
                path.display()
            ),
        ));
    }
    if range.start > 0 {
        file.seek(SeekFrom::Start(range.start))?;
    }
    Ok((file, range.end - range.start))
}

fn remove_if_exists(path: &Path) -> io::Result<()> {
    match std::fs::remove_file(path) {
        Err(err) if err.kind() != ErrorKind::NotFound => Err(err),
        _ => Ok(()),
    }
}

/// Makes the rename durable (directory entry) on Unix; NTFS journals metadata itself.
fn sync_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

#[cfg(unix)]
fn write_all_at(file: &File, buf: &[u8], offset: u64) -> io::Result<()> {
    use std::os::unix::fs::FileExt;
    file.write_all_at(buf, offset)
}

#[cfg(windows)]
fn write_all_at(file: &File, mut buf: &[u8], mut offset: u64) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !buf.is_empty() {
        match file.seek_write(buf, offset) {
            Ok(0) => return Err(io::Error::new(ErrorKind::WriteZero, "failed to write whole chunk")),
            Ok(written) => {
                buf = &buf[written..];
                offset += written as u64;
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => {}
            Err(err) => return Err(err),
        }
    }
    Ok(())
}

/// Runs blocking filesystem work off the async workers; failures keep their text for the probe.
async fn blocking<T, F>(f: F) -> AppResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> io::Result<T> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(backend_error)?
        .map_err(backend_error)
}

fn lock(cache: &Mutex<HandleCache>) -> MutexGuard<'_, HandleCache> {
    cache.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Shared write handles of in-progress uploads, so chunk writes do not reopen the file.
/// Positional writes never touch a shared cursor, so one handle serves concurrent chunks.
#[derive(Default)]
struct HandleCache {
    files: HashMap<String, (Arc<File>, u64)>,
    tick: u64,
}

impl HandleCache {
    fn get(&mut self, id: &str) -> Option<Arc<File>> {
        self.tick += 1;
        let tick = self.tick;
        self.files.get_mut(id).map(|(file, used)| {
            *used = tick;
            Arc::clone(file)
        })
    }

    /// Caches `file` unless another thread cached a handle first; returns the handle to use.
    fn insert(&mut self, id: &str, file: Arc<File>) -> Arc<File> {
        if let Some(existing) = self.get(id) {
            return existing;
        }
        if self.files.len() >= MAX_OPEN_PARTS
            && let Some(oldest) = self.files.iter().min_by_key(|(_, (_, used))| *used).map(|(key, _)| key.clone())
        {
            self.files.remove(&oldest);
        }
        self.files.insert(id.to_owned(), (Arc::clone(&file), self.tick));
        file
    }

    fn remove(&mut self, id: &str) -> Option<Arc<File>> {
        self.files.remove(id).map(|(file, _)| file)
    }
}
