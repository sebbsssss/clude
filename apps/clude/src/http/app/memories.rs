//! What Clude knows: about the person in front of the screen, or with `user_id` in the address about
//! somebody who uses the app they have built.

use axum::{
    Json, Router,
    extract::{Path, RawQuery, Request, State},
    http::StatusCode,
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
        Shared,
        calls::{self, Learned},
        conversation::MAX_MEMORY,
        fields::{Body, Fields, body_of, cursor},
    },
    memory::{Before, Filter, How, Lesson, ME, Memory, Message, Names, Search, Whose, check::clean_date, instructions::FROM_A_PASTED_TEXT},
    models::Spent,
};

/// A note that was deleted comes back with its last twenty versions, which can have 8,000 characters each.
const MAX_DELETED: usize = 8 * 1024 * 1024;

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/memories", get(list).post(add).delete(forget_everything))
        .route("/memories/search", post(search))
        .route("/memories/learn", post(learn))
        .route("/memories/undo", post(bring_back))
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
    /// Somebody else, whom a program written for the old API has named.
    about: Option<String>,
    created_at: Timestamp,
    updated_at: Timestamp,
}

impl From<Memory> for Shown {
    fn from(m: Memory) -> Self {
        let mine = m.user_id.as_deref() == Some(ME);
        Self {
            id: m.id,
            memory: m.memory,
            event_date: m.event_date,
            source: m.source,
            about: m.run_id.filter(|_| mine).map(|run| run.replace('\n', ", ")),
            created_at: m.created_at,
            updated_at: m.updated_at,
        }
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
    let before = fields.cursor::<(Timestamp, Uuid)>()?.map(|(at, id)| Before { at, id });
    fields.done()?;
    Ok(page(app.engine.list(session.account, &names, &Filter::default(), limit, before).await?, limit))
}

async fn search(State(app): State<Shared>, session: Session, Body(body): Body) -> Result<Json<Value>> {
    let mut fields = Fields::of(body)?;
    let (names, _) = whose(&mut fields)?;
    let query = fields.text("query", 2_000)?;
    let query = Fields::needed("query", query, "must be a text of 1 to 2,000 characters")?;
    fields.done()?;
    let mut caller = app.accounts.open(session.account, Kind::Search).await?;
    let search = Search { names: &names, query: &query, filter: Filter::default(), limit: 30, min_score: 0.0 };
    let work = async |spent: &mut Spent| Ok(app.engine.search(session.account, search, 0, spent).await?);
    let found = calls::counted(&app, &mut caller, Kind::Search, work).await?;
    Ok(Json(json!({ "results": found.memories.into_iter().map(|(memory, _)| Shown::from(memory)).collect::<Vec<_>>() })))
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
    let Some(done) = learned.applied.first() else { return Err(ApiError::internal()) };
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
    let how = How::Read { day, instructions: Some(FROM_A_PASTED_TEXT.into()), passages: false };
    let Learned { applied, left_out, .. } = teach(&app, &session, Names::me(), &text, how, "import").await?;
    Ok(Json(json!({ "results": applied, "left_out": left_out })))
}

async fn teach(app: &Shared, session: &Session, names: Names, text: &str, how: How, source: &str) -> Result<Learned> {
    let caller = app.accounts.open(session.account, Kind::Add).await?;
    let lesson = Lesson {
        names,
        conversation: vec![Message::user(text)],
        how,
        metadata: json!({}),
        source: source.into(),
        since: caller.opened_at,
        said: caller.opened_at,
    };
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
    let changed = calls::counted(&app, &mut caller, Kind::Add, async |spent| {
        app.engine.update(session.account, whose, id, Some(&text), None, spent).await?.ok_or_else(gone)
    });
    Ok(Json(changed.await?.into()))
}

async fn forget(State(app): State<Shared>, session: Session, Path(id): Path<String>, RawQuery(query): RawQuery) -> Result<Json<Value>> {
    let mut address = Fields::of_query(query.as_deref())?;
    let (_, whose) = whose(&mut address)?;
    address.done()?;
    let deleted = app.engine.delete(session.account, whose, id_in(&id)?).await?.ok_or_else(gone)?;
    Ok(Json(json!({ "deleted": 1, "undo": deleted })))
}

/// It was deleted by mistake. `undo` is what the call above has answered.
async fn bring_back(State(app): State<Shared>, session: Session, RawQuery(query): RawQuery, request: Request) -> Result<Json<Value>> {
    let mut address = Fields::of_query(query.as_deref())?;
    let (_, whose) = whose(&mut address)?;
    address.done()?;
    let mut fields = Fields::of(body_of(request, MAX_DELETED, "This is larger than any note").await?)?;
    let rule = "must be what deleting the note has answered";
    let deleted = fields.take("undo", rule, |value| Some(value.as_str()?.to_owned()))?;
    let deleted = Fields::needed("undo", deleted, rule)?;
    fields.done()?;
    let too_late = || ApiError::new(StatusCode::CONFLICT, "too_late", "This can no longer be undone");
    let id = app.engine.restore(session.account, &deleted).await?.ok_or_else(too_late)?;
    let note = app.engine.get(session.account, whose, id).await?.ok_or_else(gone)?;
    Ok(Json(json!({ "note": Shown::from(note) })))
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
