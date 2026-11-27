use serde::Serialize;

#[derive(Clone, Debug, sqlx::FromRow, Serialize)]
pub struct UserRow {
    pub id: String,
    pub username: String,
    #[serde(skip)]
    pub password_hash: String,
    pub role: String,
    pub status: String,
    pub quota_bytes: Option<i64>,
    pub created_at: i64,
    pub last_login_at: Option<i64>,
}

#[derive(Clone, Debug, sqlx::FromRow, Serialize)]
pub struct FolderRow {
    pub id: String,
    pub owner_id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub created_at: i64,
}

#[derive(Clone, Debug, sqlx::FromRow, Serialize)]
pub struct FileRow {
    pub id: String,
    pub owner_id: String,
    pub folder_id: Option<String>,
    pub name: String,
    pub size: i64,
    pub mime: String,
    pub backend: String,
    pub chunk_size: i64,
    pub root_hash: String,
    pub sha256: Option<String>,
    pub status: String,
    pub created_at: i64,
    pub verified_at: Option<i64>,
    pub download_count: i64,
    pub verify_method: Option<String>,
}

#[derive(Clone, Debug, sqlx::FromRow, Serialize)]
pub struct ShareRow {
    pub id: String,
    pub token: String,
    pub owner_id: String,
    pub file_id: Option<String>,
    pub folder_id: Option<String>,
    #[serde(skip)]
    pub password_hash: Option<String>,
    pub expires_at: Option<i64>,
    pub max_downloads: Option<i64>,
    pub download_count: i64,
    pub created_at: i64,
}

#[derive(Clone, Debug, sqlx::FromRow, Serialize)]
pub struct ApiTokenRow {
    pub id: String,
    pub user_id: String,
    pub name: String,
    pub folder_id: Option<String>,
    pub link_kind: String,
    pub share_expiry_days: Option<i64>,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
}
