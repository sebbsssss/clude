//! The memory for developers: `/api/v1`, opened with an API key. Described for them in the docs page
//! (`web/site/pages/docs.md`).
//!
//! What was sent is read before the key is looked up, so a mistake in it costs nobody anything.
//! There are no CORS headers: a key must never be used from a web page.

use axum::{
    Json, Router,
    extract::{Path, RawQuery, State},
    http::HeaderValue,
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use jiff::Timestamp;
use serde::Serialize;
use serde_json::json;
use uuid::Uuid;

use super::{
    Shared, calls,
    conversation::{MAX_MEMORY, read_add},
    fields::{Body, Fields, cursor},
    guard::{KeyHash, wrong_key},
};
use crate::{
    accounts::{Caller, Kind},
    error::{ApiError, Result},
    memory::{Before, Filter, Found, How, Lesson, Memory, Search, Whose},
    models::Spent,
};

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/memories", post(add).get(list).delete(delete_all))
        .route("/memories/search", post(search))
        .route("/memories/{id}", get(one).patch(change).delete(delete_one))
        .route("/memories/{id}/history", get(history))
        .route("/passages", get(list_passages).delete(delete_passages))
        .route("/passages/{id}", delete(delete_passage))
        .route("/users", get(users))
        .route("/usage", get(usage))
        .fallback(no_such_address)
        .method_not_allowed_fallback(no_such_address)
}

async fn no_such_address() -> ApiError {
    ApiError::not_found("There is no such address in the Clude Memory API")
}

/// The headers say what is left of the month, also when a call was refused because nothing is.
struct Answer(Caller, Result<Response>);

impl IntoResponse for Answer {
    fn into_response(self) -> Response {
        let Self(caller, result) = self;
        let mut response = result.into_response();
        if let Some(limit) = caller.limit {
            let mut set = |name: &'static str, value: String| {
                if let Ok(value) = HeaderValue::from_str(&value) {
                    response.headers_mut().insert(name, value);
                }
            };
            set("clude-monthly-limit", limit.to_string());
            set("clude-monthly-remaining", (limit - caller.used).max(0).to_string());
            set("clude-monthly-reset", caller.resets_at.to_string());
        }
        response
    }
}

async fn open(app: &Shared, KeyHash(hash): KeyHash, kind: Kind) -> Result<Caller> {
    app.accounts.open_with_key(&hash, kind).await?.ok_or_else(wrong_key)
}

/// For calls that take nothing from the allowance.
async fn account_of(app: &Shared, key: KeyHash) -> Result<Uuid> {
    Ok(open(app, key, Kind::Nothing).await?.account)
}

async fn add(State(app): State<Shared>, key: KeyHash, Body(body): Body) -> Result<Answer> {
    let add = read_add(body)?;
    let caller = open(&app, key, Kind::Add).await?;
    let (day, said) = add.when.unwrap_or_else(|| (calls::day_of(caller.opened_at), caller.opened_at));
    let lesson = Lesson {
        names: add.names,
        conversation: add.conversation,
        how: if add.infer {
            How::Read { day, instructions: add.instructions, passages: add.passages }
        } else {
            How::Keep { event_date: None }
        },
        metadata: add.metadata.unwrap_or_else(|| json!({})),
        source: "api".into(),
        since: caller.opened_at,
        said: said.min(caller.opened_at),
    };
    let (caller, learned) = calls::learn(&app, caller, lesson).await;
    let shown = learned.map(|calls::Learned { applied, left_out, passages }| {
        let mut answer = json!({ "results": applied });
        if add.passages {
            answer["passages"] = passages.into();
        }
        if left_out > 0 {
            answer["left_out"] = left_out.into();
        }
        Json(answer).into_response()
    });
    Ok(Answer(caller, shown))
}

/// How many passages come along when nobody says how many.
const PASSAGES: i32 = 5;

/// A memory or a passage, and how well it fits the question.
#[derive(Serialize)]
struct Scored<T> {
    #[serde(flatten)]
    it: T,
    score: f64,
}

fn scored<T: Serialize>(found: Vec<(T, f64)>) -> Vec<Scored<T>> {
    found.into_iter().map(|(it, score)| Scored { it, score: (score * 1e4).round() / 1e4 }).collect()
}

