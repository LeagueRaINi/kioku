use std::borrow::Cow;

use axum::Router;
use axum::body::Body;
use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use rust_embed::{EmbeddedFile, RustEmbed};
use tower_http::compression::CompressionLayer;

use crate::error::{AppError, AppResult};
use crate::state::AppState;

/// CSP for the SPA document and its assets; `{media}` is replaced by the extra origins allowed for
/// images/media (direct bucket downloads).
const APP_CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; \
img-src 'self' data: blob:{media}; media-src 'self' blob:{media}; style-src 'self' 'unsafe-inline'; manifest-src 'self'; \
frame-ancestors 'none'";

/// The app CSP including `state.storage.direct_origins()` in `img-src` and `media-src`.
fn app_csp(state: &AppState) -> String {
    let extra: String = state
        .storage
        .direct_origins()
        .into_iter()
        .filter(|origin| {
            !origin.is_empty()
                && origin.chars().all(|c| c.is_ascii_graphic() && !matches!(c, ';' | ',' | '\'' | '"'))
        })
        .map(|origin| format!(" {origin}"))
        .collect();
    APP_CSP.replace("{media}", &extra)
}

#[derive(RustEmbed)]
#[folder = "web/"]
struct WebAssets;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/assets/{*path}", get(asset))
        .route("/sw.js", get(service_worker))
        .route("/manifest.webmanifest", get(manifest))
        .layer(CompressionLayer::new())
        .route("/share-target", post(share_target))
        .route("/api/health", get(health))
        .fallback(fallback)
}

/// Dark theme page background: `--bg: oklch(0.14 0.005 270)` in `web/assets/css/base.css`, as sRGB hex.
const THEME_COLOR: &str = "#08090b";

/// PWA manifest generated from the site name.
async fn manifest(State(state): State<AppState>) -> Response {
    let name = state.settings().site_name.clone();
    let short_name: String = name.chars().take(12).collect();
    let body = serde_json::json!({
        "id": "/",
        "name": name,
        "short_name": short_name,
        "description": "Self-hosted file sharing with verified, resumable uploads",
        "start_url": "/files",
        "scope": "/",
        "display": "standalone",
        "display_override": ["standalone", "minimal-ui"],
        "orientation": "any",
        "background_color": THEME_COLOR,
        "theme_color": THEME_COLOR,
        "categories": ["productivity", "utilities"],
        "icons": [
            {"src": "/assets/img/icons/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any"},
            {"src": "/assets/img/icons/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any"},
            {"src": "/assets/img/icons/maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
            {"src": "/assets/img/favicon.svg", "sizes": "any", "type": "image/svg+xml", "purpose": "any"}
        ],
        "shortcuts": [
            {"name": "Files", "url": "/files", "icons": [{"src": "/assets/img/icons/icon-192.png", "sizes": "192x192"}]},
            {"name": "Shares", "url": "/shares", "icons": [{"src": "/assets/img/icons/icon-192.png", "sizes": "192x192"}]}
        ],
        "share_target": {
            "action": "/share-target",
            "method": "POST",
            "enctype": "multipart/form-data",
            "params": {"title": "title", "text": "text", "url": "url", "files": [{"name": "files", "accept": ["*/*"]}]}
        },
        "launch_handler": {"client_mode": "navigate-existing"}
    });
    (
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("application/manifest+json")),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-cache")),
        ],
        body.to_string(),
    )
        .into_response()
}

/// Embedded `web/sw.js`, served from the root so its scope is `/`.
async fn service_worker(State(state): State<AppState>, method: Method, headers: HeaderMap) -> AppResult<Response> {
    let file = load("sw.js".to_owned())
        .await?
        .ok_or_else(|| AppError::internal("web/sw.js is missing from the build"))?;
    let mut response = serve("sw.js", file, &method, &headers, &app_csp(&state));
    response
        .headers_mut()
        .insert(HeaderName::from_static("service-worker-allowed"), HeaderValue::from_static("/"));
    Ok(response)
}

