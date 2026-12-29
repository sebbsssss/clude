//! The chats of the person in front of the screen.

use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{Path, RawQuery, State},
    http::StatusCode,
    response::{
        IntoResponse, Response,
        sse::{Event as Line, KeepAlive, Sse},
    },
    routing::{get, post},
};
use jiff::{Timestamp, ZonedDateTime, tz::TimeZone};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_stream::{StreamExt, wrappers::UnboundedReceiverStream};
use tracing::Instrument;
use uuid::Uuid;

use super::{gone, id_in, shown};
use crate::{
    accounts::Session,
    chat::{
        Chat, Event, Turn, first_title,
        store::{Ask, Begun, Problem},
    },
    error::{ApiError, Result},
    free,
    http::{
        Shared, calls,
        fields::{Body, Fields, cursor},
    },
    memory::text::one_line,
    models::{self, Model},
};

/// As many messages are shown at once. Older ones follow when somebody scrolls up.
const PAGE: i32 = 100;
const MAX_FILES: usize = 5;

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/chats", get(list).post(open).delete(delete_all))
        .route("/chats/{id}", get(read).post(go_on).patch(rename).delete(delete_one))
        .route("/chats/{id}/retry", post(retry))
        .route("/chats/{id}/stop", post(stop))
        .route("/chats/{id}/undo", post(undo))
}

pub fn chat(app: &Shared) -> Result<Arc<Chat>> {
    app.chat.clone().ok_or_else(|| ApiError::not_set_up("The chat is not set up on this server"))
}

// ── Asking ───────────────────────────────────────────────────────────────────────────────────────

/// What every way of asking has in common.
struct Asked {
    text: Option<String>,
    model: &'static Model,
    /// The time where the person is.
    now: ZonedDateTime,
}

fn asked(fields: &mut Fields) -> Result<Asked> {
    let text = fields.text("text", 32_000)?;
    let model = fields.take("model", "is not one of the models on offer", |v| models::chat(v.as_str()?))?;
    let model = Fields::needed("model", model, "is missing")?;
    let zone = fields.text("time_zone", 100)?.unwrap_or_default();
    let now = Timestamp::now();
    // Some browsers do not know where they are.
    let now = now.in_tz(&zone).unwrap_or_else(|_| now.to_zoned_datetime(TimeZone::UTC));
    Ok(Asked { text, model, now })
}

/// A new message: words, files or both.
fn message(fields: &mut Fields) -> Result<(Asked, Vec<Uuid>)> {
    let rule = format!("must be a list of at most {MAX_FILES} attached files");
    let files = fields.take("files", &rule, |list| {
        let ids: Vec<Uuid> = list.as_array()?.iter().map(|id| id.as_str()?.parse().ok()).collect::<Option<_>>()?;
        (ids.len() <= MAX_FILES).then_some(ids)
    })?;
    let (asked, files) = (asked(fields)?, files.unwrap_or_default());
    if asked.text.is_none() && files.is_empty() {
        return Err(ApiError::refused("Send a text or a file"));
    }
    Ok((asked, files))
}

/// The first message of a new chat.
async fn open(State(app): State<Shared>, session: Session, Body(body): Body) -> Result<Response> {
    let mut fields = Fields::of(body)?;
    let uses_memory = fields.flag("memory")?.unwrap_or(true);
    let (asked, files) = message(&mut fields)?;
    fields.done()?;
    let text = asked.text.unwrap_or_default();
    let ask = Ask {
        account: session.account,
        chat: None,
        uses_memory,
        title: first_title(&text),
        model: asked.model,
        question: Some(text),
        files,
        again: None,
        day: asked.now.date(),
    };
    answer(app, ask, asked.now).await
}

