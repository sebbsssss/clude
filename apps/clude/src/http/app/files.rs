//! Attachments for the chat.

use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, RawQuery, Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};

use tracing::Instrument;

use super::{gone, id_in};
use crate::{
    accounts::Session,
    chat::{File, files::look},
    error::{ApiError, Result},
    http::{
        Shared,
        fields::{Fields, bytes_of},
        guard,
    },
    memory::text::one_line,
};

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/files", post(attach))
        .route("/files/{id}", delete(detach))
        .route("/files/{id}/preview", get(preview).put(set_preview))
}

async fn attach(State(app): State<Shared>, session: Session, RawQuery(query): RawQuery, request: Request) -> Result<Json<File>> {
    let mut fields = Fields::of_query(query.as_deref())?;
    let name = fields.text("name", 500)?.map(|name| one_line(&name, 120)).filter(|name| !name.is_empty());
    fields.done()?;
    if !app.limits.allow(&format!("f {}", session.account), 20) {
        return Err(guard::too_fast());
    }
    let largest = app.config.largest_file;
    if largest == 0 {
        return Err(ApiError::not_set_up("Attaching files is not set up on this server"));
    }
    let too_large = format!("This file is too large. {} MB are the most", largest / 1_000_000);
    let bytes = bytes_of(request, largest, too_large).await?;
    let (chat, name) = (super::chats::chat(&app)?, name.unwrap_or_else(|| "File".into()));
    // Goes on when the page is closed. Otherwise a file could be left at the provider, and nobody knows.
    let work = tokio::spawn(async move { chat.attach(session.account, &name, bytes).await }.in_current_span());
    Ok(Json(work.await.map_err(|_| ApiError::internal())??))
}

/// Taken off again before the message was sent.
async fn detach(State(app): State<Shared>, session: Session, Path(id): Path<String>) -> Result<StatusCode> {
    super::chats::chat(&app)?.store.drop_file(session.account, id_in(&id)?).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn set_preview(State(app): State<Shared>, session: Session, Path(id): Path<String>, picture: Bytes) -> Result<StatusCode> {
    let done = super::chats::chat(&app)?.set_preview(session.account, id_in(&id)?, picture).await?;
    done.then_some(StatusCode::NO_CONTENT).ok_or_else(gone)
}

async fn preview(State(app): State<Shared>, session: Session, Path(id): Path<String>) -> Result<Response> {
    let picture = super::chats::chat(&app)?.store.preview(session.account, id_in(&id)?).await?.ok_or_else(gone)?;
    let (_, media_type) = look(&picture).ok_or_else(ApiError::internal)?;
    // It never changes, and nobody but this browser may keep it.
    let headers = [(header::CONTENT_TYPE, media_type), (header::CACHE_CONTROL, "private, max-age=31536000, immutable")];
    Ok((headers, picture).into_response())
}