/// Share-target fallback when no service worker intercepts the POST: ignore the body, go to the files view.
async fn share_target() -> Redirect {
    Redirect::to("/files")
}

/// Liveness/readiness probe: 200 `{"status":"ok"}` when the database answers, else 503.
async fn health(State(state): State<AppState>) -> Response {
    match sqlx::query("SELECT 1").execute(&state.db).await {
        Ok(_) => (StatusCode::OK, axum::Json(serde_json::json!({ "status": "ok" }))).into_response(),
        Err(e) => {
            tracing::warn!("health check: database unavailable: {e}");
            (StatusCode::SERVICE_UNAVAILABLE, axum::Json(serde_json::json!({ "status": "unavailable" }))).into_response()
        }
    }
}

/// Global middleware: rejects cross-origin mutating `/api` requests (403 `bad_origin`) and adds
/// the security headers every response carries (without overwriting handler-set values).
pub async fn guard(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let rejected = is_mutating(request.method())
        && request.uri().path().starts_with("/api/")
        && request
            .headers()
            .get(header::ORIGIN)
            .is_some_and(|origin| !origin_allowed(origin, request.headers(), request.uri(), state.config.trust_proxy));
    let mut response = if rejected {
        AppError::forbidden("bad_origin", "Cross-origin request rejected").into_response()
    } else {
        next.run(request).await
    };
    let headers = response.headers_mut();
    headers.entry(header::X_CONTENT_TYPE_OPTIONS).or_insert(HeaderValue::from_static("nosniff"));
    headers.entry(header::REFERRER_POLICY).or_insert(HeaderValue::from_static("no-referrer"));
    headers.entry(header::X_FRAME_OPTIONS).or_insert(HeaderValue::from_static("DENY"));
    response
}

fn is_mutating(method: &Method) -> bool {
    ![Method::GET, Method::HEAD, Method::OPTIONS, Method::TRACE].contains(method)
}

/// Lowercased `host[:port]` with the scheme's default port removed.
fn normalize_authority(scheme: &str, authority: &str) -> String {
    let lower = authority.trim().to_ascii_lowercase();
    let default_port = match scheme {
        "http" => ":80",
        "https" => ":443",
        _ => "",
    };
    match lower.strip_suffix(default_port) {
        Some(stripped) if !default_port.is_empty() => stripped.to_owned(),
        _ => lower,
    }
}

/// Host (`host[:port]`) the client addressed: first `X-Forwarded-Host` when `trust_proxy`, else `Host`.
pub(crate) fn request_host(headers: &HeaderMap, trust_proxy: bool) -> Option<&str> {
    let forwarded = trust_proxy
        .then(|| headers.get("x-forwarded-host"))
        .flatten()
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(str::trim)
        .filter(|v| !v.is_empty());
    forwarded.or_else(|| {
        headers
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|v| !v.is_empty())
    })
}

fn origin_allowed(origin: &HeaderValue, headers: &HeaderMap, uri: &Uri, trust_proxy: bool) -> bool {
    // Under `Referrer-Policy: no-referrer` browsers send `Origin: null` on same-origin form posts;
    // `Sec-Fetch-Site` is set by the browser itself and cannot be forged by page content.
    if origin.as_bytes() == b"null" {
        return headers
            .get("sec-fetch-site")
            .is_some_and(|site| site.as_bytes() == b"same-origin");
    }
    let Some(origin) = origin.to_str().ok().and_then(|o| o.parse::<Uri>().ok()) else {
        return false;
    };
    let (Some(scheme), Some(origin_authority)) = (origin.scheme_str(), origin.authority()) else {
        return false;
    };
    let host = request_host(headers, trust_proxy).or_else(|| uri.authority().map(|a| a.as_str()));
    let Some(host) = host else {
        return false;
    };
    normalize_authority(scheme, origin_authority.as_str()) == normalize_authority(scheme, host)
}

