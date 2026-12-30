//! The API of the Clude before this one, `/api/cortex`. Programs written for it keep working with the
//! key they have. They use the account holder's own memory, the same one as the app and the chat.
//!
//! Besides a text, those programs give a memory a type, a summary, tags and a few things more. All of it
//! is kept in the metadata, under the names the old API has for it.
//!
//! They can also say whom a memory is about, for example one of many people a program talks to. That must
//! never look like something about the account holder. So it is kept apart, with that somebody as the run:
//! the chat and connected apps do not use it, these programs and the page "Memory" show it.

use std::collections::HashMap;

use axum::{
    Json, Router,
    extract::{RawQuery, State},
    http::StatusCode,
    routing::{get, post},
};
use jiff::{SignedDuration, Timestamp};
use serde_json::{Map, Value, json};
use tokio_postgres::Row;
use uuid::Uuid;

use super::{
    Shared, calls,
    conversation::MAX_MEMORY,
    fields::{Body, is_storable},
    guard::{KeyHash, wrong_key},
};
use crate::{
    accounts::{Caller, Kind},
    error::{ApiError, Result},
    memory::{Filter, How, Lesson, ME, Memory, Message, Names, Search, Whose, text},
    models::Spent,
    params,
};

const TYPES: &[&str] = &["episodic", FACT, "procedural", "self_model", "introspective"];
/// What Clude finds out by itself has no type of its own. For these programs it is one of these. The
/// function `wanted` in the database says the same.
const FACT: &str = "semantic";

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/store", post(store))
        .route("/recall", post(recall))
        .route("/recall/summaries", post(summaries))
        .route("/hydrate", post(hydrate))
        .route("/recent", get(recent))
        .route("/self-model", get(self_model))
        .route("/stats", get(stats))
        .route("/link", post(link))
        .route("/register", post(register))
        .fallback(gone)
        .method_not_allowed_fallback(gone)
}

async fn gone(State(app): State<Shared>) -> ApiError {
    let message = format!("Clude no longer has this call. What there is now: {}/docs", app.config.site);
    ApiError::new(StatusCode::GONE, "gone", message)
}

async fn register(State(app): State<Shared>) -> ApiError {
    let message = format!("Keys are now made in the app. Sign in and open {}/app/developers", app.config.site);
    ApiError::new(StatusCode::GONE, "gone", message)
}

async fn open(app: &Shared, KeyHash(hash): KeyHash, kind: Kind) -> Result<Caller> {
    app.accounts.open_with_key(&hash, kind).await?.ok_or_else(wrong_key)
}

/// Runs a query of ours over all of somebody's own memories, with the account as $1 and `ME` as $2. That
/// takes one search from the allowance.
async fn look_through(app: &Shared, key: KeyHash, sql: &str) -> Result<(Uuid, Vec<Row>)> {
    let mut caller = open(app, key, Kind::Search).await?;
    let account = caller.account;
    let work = async |_: &mut Spent| Ok(app.db.look_through(account, sql, params![account, ME]).await?);
    Ok((account, calls::counted(app, &mut caller, Kind::Search, work).await?))
}

// ── Storing ──────────────────────────────────────────────────────────────────────────────────────

