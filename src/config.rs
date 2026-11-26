use std::net::SocketAddr;
use std::path::PathBuf;

use anyhow::{Context, bail};
use clap::{Parser, Subcommand};
use clap::builder::BoolishValueParser;

#[derive(Clone)]
pub struct Config {
    pub bind: SocketAddr,
    pub data_dir: PathBuf,
    pub secure_cookies: bool,
    /// Number of trusted reverse proxies in front of the app (0 = ignore forwarded headers).
    pub proxy_hops: u8,
    /// `proxy_hops > 0`: honor `X-Forwarded-For` / `X-Forwarded-Host`.
    pub trust_proxy: bool,
    pub admin_user: String,
    pub admin_password: Option<String>,
    /// `KIOKU_MASTER_KEY` (env only; never logged). Takes precedence over `master_key_file`.
    pub master_key: Option<String>,
    /// `--master-key-file` / `KIOKU_MASTER_KEY_FILE`, default `<data_dir>/master.key`.
    pub master_key_file: PathBuf,
}

impl std::fmt::Debug for Config {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let redacted = |set: bool| if set { "<redacted>" } else { "<unset>" };
        f.debug_struct("Config")
            .field("bind", &self.bind)
            .field("data_dir", &self.data_dir)
            .field("secure_cookies", &self.secure_cookies)
            .field("proxy_hops", &self.proxy_hops)
            .field("trust_proxy", &self.trust_proxy)
            .field("admin_user", &self.admin_user)
            .field("admin_password", &redacted(self.admin_password.is_some()))
            .field("master_key", &redacted(self.master_key.is_some()))
            .field("master_key_file", &self.master_key_file)
            .finish()
    }
}

impl Config {
    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join("kioku.db")
    }

    pub fn uploads_dir(&self) -> PathBuf {
        self.data_dir.join("uploads")
    }

    pub fn blobs_dir(&self) -> PathBuf {
        self.data_dir.join("blobs")
    }

    /// Parses CLI flags / environment variables (call after `dotenvy`) and validates them.
    /// Also returns the requested subcommand (`None` = serve).
    pub fn load() -> anyhow::Result<(Self, Option<Command>)> {
        let mut cli = Cli::parse();
        let command = cli.command.take();
        Ok((cli.into_config()?, command))
    }
}

#[derive(Subcommand, Debug, Clone, Copy, PartialEq, Eq)]
pub enum Command {
    /// Probe `GET /api/health` of the server on this host (exit 0 = healthy); for container HEALTHCHECKs.
    Healthcheck,
}

#[derive(Parser, Debug)]
#[command(name = "kioku", version, about = "Kioku: self-hosted file sharing server")]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,

    /// Listen address.
    #[arg(long, env = "KIOKU_BIND", default_value = "0.0.0.0:8080")]
    bind: SocketAddr,

    /// Directory holding the database and local blobs.
    #[arg(long, env = "KIOKU_DATA_DIR", default_value = "./data")]
    data_dir: PathBuf,

    /// Add the `Secure` attribute to cookies (enable behind HTTPS).
    #[arg(long, env = "KIOKU_SECURE_COOKIES", action = clap::ArgAction::SetTrue, value_parser = BoolishValueParser::new())]
    secure_cookies: bool,

    /// Number of trusted reverse proxies in front of the app; 0 ignores X-Forwarded-For / X-Forwarded-Host.
    /// The client IP is the X-Forwarded-For entry this many positions from the right.
    #[arg(long, env = "KIOKU_TRUSTED_PROXY_HOPS", default_value_t = 0)]
    trusted_proxy_hops: u8,

    /// Username of the bootstrap admin (created when no users exist).
    #[arg(long, env = "KIOKU_ADMIN_USER", default_value = "admin")]
    admin_user: String,

    /// Password of the bootstrap admin (random when unset).
    #[arg(long, env = "KIOKU_ADMIN_PASSWORD", hide_env_values = true)]
    admin_password: Option<String>,

    /// File holding the 64-hex master key (created with a random key when missing).
    /// Ignored when KIOKU_MASTER_KEY is set. Default: <data-dir>/master.key.
    #[arg(long, env = "KIOKU_MASTER_KEY_FILE")]
    master_key_file: Option<PathBuf>,
}

impl Cli {
    fn into_config(self) -> anyhow::Result<Config> {
        let admin_user = self.admin_user.trim().to_owned();
        if !crate::auth::valid_username(&admin_user) {
            bail!("KIOKU_ADMIN_USER must be 3-32 characters of [A-Za-z0-9_.-]");
        }
        let admin_password = self.admin_password.filter(|p| !p.is_empty());
        if let Some(password) = &admin_password {
            crate::auth::validate_password(password)
                .map_err(|e| anyhow::anyhow!(e.message))
                .context("invalid KIOKU_ADMIN_PASSWORD")?;
        }

        // Env only: a key on the command line would be visible in the process list.
        let master_key = match std::env::var("KIOKU_MASTER_KEY") {
            Ok(value) => Some(value.trim().to_owned()).filter(|v| !v.is_empty()),
            Err(std::env::VarError::NotPresent) => None,
            Err(std::env::VarError::NotUnicode(_)) => bail!("KIOKU_MASTER_KEY must be 64 hex characters"),
        };
        let master_key_file = self.master_key_file.unwrap_or_else(|| self.data_dir.join("master.key"));

        Ok(Config {
            bind: self.bind,
            data_dir: self.data_dir,
            secure_cookies: self.secure_cookies,
            proxy_hops: self.trusted_proxy_hops,
            trust_proxy: self.trusted_proxy_hops > 0,
            admin_user,
            admin_password,
            master_key,
            master_key_file,
        })
    }
}
