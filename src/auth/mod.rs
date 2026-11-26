mod api_tokens;
mod extract;
mod handlers;
mod limiter;
mod password;
mod session;

use axum::Router;
use axum::routing::{delete, get, post};

use crate::state::AppState;

pub use api_tokens::{TokenUser, public_base_url};
pub use extract::{AdminUser, AuthUser, ClientIp};
pub use limiter::RateLimiter;
pub use password::{hash_password, valid_username, validate_password, verify_password};
pub use session::{make_cookie, spawn_background};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/config", get(handlers::public_config))
        .route("/api/auth/register", post(handlers::register))
        .route("/api/auth/login", post(handlers::login))
        .route("/api/auth/logout", post(handlers::logout))
        .route("/api/auth/me", get(handlers::me))
        .route("/api/auth/password", post(handlers::change_password))
        .route("/api/auth/tokens", get(api_tokens::list).post(api_tokens::create))
        .route("/api/auth/tokens/{id}", delete(api_tokens::remove))
}