async fn go_on(State(app): State<Shared>, session: Session, Path(id): Path<String>, Body(body): Body) -> Result<Response> {
    let mut fields = Fields::of(body)?;
    let (asked, files) = message(&mut fields)?;
    fields.done()?;
    let ask = Ask {
        account: session.account,
        chat: Some(id_in(&id)?),
        uses_memory: true,
        title: String::new(),
        model: asked.model,
        question: Some(asked.text.unwrap_or_default()),
        files,
        again: None,
        day: asked.now.date(),
    };
    answer(app, ask, asked.now).await
}

/// Another answer to a question, or the question put differently.
async fn retry(State(app): State<Shared>, session: Session, Path(id): Path<String>, Body(body): Body) -> Result<Response> {
    let mut fields = Fields::of(body)?;
    let question = message_id(&mut fields, "question")?;
    let asked = asked(&mut fields)?;
    fields.done()?;
    let ask = Ask {
        account: session.account,
        chat: Some(id_in(&id)?),
        uses_memory: true,
        title: String::new(),
        model: asked.model,
        question: asked.text,
        files: Vec::new(),
        again: Some(question),
        day: asked.now.date(),
    };
    answer(app, ask, asked.now).await
}

/// Answers as a stream of events, see `chat::Event`. The work goes on when the browser is gone.
async fn answer(app: Shared, ask: Ask, now: ZonedDateTime) -> Result<Response> {
    let chat = chat(&app)?;
    let turn: Box<Turn> = match chat.store.begin(&ask, app.free.is_open().await).await? {
        Begun::Open(turn) => turn,
        Begun::Refused(problem) => return Err(explained(problem, ask.model)),
    };
    let (listener, events) = mpsc::unbounded_channel();
    let work = async move {
        chat.answer(&turn, ask.model, &now, &listener).await;
        if let Ok(standing) = app.accounts.standing(turn.account).await {
            let _ = listener.send(Event::Usage { usage: shown(&standing) });
        }
        let _ = listener.send(Event::End);
        // The browser does not wait for this. But the line stays open for as long as it takes: some hosts stop
        // the program between two requests.
        chat.keep_now(&turn).await;
        drop(listener);
    };
    tokio::spawn(work.in_current_span());
    let lines = UnboundedReceiverStream::new(events).map(|event| Line::default().json_data(event));
    Ok(Sse::new(lines).keep_alive(KeepAlive::default()).into_response())
}

fn explained(problem: Problem, model: &Model) -> ApiError {
    let conflict = |code, text| ApiError::new(StatusCode::CONFLICT, code, text);
    match problem {
        Problem::Gone => gone(),
        Problem::Writing => conflict("writing", "Clude is still busy with your last message. Try again in a moment"),
        Problem::Files => conflict("files_gone", "An attachment is no longer there. Attach it again"),
        Problem::Free => free::used_up(),
        Problem::Busy => {
            ApiError::new(StatusCode::TOO_MANY_REQUESTS, "busy", "Three answers are being written already. Wait for one of them")
        }
        Problem::Budget { used, budget, resets_at } => {
            let day = calls::day_of(resets_at);
            // The fast model may go on where the others have to stop.
            if model.share < 1.0 && (used as f64) < budget as f64 * 0.99 {
                let fast = models::CHAT.iter().rev().find(|m| m.share == 1.0).map_or("another model", |m| m.name);
                let text = format!("What your plan includes for {} is used up until {day}. You can go on with {fast}", model.name);
                ApiError::new(StatusCode::PAYMENT_REQUIRED, "model_used_up", text)
            } else {
                let text = format!("The chat of this month is used up. It starts again on {day}, or choose a bigger plan");
                ApiError::new(StatusCode::PAYMENT_REQUIRED, "chat_used_up", text)
            }
        }
    }
}

fn message_id(fields: &mut Fields, name: &str) -> Result<Uuid> {
    let rule = "must be the id of a message";
    let id = fields.take(name, rule, |v| v.as_str()?.parse().ok())?;
    Fields::needed(name, id, rule)
}