async fn store(State(app): State<Shared>, key: KeyHash, Body(body): Body) -> Result<Json<Value>> {
    let related = related(&body)?;
    let needed = |name: &str| some_text(&body[name]).ok_or_else(|| ApiError::refused(format!("{name} is required (string)")));
    let (content, summary) = (needed("content")?, needed("summary")?);
    let kind = some_text(&body["type"]).unwrap_or("episodic");
    if !TYPES.contains(&kind) {
        return Err(ApiError::refused(format!("type must be one of: {}", TYPES.join(", "))));
    }

    let mut about = Map::new();
    about.insert("type".into(), kind.into());
    about.insert("summary".into(), text::cut(summary, 500).into());
    for name in ["tags", "concepts"] {
        about.insert(name.into(), words(&body[name]).into());
    }
    for name in ["importance", "emotional_valence"] {
        about.insert(name.into(), body[name].as_f64().map(|n| n.clamp(-1.0, 1.0)).into());
    }
    for name in ["source", "source_id"] {
        about.insert(name.into(), some_text(&body[name]).map(|it| text::cut(it, 200)).into());
    }
    let somebody = related.values().filter_map(Value::as_str).collect::<Vec<_>>().join("\n");
    about.extend(related);
    about.insert("metadata".into(), body["metadata"].clone());
    let empty = |it: &Value| it.is_null() || it.as_array().is_some_and(Vec::is_empty) || it.as_object().is_some_and(Map::is_empty);
    about.retain(|_, it| !empty(it));
    let about = Value::Object(about);
    if !is_storable(&about) || about.to_string().len() > 16_384 {
        return Err(ApiError::refused("tags, concepts and metadata must not be larger than 16 KB together"));
    }

    let caller = open(&app, key, Kind::Add).await?;
    let lesson = Lesson {
        names: Names { run: somebody, ..Names::me() },
        conversation: vec![Message::user(&text::storable(text::cut(content, MAX_MEMORY)))],
        how: How::Keep { event_date: None },
        metadata: about,
        source: "api".into(),
        since: caller.opened_at,
        said: caller.opened_at,
    };
    let ids: Vec<Uuid> = calls::learn(&app, caller, lesson).await.1?.applied.iter().map(|it| it.id).collect();
    let number = numbers(&app, ids).await?.into_values().next();
    Ok(Json(json!({ "stored": number.is_some(), "memory_id": number })))
}

/// Whom a memory is about, if a program says so. What we cannot read must not pass for "the account holder".
fn related(body: &Value) -> Result<Map<String, Value>> {
    let mut about = Map::new();
    for name in ["related_user", "related_wallet"] {
        let refused = || ApiError::refused(format!("{name} must be a text"));
        let who = match &body[name] {
            Value::Null => continue,
            Value::String(text) if text.trim().is_empty() => continue,
            Value::String(text) => text::storable(text).trim().to_owned(),
            Value::Number(number) => number.to_string(),
            _ => return Err(refused()),
        };
        if who.is_empty() {
            return Err(refused());
        }
        about.insert(name.into(), text::cut(&who, 200).into());
    }
    Ok(about)
}

/// Memories are no longer linked by hand. It does no harm that a program still does it.
async fn link(State(app): State<Shared>, key: KeyHash) -> Result<Json<Value>> {
    open(&app, key, Kind::Nothing).await?;
    Ok(Json(json!({ "ok": true })))
}

// ── Finding ──────────────────────────────────────────────────────────────────────────────────────

/// What a program is looking for: with a query the best ones first, otherwise the newest.
struct Wanted {
    query: Option<String>,
    filter: Filter,
}

impl Wanted {
    fn read(body: &Value) -> Result<Self> {
        let about = related(body)?;
        let list = |name: &str| Some(words(&body[name])).filter(|it| !it.is_empty());
        Ok(Self {
            query: some_text(&body["query"]).map(|it| text::storable(text::cut(it, 2_000))),
            filter: Filter {
                metadata: (!about.is_empty()).then_some(Value::Object(about)),
                types: list("memory_types").map(known),
                tags: list("tags"),
                importance: body["min_importance"].as_f64().filter(|it| *it > 0.0),
                ..Filter::default()
            },
        })
    }
}

/// When none of these types exists, nothing is left, and nothing will be found.
fn known(mut types: Vec<String>) -> Vec<String> {
    types.retain(|it| TYPES.contains(&it.as_str()));
    types
}

