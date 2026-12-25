//! The API of the Clude before this one, `/api/cortex`. Programs written for it keep working with the
//! key they have. They use the account holder's own memory, the same one as the app and the chat.
//!
//! Besides a text, those programs give a memory a type, a summary, tags and a few things more. All of it
//! is kept in the metadata, under the names the old API has for it.

use std::collections::HashMap;

use axum::{
    Json, Router,
    extract::{RawQuery, State},
    http::StatusCode,
    routing::{get, post},
};
use jiff::{SignedDuration, Timestamp};
use serde_json::{Map, Value, json};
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
    memory::{How, Lesson, ME, Memory, Message, Names, Search, Whose, text},
    params,
};

const TYPES: &[&str] = &["episodic", FACT, "procedural", "self_model", "introspective"];
/// What Clude finds out by itself has no type of its own. For these programs it is one of these.
const FACT: &str = "semantic";
/// How much is looked through when a condition can only be checked here.
const MANY: i32 = 500;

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

// ── Storing ──────────────────────────────────────────────────────────────────────────────────────

async fn store(State(app): State<Shared>, key: KeyHash, Body(body): Body) -> Result<Json<Value>> {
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
    for name in ["source", "source_id", "related_user", "related_wallet"] {
        about.insert(name.into(), some_text(&body[name]).map(|it| text::cut(it, 200)).into());
    }
    about.insert("metadata".into(), body["metadata"].clone());
    let empty = |it: &Value| it.is_null() || it.as_array().is_some_and(Vec::is_empty) || it.as_object().is_some_and(Map::is_empty);
    about.retain(|_, it| !empty(it));
    let about = Value::Object(about);
    if !is_storable(&about) || about.to_string().len() > 16_384 {
        return Err(ApiError::refused("tags, concepts and metadata must not be larger than 16 KB together"));
    }

    let caller = open(&app, key, Kind::Add).await?;
    let lesson = Lesson {
        names: Names::me(),
        conversation: vec![Message::user(&text::storable(text::cut(content, MAX_MEMORY)))],
        how: How::Keep { event_date: None },
        metadata: about,
        source: "api".into(),
        since: caller.opened_at,
    };
    let ids: Vec<Uuid> = calls::learn(&app, caller, lesson).await.1?.iter().map(|it| it.id).collect();
    let number = numbers(&app, ids).await?.into_values().next();
    Ok(Json(json!({ "stored": number.is_some(), "memory_id": number })))
}

/// Memories are no longer linked by hand. It does no harm that a program still does it.
async fn link(State(app): State<Shared>, key: KeyHash) -> Result<Json<Value>> {
    open(&app, key, Kind::Nothing).await?;
    Ok(Json(json!({ "ok": true })))
}

// ── Finding ──────────────────────────────────────────────────────────────────────────────────────

/// What a program is looking for.
#[derive(Default)]
struct Wanted {
    query: Option<String>,
    /// One of these. Without any: of every type.
    types: Vec<String>,
    /// At least one of these.
    tags: Vec<String>,
    /// Exactly these.
    about: Map<String, Value>,
    min_importance: f64,
}

impl Wanted {
    fn read(body: &Value) -> Self {
        let about = ["related_user", "related_wallet"].into_iter().filter_map(|name| Some((name.into(), some_text(&body[name])?.into())));
        Self {
            query: some_text(&body["query"]).map(|it| text::storable(text::cut(it, 2_000))),
            types: words(&body["memory_types"]),
            tags: words(&body["tags"]),
            about: about.collect(),
            min_importance: body["min_importance"].as_f64().unwrap_or(0.0),
        }
    }

    /// The database cannot look for memories without a type, and these are facts, too.
    fn checks_types_here(&self) -> bool {
        self.types.iter().any(|it| it == FACT)
    }

    /// What the database looks for: a memory has to have everything in one of these.
    fn conditions(&self) -> Vec<Value> {
        let any = |list: &[String]| -> Vec<Option<String>> {
            if list.is_empty() { vec![None] } else { list.iter().cloned().map(Some).collect() }
        };
        let mut all = Vec::new();
        for kind in any(if self.checks_types_here() { &[] } else { &self.types }) {
            for tag in any(&self.tags) {
                let mut one = self.about.clone();
                one.extend(kind.iter().map(|it| ("type".into(), json!(it))));
                one.extend(tag.map(|it| ("tags".into(), json!([it]))));
                all.push(Value::Object(one));
            }
        }
        all.retain(|it| it != &json!({}));
        all
    }

    /// The rest.
    fn fits(&self, memory: &Memory) -> bool {
        (self.types.is_empty() || self.types.iter().any(|it| it == type_of(memory))) && importance_of(memory) >= self.min_importance
    }

    /// How many to ask the database for, so that enough of them fit.
    fn look_through(&self, limit: usize) -> i32 {
        if self.checks_types_here() || self.min_importance > 0.0 { MANY } else { limit as i32 }
    }
}

/// With a query the best ones first, otherwise the newest. Only a search counts.
async fn find(app: &Shared, key: KeyHash, wanted: &Wanted, limit: usize) -> Result<Vec<(Memory, Option<f64>)>> {
    let me = Names::me();
    let (metadata, many) = (wanted.conditions(), wanted.look_through(limit));
    let kind = if wanted.query.is_some() { Kind::Search } else { Kind::Nothing };
    let mut caller = open(app, key, kind).await?;
    let mut found: Vec<(Memory, Option<f64>)> = match &wanted.query {
        Some(query) => {
            let search = Search { names: &me, query, metadata: &metadata, limit: many, min_score: 0.0 };
            let account = caller.account;
            let work = async { Ok(app.engine.search(account, search).await?) };
            let found = calls::counted(app, &mut caller, kind, work).await?;
            found.into_iter().map(|(memory, score)| (memory, Some(score))).collect()
        }
        None => app.engine.list(caller.account, &me, &metadata, many, None).await?.into_iter().map(|memory| (memory, None)).collect(),
    };
    found.retain(|(memory, _)| wanted.fits(memory));
    found.truncate(limit);
    Ok(found)
}

