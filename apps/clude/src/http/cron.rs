//! Some hosts stop the program between requests. They call this address every few minutes instead.

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
};

use super::{Shared, guard};
use crate::{
    error::{ApiError, Result},
    secrets, upkeep,
};

pub async fn round(State(app): State<Shared>, headers: HeaderMap) -> Result<StatusCode> {
    let secret = app.config.cron_secret.as_deref();
    let known = secret.zip(guard::bearer(&headers)).is_some_and(|(secret, shown)| secrets::same(secret, shown));
    if !known {
        return Err(ApiError::not_found("There is nothing at this address"));
    }
    upkeep::round(&app).await?;
    Ok(StatusCode::NO_CONTENT)
}
