mod admin;
mod auth;
mod cleanup;
mod config;
mod crypto;
mod db;
mod error;
mod files;
mod models;
mod settings;
mod shares;
mod state;
mod storage;
mod upload;
mod util;
mod web;
mod zip;

use std::io::IsTerminal;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use axum::Router;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tower_http::trace::TraceLayer;
use tracing_subscriber::EnvFilter;

use crate::config::{Command, Config};
use crate::crypto::MasterKey;
use crate::state::AppState;

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

/// Longest wait for open connections after a shutdown signal; kept below the 30 s stop grace
/// period of `compose.yaml` so the database is still closed cleanly.
const DRAIN_LIMIT: Duration = Duration::from_secs(25);

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let dotenv = dotenvy::dotenv();

    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .with_ansi(std::io::stdout().is_terminal())
        .init();

    if let Err(e) = &dotenv {
        if !e.not_found() {
            tracing::warn!("could not load .env: {e}");
        }
    }

    let (config, command) = Config::load()?;

    if command == Some(Command::Healthcheck) {
        match healthcheck(&config).await {
            Ok(()) => return Ok(()),
            Err(reason) => {
                eprintln!("unhealthy: {reason}");
                std::process::exit(1);
            }
        }
    }

    for dir in [config.data_dir.clone(), config.uploads_dir(), config.blobs_dir()] {
        tokio::fs::create_dir_all(&dir)
            .await
            .with_context(|| format!("creating directory {}", dir.display()))?;
    }

    let key = {
        let config = config.clone();
        tokio::task::spawn_blocking(move || MasterKey::load(&config))
            .await
            .context("loading master key")??
    };
    let secret = key.derive("kioku share-unlock v1");

    let pool = db::connect(&config).await?;
    let app_settings = settings::load(&pool).await?;
    db::bootstrap_admin(&pool, &config).await?;

    let storage = storage::Storage::load(&pool, &config, key.clone()).await.context("initializing storage")?;
    let transfer = upload::TransferState::new();
    let state = AppState::new(pool.clone(), config.clone(), secret, storage, transfer, app_settings);

    let app = Router::new()
        .merge(auth::router())
        .merge(admin::router())
        .merge(files::router())
        .merge(upload::router())
        .merge(shares::router())
        .merge(storage::router())
        .merge(web::router())
        .layer(axum::middleware::from_fn_with_state(state.clone(), web::guard))
        .layer(TraceLayer::new_for_http())
        .with_state(state.clone());

    auth::spawn_background(state.clone());
    upload::spawn_background(state.clone());
    cleanup::spawn_background(state.clone());

    let listener = tokio::net::TcpListener::bind(config.bind)
        .await
        .with_context(|| format!("binding {}", config.bind))?;
    let local_addr = listener.local_addr()?;
    tracing::info!(
        default_storage = %state.storage.default_backend(),
        data_dir = %config.data_dir.display(),
        "Kioku listening on http://{local_addr}"
    );

    let signalled = Arc::new(tokio::sync::Notify::new());
    let server = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown({
            let signalled = signalled.clone();
            async move {
                shutdown_signal().await;
                signalled.notify_one();
            }
        });
    tokio::select! {
        served = server.into_future() => served.context("serving HTTP")?,
        () = async {
            signalled.notified().await;
            tokio::time::sleep(DRAIN_LIMIT).await;
        } => tracing::warn!("connections still open after {} s, cutting them off", DRAIN_LIMIT.as_secs()),
    }

    tracing::info!("shutting down");
    pool.close().await;
    Ok(())
}

/// `kioku healthcheck`: `GET /api/health` on the local listener, 3 s overall budget.
/// Touches neither the database nor the data directory.
async fn healthcheck(config: &Config) -> Result<(), String> {
    let ip = if config.bind.ip().is_unspecified() { IpAddr::V4(Ipv4Addr::LOCALHOST) } else { config.bind.ip() };
    let addr = SocketAddr::new(ip, config.bind.port());
    tokio::time::timeout(Duration::from_secs(3), probe_health(addr))
        .await
        .unwrap_or_else(|_| Err(format!("no answer from {addr} within 3 s")))
}

async fn probe_health(addr: SocketAddr) -> Result<(), String> {
    let mut stream = tokio::net::TcpStream::connect(addr)
        .await
        .map_err(|e| format!("connecting to {addr}: {e}"))?;
    let request = format!(
        "GET /api/health HTTP/1.1\r\nHost: {addr}\r\nUser-Agent: kioku-healthcheck\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|e| format!("sending request to {addr}: {e}"))?;
    let mut response = Vec::with_capacity(512);
    (&mut stream)
        .take(16 * 1024)
        .read_to_end(&mut response)
        .await
        .map_err(|e| format!("reading response from {addr}: {e}"))?;
    let status_line = response
        .split(|&b| b == b'\n')
        .next()
        .map(|line| String::from_utf8_lossy(line).trim().to_owned())
        .unwrap_or_default();
    let status = status_line.split_whitespace().nth(1).unwrap_or_default();
    if status_line.starts_with("HTTP/") && status == "200" {
        Ok(())
    } else if status_line.is_empty() {
        Err(format!("empty response from {addr}"))
    } else {
        Err(format!("{addr} answered `{status_line}`"))
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        if let Err(e) = tokio::signal::ctrl_c().await {
            tracing::error!("listening for Ctrl-C failed: {e}");
            std::future::pending::<()>().await;
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(e) => {
                tracing::error!("listening for SIGTERM failed: {e}");
                std::future::pending::<()>().await;
            }
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {}
        () = terminate => {}
    }
    tracing::info!("shutdown signal received, draining connections");
}
