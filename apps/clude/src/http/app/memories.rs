//! What Clude knows: about the person in front of the screen, or with `user_id` in the address about
//! somebody who uses the app they have built.

use axum::{
    Json, Router,
    extract::{Path, RawQuery, State},
    routing::{get, patch, post},
};
use jiff::{Timestamp, civil::Date};
use serde::Serialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::{gone, id_in};
use crate::{
    accounts::{Kind, Session},
    error::{ApiError, Result},
    http::{
        Shared, calls,
        conversation::MAX_MEMORY,
        fields::{Body, Fields, cursor},
    },
    memory::{Applied, Before, How, Lesson, Memory, Message, Names, Search, Whose, check::clean_date},
};

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/memories", get(list).post(add).delete(forget_everything))
        .route("/memories/search", post(search))
        .route("/memories/learn", post(learn))
        .route("/memories/{id}", patch(change).delete(forget))
        .route("/memories/{id}/history", get(history))
        .route("/people", get(people))
}

#[derive(Serialize)]
struct Shown {
    id: Uuid,
    memory: String,
    event_date: Option<Date>,
    source: String,
    created_at: Timestamp,
    updated_at: Timestamp,
}

impl From<Memory> for Shown {
    fn from(m: Memory) -> Self {
        Self { id: m.id, memory: m.memory, event_date: m.event_date, source: m.source, created_at: m.created_at, updated_at: m.updated_at }
    }
}

/// The person in front of the screen, unless the address names somebody else.
fn whose(fields: &mut Fields) -> Result<(Names, Whose)> {
    let names = fields.names()?;
    Ok(if names == Names::default() { (Names::me(), Whose::Mine) } else { (names, Whose::Theirs) })
}

fn page(memories: Vec<Memory>, limit: i32) -> Json<Value> {
    let next = memories.last().filter(|_| memories.len() == limit as usize).map(|m| cursor((m.created_at, m.id)));
    Json(json!({ "results": memories.into_iter().map(Shown::from).collect::<Vec<_>>(), "next_cursor": next }))
}

async fn list(State(app): State<Shared>, session: Session, RawQuery(query): RawQuery) -> Result<Json<Value>> {
    let mut fields = Fields::of_query(query.as_deref())?;
    let (names, _) = whose(&mut fields)?;
    let limit = fields.limit(50)?;
    let before = fields.cursor::<(Timestamp, Uuid)>()?.map(|(created_at, id)| Before { created_at, id });
    fields.done()?;
    Ok(page(app.engine.list(session.account, &names, None, limit, before).await?, limit))
}

async fn search(State(app): State<Shared>, session: Session, Body(body): Body) -> Result<Json<Value>> {
    let mut fields = Fields::of(body)?;
    let (names, _) = whose(&mut fields)?;
    let query = fields.text("query", 2_000)?;
    let query = Fields::needed("query", query, "must be a text of 1 to 2,000 characters")?;
    fields.done()?;
    let mut caller = app.accounts.open(session.account, Kind::Search).await?;
    let search = Search { names: &names, query: &query, metadata: None, limit: 30, min_score: 0.0 };
    let found = calls::counted(&app, &mut caller, Kind::Search, async { Ok(app.engine.search(session.account, search).await?) }).await?;
    Ok(Json(json!({ "results": found.into_iter().map(|(memory, _)| Shown::from(memory)).collect::<Vec<_>>() })))
}

/// Written by hand, so it is stored word for word.
async fn add(State(app): State<Shared>, session: Session, Body(body): Body) -> Result<Json<Value>> {
    let mut fields = Fields::of(body)?;
    let (names, whose) = whose(&mut fields)?;
    let text = fields.text("memory", MAX_MEMORY)?;
    let text = Fields::needed("memory", text, "must be a text of 1 to 8,000 characters")?;
    let event_date = fields.take("event_date", "must be a day such as 2026-05-08", |v| clean_date(v.as_str()))?;
    fields.done()?;
    let learned = teach(&app, &session, names, &text, How::Keep { event_date }, "you").await?;
    let Some(done) = learned.first() else { return Err(ApiError::internal()) };
    let note = app.engine.get(session.account, whose, done.id).await?.ok_or_else(gone)?;
    // "NONE" when the same sentence was there already.
    Ok(Json(json!({ "event": done.event, "note": Shown::from(note) })))
}

