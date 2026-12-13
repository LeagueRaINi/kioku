use std::sync::{Arc, RwLock};

use crate::config::Config;
use crate::settings::Settings;

#[derive(Clone)]
pub struct AppState(Arc<Inner>);

pub struct Inner {
    pub db: sqlx::SqlitePool,
    pub config: Config,
    pub secret: [u8; 32],
    pub limiter: crate::auth::RateLimiter,
    pub storage: crate::storage::Storage,
    pub transfer: crate::upload::TransferState,
    pub reaper: crate::cleanup::Reaper,
    settings: RwLock<Arc<Settings>>,
}

impl std::ops::Deref for AppState {
    type Target = Inner;

    fn deref(&self) -> &Inner {
        &self.0
    }
}

impl AppState {
    pub fn new(
        db: sqlx::SqlitePool,
        config: Config,
        secret: [u8; 32],
        storage: crate::storage::Storage,
        transfer: crate::upload::TransferState,
        settings: Settings,
    ) -> Self {
        Self(Arc::new(Inner {
            db,
            config,
            secret,
            limiter: crate::auth::RateLimiter::new(),
            storage,
            transfer,
            reaper: crate::cleanup::Reaper::default(),
            settings: RwLock::new(Arc::new(settings)),
        }))
    }

    pub fn settings(&self) -> Arc<Settings> {
        match self.0.settings.read() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    pub fn set_settings(&self, s: Settings) {
        let value = Arc::new(s);
        match self.0.settings.write() {
            Ok(mut guard) => *guard = value,
            Err(poisoned) => *poisoned.into_inner() = value,
        }
    }
}