async fn load(path: String) -> AppResult<Option<EmbeddedFile>> {
    if cfg!(debug_assertions) {
        // Debug builds read assets from disk on every request.
        Ok(tokio::task::spawn_blocking(move || WebAssets::get(&path)).await?)
    } else {
        Ok(WebAssets::get(&path))
    }
}

fn content_type(path: &str) -> Cow<'static, str> {
    let ext = path.rsplit_once('.').map(|(_, ext)| ext.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "wasm" => Cow::Borrowed("application/wasm"),
        "js" | "mjs" => Cow::Borrowed("text/javascript; charset=utf-8"),
        "css" => Cow::Borrowed("text/css; charset=utf-8"),
        "html" | "htm" => Cow::Borrowed("text/html; charset=utf-8"),
        "json" | "map" => Cow::Borrowed("application/json"),
        "svg" => Cow::Borrowed("image/svg+xml"),
        "txt" => Cow::Borrowed("text/plain; charset=utf-8"),
        _ => Cow::Owned(mime_guess::from_path(path).first_or_octet_stream().essence_str().to_owned()),
    }
}

fn etag_of(file: &EmbeddedFile) -> String {
    let hash = file.metadata.sha256_hash();
    format!("\"{}\"", hex::encode(&hash[..16]))
}

fn if_none_match_hits(headers: &HeaderMap, etag: &str) -> bool {
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|tag| tag.trim().trim_start_matches("W/"))
        .any(|tag| tag == "*" || tag == etag)
}

fn serve(path: &str, file: EmbeddedFile, method: &Method, headers: &HeaderMap, csp: &str) -> Response {
    let etag = etag_of(&file);
    let not_modified = if_none_match_hits(headers, &etag);
    let mut response = if not_modified {
        StatusCode::NOT_MODIFIED.into_response()
    } else if *method == Method::HEAD {
        let mut response = Response::new(Body::empty());
        if let Ok(len) = HeaderValue::from_str(&file.data.len().to_string()) {
            response.headers_mut().insert(header::CONTENT_LENGTH, len);
        }
        response
    } else {
        Response::new(Body::from(file.data))
    };
    let response_headers = response.headers_mut();
    if !not_modified {
        if let Ok(value) = HeaderValue::from_str(&content_type(path)) {
            response_headers.insert(header::CONTENT_TYPE, value);
        }
    }
    if let Ok(value) = HeaderValue::from_str(&etag) {
        response_headers.insert(header::ETAG, value);
    }
    response_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    if let Ok(value) = HeaderValue::from_str(csp) {
        response_headers.insert(header::CONTENT_SECURITY_POLICY, value);
    }
    response
}

async fn asset(
    State(state): State<AppState>,
    Path(path): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> AppResult<Response> {
    let path = format!("assets/{}", path.trim_start_matches('/'));
    if path.split('/').any(|segment| segment == ".." || segment.contains('\\')) {
        return Err(AppError::not_found("Asset not found"));
    }
    let file = load(path.clone()).await?.ok_or_else(|| AppError::not_found("Asset not found"))?;
    Ok(serve(&path, file, &method, &headers, &app_csp(&state)))
}

async fn fallback(State(state): State<AppState>, method: Method, uri: Uri, headers: HeaderMap) -> AppResult<Response> {
    let path = uri.path();
    if path == "/api" || path.starts_with("/api/") {
        return Err(AppError::not_found("Unknown API endpoint"));
    }
    if method != Method::GET && method != Method::HEAD {
        return Err(AppError::new(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed", "Method not allowed"));
    }
    let file = load("index.html".to_owned())
        .await?
        .ok_or_else(|| AppError::internal("web/index.html is missing from the build"))?;
    Ok(serve("index.html", file, &method, &headers, &app_csp(&state)))
}
