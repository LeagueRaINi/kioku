//! Per-user link-embed templates (how `/s/<token>` share links unfurl), their settings routes,
//! the live-preview renderer, and the public oEmbed endpoint.

use axum::Json;
use axum::extract::rejection::{JsonRejection, QueryRejection};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use serde::{Deserialize, Serialize};

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::models::ShareRow;
use crate::state::AppState;
use crate::util;

use super::unfurl::{LinkPreview, PreviewMedia, human_size, preview_for_share};

const DEFAULT_SITE_NAME: &str = "{site}";
const DEFAULT_TITLE: &str = "{name}";
const DEFAULT_DESCRIPTION: &str = "{size} · {type} · shared by {owner}";
/// Rendered instead of an unmodified default description for folder shares.
const FOLDER_DESCRIPTION: &str = "Folder · {files} files · {size} · shared by {owner}";
const FOLDER_DESCRIPTION_ONE: &str = "Folder · {files} file · {size} · shared by {owner}";

/// Longest single-line template (characters).
const MAX_TEMPLATE_CHARS: usize = 256;
/// Longest description template (characters).
const MAX_DESCRIPTION_CHARS: usize = 1024;

/// Built-in sample for the live preview when no share is chosen.
const SAMPLE_NAME: &str = "screenshot.png";
const SAMPLE_MIME: &str = "image/png";
const SAMPLE_BYTES: i64 = 1_468_006; // 1.4 MiB
const SAMPLE_SHA256: &str = "9f2c5d0e8b4a7c1f3e6d2b9a0c8f7e5d4c3b2a1908f7e6d5c4b3a29180f7e6d5";

/// Placeholders accepted in templates, with a description for the settings UI.
const PLACEHOLDERS: [(&str, &str); 13] = [
    ("name", "File or folder name"),
    ("size", "Size, e.g. 1.4 MiB (folders: total of verified files)"),
    ("bytes", "Exact size in bytes"),
    ("type", "Kind, e.g. PNG image, MP4 video, File, Folder"),
    ("mime", "MIME type (folders: inode/directory)"),
    ("ext", "File extension without the dot (empty for folders)"),
    ("files", "Number of files (1 for a file share)"),
    ("owner", "Your username"),
    ("date", "Upload date, YYYY-MM-DD (UTC)"),
    ("time", "Upload time, HH:MM (UTC)"),
    ("expires", "Link expiry date, YYYY-MM-DD, or \"never\""),
    ("sha256", "SHA-256 checksum (empty until verified)"),
    ("site", "Site name"),
];

/// A user's embed templates (`embed_settings` row, or the defaults).
#[derive(Clone, Debug, Serialize, Deserialize, sqlx::FromRow)]
pub(super) struct EmbedSettings {
    pub site_name: String,
    pub author: String,
    pub title: String,
    pub description: String,
    pub color: String,
    pub media_only: bool,
}

impl EmbedSettings {
    pub fn defaults() -> Self {
        Self {
            site_name: DEFAULT_SITE_NAME.to_owned(),
            author: String::new(),
            title: DEFAULT_TITLE.to_owned(),
            description: DEFAULT_DESCRIPTION.to_owned(),
            color: crate::web::ACCENT_COLOR.to_owned(),
            media_only: false,
        }
    }

    fn validate(&mut self) -> AppResult<()> {
        let single_line = [("site name", &self.site_name), ("author", &self.author), ("title", &self.title)];
        for (field, value) in single_line {
            if value.chars().count() > MAX_TEMPLATE_CHARS {
                return Err(invalid(format!("The {field} may be at most {MAX_TEMPLATE_CHARS} characters")));
            }
            if value.chars().any(char::is_control) {
                return Err(invalid(format!("The {field} must be a single line without control characters")));
            }
        }
        if self.description.chars().count() > MAX_DESCRIPTION_CHARS {
            return Err(invalid(format!("The description may be at most {MAX_DESCRIPTION_CHARS} characters")));
        }
        if self.description.chars().any(|c| c.is_control() && c != '\n') {
            return Err(invalid("The description may not contain control characters other than line breaks"));
        }
        let hex = self.color.strip_prefix('#').unwrap_or("");
        if self.color.len() != 7 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(invalid("The color must be a hex color like #889ef6"));
        }
        self.color.make_ascii_lowercase();
        Ok(())
    }
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::bad_request("invalid_embed", message)
}

/// Stored settings of `user_id`, or the defaults when there is no row.
pub(super) async fn load_settings(state: &AppState, user_id: &str) -> AppResult<EmbedSettings> {
    let stored = sqlx::query_as::<_, EmbedSettings>(
        "SELECT site_name, author, title, description, color, media_only FROM embed_settings WHERE user_id = ?1",
    )
    .bind(user_id)
    .fetch_optional(&state.db)
    .await?;
    Ok(stored.unwrap_or_else(EmbedSettings::defaults))
}

