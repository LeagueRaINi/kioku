//! Link-preview metadata for share pages (`/s/<token>`), consumed by the SPA document injector so
//! Discord and other unfurlers can render embeds without running scripts. Text parts come from the
//! share owner's embed templates (see `embed`).

use crate::error::AppResult;
use crate::models::{FileRow, FolderRow, ShareRow};
use crate::state::AppState;

use super::embed::{EmbedContext, EmbedSettings, load_settings, render};
use super::public::load_valid_share;
use super::raw_path;

/// Media a crawler may embed directly (through the share's raw link).
pub enum PreviewMedia {
    None,
    Image { raw_path: String, mime: String },
    Video { raw_path: String, mime: String },
}

pub struct LinkPreview {
    /// Rendered; may be empty → caller falls back to the site name setting.
    pub site_name: String,
    /// Rendered; empty = no author line.
    pub author: String,
    /// Rendered; may be empty.
    pub title: String,
    /// Rendered; may be empty.
    pub description: String,
    /// `#rrggbb`; None → default accent.
    pub color: Option<String>,
    /// Image and video shares: unfurl as the media alone, without the text card.
    pub media_only: bool,
    pub media: PreviewMedia,
}

/// Image types Discord renders in embeds.
const EMBED_IMAGE_MIMES: [&str; 5] = ["image/png", "image/gif", "image/jpeg", "image/webp", "image/avif"];
/// Video types Discord renders in embeds.
const EMBED_VIDEO_MIMES: [&str; 3] = ["video/mp4", "video/webm", "video/quicktime"];

/// Metadata for the share page `/s/<token>`; None when the share does not exist / is expired /
/// exhausted / disabled (same validity helper as the public endpoints). Never counts as a download.
pub async fn link_preview(state: &AppState, token: &str) -> Option<LinkPreview> {
    let result = match load_valid_share(state, token).await {
        Ok(share) => preview_for_share(state, &share, None).await,
        Err(err) => Err(err),
    };
    match result {
        Ok(preview) => preview,
        Err(err) => {
            if err.status != axum::http::StatusCode::NOT_FOUND {
                tracing::warn!("building link preview failed: {} ({})", err.message, err.code);
            }
            None
        }
    }
}

/// Preview of `share` (validity not checked) rendered with `settings`, or the owner's stored
/// settings when None. Password-protected shares get fixed neutral text and are never templated.
/// None when the shared target or its owner no longer exists.
pub(super) async fn preview_for_share(
    state: &AppState,
    share: &ShareRow,
    settings: Option<EmbedSettings>,
) -> AppResult<Option<LinkPreview>> {
    if share.password_hash.is_some() {
        return Ok(Some(LinkPreview {
            site_name: String::new(),
            author: String::new(),
            title: "Protected share".to_owned(),
            description: "Enter the password to open this share.".to_owned(),
            color: None,
            media_only: false,
            media: PreviewMedia::None,
        }));
    }

    let Some(owner) = sqlx::query_scalar::<_, String>("SELECT username FROM users WHERE id = ?1")
        .bind(&share.owner_id)
        .fetch_optional(&state.db)
        .await?
    else {
        return Ok(None);
    };
    let settings = match settings {
        Some(settings) => settings,
        None => load_settings(state, &share.owner_id).await?,
    };
    let site = state.settings().site_name.clone();

    let (ctx, media) = if let Some(file_id) = share.file_id.as_deref() {
        let Some(file) = sqlx::query_as::<_, FileRow>("SELECT * FROM files WHERE id = ?1")
            .bind(file_id)
            .fetch_optional(&state.db)
            .await?
        else {
            return Ok(None);
        };
        // Download-limited shares never expose media: every crawler fetch would count.
        let embeddable = file.status == "verified" && share.max_downloads.is_none();
        let media = if embeddable && EMBED_IMAGE_MIMES.contains(&file.mime.as_str()) {
            PreviewMedia::Image { raw_path: raw_path(&share.token, &file.name), mime: file.mime.clone() }
        } else if embeddable && EMBED_VIDEO_MIMES.contains(&file.mime.as_str()) {
            PreviewMedia::Video { raw_path: raw_path(&share.token, &file.name), mime: file.mime.clone() }
        } else {
            PreviewMedia::None
        };
        let ext = match file.name.rsplit_once('.') {
            Some((stem, ext)) if !stem.is_empty() => ext.to_lowercase(),
            _ => String::new(),
        };
        let ctx = EmbedContext {
            kind: kind_label(&file.mime),
            ext,
            bytes: file.size,
            files: 1,
            owner,
            created_at: file.created_at,
            expires_at: share.expires_at,
            sha256: if file.status == "verified" { file.sha256.unwrap_or_default() } else { String::new() },
            site,
            is_folder: false,
            mime: file.mime,
            name: file.name,
        };
        (ctx, media)
    } else if let Some(folder_id) = share.folder_id.as_deref() {
        let Some(folder) = sqlx::query_as::<_, FolderRow>("SELECT * FROM folders WHERE id = ?1")
            .bind(folder_id)
            .fetch_optional(&state.db)
            .await?
        else {
            return Ok(None);
        };
        let (count, total) = sqlx::query_as::<_, (i64, i64)>(
            "WITH RECURSIVE tree(id) AS ( \
                 SELECT ?1 \
                 UNION SELECT f.id FROM folders f JOIN tree ON f.parent_id = tree.id \
             ) \
             SELECT COUNT(*), COALESCE(SUM(size), 0) FROM files \
             WHERE folder_id IN (SELECT id FROM tree) AND status = 'verified'",
        )
        .bind(folder_id)
        .fetch_one(&state.db)
        .await?;
        let ctx = EmbedContext {
            name: folder.name,
            bytes: total,
            kind: "Folder".to_owned(),
            mime: "inode/directory".to_owned(),
            ext: String::new(),
            files: count,
            owner,
            created_at: folder.created_at,
            expires_at: share.expires_at,
            sha256: String::new(),
            site,
            is_folder: true,
        };
        (ctx, PreviewMedia::None)
    } else {
        return Ok(None);
    };

    let text = render(&settings, &ctx);
    let media_only = settings.media_only && matches!(media, PreviewMedia::Image { .. } | PreviewMedia::Video { .. });
    Ok(Some(LinkPreview {
        site_name: text.site_name,
        author: text.author,
        title: text.title,
        description: text.description,
        color: Some(settings.color),
        media_only,
        media,
    }))
}

/// "PNG image", "MP4 video", "MPEG audio", "Text file", else "File".
pub(super) fn kind_label(mime: &str) -> String {
    let (kind, subtype) = mime.split_once('/').unwrap_or((mime, ""));
    let subtype = subtype.split([';', '+']).next().unwrap_or("").trim();
    let subtype = subtype.strip_prefix("x-").unwrap_or(subtype);
    match kind {
        "image" | "video" | "audio" if !subtype.is_empty() => format!("{} {kind}", subtype.to_ascii_uppercase()),
        "text" => "Text file".to_owned(),
        _ => "File".to_owned(),
    }
}

/// Binary units like the UI: `512 B`, `3.4 MiB`, `120 GiB` (one decimal below 10).
pub(super) fn human_size(bytes: i64) -> String {
    const UNITS: [&str; 6] = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
    let mut value = bytes.max(0) as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else if value < 10.0 {
        format!("{value:.1} {}", UNITS[unit])
    } else {
        format!("{value:.0} {}", UNITS[unit])
    }
}
