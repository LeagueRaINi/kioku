use std::num::NonZeroU32;

use axum::http::StatusCode;
use governor::{DefaultKeyedRateLimiter, Quota};

use crate::error::{AppError, AppResult};

/// Strict bucket: burst of 10 attempts per key.
const BURST: NonZeroU32 = NonZeroU32::MIN.saturating_add(9);
/// `per_minute(2)` replenishes one cell every 30 s.
const REPLENISH_PER_MINUTE: NonZeroU32 = NonZeroU32::MIN.saturating_add(1);
/// Wide bucket: burst of 30 attempts per key.
const WIDE_BURST: NonZeroU32 = NonZeroU32::MIN.saturating_add(29);
/// `per_minute(6)` replenishes one cell every 10 s.
const WIDE_REPLENISH_PER_MINUTE: NonZeroU32 = NonZeroU32::MIN.saturating_add(5);

/// `governor` keyed limiters: `hit` = burst 10, replenish 1 per 30 s; `hit_wide` = burst 30,
/// replenish 1 per 10 s (coarse keys such as a whole client IP).
pub struct RateLimiter {
    inner: DefaultKeyedRateLimiter<String>,
    wide: DefaultKeyedRateLimiter<String>,
}

fn rate_limited() -> AppError {
    AppError::new(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "Too many attempts, try again later")
}

impl RateLimiter {
    pub fn new() -> Self {
        let quota = Quota::per_minute(REPLENISH_PER_MINUTE).allow_burst(BURST);
        let wide_quota = Quota::per_minute(WIDE_REPLENISH_PER_MINUTE).allow_burst(WIDE_BURST);
        Self { inner: DefaultKeyedRateLimiter::keyed(quota), wide: DefaultKeyedRateLimiter::keyed(wide_quota) }
    }

    /// Consumes one cell for `key`; 429 "rate_limited" when exhausted.
    pub fn hit(&self, key: &str) -> AppResult<()> {
        self.inner.check_key(&key.to_owned()).map_err(|_| rate_limited())
    }

    /// Consumes one cell for `key` in the generous bucket; 429 "rate_limited" when exhausted.
    pub fn hit_wide(&self, key: &str) -> AppResult<()> {
        self.wide.check_key(&key.to_owned()).map_err(|_| rate_limited())
    }

    /// Drops keys whose state is indistinguishable from a fresh key, then releases memory.
    pub fn retain_recent(&self) {
        self.inner.retain_recent();
        self.inner.shrink_to_fit();
        self.wide.retain_recent();
        self.wide.shrink_to_fit();
    }
}

impl Default for RateLimiter {
    fn default() -> Self {
        Self::new()
    }
}
