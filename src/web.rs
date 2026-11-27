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
/// images/media (direct bucket downloads) and connections (direct bucket uploads).
const APP_CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; \
connect-src 'self'{media}; img-src 'self' data: blob:{media}; media-src 'self' blob:{media}; \
style-src 'self' 'unsafe-inline'; manifest-src 'self'; frame-ancestors 'none'";

/// The app CSP including `state.storage.direct_origins()` in `connect-src`, `img-src` and `media-src`.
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
    let mut response = serve_embedded("sw.js", file, &method, &headers, &app_csp(&state));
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

/// Answers with `data` (or 304 when `etag` matches `If-None-Match`); `path` decides the content type.
fn serve(path: &str, data: Cow<'static, [u8]>, etag: &str, method: &Method, headers: &HeaderMap, csp: &str) -> Response {
    let not_modified = if_none_match_hits(headers, etag);
    let mut response = if not_modified {
        StatusCode::NOT_MODIFIED.into_response()
    } else if *method == Method::HEAD {
        let mut response = Response::new(Body::empty());
        if let Ok(len) = HeaderValue::from_str(&data.len().to_string()) {
            response.headers_mut().insert(header::CONTENT_LENGTH, len);
        }
        response
    } else {
        Response::new(Body::from(data))
    };
    let response_headers = response.headers_mut();
    if !not_modified {
        if let Ok(value) = HeaderValue::from_str(&content_type(path)) {
            response_headers.insert(header::CONTENT_TYPE, value);
        }
    }
    if let Ok(value) = HeaderValue::from_str(etag) {
        response_headers.insert(header::ETAG, value);
    }
    response_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    if let Ok(value) = HeaderValue::from_str(csp) {
        response_headers.insert(header::CONTENT_SECURITY_POLICY, value);
    }
    response
}

/// Serves an embedded file with its content-hash ETag.
fn serve_embedded(path: &str, file: EmbeddedFile, method: &Method, headers: &HeaderMap, csp: &str) -> Response {
    let etag = etag_of(&file);
    serve(path, file.data, &etag, method, headers, csp)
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
    Ok(serve_embedded(&path, file, &method, &headers, &app_csp(&state)))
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
    let block = link_preview_block(&state, &headers, path).await;
    let html = String::from_utf8_lossy(&file.data);
    let body = match html.find("</head>") {
        Some(at) => format!("{}{block}{}", &html[..at], &html[at..]),
        None => {
            tracing::warn!("web/index.html has no </head>; link preview tags not injected");
            html.into_owned()
        }
    };
    // The body varies by path and settings, so the ETag is derived from the final bytes.
    let etag = format!("\"{}\"", &blake3::hash(body.as_bytes()).to_hex()[..32]);
    Ok(serve("index.html", Cow::Owned(body.into_bytes()), &etag, &method, &headers, &app_csp(&state)))
}

/// Dark theme `--accent: oklch(0.72 0.13 272)` (`--accent-h: 272`) in `web/assets/css/base.css`, as sRGB hex.
pub const ACCENT_COLOR: &str = "#889ef6";
const GENERIC_DESCRIPTION: &str = "Self-hosted file sharing with verified, resumable uploads.";
const GONE_DESCRIPTION: &str = "This link is no longer available.";
/// Discord's limits for embed titles and descriptions.
const TITLE_MAX_BYTES: usize = 70;
const DESCRIPTION_MAX_BYTES: usize = 350;
/// Per-share `og:site_name` is cut to this many characters.
const SITE_NAME_MAX_CHARS: usize = 256;