/// Somebody hands over what another assistant knows about them, or any other text about themselves.
async fn learn(State(app): State<Shared>, session: Session, Body(body): Body) -> Result<Json<Value>> {
    let mut fields = Fields::of(body)?;
    let text = fields.text("text", 32_000)?;
    let text = Fields::needed("text", text, "must be a text of 1 to 32,000 characters")?;
    fields.done()?;
    let day = calls::day_of(Timestamp::now());
    let instructions = "The person has pasted a text about themselves, for example what another assistant has noted \
                        about them. Whoever the text calls \"the user\" or by name without saying otherwise is this person. \
                        Keep every lasting fact in it.";
    let how = How::Read { day, instructions: Some(instructions.into()) };
    Ok(Json(json!({ "results": teach(&app, &session, Names::me(), &text, how, "import").await? })))
}

async fn teach(app: &Shared, session: &Session, names: Names, text: &str, how: How, source: &str) -> Result<Vec<Applied>> {
    let caller = app.accounts.open(session.account, Kind::Add).await?;
    let lesson =
        Lesson { names, conversation: vec![Message::user(text)], how, metadata: json!({}), source: source.into(), since: caller.opened_at };
    calls::learn(app, caller, lesson).await.1
}

async fn change(
    State(app): State<Shared>,
    session: Session,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
    Body(body): Body,
) -> Result<Json<Shown>> {
    let mut address = Fields::of_query(query.as_deref())?;
    let (_, whose) = whose(&mut address)?;
    address.done()?;
    let mut fields = Fields::of(body)?;
    let text = fields.text("memory", MAX_MEMORY)?;
    let text = Fields::needed("memory", text, "must be a text of 1 to 8,000 characters")?;
    fields.done()?;
    let id = id_in(&id)?;
    let mut caller = app.accounts.open(session.account, Kind::Add).await?;
    let changed = calls::counted(&app, &mut caller, Kind::Add, async {
        app.engine.update(session.account, whose, id, Some(&text), None).await?.ok_or_else(gone)
    });
    Ok(Json(changed.await?.into()))
}

async fn forget(State(app): State<Shared>, session: Session, Path(id): Path<String>, RawQuery(query): RawQuery) -> Result<Json<Value>> {
    let mut address = Fields::of_query(query.as_deref())?;
    let (_, whose) = whose(&mut address)?;
    address.done()?;
    if !app.engine.delete(session.account, whose, id_in(&id)?).await? {
        return Err(gone());
    }
    Ok(Json(json!({ "deleted": 1 })))
}

async fn forget_everything(State(app): State<Shared>, session: Session, RawQuery(query): RawQuery) -> Result<Json<Value>> {
    let mut fields = Fields::of_query(query.as_deref())?;
    let (names, _) = whose(&mut fields)?;
    fields.done()?;
    Ok(Json(json!({ "deleted": app.engine.wipe(session.account, &names).await? })))
}

async fn history(State(app): State<Shared>, session: Session, Path(id): Path<String>, RawQuery(query): RawQuery) -> Result<Json<Value>> {
    let mut address = Fields::of_query(query.as_deref())?;
    let (_, whose) = whose(&mut address)?;
    address.done()?;
    let versions = app.engine.history(session.account, whose, id_in(&id)?).await?.ok_or_else(gone)?;
    Ok(Json(json!({ "results": versions })))
}

async fn people(State(app): State<Shared>, session: Session, RawQuery(query): RawQuery) -> Result<Json<Value>> {
    let mut fields = Fields::of_query(query.as_deref())?;
    let limit = fields.limit(50)?;
    let after = fields.cursor::<String>()?.unwrap_or_default();
    fields.done()?;
    let people = app.engine.people(session.account, &after, limit).await?;
    let next = people.last().filter(|_| people.len() == limit as usize).map(|p| cursor(&p.user_id));
    Ok(Json(json!({ "results": people, "next_cursor": next })))
}
