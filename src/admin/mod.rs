mod settings;
mod stats;
mod users;

use axum::Router;
use axum::routing::{get, patch};

use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/admin/stats", get(stats::stats))
        .route("/api/admin/users", get(users::list))
        .route("/api/admin/users/{id}", patch(users::update).delete(users::delete))
        .route("/api/admin/settings", get(settings::get_settings).put(settings::put_settings))
}
