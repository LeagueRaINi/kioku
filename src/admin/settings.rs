use axum::Json;
use axum::extract::State;
use axum::extract::rejection::JsonRejection;
use serde_json::{Map, Value};

use crate::auth::AdminUser;
use crate::error::AppResult;
use crate::settings::Settings;
use crate::state::AppState;

pub async fn get_settings(State(state): State<AppState>, _admin: AdminUser) -> AppResult<Json<Settings>> {
    Ok(Json(Settings::clone(&state.settings())))
}

pub async fn put_settings(
    State(state): State<AppState>,
    AdminUser(admin): AdminUser,
    payload: Result<Json<Map<String, Value>>, JsonRejection>,
) -> AppResult<Json<Settings>> {
    let Json(patch) = payload?;
    let updated = state.settings().merged(patch)?;
    crate::settings::save(&state.db, &updated).await?;
    state.set_settings(updated.clone());
    tracing::info!(admin = %admin.username, "settings updated");
    Ok(Json(updated))
}