/// At most `max`, `otherwise` when nothing sensible was asked for.
fn limit_in(body: &Value, otherwise: u64, max: u64) -> usize {
    body["limit"].as_u64().filter(|n| *n > 0).unwrap_or(otherwise).min(max) as usize
}

async fn recall(State(app): State<Shared>, key: KeyHash, Body(body): Body) -> Result<Json<Value>> {
    let wanted = Wanted::read(&body);
    if wanted.query.is_none() && wanted.tags.is_empty() && wanted.types.is_empty() {
        return Err(ApiError::refused("At least one of query, tags, or memory_types is required"));
    }
    let found = find(&app, key, &wanted, limit_in(&body, 10, 50)).await?;
    in_full(&app, found).await
}

async fn summaries(State(app): State<Shared>, key: KeyHash, Body(body): Body) -> Result<Json<Value>> {
    let found = find(&app, key, &Wanted::read(&body), limit_in(&body, 20, 100)).await?;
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
    let types = sent.get("types").map(|it| it.split(',').filter(|it| !it.is_empty()).map(str::to_owned).collect()).unwrap_or_default();
    let mut found = find(&app, key, &Wanted { types, ..Wanted::default() }, number("limit", 20, 100) as usize).await?;
    found.retain(|(memory, _)| memory.created_at >= since);
    in_full(&app, found).await
}

/// The most important things a program has noted about itself.
async fn self_model(State(app): State<Shared>, key: KeyHash) -> Result<Json<Value>> {
    let wanted = Wanted { types: vec!["self_model".into()], ..Wanted::default() };
    let mut found = find(&app, key, &wanted, MANY as usize).await?;
    found.sort_by(|(a, _), (b, _)| importance_of(b).total_cmp(&importance_of(a)));
    found.truncate(5);
    in_full(&app, found).await
}

async fn stats(State(app): State<Shared>, key: KeyHash) -> Result<Json<Value>> {
    let account = open(&app, key, Kind::Nothing).await?.account;
    let sql = "WITH mine AS MATERIALIZED (
                 SELECT m.*, coalesce(metadata->>'type', $3) AS type,
                        CASE WHEN jsonb_typeof(metadata->'importance') = 'number' THEN (metadata->>'importance')::float8 ELSE 0.5 END AS importance
                   FROM clude.memories m WHERE account_id = $1 AND user_id = $2
               ), lists AS (
                 SELECT list, word, count(*) AS count FROM mine, LATERAL (VALUES ('tags'), ('concepts')) l(list),
                        jsonb_array_elements_text(CASE WHEN jsonb_typeof(metadata->list) = 'array' THEN metadata->list ELSE '[]' END) AS word
                  GROUP BY list, word
               ), top AS (
                 SELECT list, word, count, row_number() OVER (PARTITION BY list ORDER BY count DESC, word) AS place FROM lists
               )
               SELECT jsonb_build_object(
                 'total', count(*),
                 'byType', (SELECT jsonb_object_agg(t, (SELECT count(*) FROM mine WHERE type = t)) FROM unnest($4) t),
                 'avgImportance', coalesce(avg(importance), 0),
                 'avgDecay', CASE WHEN count(*) > 0 THEN 1 ELSE 0 END,
                 'oldestMemory', min(created_at), 'newestMemory', max(created_at),
                 'totalDreamSessions', 0,
                 'uniqueUsers', count(DISTINCT metadata->>'related_user'),
                 'topTags', (SELECT coalesce(jsonb_agg(jsonb_build_object('tag', word, 'count', count) ORDER BY place), '[]')
                               FROM top WHERE list = 'tags' AND place <= 10),
                 'topConcepts', (SELECT coalesce(jsonb_agg(jsonb_build_object('concept', word, 'count', count) ORDER BY place), '[]')
                                   FROM top WHERE list = 'concepts' AND place <= 10),
                 'embeddedCount', count(embedding)
               ) FROM mine";
    let types: Vec<String> = TYPES.iter().map(|it| (*it).to_owned()).collect();
    Ok(Json(app.db.one(sql, params![account, ME, FACT, types]).await?.get(0)))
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
    fn a_condition_for_every_type_and_tag() {
        let wanted = Wanted::read(&json!({ "memory_types": ["episodic", "procedural"], "tags": ["a", "b"], "related_user": "mia" }));
        assert_eq!(
            wanted.conditions(),
            [
                json!({ "related_user": "mia", "type": "episodic", "tags": ["a"] }),
                json!({ "related_user": "mia", "type": "episodic", "tags": ["b"] }),
                json!({ "related_user": "mia", "type": "procedural", "tags": ["a"] }),
                json!({ "related_user": "mia", "type": "procedural", "tags": ["b"] }),
            ]
        );
        assert_eq!(wanted.look_through(10), 10);
        // Facts often have no type, so that has to be checked afterwards.
        let facts = Wanted::read(&json!({ "memory_types": ["semantic", "episodic"], "tags": [] }));
        assert_eq!((facts.conditions(), facts.look_through(10)), (vec![], MANY));
        assert!(Wanted::read(&json!({ "query": "x" })).conditions().is_empty());
    }

    #[test]
    fn takes_only_texts_from_lists() {
        assert_eq!(words(&json!(["a", 1, null, "", " b "])), ["a", "b"]);
        assert!(words(&json!("a")).is_empty());
    }
}