/// `#RRGGBB`.
fn is_hex_color(value: &str) -> bool {
    value.len() == 7 && value.starts_with('#') && value[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

fn escape_attr(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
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

/// Longest prefix of `value` that fits in `max` bytes and ends on a char boundary.
fn truncate_bytes(value: &str, max: usize) -> &str {
    if value.len() <= max {
        return value;
    }
    let mut end = max;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    &value[..end]
}

struct MetaBlock(String);

impl MetaBlock {
    fn property(&mut self, property: &str, content: &str) {
        self.0.push_str(&format!("    <meta property=\"{property}\" content=\"{}\" />\n", escape_attr(content)));
    }

    fn name(&mut self, name: &str, content: &str) {
        self.0.push_str(&format!("    <meta name=\"{name}\" content=\"{}\" />\n", escape_attr(content)));
    }

    fn image(&mut self, url: &str, width: u32, height: u32) {
        self.property("og:image", url);
        self.property("og:image:width", &width.to_string());
        self.property("og:image:height", &height.to_string());
    }

    /// `og:title`, `og:description` and `description`, each only when non-empty (Discord limits applied).
    fn text(&mut self, title: &str, description: &str) {
        if !title.is_empty() {
            self.property("og:title", truncate_bytes(title, TITLE_MAX_BYTES));
        }
        if !description.is_empty() {
            let description = truncate_bytes(description, DESCRIPTION_MAX_BYTES);
            self.property("og:description", description);
            self.name("description", description);
        }
    }
}

/// Open Graph / Twitter / description tags for the SPA document at `path`. Cookies are never
/// consulted; only `/s/{token}` costs a lookup.
async fn link_preview_block(state: &AppState, headers: &HeaderMap, path: &str) -> String {
    use crate::shares::{LinkPreview, PreviewMedia};

    let site_name = state.settings().site_name.clone();
    let base = crate::auth::public_base_url(state, headers);
    let icon = format!("{base}/assets/img/icons/icon-512.png");
    let mut block = MetaBlock(String::with_capacity(1024));
    let mut theme_color = ACCENT_COLOR.to_owned();

    let share_token = path.strip_prefix("/s/").filter(|t| !t.is_empty() && !t.contains('/'));
    match share_token {
        Some(token) => match crate::shares::link_preview(state, token).await {
            Some(LinkPreview { site_name: share_site_name, author, title, description, color, media_only, media }) => {
                if let Some(color) = color.filter(|c| is_hex_color(c)) {
                    theme_color = color;
                }
                block.property("og:url", &format!("{base}{path}"));
                // Media alone (owner's choice, image and video shares only): no site name, title,
                // description or author, so the card is just the picture or the player.
                if !media_only {
                    let provider = if share_site_name.is_empty() { &site_name } else { &share_site_name };
                    // Discord's video layout shows no description, only the provider line above the
                    // title: carry the description there so size and type still appear.
                    let provider = if matches!(media, PreviewMedia::Video { .. }) && !description.trim().is_empty() {
                        let line = description.lines().map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" · ");
                        format!("{provider} · {line}")
                    } else {
                        provider.clone()
                    };
                    let provider: String = provider.chars().take(SITE_NAME_MAX_CHARS).collect();
                    block.property("og:site_name", &provider);
                    block.text(&title, &description);
                    if !author.is_empty() {
                        let token_query = percent_encoding::utf8_percent_encode(token, percent_encoding::NON_ALPHANUMERIC);
                        let href = escape_attr(&format!("{base}/api/oembed?token={token_query}"));
                        block.0.push_str(&format!(
                            "    <link rel=\"alternate\" type=\"application/json+oembed\" href=\"{href}\" />\n"
                        ));
                    }
                }
                match media {
                    PreviewMedia::Image { raw_path, mime } => {
                        block.property("og:image", &format!("{base}{raw_path}"));
                        block.property("og:image:type", &mime);
                        block.name("twitter:card", if media_only { "photo" } else { "summary_large_image" });
                    }
                    PreviewMedia::Video { raw_path, mime } => {
                        let url = format!("{base}{raw_path}");
                        block.property("og:type", "video.other");
                        block.property("og:video", &url);
                        block.property("og:video:secure_url", &url);
                        block.property("og:video:type", &mime);
                        block.image(&format!("{base}/assets/img/og/video-poster.png"), 1280, 720);
                        block.name("twitter:card", "player");
                    }
                    PreviewMedia::None => block.image(&icon, 512, 512),
                }
            }
            None => {
                block.property("og:site_name", &site_name);
                block.property("og:url", &format!("{base}{path}"));
                block.text(&site_name, GONE_DESCRIPTION);
            }
        },
        None => {
            block.property("og:site_name", &site_name);
            block.property("og:url", &format!("{base}{path}"));
            block.text(&site_name, GENERIC_DESCRIPTION);
            block.image(&icon, 512, 512);
        }
    }
    // Last theme-color in the document: Discord uses it as the embed accent; browsers keep the
    // media-qualified pair already in index.html.
    block.name("theme-color", &theme_color);
    block.0
}
