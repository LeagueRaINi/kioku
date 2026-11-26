//! Streaming downloads with single-range, ETag and conditional-request support.

use axum::body::Body;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::Response;
use http_range_header::RangeUnsatisfiableError;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};

use crate::error::{AppError, AppResult};
use crate::models::FileRow;
use crate::state::AppState;
use crate::storage::DirectOpts;

/// RFC 5987 `attr-char`s stay literal; everything else is percent-encoded.
const RFC5987: &AsciiSet = &NON_ALPHANUMERIC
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

const DOWNLOAD_CSP: &str = "sandbox; default-src 'none'; style-src 'unsafe-inline'";

enum Requested {
    Full,
    /// Inclusive byte range.
    Partial(u64, u64),
    Unsatisfiable,
}

/// The proxied answer to a download request, decided from conditional and range headers alone.
enum Plan {
    /// 304 or 416: complete as is (empty body).
    Final(Response),
    /// 200 or 206 for `start..start + len`; `head` carries every header, its body is empty.
    Content { head: Response, start: u64, len: u64, inline: bool },
}

/// Status and headers of a proxied download. Shared by `serve_file` and `head_file` so they cannot drift.
fn plan(file: &FileRow, headers: &HeaderMap, inline: bool) -> AppResult<Plan> {
    let size = file.size.unsigned_abs();
    let inline = inline && ["image/", "video/", "audio/"].iter().any(|p| file.mime.starts_with(p));
    let etag = format!("\"{}\"", file.root_hash);
    let etag_value = HeaderValue::from_str(&etag).map_err(AppError::internal)?;

    if let Some(if_none_match) = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) {
        if etag_list_matches(if_none_match, &etag) {
            let mut response = Response::new(Body::empty());
            *response.status_mut() = StatusCode::NOT_MODIFIED;
            let h = response.headers_mut();
            h.insert(header::ETAG, etag_value);
            insert_common(h);
            return Ok(Plan::Final(response));
        }
    }

    let requested = requested_range(headers, &etag, size);
    if let Requested::Unsatisfiable = requested {
        let mut response = Response::new(Body::empty());
        *response.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
        let h = response.headers_mut();
        h.insert(header::CONTENT_RANGE, header_value(format!("bytes */{size}"))?);
        h.insert(header::ETAG, etag_value);
        insert_common(h);
        return Ok(Plan::Final(response));
    }

    let (status, start, len) = match requested {
        Requested::Partial(start, end) => (StatusCode::PARTIAL_CONTENT, start, end - start + 1),
        _ => (StatusCode::OK, 0, size),
    };
    let mut head = Response::new(Body::empty());
    *head.status_mut() = status;
    let h = head.headers_mut();
    if status == StatusCode::PARTIAL_CONTENT {
        h.insert(header::CONTENT_RANGE, header_value(format!("bytes {start}-{}/{size}", start + len - 1))?);
    }
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(len));
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&file.mime).unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
    );
    h.insert(header::ETAG, etag_value);
    h.insert(header::CONTENT_DISPOSITION, content_disposition(&file.name, inline)?);
    insert_common(h);
    Ok(Plan::Content { head, start, len, inline })
}

/// Streams a file with single-range support. Does NOT check authorization or `status`; callers do.
/// Increments files.download_count when the request has no Range or the range starts at 0.
/// `allow_direct`: when true and `state.storage.direct_url` yields a URL, answer `302 Found`
/// (`Location`, `Cache-Control: no-store`) instead of streaming.
pub async fn serve_file(
    state: &AppState,
    file: &FileRow,
    headers: &HeaderMap,
    inline: bool,
    allow_direct: bool,
) -> AppResult<Response> {
    let (head, start, len, inline) = match plan(file, headers, inline)? {
        Plan::Final(response) => return Ok(response),
        Plan::Content { head, start, len, inline } => (head, start, len, inline),
    };

    if allow_direct {
        let opts = DirectOpts { filename: &file.name, mime: &file.mime, inline };
        if let Some(url) = state.storage.direct_url(&file.backend, &file.id, opts).await? {
            let location = header_value(url)?;
            if start == 0 {
                count_download(state, &file.id).await?;
            }
            let mut response = Response::new(Body::empty());
            *response.status_mut() = StatusCode::FOUND;
            let h = response.headers_mut();
            h.insert(header::LOCATION, location);
            h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
            return Ok(response);
        }
    }

    let body = if len == 0 {
        Body::empty()
    } else {
        let range = (head.status() == StatusCode::PARTIAL_CONTENT).then_some(start..start + len);
        Body::from_stream(state.storage.read(&file.backend, &file.id, range).await?)
    };

    if start == 0 {
        count_download(state, &file.id).await?;
    }

    let (parts, _) = head.into_parts();
    Ok(Response::from_parts(parts, body))
}

/// The response `serve_file` would send when proxying, with an empty body: never counts a
/// download, never touches storage, never redirects. Does NOT check authorization or `status`.
pub async fn head_file(_state: &AppState, file: &FileRow, headers: &HeaderMap, inline: bool) -> AppResult<Response> {
    Ok(match plan(file, headers, inline)? {
        Plan::Final(response) => response,
        Plan::Content { head, .. } => head,
    })
}

async fn count_download(state: &AppState, id: &str) -> AppResult<()> {
    sqlx::query("UPDATE files SET download_count = download_count + 1 WHERE id = ?")
        .bind(id)
        .execute(&state.db)
        .await?;
    Ok(())
}

fn header_value(value: String) -> AppResult<HeaderValue> {
    HeaderValue::try_from(value).map_err(AppError::internal)
}

fn insert_common(h: &mut HeaderMap) {
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(DOWNLOAD_CSP));
}

/// `If-None-Match` list (weak comparison) or `*`.
fn etag_list_matches(list: &str, etag: &str) -> bool {
    list.split(',').map(str::trim).any(|tag| tag == "*" || tag.strip_prefix("W/").unwrap_or(tag) == etag)
}

fn requested_range(headers: &HeaderMap, etag: &str, size: u64) -> Requested {
    let Some(range) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) else {
        return Requested::Full;
    };
    // If-Range: only a matching strong ETag keeps the range; dates are never "unchanged" for us.
    if let Some(if_range) = headers.get(header::IF_RANGE) {
        if if_range.to_str().ok().map(str::trim) != Some(etag) {
            return Requested::Full;
        }
    }
    let Ok(parsed) = http_range_header::parse_range_header(range) else {
        return Requested::Full;
    };
    match parsed.validate(size) {
        Ok(ranges) => match ranges.as_slice() {
            [single] => Requested::Partial(*single.start(), *single.end()),
            _ => Requested::Full,
        },
        Err(RangeUnsatisfiableError::Unsatisfiable) => Requested::Unsatisfiable,
        Err(_) => Requested::Full,
    }
}

/// `inline`/`attachment` with an ASCII `filename=` fallback and an RFC 5987 `filename*=`.
fn content_disposition(name: &str, inline: bool) -> AppResult<HeaderValue> {
    let kind = if inline { "inline" } else { "attachment" };
    let fallback: String = name
        .chars()
        .map(|c| if (c.is_ascii_graphic() || c == ' ') && c != '"' && c != '\\' { c } else { '_' })
        .collect();
    let encoded = utf8_percent_encode(name, RFC5987);
    header_value(format!("{kind}; filename=\"{fallback}\"; filename*=UTF-8''{encoded}"))
}
