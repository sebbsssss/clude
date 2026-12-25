//! What a caller is told when something goes wrong. They see a short text, the log sees the reason.

use std::borrow::Cow;

use axum::{
    Json,
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

use crate::{
    db::DbError,
    memory::{Applied, MemoryError},
};

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    /// Never changes. The message may.
    pub code: &'static str,
    pub message: Cow<'static, str>,
    /// Seconds after which trying again makes sense.
    pub retry_after: Option<u32>,
    /// The model has done its work and we have paid for it, so the call counts although it failed.
    pub counts: bool,
    /// What was done before it failed, so that nobody is left guessing.
    pub results: Option<Box<Value>>,
}

pub type Result<T, E = ApiError> = std::result::Result<T, E>;

impl ApiError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<Cow<'static, str>>) -> Self {
        Self { status, code, message: message.into(), retry_after: None, counts: false, results: None }
    }

    /// The caller sent something we cannot use.
    pub fn refused(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "invalid_request", message)
    }

    pub fn not_found(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", message)
    }

    /// Something of ours or of a service we use does not answer.
    pub fn unavailable(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(StatusCode::SERVICE_UNAVAILABLE, "unavailable", message).retry_after(5)
    }

    /// This server was started without a setting it would need.
    pub fn not_set_up(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(StatusCode::SERVICE_UNAVAILABLE, "unavailable", message)
    }

    pub fn internal() -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Something went wrong on our side. Try again, and tell us if it stays")
    }

    pub fn too_many(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(StatusCode::TOO_MANY_REQUESTS, "too_many_requests", message)
    }

    pub fn retry_after(mut self, seconds: u32) -> Self {
        self.retry_after = Some(seconds);
        self
    }

    pub fn counted(mut self) -> Self {
        self.counts = true;
        self
    }

    /// Part of it is done and stays done.
    pub fn after(mut self, applied: &[Applied]) -> Self {
        self.results = Some(Box::new(json!(applied)));
        self.counted()
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut body = json!({ "error": self.message, "code": self.code });
        if let Some(results) = self.results {
            body["results"] = *results;
        }
        let mut response = (self.status, Json(body)).into_response();
        if let Some(seconds) = self.retry_after {
            response.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from(seconds));
        }
        response
    }
}

impl From<DbError> for ApiError {
    fn from(error: DbError) -> Self {
        if matches!(error, DbError::Unstorable) {
            return MemoryError::Unstorable.into();
        }
        tracing::error!(%error, "the database refused");
        Self::unavailable("Clude cannot answer right now. Try again in a moment")
    }
}

impl From<MemoryError> for ApiError {
    fn from(error: MemoryError) -> Self {
        match error {
            // The reason is in the log already.
            MemoryError::Unavailable(_) => Self::unavailable("Clude cannot answer right now. Try again in a moment"),
            MemoryError::Busy(text) => Self::new(StatusCode::TOO_MANY_REQUESTS, "busy", text).retry_after(5),
            MemoryError::Declined => Self::new(StatusCode::UNPROCESSABLE_ENTITY, "declined", error.to_string()).counted(),
            MemoryError::Unreadable => Self::new(StatusCode::UNPROCESSABLE_ENTITY, "unreadable", error.to_string()),
            MemoryError::TooLong(text) => Self::new(StatusCode::UNPROCESSABLE_ENTITY, "too_long", text).counted(),
            MemoryError::StorageFull => storage_full().counted(),
            MemoryError::Duplicate => Self::new(StatusCode::CONFLICT, "duplicate", error.to_string()).counted(),
            MemoryError::Unstorable => Self::refused(error.to_string()),
            MemoryError::NotSetUp => Self::not_set_up(error.to_string()),
        }
    }
}

pub fn storage_full() -> ApiError {
    ApiError::new(
        StatusCode::PAYMENT_REQUIRED,
        "storage_full",
        "The storage of your plan is full. Delete memories you no longer need or choose a bigger plan",
    )
}
