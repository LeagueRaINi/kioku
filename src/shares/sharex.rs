//! ShareX deletion links (`/api/sharex/delete/{delete_token}`): a confirmation page and the
//! deleting form post, as tiny self-contained HTML pages.

use axum::extract::{Path, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};

use crate::error::AppResult;
use crate::models::FileRow;
use crate::state::AppState;

/// Strict CSP of the deletion pages: no scripts or external resources, inline styles only, and
/// forms may only post back to this origin.
const PAGE_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'";

const PAGE_STYLE: &str = "\
:root{color-scheme:light dark;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}\
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:Canvas;color:CanvasText}\
main{max-width:28rem;margin:1rem;padding:1.5rem 1.75rem;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:12px}\
h1{font-size:1.25rem;margin:0 0 .75rem}\
p{margin:.5rem 0;line-height:1.45}\
.name{font-weight:600;word-break:break-all}\
.muted{opacity:.7}\
button{margin-top:1rem;font:inherit;font-weight:600;padding:.55rem 1.2rem;border:0;border-radius:8px;background:#d92d20;color:#fff;cursor:pointer}\
button:hover{background:#b42318}";

/// File behind a deletion token, if the token is known and its share still exists.
async fn find_file(state: &AppState, delete_token: &str) -> AppResult<Option<FileRow>> {
    let file = sqlx::query_as::<_, FileRow>(
        "SELECT f.* FROM shares s JOIN files f ON f.id = s.file_id WHERE s.delete_token_hash = ?1",
    )
    .bind(super::delete_token_hash(delete_token))
    .fetch_optional(&state.db)
    .await?;
    Ok(file)
}

/// `GET`: confirmation page with the file name, its size, and a Delete button posting back here.
pub(super) async fn confirm_page(
    State(state): State<AppState>,
    Path(delete_token): Path<String>,
) -> AppResult<Response> {
    let Some(file) = find_file(&state, &delete_token).await? else {
        return Ok(not_found_page(&state));
    };
    let body = format!(
        "<h1>Delete this file?</h1>\
         <p class=\"name\">{name}</p>\
         <p class=\"muted\">{size}</p>\
         <p>The file and its share link will be removed permanently.</p>\
         <form method=\"post\" action=\"/api/sharex/delete/{token}\"><button type=\"submit\">Delete</button></form>",
        name = escape_html(&file.name),
        size = format_size(file.size),
        token = escape_html(&delete_token),
    );
    let mut response = page(&state, StatusCode::OK, "Delete file", &body);
    // The global `no-referrer` policy would make browsers send `Origin: null` with the form post,
    // which the cross-origin guard rejects; `same-origin` keeps the real origin for this post.
    response.headers_mut().insert(header::REFERRER_POLICY, HeaderValue::from_static("same-origin"));
    Ok(response)
}

/// `POST`: deletes the shared file (stored object and rows; the share goes with it) on behalf of
/// its owner.
pub(super) async fn delete_file(
    State(state): State<AppState>,
    Path(delete_token): Path<String>,
) -> AppResult<Response> {
    let Some(file) = find_file(&state, &delete_token).await? else {
        return Ok(not_found_page(&state));
    };
    match crate::files::delete_file_row(&state, &file).await {
        Ok(()) => {}
        Err(err) if err.status == StatusCode::NOT_FOUND => return Ok(not_found_page(&state)),
        Err(err) => return Err(err),
    }
    let body = format!(
        "<h1>Deleted</h1><p class=\"name\">{}</p><p class=\"muted\">The file and its share link have been removed.</p>",
        escape_html(&file.name),
    );
    Ok(page(&state, StatusCode::OK, "File deleted", &body))
}

fn not_found_page(state: &AppState) -> Response {
    page(
        state,
        StatusCode::NOT_FOUND,
        "Not found",
        "<h1>Not found</h1><p>This deletion link is invalid, or the file has already been deleted.</p>",
    )
}

fn page(state: &AppState, status: StatusCode, title: &str, body: &str) -> Response {
    let site = escape_html(&state.settings().site_name);
    let html = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
         <meta name=\"robots\" content=\"noindex\">\
         <title>{title} · {site}</title><style>{PAGE_STYLE}</style></head>\
         <body><main>{body}</main></body></html>",
    );
    (
        status,
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8")),
            (header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(PAGE_CSP)),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        html,
    )
        .into_response()
}

fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

/// Human-readable binary size, e.g. `1.4 MiB (1468006 bytes)`.
fn format_size(bytes: i64) -> String {
    const UNITS: [&str; 5] = ["KiB", "MiB", "GiB", "TiB", "PiB"];
    if bytes < 1024 {
        return format!("{bytes} bytes");
    }
    let mut value = bytes as f64 / 1024.0;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    format!("{value:.1} {} ({bytes} bytes)", UNITS[unit])
}