/// Values available to templates for one share target.
pub(super) struct EmbedContext {
    pub name: String,
    pub bytes: i64,
    pub kind: String,
    pub mime: String,
    pub ext: String,
    pub files: i64,
    pub owner: String,
    pub created_at: i64,
    pub expires_at: Option<i64>,
    pub sha256: String,
    pub site: String,
    pub is_folder: bool,
}

impl EmbedContext {
    fn value(&self, key: &str) -> Option<String> {
        Some(match key {
            "name" => self.name.clone(),
            "size" => human_size(self.bytes),
            "bytes" => self.bytes.to_string(),
            "type" => self.kind.clone(),
            "mime" => self.mime.clone(),
            "ext" => self.ext.clone(),
            "files" => self.files.to_string(),
            "owner" => self.owner.clone(),
            "date" => format_date(self.created_at),
            "time" => format_time(self.created_at),
            "expires" => self.expires_at.map_or_else(|| "never".to_owned(), format_date),
            "sha256" => self.sha256.clone(),
            "site" => self.site.clone(),
            _ => return None,
        })
    }
}

/// Replaces known `{placeholder}`s literally; unknown ones stay as typed. Substituted values are
/// never scanned again (no nesting).
fn render_template(template: &str, ctx: &EmbedContext) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let replaced = after.find('}').and_then(|close| ctx.value(&after[..close]).map(|value| (close, value)));
        match replaced {
            Some((close, value)) => {
                out.push_str(&value);
                rest = &after[close + 1..];
            }
            None => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// Rendered text parts of an embed.
pub(super) struct RenderedText {
    pub site_name: String,
    pub author: String,
    pub title: String,
    pub description: String,
}

pub(super) fn render(settings: &EmbedSettings, ctx: &EmbedContext) -> RenderedText {
    let description = if ctx.is_folder && settings.description == DEFAULT_DESCRIPTION {
        if ctx.files == 1 { FOLDER_DESCRIPTION_ONE } else { FOLDER_DESCRIPTION }
    } else {
        settings.description.as_str()
    };
    RenderedText {
        site_name: render_template(&settings.site_name, ctx),
        author: render_template(&settings.author, ctx),
        title: render_template(&settings.title, ctx),
        description: render_template(description, ctx),
    }
}

/// `YYYY-MM-DD` (UTC).
fn format_date(unix: i64) -> String {
    let (year, month, day) = crate::zip::civil_from_days(unix.div_euclid(86_400));
    format!("{year:04}-{month:02}-{day:02}")
}

/// `HH:MM` (UTC).
fn format_time(unix: i64) -> String {
    let secs = unix.rem_euclid(86_400);
    format!("{:02}:{:02}", secs / 3600, secs % 3600 / 60)
}

// ---------------------------------------------------------------------------------------------
// Routes

#[derive(Serialize)]
pub(super) struct Placeholder {
    key: &'static str,
    description: &'static str,
}

#[derive(Serialize)]
pub(super) struct SettingsResponse {
    settings: EmbedSettings,
    #[serde(skip_serializing_if = "Option::is_none")]
    defaults: Option<EmbedSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    placeholders: Option<Vec<Placeholder>>,
}

/// `GET /api/embed-settings`
pub(super) async fn get_settings(State(state): State<AppState>, user: AuthUser) -> AppResult<Json<SettingsResponse>> {
    let settings = load_settings(&state, &user.id).await?;
    let placeholders = PLACEHOLDERS.iter().map(|&(key, description)| Placeholder { key, description }).collect();
    Ok(Json(SettingsResponse {
        settings,
        defaults: Some(EmbedSettings::defaults()),
        placeholders: Some(placeholders),
    }))
}

/// `PUT /api/embed-settings` (full object)
pub(super) async fn put_settings(
    State(state): State<AppState>,
    user: AuthUser,
    body: Result<Json<EmbedSettings>, JsonRejection>,
) -> AppResult<Json<SettingsResponse>> {
    let Json(mut settings) = body?;
    settings.validate()?;
    sqlx::query(
        "INSERT INTO embed_settings (user_id, site_name, author, title, description, color, media_only, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
         ON CONFLICT(user_id) DO UPDATE SET site_name = excluded.site_name, author = excluded.author, \
             title = excluded.title, description = excluded.description, color = excluded.color, \
             media_only = excluded.media_only, updated_at = excluded.updated_at",
    )
    .bind(&user.id)
    .bind(&settings.site_name)
    .bind(&settings.author)
    .bind(&settings.title)
    .bind(&settings.description)
    .bind(&settings.color)
    .bind(settings.media_only)
    .bind(util::now())
    .execute(&state.db)
    .await?;
    Ok(Json(SettingsResponse { settings, defaults: None, placeholders: None }))
}

/// `DELETE /api/embed-settings`: back to the defaults.
pub(super) async fn delete_settings(State(state): State<AppState>, user: AuthUser) -> AppResult<StatusCode> {
    sqlx::query("DELETE FROM embed_settings WHERE user_id = ?1").bind(&user.id).execute(&state.db).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub(super) struct RenderRequest {
    settings: Option<EmbedSettings>,
    share_id: Option<String>,
}

#[derive(Serialize)]
pub(super) struct RenderedEmbed {
    site_name: String,
    author: String,
    title: String,
    description: String,
    color: String,
    media_only: bool,
    media: &'static str,
}

impl From<LinkPreview> for RenderedEmbed {
    fn from(preview: LinkPreview) -> Self {
        Self {
            site_name: preview.site_name,
            author: preview.author,
            title: preview.title,
            description: preview.description,
            color: preview.color.unwrap_or_else(|| crate::web::ACCENT_COLOR.to_owned()),
            media_only: preview.media_only,
            media: match preview.media {
                PreviewMedia::None => "none",
                PreviewMedia::Image { .. } => "image",
                PreviewMedia::Video { .. } => "video",
            },
        }
    }
}

/// `POST /api/embed-settings/render`: renders the given (unsaved) or stored settings against one
/// of the caller's shares, or against a built-in sample image, for the live preview.
pub(super) async fn render_preview(
    State(state): State<AppState>,
    user: AuthUser,
    body: Result<Json<RenderRequest>, JsonRejection>,
) -> AppResult<Json<RenderedEmbed>> {
    let Json(request) = body?;
    let settings = match request.settings {
        Some(mut settings) => {
            settings.validate()?;
            settings
        }
        None => load_settings(&state, &user.id).await?,
    };

    if let Some(share_id) = request.share_id.filter(|id| !id.is_empty()) {
        let share = sqlx::query_as::<_, ShareRow>("SELECT * FROM shares WHERE id = ?1 AND owner_id = ?2")
            .bind(&share_id)
            .bind(&user.id)
            .fetch_optional(&state.db)
            .await?
            .ok_or_else(|| AppError::not_found("Share not found"))?;
        let preview = preview_for_share(&state, &share, Some(settings))
            .await?
            .ok_or_else(|| AppError::not_found("Share not found"))?;
        return Ok(Json(preview.into()));
    }

    let ctx = EmbedContext {
        name: SAMPLE_NAME.to_owned(),
        bytes: SAMPLE_BYTES,
        kind: super::unfurl::kind_label(SAMPLE_MIME),
        mime: SAMPLE_MIME.to_owned(),
        ext: "png".to_owned(),
        files: 1,
        owner: user.username.clone(),
        created_at: util::now(),
        expires_at: None,
        sha256: SAMPLE_SHA256.to_owned(),
        site: state.settings().site_name.clone(),
        is_folder: false,
    };
    let text = render(&settings, &ctx);
    Ok(Json(RenderedEmbed {
        site_name: text.site_name,
        author: text.author,
        title: text.title,
        description: text.description,
        color: settings.color,
        media_only: settings.media_only,
        media: "image",
    }))
}

#[derive(Deserialize)]
pub(super) struct OembedQuery {
    token: Option<String>,
}

#[derive(Serialize)]
pub(super) struct Oembed {
    version: &'static str,
    #[serde(rename = "type")]
    kind: &'static str,
    author_name: String,
    provider_name: String,
    provider_url: String,
}

/// `GET /api/oembed?token=`: oEmbed document carrying the author line (Discord shows authors only
/// through oEmbed). 404 unless the share is valid, has no password, and its author renders
/// non-empty.
pub(super) async fn oembed(
    State(state): State<AppState>,
    query: Result<Query<OembedQuery>, QueryRejection>,
    headers: HeaderMap,
) -> AppResult<Json<Oembed>> {
    let Query(query) = query?;
    let not_found = || AppError::not_found("No embed for this link");
    let token = query.token.filter(|t| !t.is_empty()).ok_or_else(not_found)?;
    let preview = super::link_preview(&state, &token).await.ok_or_else(not_found)?;
    if preview.author.is_empty() {
        return Err(not_found());
    }
    let provider_name =
        if preview.site_name.is_empty() { state.settings().site_name.clone() } else { preview.site_name };
    Ok(Json(Oembed {
        version: "1.0",
        kind: "link",
        author_name: preview.author,
        provider_name,
        provider_url: crate::auth::public_base_url(&state, &headers),
    }))
}