/// Counts as a search when the memories have to be looked through, also without a query.
async fn find(app: &Shared, key: KeyHash, wanted: Wanted, limit: usize) -> Result<Vec<(Memory, Option<f64>)>> {
    let Wanted { query, filter } = wanted;
    let kind = if query.is_some() || filter.looks_inside() { Kind::Search } else { Kind::Nothing };
    let mut caller = open(app, key, kind).await?;
    let (account, me, limit) = (caller.account, Names::me(), limit as i32);
    let work = async |spent: &mut Spent| {
        let Some(query) = &query else {
            let newest = app.engine.list(account, &me, &filter, limit, None).await?;
            return Ok(newest.into_iter().map(|memory| (memory, None)).collect());
        };
        let found = app.engine.search(account, Search { names: &me, query, filter, limit, min_score: 0.0 }, 0, spent).await?;
        Ok(found.memories.into_iter().map(|(memory, score)| (memory, Some(score))).collect())
    };
    calls::counted(app, &mut caller, kind, work).await
}

/// At most `max`, `otherwise` when nothing sensible was asked for.
fn limit_in(body: &Value, otherwise: u64, max: u64) -> usize {
    body["limit"].as_u64().filter(|n| *n > 0).unwrap_or(otherwise).min(max) as usize
}

async fn recall(State(app): State<Shared>, key: KeyHash, Body(body): Body) -> Result<Json<Value>> {
    let wanted = Wanted::read(&body)?;
    if wanted.query.is_none() && wanted.filter.tags.is_none() && wanted.filter.types.is_none() {
        return Err(ApiError::refused("At least one of query, tags, or memory_types is required"));
    }
    let found = find(&app, key, wanted, limit_in(&body, 10, 50)).await?;
    in_full(&app, found).await
}

async fn summaries(State(app): State<Shared>, key: KeyHash, Body(body): Body) -> Result<Json<Value>> {
    let found = find(&app, key, Wanted::read(&body)?, limit_in(&body, 20, 100)).await?;
    let numbers = numbers(&app, found.iter().map(|(memory, _)| memory.id).collect()).await?;
    let mut list: Vec<Value> = found.iter().filter_map(|(memory, score)| shown(&numbers, memory, *score)).collect();
    for summary in list.iter_mut().filter_map(Value::as_object_mut) {
        let kept = ["id", "memory_type", "summary", "tags", "concepts", "importance", "decay_factor", "created_at", "source"];
        summary.retain(|name, _| kept.contains(&name.as_str()));
    }
    Ok(Json(json!({ "count": list.len(), "summaries": list })))
}

/// The memories with these numbers.
async fn hydrate(State(app): State<Shared>, key: KeyHash, Body(body): Body) -> Result<Json<Value>> {
    let wanted: Vec<i64> = body["ids"].as_array().into_iter().flatten().filter_map(Value::as_i64).collect();
    if wanted.is_empty() {
        return Err(ApiError::refused("ids is required (number[])"));
    }
    if wanted.len() > 100 {
        return Err(ApiError::refused("Maximum 100 IDs per request"));
    }
    let account = open(&app, key, Kind::Nothing).await?.account;
    let sql = "SELECT memory_id FROM clude.memory_numbers WHERE number = ANY ($1)";
    let ids = app.db.rows(sql, params![wanted]).await?.iter().map(|row| row.get(0)).collect();
    // Whose they are is checked here.
    let found = app.engine.some(account, Whose::Mine, ids).await?;
    in_full(&app, found.into_iter().map(|memory| (memory, None)).collect()).await
}

/// What was stored in the last hours, the newest first.
async fn recent(State(app): State<Shared>, key: KeyHash, RawQuery(query): RawQuery) -> Result<Json<Value>> {
    let sent: HashMap<String, String> = form_urlencoded::parse(query.unwrap_or_default().as_bytes()).into_owned().collect();
    let number = |name: &str, otherwise: i64, max: i64| {
        sent.get(name).and_then(|it| it.parse().ok()).filter(|n| *n > 0).unwrap_or(otherwise).min(max)
    };
    let since = Timestamp::now() - SignedDuration::from_hours(number("hours", 6, 168));
    let types = sent.get("types").map(|it| it.split(',').filter(|it| !it.is_empty()).map(str::to_owned).collect::<Vec<_>>());
    let types = types.filter(|it| !it.is_empty()).map(known);
    let wanted = Wanted { query: None, filter: Filter { since: Some(since), types, ..Filter::default() } };
    let found = find(&app, key, wanted, number("limit", 20, 100) as usize).await?;
    in_full(&app, found).await
}