async fn search(State(app): State<Shared>, key: KeyHash, Body(body): Body) -> Result<Answer> {
    let mut fields = Fields::of(body)?;
    let query = fields.text("query", 2_000)?;
    let names = fields.names()?;
    let filter = Filter { metadata: fields.wanted_metadata()?, ..Filter::default() };
    let limit = fields.limit(10)?;
    let passages = fields.number("passages", 0, 20)?.unwrap_or(PASSAGES);
    let min_score = fields.take("min_score", "must be a number from 0 to 1", |v| v.as_f64().filter(|n| (0.0..=1.0).contains(n)))?;
    let query = Fields::needed("query", query, "must be a text of 1 to 2,000 characters")?;
    fields.done_for(&names)?;

    let mut caller = open(&app, key, Kind::Search).await?;
    let account = caller.account;
    let search = Search { names: &names, query: &query, filter, limit, min_score: min_score.unwrap_or(0.0) };
    let work = async |spent: &mut Spent| Ok(app.engine.search(account, search, passages, spent).await?);
    let shown = calls::counted(&app, &mut caller, Kind::Search, work)
        .await
        .map(|Found { memories, passages }| Json(json!({ "results": scored(memories), "passages": scored(passages) })).into_response());
    Ok(Answer(caller, shown))
}

/// With labels the memories have to be looked through, which counts as a search.
async fn list(State(app): State<Shared>, key: KeyHash, RawQuery(query): RawQuery) -> Result<Answer> {
    let mut fields = Fields::of_query(query.as_deref())?;
    let names = fields.names()?;
    let filter = Filter { metadata: fields.wanted_metadata()?, ..Filter::default() };
    let limit = fields.limit(50)?;
    let before = fields.cursor::<(Timestamp, Uuid)>()?.map(|(at, id)| Before { at, id });
    fields.done_for(&names)?;

    let kind = if filter.looks_inside() { Kind::Search } else { Kind::Nothing };
    let mut caller = open(&app, key, kind).await?;
    let account = caller.account;
    let work = async |_: &mut Spent| Ok(app.engine.list(account, &names, &filter, limit, before).await?);
    let memories = calls::counted(&app, &mut caller, kind, work).await;
    let page = memories.map(|memories| {
        let next = memories.last().filter(|_| memories.len() == limit as usize).map(|m| cursor((m.created_at, m.id)));
        Json(json!({ "results": memories, "next_cursor": next })).into_response()
    });
    Ok(Answer(caller, page))
}

async fn delete_all(State(app): State<Shared>, key: KeyHash, RawQuery(query): RawQuery) -> Result<Response> {
    let mut fields = Fields::of_query(query.as_deref())?;
    let names = fields.names()?;
    fields.done_for(&names)?;
    let account = account_of(&app, key).await?;
    Ok(Json(json!({ "deleted": app.engine.wipe(account, &names).await? })).into_response())
}

/// The id in an address. Anything that cannot be an id is simply not found.
fn memory_id(raw: &str) -> Result<Uuid> {
    raw.parse().map_err(|_| no_such_memory())
}

fn no_such_memory() -> ApiError {
    ApiError::not_found("There is no such memory")
}

async fn one(State(app): State<Shared>, key: KeyHash, Path(id): Path<String>) -> Result<Json<Memory>> {
    let id = memory_id(&id)?;
    let account = account_of(&app, key).await?;
    app.engine.get(account, Whose::Theirs, id).await?.map(Json).ok_or_else(no_such_memory)
}

async fn history(State(app): State<Shared>, key: KeyHash, Path(id): Path<String>) -> Result<Response> {
    let id = memory_id(&id)?;
    let account = account_of(&app, key).await?;
    app.engine.history(account, Whose::Theirs, id).await?.map(results).ok_or_else(no_such_memory)
}

