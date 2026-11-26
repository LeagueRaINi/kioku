//! Streamed, uncompressed ZIP archives of folder subtrees.
//!
//! The archive is produced by a writer task into a bounded in-memory pipe that the response body
//! drains, so memory use is independent of the archive size. Archives whose layout provably fits
//! the classic 32-bit format are written without ZIP64 records (maximum tool compatibility);
//! anything larger switches to ZIP64.

use std::collections::HashMap;
use std::io;

use async_zip::base::write::ZipFileWriter;
use async_zip::{Compression, ZipDateTime, ZipDateTimeBuilder, ZipEntryBuilder};
use axum::body::Body;
use axum::http::header;
use axum::response::Response;
use bytes::Bytes;
use futures_util::{StreamExt, stream};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use tokio::io::{AsyncWriteExt, DuplexStream};
use tokio_util::compat::FuturesAsyncWriteCompatExt;
use tokio_util::io::ReaderStream;

use crate::error::{AppError, AppResult};
use crate::models::{FileRow, FolderRow};
use crate::state::AppState;

/// Capacity of the in-memory pipe between the archive writer and the response body.
const PIPE_CAPACITY: usize = 512 * 1024;
/// Read size of the response body side of the pipe.
const BODY_CHUNK: usize = 64 * 1024;

/// Fixed part of a local file header.
const LFH_LEN: u64 = 30;
/// Data descriptor written after a streamed entry (signature, CRC, 32-bit sizes).
const DESCRIPTOR_LEN: u64 = 16;
/// Largest offset/size representable without ZIP64.
const CLASSIC_MAX: u64 = 0xFFFF_FFFF;
/// Largest entry count representable without ZIP64.
const CLASSIC_MAX_ENTRIES: usize = 0xFFFF;
/// Safety margin kept below the classic limits.
const CLASSIC_MARGIN: u64 = 1024 * 1024;
/// Longest entry name (bytes) accepted in an archive.
const MAX_ENTRY_PATH: usize = 4096;

/// RFC 5987 `attr-char`: everything else is percent-encoded.
const ATTR_CHAR: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'!')
    .remove(b'#')
    .remove(b'$')
    .remove(b'&')
    .remove(b'+')
    .remove(b'-')
    .remove(b'.')
    .remove(b'^')
    .remove(b'_')
    .remove(b'`')
    .remove(b'|')
    .remove(b'~');

/// Which files of the subtree go into the archive.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ZipFilter {
    /// Public shares: only files whose at-rest verification succeeded.
    VerifiedOnly,
    /// Owners/admins: everything except files known to be corrupt.
    SkipCorrupt,
}

struct DirEntry {
    /// `<root>/<relative path>` without trailing slash.
    path: String,
    created_at: i64,
}

struct FileEntry {
    path: String,
    file: FileRow,
}

struct Plan {
    dirs: Vec<DirEntry>,
    files: Vec<FileEntry>,
    classic: bool,
}

fn archive_too_large() -> AppError {
    AppError::bad_request("archive_too_large", "This folder is nested too deeply to be downloaded as an archive")
}

/// Streams the subtree rooted at `root` as `<root name>.zip`.
pub async fn folder_zip_response(state: &AppState, root: &FolderRow, filter: ZipFilter) -> AppResult<Response> {
    let plan = build_plan(state, root, filter).await?;

    let (writer_end, reader_end) = tokio::io::duplex(PIPE_CAPACITY);
    let task_state = state.clone();
    let task = tokio::spawn(async move {
        let result = write_archive(&task_state, plan, writer_end).await;
        if let Err(err) = &result {
            tracing::debug!("zip stream ended early: {err:#}");
        }
        result
    });

    // After the pipe reaches EOF, surface a writer failure as a body error so the client sees an
    // aborted transfer instead of a silently truncated archive.
    let tail = stream::once(async move {
        let failure = match task.await {
            Ok(Ok(())) => return None,
            Ok(Err(err)) => err.to_string(),
            Err(err) => err.to_string(),
        };
        tracing::warn!("zip archive generation failed: {failure}");
        Some(Err::<Bytes, io::Error>(io::Error::other(failure)))
    })
    .filter_map(std::future::ready);

    let body = Body::from_stream(ReaderStream::with_capacity(reader_end, BODY_CHUNK).chain(tail));

    Response::builder()
        .header(header::CONTENT_TYPE, "application/zip")
        .header(header::CONTENT_DISPOSITION, attachment_disposition(&format!("{}.zip", root.name)))
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .map_err(AppError::internal)
}

