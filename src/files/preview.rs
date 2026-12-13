//! Server-side syntax-highlighted text previews and the matching theme stylesheet.

use std::sync::LazyLock;

use axum::Json;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use serde::Serialize;
use syntect::html::{ClassStyle, ClassedHTMLGenerator, css_for_theme_with_class_style};
use syntect::parsing::{SyntaxReference, SyntaxSet};
use syntect::util::LinesWithEndings;
use two_face::theme::EmbeddedThemeName;

use crate::error::{AppError, AppResult};
use crate::models::FileRow;
use crate::state::AppState;
use crate::util::escape_html;

const PREVIEW_LIMIT: u64 = 512 * 1024;
const SNIFF_LEN: u64 = 8 * 1024;
/// Lines longer than this (minified code, data blobs) make highlighting pathological.
const MAX_LINE_LEN: usize = 5000;
const CLASS_STYLE: ClassStyle = ClassStyle::SpacedPrefixed { prefix: "hl-" };
const THEMES: [(EmbeddedThemeName, &str); 2] =
    [(EmbeddedThemeName::OneHalfDark, "dark"), (EmbeddedThemeName::OneHalfLight, "light")];

static SYNTAXES: LazyLock<SyntaxSet> = LazyLock::new(two_face::syntax::extra_newlines);
static THEME_CSS: LazyLock<String> = LazyLock::new(build_theme_css);

#[derive(Serialize)]
struct Preview {
    kind: &'static str,
    language: Option<String>,
    html: String,
    truncated: bool,
}

/// JSON `Preview` (§7) for text/code files; 415 "no_preview" otherwise. No authorization check.
pub async fn preview_file(state: &AppState, file: &FileRow) -> AppResult<Response> {
    let size = file.size.unsigned_abs();
    let name = file.name.clone();
    let known_syntax = tokio::task::spawn_blocking(move || syntax_for_name(&name).is_some()).await?;
    let sniff = !known_syntax && !file.mime.starts_with("text/");
    let data = read_prefix(state, file, size, sniff).await?;
    let truncated = size > PREVIEW_LIMIT;
    let name = file.name.clone();
    let preview = tokio::task::spawn_blocking(move || render(&name, data, truncated)).await?;
    Ok(Json(preview).into_response())
}

/// Highlight theme CSS for both color schemes, scoped under `:root[data-theme=…] .hl-code`.
pub(super) async fn theme_css() -> AppResult<Response> {
    let css: &'static str = tokio::task::spawn_blocking(|| THEME_CSS.as_str()).await?;
    Ok((
        [(header::CONTENT_TYPE, "text/css; charset=utf-8"), (header::CACHE_CONTROL, "public, max-age=86400")],
        css,
    )
        .into_response())
}

/// The first `PREVIEW_LIMIT` bytes of a file of `size` bytes, in one storage read. With `sniff`,
/// the read stops with 415 "no_preview" as soon as the first `SNIFF_LEN` bytes are not text.
async fn read_prefix(state: &AppState, file: &FileRow, size: u64, sniff: bool) -> AppResult<Vec<u8>> {
    let len = size.min(PREVIEW_LIMIT);
    let cap = usize::try_from(len).map_err(AppError::internal)?;
    if cap == 0 {
        return Ok(Vec::new());
    }
    let sniff_len = usize::try_from(size.min(SNIFF_LEN)).map_err(AppError::internal)?;
    let mut unchecked = sniff;
    let mut stream = state.storage.read(&file.backend, &file.id, Some(0..len)).await?;
    let mut out = Vec::with_capacity(cap);
    while let Some(piece) = stream.next().await {
        let piece = piece?;
        let take = piece.len().min(cap - out.len());
        out.extend_from_slice(&piece[..take]);
        if unchecked && out.len() >= sniff_len {
            if !looks_textual(&out[..sniff_len], size > SNIFF_LEN) {
                return Err(no_preview());
            }
            unchecked = false;
        }
        if out.len() == cap {
            break;
        }
    }
    // The stream ended before the sniff window filled (object shorter than recorded).
    if unchecked && !looks_textual(&out, false) {
        return Err(no_preview());
    }
    Ok(out)
}