/// The person does not want to read on. What they have not seen yet is dropped.
async fn stop(State(app): State<Shared>, session: Session, Path(id): Path<String>, Body(body): Body) -> Result<StatusCode> {
    let mut fields = Fields::of(body)?;
    let answer = message_id(&mut fields, "answer")?;
    let rule = "must be the number of characters that were seen";
    let seen = fields.take("seen", rule, |v| v.as_i64().and_then(|n| i32::try_from(n).ok()).filter(|n| *n >= 0))?;
    let seen = Fields::needed("seen", seen, rule)?;
    fields.done()?;
    chat(&app)?.store.stop(session.account, id_in(&id)?, answer, seen).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Clude should not have learned this.
async fn undo(State(app): State<Shared>, session: Session, Path(id): Path<String>, Body(body): Body) -> Result<Json<Value>> {
    let mut fields = Fields::of(body)?;
    let answer = message_id(&mut fields, "answer")?;
    let rule = "must be the id of a memory";
    let memory = fields.take("memory", rule, |v| v.as_str()?.parse().ok())?;
    let memory = Fields::needed("memory", memory, rule)?;
    fields.done()?;
    let learned = chat(&app)?.undo(session.account, id_in(&id)?, answer, memory).await?;
    Ok(Json(json!({ "learned": learned })))
}

// ── Looking ──────────────────────────────────────────────────────────────────────────────────────

async fn list(State(app): State<Shared>, session: Session, RawQuery(query): RawQuery) -> Result<Json<Value>> {
    let mut fields = Fields::of_query(query.as_deref())?;
    let looked_for = fields.text("q", 200)?;
    let limit = fields.limit(50)?;
    let before = fields.cursor::<(Timestamp, Uuid)>()?;
    fields.done()?;
    let chats = chat(&app)?.store.chats(session.account, looked_for, before, limit).await?;
    let next = chats.last().filter(|_| chats.len() == limit as usize).map(|c| cursor((c.updated_at, c.id)));
    Ok(Json(json!({ "results": chats, "next_cursor": next })))
}

async fn read(State(app): State<Shared>, session: Session, Path(id): Path<String>, RawQuery(query): RawQuery) -> Result<Json<Value>> {
    let mut fields = Fields::of_query(query.as_deref())?;
    let before = fields.cursor::<i32>()?;
    fields.done()?;
    let (chat, id) = (chat(&app)?, id_in(&id)?);
    let (head, messages) = tokio::try_join!(chat.store.chat(session.account, id), chat.store.messages(session.account, id, before, PAGE))?;
    let next = messages.first().filter(|first| first.position > 1).map(|first| cursor(first.position));
    Ok(Json(json!({ "chat": head.ok_or_else(gone)?, "messages": messages, "next_cursor": next })))
}

async fn rename(State(app): State<Shared>, session: Session, Path(id): Path<String>, Body(body): Body) -> Result<StatusCode> {
    let mut fields = Fields::of(body)?;
    let title = fields.text("title", 200)?.map(|title| one_line(&title, 200)).filter(|title| !title.is_empty());
    let title = Fields::needed("title", title, "must be a text of 1 to 200 characters")?;
    fields.done()?;
    let done = chat(&app)?.store.rename(session.account, id_in(&id)?, &title).await?;
    done.then_some(StatusCode::NO_CONTENT).ok_or_else(gone)
}

async fn delete_one(State(app): State<Shared>, session: Session, Path(id): Path<String>) -> Result<StatusCode> {
    let deleted = chat(&app)?.store.delete(session.account, Some(id_in(&id)?)).await?;
    (deleted > 0).then_some(StatusCode::NO_CONTENT).ok_or_else(gone)
}

async fn delete_all(State(app): State<Shared>, session: Session) -> Result<Json<Value>> {
    Ok(Json(json!({ "deleted": chat(&app)?.store.delete(session.account, None).await? })))
}