/// `attachment; filename="<ascii fallback>"; filename*=UTF-8''<percent-encoded>`.
fn attachment_disposition(filename: &str) -> String {
    let fallback: String = filename
        .chars()
        .map(|c| if (c.is_ascii_graphic() || c == ' ') && c != '"' && c != '\\' && c != '%' { c } else { '_' })
        .collect();
    format!("attachment; filename=\"{fallback}\"; filename*=UTF-8''{}", utf8_percent_encode(filename, ATTR_CHAR))
}

async fn build_plan(state: &AppState, root: &FolderRow, filter: ZipFilter) -> AppResult<Plan> {
    // UNION (not UNION ALL) keeps the recursion finite even if the tree were ever cyclic.
    let folders: Vec<FolderRow> = sqlx::query_as::<_, FolderRow>(
        "WITH RECURSIVE tree(id) AS ( \
             SELECT ?1 \
             UNION SELECT f.id FROM folders f JOIN tree ON f.parent_id = tree.id \
         ) \
         SELECT * FROM folders WHERE id IN (SELECT id FROM tree)",
    )
    .bind(&root.id)
    .fetch_all(&state.db)
    .await?;

    let files: Vec<FileRow> = sqlx::query_as::<_, FileRow>(
        "WITH RECURSIVE tree(id) AS ( \
             SELECT ?1 \
             UNION SELECT f.id FROM folders f JOIN tree ON f.parent_id = tree.id \
         ) \
         SELECT * FROM files \
         WHERE folder_id IN (SELECT id FROM tree) \
           AND status <> 'corrupt' \
           AND (?2 = 0 OR status = 'verified')",
    )
    .bind(&root.id)
    .bind(filter == ZipFilter::VerifiedOnly)
    .fetch_all(&state.db)
    .await?;

    // Assign archive paths top-down from the root. Every folder has a single parent and the root
    // is never re-entered, so the walk visits each reachable folder exactly once. Each folder's
    // path is stored once, in `dirs`; the queue and the id map only carry indices into it.
    let mut children: HashMap<&str, Vec<&FolderRow>> = HashMap::new();
    for folder in &folders {
        if folder.id != root.id
            && let Some(parent) = folder.parent_id.as_deref()
        {
            children.entry(parent).or_default().push(folder);
        }
    }
    // Directory entry names carry a trailing `/`.
    if root.name.len() + 1 > MAX_ENTRY_PATH {
        return Err(archive_too_large());
    }
    let mut dirs = Vec::with_capacity(folders.len());
    let mut dir_index: HashMap<&str, usize> = HashMap::with_capacity(folders.len());
    dirs.push(DirEntry { path: root.name.clone(), created_at: root.created_at });
    dir_index.insert(root.id.as_str(), 0);
    let mut queue: Vec<(&str, usize)> = vec![(root.id.as_str(), 0)];
    while let Some((id, parent)) = queue.pop() {
        let Some(kids) = children.get(id) else {
            continue;
        };
        for kid in kids {
            let parent_path = &dirs[parent].path;
            if parent_path.len() + 1 + kid.name.len() + 1 > MAX_ENTRY_PATH {
                return Err(archive_too_large());
            }
            let path = format!("{parent_path}/{}", kid.name);
            dirs.push(DirEntry { path, created_at: kid.created_at });
            let index = dirs.len() - 1;
            dir_index.insert(kid.id.as_str(), index);
            queue.push((kid.id.as_str(), index));
        }
    }

    let mut entries: Vec<FileEntry> = Vec::with_capacity(files.len());
    for file in files {
        let Some(&index) = file.folder_id.as_deref().and_then(|id| dir_index.get(id)) else {
            continue;
        };
        let dir = &dirs[index].path;
        if dir.len() + 1 + file.name.len() > MAX_ENTRY_PATH {
            return Err(archive_too_large());
        }
        entries.push(FileEntry { path: format!("{dir}/{}", file.name), file });
    }
    dirs.sort_by(|a, b| a.path.cmp(&b.path));
    entries.sort_by(|a, b| a.path.cmp(&b.path));

    // Exact size of the archive up to the central directory in classic (non-ZIP64) layout.
    let mut cd_offset: u64 = 0;
    for dir in &dirs {
        cd_offset += LFH_LEN + dir.path.len() as u64 + 1;
    }
    for entry in &entries {
        let size = u64::try_from(entry.file.size).unwrap_or(u64::MAX);
        let descriptor = if size == 0 { 0 } else { DESCRIPTOR_LEN };
        cd_offset = cd_offset.saturating_add(LFH_LEN + entry.path.len() as u64 + descriptor).saturating_add(size);
    }
    let classic = dirs.len() + entries.len() < CLASSIC_MAX_ENTRIES && cd_offset < CLASSIC_MAX - CLASSIC_MARGIN;

    Ok(Plan { dirs, files: entries, classic })
}