/// A new text needs a new vector, which costs us as much as an add.
async fn change(State(app): State<Shared>, key: KeyHash, Path(id): Path<String>, Body(body): Body) -> Result<Answer> {
    let mut fields = Fields::of(body)?;
    let text = fields.text("memory", MAX_MEMORY)?;
    let metadata = fields.metadata()?;
    fields.done()?;
    if text.is_none() && metadata.is_none() {
        return Err(ApiError::refused("Send the new \"memory\", the new \"metadata\", or both"));
    }
    let id = memory_id(&id)?;
    let kind = if text.is_some() { Kind::Add } else { Kind::Nothing };

    let mut caller = open(&app, key, kind).await?;
    let account = caller.account;
    let changed = calls::counted(&app, &mut caller, kind, async |spent| {
        let changed = app.engine.update(account, Whose::Theirs, id, text.as_deref(), metadata.as_ref(), spent).await?;
        changed.map(|m| Json(m).into_response()).ok_or_else(no_such_memory)
    })
    .await;
    Ok(Answer(caller, changed))
}

async fn delete_one(State(app): State<Shared>, key: KeyHash, Path(id): Path<String>) -> Result<Response> {
    let id = memory_id(&id)?;
    let account = account_of(&app, key).await?;
    app.engine.delete(account, Whose::Theirs, id).await?.ok_or_else(no_such_memory)?;
    Ok(Json(json!({ "deleted": 1 })).into_response())
}

// ── What was said itself ─────────────────────────────────────────────────────────────────────────

async fn list_passages(State(app): State<Shared>, key: KeyHash, RawQuery(query): RawQuery) -> Result<Response> {
    let mut fields = Fields::of_query(query.as_deref())?;
    let names = fields.names()?;
    let limit = fields.limit(50)?;
    let before = fields.cursor::<(Timestamp, Uuid)>()?.map(|(at, id)| Before { at, id });
    fields.done_for(&names)?;
    let account = account_of(&app, key).await?;
    let passages = app.engine.passages(account, &names, limit, before).await?;
    let next = passages.last().filter(|_| passages.len() == limit as usize).map(|p| cursor((p.said_at, p.id)));
    Ok(Json(json!({ "results": passages, "next_cursor": next })).into_response())
}

async fn delete_passages(State(app): State<Shared>, key: KeyHash, RawQuery(query): RawQuery) -> Result<Response> {
    let mut fields = Fields::of_query(query.as_deref())?;
    let names = fields.names()?;
    fields.done_for(&names)?;
    let account = account_of(&app, key).await?;
    Ok(Json(json!({ "deleted": app.engine.delete_passages(account, &names).await? })).into_response())
}

async fn delete_passage(State(app): State<Shared>, key: KeyHash, Path(id): Path<String>) -> Result<Response> {
    let gone = || ApiError::not_found("There is no such passage");
    let id = id.parse().map_err(|_| gone())?;
    let account = account_of(&app, key).await?;
    if !app.engine.delete_passage(account, id).await? {
        return Err(gone());
    }
    Ok(Json(json!({ "deleted": 1 })).into_response())
}

async fn users(State(app): State<Shared>, key: KeyHash, RawQuery(query): RawQuery) -> Result<Response> {
    let mut fields = Fields::of_query(query.as_deref())?;
    let limit = fields.limit(50)?;
    let after = fields.cursor::<String>()?.unwrap_or_default();
    fields.done()?;
    let account = account_of(&app, key).await?;
    let people = app.engine.people(account, &after, limit).await?;
    let next = people.last().filter(|_| people.len() == limit as usize).map(|p| cursor(&p.user_id));
    Ok(Json(json!({ "results": people, "next_cursor": next })).into_response())
}

async fn usage(State(app): State<Shared>, key: KeyHash) -> Result<Response> {
    let account = account_of(&app, key).await?;
    let s = app.accounts.standing(account).await?;
    let used = |(used, limit): (i32, i32)| json!({ "used": used, "limit": limit });
    let answer = json!({
        "plan": s.plan,
        "adds": used(s.adds),
        "searches": used(s.searches),
        "memories": { "stored": s.memories.0, "limit": s.memories.1 },
        "passages": { "stored": s.passages, "limit": s.memories.1 },
        "period_start": s.period_start,
        "resets_at": s.resets_at,
    });
    Ok(Json(answer).into_response())
}

fn results(list: impl Serialize) -> Response {
    Json(json!({ "results": list })).into_response()
}