/// The most important things a program has noted about itself.
async fn self_model(State(app): State<Shared>, key: KeyHash) -> Result<Json<Value>> {
    let sql = "SELECT id FROM (
                 SELECT id, created_at, metadata FROM clude.memories WHERE account_id = $1 AND user_id = $2
                  ORDER BY created_at DESC, id DESC LIMIT 20000
               ) mine
                WHERE metadata->>'type' = 'self_model' ORDER BY clude.importance_of(metadata->'importance') DESC, created_at DESC LIMIT 5";
    let (account, rows) = look_through(&app, key, sql).await?;
    let ids: Vec<Uuid> = rows.iter().map(|row| row.get(0)).collect();
    let mut found = app.engine.some(account, Whose::Mine, ids.clone()).await?;
    found.sort_by_key(|memory| ids.iter().position(|id| *id == memory.id));
    in_full(&app, found.into_iter().map(|memory| (memory, None)).collect()).await
}

/// `total` and the oldest are about all memories, the rest about the newest 20,000, and the most frequent
/// words about the newest 2,000.
async fn stats(State(app): State<Shared>, key: KeyHash) -> Result<Json<Value>> {
    let sql = "WITH mine AS MATERIALIZED (
                 SELECT coalesce(about.type, 'semantic') AS type, clude.importance_of(about.importance) AS importance,
                        about.related_user, newest.embedded
                   FROM (SELECT metadata, embedding IS NOT NULL AS embedded FROM clude.memories WHERE account_id = $1 AND user_id = $2
                          ORDER BY created_at DESC, id DESC LIMIT 20000) newest,
                        jsonb_to_record(newest.metadata) AS about(type text, importance jsonb, related_user text)
               ), lists AS (
                 SELECT list, word, count(*) AS count
                   FROM (SELECT metadata FROM clude.memories WHERE account_id = $1 AND user_id = $2
                          ORDER BY created_at DESC, id DESC LIMIT 2000) newest,
                        LATERAL (VALUES ('tags', metadata->'tags'), ('concepts', metadata->'concepts')) l(list, words),
                        jsonb_array_elements_text(CASE WHEN jsonb_typeof(words) = 'array' THEN words ELSE '[]' END) AS word
                  GROUP BY list, word
               ), top AS (
                 SELECT list, word, count, row_number() OVER (PARTITION BY list ORDER BY count DESC, word) AS place FROM lists
               ), every AS (
                 SELECT count(*) AS total, min(created_at) AS oldest, max(created_at) AS newest
                   FROM clude.memories WHERE account_id = $1 AND user_id = $2
               )
               SELECT jsonb_build_object(
                 'total', (SELECT total FROM every),
                 'byType', (SELECT jsonb_object_agg(t, (SELECT count(*) FROM mine WHERE type = t))
                              FROM unnest(ARRAY['episodic', 'semantic', 'procedural', 'self_model', 'introspective']) t),
                 'avgImportance', coalesce(avg(importance), 0),
                 'avgDecay', CASE WHEN count(*) > 0 THEN 1 ELSE 0 END,
                 'oldestMemory', (SELECT oldest FROM every), 'newestMemory', (SELECT newest FROM every),
                 'totalDreamSessions', 0,
                 'uniqueUsers', count(DISTINCT related_user),
                 'topTags', (SELECT coalesce(jsonb_agg(jsonb_build_object('tag', word, 'count', count) ORDER BY place), '[]')
                               FROM top WHERE list = 'tags' AND place <= 10),
                 'topConcepts', (SELECT coalesce(jsonb_agg(jsonb_build_object('concept', word, 'count', count) ORDER BY place), '[]')
                                   FROM top WHERE list = 'concepts' AND place <= 10),
                 'embeddedCount', count(*) FILTER (WHERE embedded)
               ) FROM mine";
    let (_, rows) = look_through(&app, key, sql).await?;
    Ok(Json(rows.first().map(|row| row.get(0)).unwrap_or_default()))
}