async fn write_archive(state: &AppState, plan: Plan, pipe: DuplexStream) -> anyhow::Result<()> {
    let mut zip = ZipFileWriter::with_tokio(pipe);
    if plan.classic {
        zip = zip.force_no_zip64();
    }

    for dir in &plan.dirs {
        let entry = ZipEntryBuilder::new(format!("{}/", dir.path).into(), Compression::Stored)
            .last_modification_date(dos_datetime(dir.created_at))
            .external_file_attribute(0x10)
            .unix_permissions(0o040755);
        zip.write_entry_whole(entry, &[]).await?;
    }

    for FileEntry { path, file } in plan.files {
        let entry = ZipEntryBuilder::new(path.into(), Compression::Stored)
            .last_modification_date(dos_datetime(file.created_at))
            .unix_permissions(0o100644);
        if file.size == 0 {
            zip.write_entry_whole(entry, &[]).await?;
            continue;
        }
        let expected = u64::try_from(file.size)?;
        let mut data = state
            .storage
            .read(&file.backend, &file.id, None)
            .await
            .map_err(|err| anyhow::anyhow!("reading file {}: {} ({})", file.id, err.message, err.code))?;
        let mut out = zip.write_entry_stream(entry).await?.compat_write();
        let mut written: u64 = 0;
        while let Some(chunk) = data.next().await {
            let chunk = chunk?;
            written += chunk.len() as u64;
            if written > expected {
                anyhow::bail!("file {} is longer than its recorded size {expected}", file.id);
            }
            out.write_all(&chunk).await?;
        }
        if written != expected {
            anyhow::bail!("file {} ended after {written} of {expected} bytes", file.id);
        }
        out.into_inner().close().await?;
    }

    let mut pipe = zip.close().await?.into_inner();
    pipe.shutdown().await?;
    Ok(())
}

/// MS-DOS timestamp (UTC) clamped to the representable 1980..=2107 range.
fn dos_datetime(unix: i64) -> ZipDateTime {
    const DOS_EPOCH: i64 = 315_532_800; // 1980-01-01T00:00:00Z
    const DOS_END: i64 = 4_354_819_199; // 2107-12-31T23:59:59Z
    let ts = unix.clamp(DOS_EPOCH, DOS_END);
    let (year, month, day) = civil_from_days(ts.div_euclid(86_400));
    let secs = ts.rem_euclid(86_400);
    ZipDateTimeBuilder::new()
        .year(year as i32)
        .month(month)
        .day(day)
        .hour((secs / 3600) as u32)
        .minute((secs % 3600 / 60) as u32)
        .second((secs % 60) as u32)
        .build()
}

/// Days since 1970-01-01 → (year, month 1..=12, day 1..=31), proleptic Gregorian.
pub(crate) fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}