fn no_preview() -> AppError {
    AppError::new(StatusCode::UNSUPPORTED_MEDIA_TYPE, "no_preview", "This file cannot be previewed")
}

/// Valid UTF-8 without NUL bytes; an incomplete sequence at a cut-off end is tolerated.
fn looks_textual(data: &[u8], cut: bool) -> bool {
    if data.contains(&0) {
        return false;
    }
    match std::str::from_utf8(data) {
        Ok(_) => true,
        Err(e) => cut && e.error_len().is_none(),
    }
}

fn syntax_for_name(name: &str) -> Option<&'static SyntaxReference> {
    let syntaxes: &'static SyntaxSet = &SYNTAXES;
    syntaxes
        .find_syntax_by_extension(name)
        .or_else(|| name.rsplit_once('.').and_then(|(_, ext)| syntaxes.find_syntax_by_extension(ext)))
}

fn render(name: &str, mut data: Vec<u8>, truncated: bool) -> Preview {
    if truncated {
        if let Some(last_newline) = data.iter().rposition(|&b| b == b'\n') {
            data.truncate(last_newline + 1);
        }
    }
    let decoded = String::from_utf8_lossy(&data);
    let text: &str = decoded.strip_prefix('\u{feff}').unwrap_or(&*decoded);
    let plain = || Preview { kind: "text", language: None, html: escape_html(text), truncated };

    if text.lines().any(|line| line.len() > MAX_LINE_LEN) {
        return plain();
    }
    let syntaxes: &'static SyntaxSet = &SYNTAXES;
    let syntax = syntax_for_name(name)
        .or_else(|| text.lines().next().and_then(|first| syntaxes.find_syntax_by_first_line(first)))
        .filter(|s| s.name != "Plain Text");
    let Some(syntax) = syntax else {
        return plain();
    };
    let mut generator = ClassedHTMLGenerator::new_with_class_style(syntax, syntaxes, CLASS_STYLE);
    for line in LinesWithEndings::from(text) {
        if generator.parse_html_for_line_which_includes_newline(line).is_err() {
            return plain();
        }
    }
    Preview { kind: "text", language: Some(syntax.name.clone()), html: generator.finalize(), truncated }
}

fn build_theme_css() -> String {
    let themes = two_face::theme::extra();
    let mut out = String::new();
    for (theme_name, mode) in THEMES {
        match css_for_theme_with_class_style(themes.get(theme_name), CLASS_STYLE) {
            Ok(css) => scope_css(&mut out, &css, &format!(":root[data-theme=\"{mode}\"] .hl-code")),
            Err(e) => tracing::error!("failed to generate highlight CSS for {}: {e}", theme_name.as_name()),
        }
    }
    out
}

/// Rewrites syntect's class CSS so every selector lives under `scope` (`.hl-code` itself becomes
/// `scope`). Selector lines end in ` {`; `, ` separates selectors (CSS escapes never contain it).
fn scope_css(out: &mut String, css: &str, scope: &str) {
    let mut in_comment = false;
    for line in css.lines() {
        if in_comment || line.trim_start().starts_with("/*") {
            in_comment = !line.contains("*/");
            continue;
        }
        match line.strip_suffix(" {") {
            Some(selectors) => {
                let scoped: Vec<String> = selectors
                    .split(", ")
                    .map(|sel| if sel.trim() == ".hl-code" { scope.to_owned() } else { format!("{scope} {sel}") })
                    .collect();
                out.push_str(&scoped.join(", "));
                out.push_str(" {\n");
            }
            None => {
                out.push_str(line);
                out.push('\n');
            }
        }
    }
}
