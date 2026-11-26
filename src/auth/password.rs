use std::sync::LazyLock;

use argon2::{Argon2, PasswordHasher, PasswordVerifier};
use tokio::sync::{Semaphore, SemaphorePermit};

use crate::error::{AppError, AppResult};

/// Hash verified when a login names an unknown user, so response timing does not reveal
/// whether the account exists.
static DUMMY_HASH: LazyLock<String> = LazyLock::new(|| {
    let password = crate::util::new_token(16);
    match Argon2::default().hash_password(password.as_bytes()) {
        Ok(hash) => hash.to_string(),
        Err(e) => {
            tracing::error!("could not build the dummy password hash: {e}");
            String::new()
        }
    }
});

/// Bounds concurrent Argon2 computations (CPU + ~19 MiB each) so a login flood queues here
/// instead of occupying the blocking pool and memory.
static ARGON2_SLOTS: LazyLock<Semaphore> = LazyLock::new(|| {
    let permits = std::thread::available_parallelism().map(usize::from).unwrap_or(2).max(2);
    Semaphore::new(permits)
});

async fn argon2_slot() -> AppResult<SemaphorePermit<'static>> {
    ARGON2_SLOTS.acquire().await.map_err(AppError::internal)
}

/// argon2id, on spawn_blocking. The permit moves into the blocking task so it stays held even
/// if the request future is dropped mid-computation.
pub async fn hash_password(password: String) -> AppResult<String> {
    let slot = argon2_slot().await?;
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        Argon2::default()
            .hash_password(password.as_bytes())
            .map(|hash| hash.to_string())
            .map_err(AppError::internal)
    })
    .await?
}

/// On spawn_blocking.
pub async fn verify_password(password: String, hash: String) -> bool {
    let Ok(slot) = argon2_slot().await else {
        return false;
    };
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        Argon2::default().verify_password(password.as_bytes(), hash.as_str()).is_ok()
    })
    .await
    .unwrap_or(false)
}

/// Performs the same work as a real verification against a throwaway hash.
pub(crate) async fn verify_dummy(password: String) {
    let Ok(slot) = argon2_slot().await else {
        return;
    };
    let _ = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let _ = Argon2::default().verify_password(password.as_bytes(), DUMMY_HASH.as_str());
    })
    .await;
}

/// Computes the dummy hash ahead of the first failed login.
pub(crate) async fn warm_up() {
    let Ok(_slot) = argon2_slot().await else {
        return;
    };
    let _ = tokio::task::spawn_blocking(|| LazyLock::force(&DUMMY_HASH).len()).await;
}

/// 3–32 characters of `[A-Za-z0-9_.-]`.
pub fn valid_username(username: &str) -> bool {
    (3..=32).contains(&username.len())
        && username.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// 8–256 characters; 400 `weak_password` otherwise.
pub fn validate_password(password: &str) -> AppResult<()> {
    let len = password.chars().count();
    if !(8..=256).contains(&len) {
        return Err(AppError::bad_request("weak_password", "Password must be 8 to 256 characters long"));
    }
    Ok(())
}