// ── The shape of the old answers ─────────────────────────────────────────────────────────────────

fn some_text(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|it| !it.is_empty())
}

/// A list of short texts. Whatever else is in it is left out.
fn words(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(some_text).take(50).map(|it| text::storable(text::cut(it, 100))).collect()
}

fn type_of(memory: &Memory) -> &str {
    memory.metadata["type"].as_str().unwrap_or(FACT)
}

fn importance_of(memory: &Memory) -> f64 {
    memory.metadata["importance"].as_f64().unwrap_or(0.5)
}

async fn in_full(app: &Shared, found: Vec<(Memory, Option<f64>)>) -> Result<Json<Value>> {
    let numbers = numbers(app, found.iter().map(|(memory, _)| memory.id).collect()).await?;
    let memories: Vec<Value> = found.iter().filter_map(|(memory, score)| shown(&numbers, memory, *score)).collect();
    Ok(Json(json!({ "count": memories.len(), "memories": memories })))
}

/// The old programs know memories by number.
async fn numbers(app: &Shared, memories: Vec<Uuid>) -> Result<HashMap<Uuid, i64>> {
    let rows = app.db.rows("SELECT memory_id, number FROM clude.numbers_of($1)", params![memories]).await?;
    Ok(rows.iter().map(|row| (row.get(0), row.get(1))).collect())
}

/// Nothing when it was deleted just now.
fn shown(numbers: &HashMap<Uuid, i64>, memory: &Memory, score: Option<f64>) -> Option<Value> {
    let about = &memory.metadata;
    // The summary belongs to the text it was written for.
    let summary = about["summary"].as_str().filter(|_| memory.updated_at == memory.created_at);
    let list = |name: &str| if about[name].is_array() { about[name].clone() } else { json!([]) };
    Some(json!({
        "id": numbers.get(&memory.id)?,
        "type": type_of(memory),
        "memory_type": type_of(memory),
        "summary": summary.map_or_else(|| text::one_line(&memory.memory, 300), str::to_owned),
        "content": memory.memory,
        "tags": list("tags"),
        "concepts": list("concepts"),
        "importance": importance_of(memory),
        "decay_factor": 1,
        "access_count": 0,
        "emotional_valence": about["emotional_valence"].as_f64().unwrap_or(0.0),
        "source": about["source"].as_str().unwrap_or(&memory.source),
        "source_id": about["source_id"],
        "related_user": about["related_user"],
        "related_wallet": about["related_wallet"],
        "metadata": if about["metadata"].is_object() { about["metadata"].clone() } else { json!({}) },
        "created_at": memory.created_at,
        "last_accessed": memory.updated_at,
        "_score": score,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_a_program_wants() {
        let types = json!(["episodic", "opinion", "semantic"]);
        let Wanted { query, filter } =
            Wanted::read(&json!({ "memory_types": types, "tags": ["a", "b"], "related_user": "mia", "min_importance": 0.7 })).unwrap();
        assert_eq!((query, filter.metadata), (None, Some(json!({ "related_user": "mia" }))));
        assert_eq!((filter.types.unwrap(), filter.tags.unwrap()), (vec!["episodic".into(), FACT.into()], vec!["a".into(), "b".into()]));
        assert_eq!(filter.importance, Some(0.7));

        let simple = Wanted::read(&json!({ "query": " x ", "tags": [], "memory_types": null, "min_importance": 0 })).unwrap();
        assert_eq!(simple.query.as_deref(), Some("x"));
        assert!(!simple.filter.looks_inside());
        // Not the same as no types at all.
        assert_eq!(Wanted::read(&json!({ "memory_types": ["opinion"] })).unwrap().filter.types, Some(vec![]));
    }

    #[test]
    fn takes_only_texts_from_lists() {
        assert_eq!(words(&json!(["a", 1, null, "", " b "])), ["a", "b"]);
        assert!(words(&json!("a")).is_empty());
    }
}
