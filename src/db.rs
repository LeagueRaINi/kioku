use std::time::Duration;

use anyhow::Context;
use rand::RngExt;
use sqlx::SqlitePool;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};

use crate::config::Config;

/// Opens (creating if missing) the SQLite database and applies migrations.
pub async fn connect(config: &Config) -> anyhow::Result<SqlitePool> {
    let options = SqliteConnectOptions::new()
        .filename(config.db_path())
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .busy_timeout(Duration::from_secs(5))
        .foreign_keys(true);
    let pool = SqlitePoolOptions::new()
        .max_connections(8)
        .connect_with(options)
        .await
        .with_context(|| format!("opening database {}", config.db_path().display()))?;
    sqlx::migrate!("./migrations").run(&pool).await.context("running database migrations")?;
    Ok(pool)
}

/// Creates an active admin when the database has no users at all.
pub async fn bootstrap_admin(pool: &SqlitePool, config: &Config) -> anyhow::Result<()> {
    let users: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users").fetch_one(pool).await?;
    if users > 0 {
        return Ok(());
    }
    let (password, generated) = match &config.admin_password {
        Some(password) => (password.clone(), false),
        None => {
            let password: String = rand::rng()
                .sample_iter(rand::distr::Alphanumeric)
                .take(20)
                .map(char::from)
                .collect();
            (password, true)
        }
    };
    let hash = crate::auth::hash_password(password.clone()).await?;
    sqlx::query(
        "INSERT INTO users (id, username, password_hash, role, status, quota_bytes, created_at) \
         VALUES (?, ?, ?, 'admin', 'active', NULL, ?)",
    )
    .bind(crate::util::new_id())
    .bind(&config.admin_user)
    .bind(hash)
    .bind(crate::util::now())
    .execute(pool)
    .await
    .context("creating bootstrap admin")?;
    if generated {
        tracing::warn!(
            "created admin account `{}` with generated password: {password}  (change it after logging in)",
            config.admin_user
        );
    } else {
        tracing::info!("created admin account `{}` from KIOKU_ADMIN_PASSWORD", config.admin_user);
    }
    Ok(())
}
