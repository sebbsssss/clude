//! The tools themselves. Their descriptions are read by the model of the connected app, which decides
//! by them when to use a tool. So a change of words here changes what apps do.

use std::sync::LazyLock;

use axum::http::StatusCode;
use futures_util::future::join_all;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::{Guest, Refusal, for_the_model};
use crate::{
    accounts::Kind,
    apps::{READ, WRITE},
    error::{ApiError, Result},
    http::{Shared, calls, conversation::MAX_MEMORY, fields::Fields},
    memory::{Applied, Event, Filter, How, Lesson, Memory, Message, Names, Search, Whose, instructions::FROM_AN_APP},
    models::Spent,
};

pub fn list() -> &'static Value {
    static LIST: LazyLock<Value> = LazyLock::new(|| {
        let text = |about: &str| json!({ "type": "string", "description": about });
        let tool = |name: &str, title: &str, about: &str, properties: Value, required: &[&str], hints: [bool; 3]| {
            let [read_only, destructive, idempotent] = hints;
            json!({
                "name": name,
                "title": title,
                "description": about,
                "inputSchema": { "type": "object", "properties": properties, "required": required, "additionalProperties": false },
                "annotations": {
                    "title": title,
                    "readOnlyHint": read_only,
                    "destructiveHint": destructive,
                    "idempotentHint": idempotent,
                    "openWorldHint": false,
                },
            })
        };
        json!([
            tool(
                "recall_memories",
                "Recall memories",
                "Search what is known about the user: who they are, what they like, their work, projects, people, plans and \
                 decisions. Use it at the start of a conversation, when the user refers to something from before, and whenever \
                 knowing them better would improve the answer. Without \"query\" it returns the newest memories.",
                json!({
                    "query": text("What you want to know, in plain words, for example \"food allergies\" or \"where they work\""),
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "How many memories at most. 10 if left out" },
                }),
                &[],
                [true, false, true],
            ),
            tool(
                "store_memory",
                "Store a memory",
                "Remember something about the user that will still matter in later conversations: a fact, a preference, a decision, \
                 a plan, an important date. Clude replaces what is outdated by it, so there is no need to look first. Do not store \
                 passwords, codes or card numbers, nor what only matters right now.",
                json!({
                    "memory": text("One or a few complete sentences that are clear on their own. Write names and dates instead of \
                                    \"he\" or \"tomorrow\""),
                }),
                &["memory"],
                [false, true, false],
            ),
            tool(
                "update_memory",
                "Correct a memory",
                "Replace the text of one memory that is wrong or incomplete.",
                json!({
                    "id": text("The id of the memory, from recall_memories"),
                    "memory": text("The complete new text"),
                }),
                &["id", "memory"],
                [false, true, true],
            ),
            tool(
                "forget_memory",
                "Forget memories",
                "Delete memories for good. Use it when the user wants something forgotten.",
                json!({
                    "ids": {
                        "type": "array", "items": { "type": "string" }, "minItems": 1, "maxItems": 50,
                        "description": "The ids of the memories, from recall_memories",
                    },
                }),
                &["ids"],
                [false, true, true],
            ),
            tool(
                "get_memory_stats",
                "Memory overview",
                "How many memories are stored, and what is left of the user's plan this month.",
                json!({}),
                &[],
                [true, false, true],
            ),
        ])
    });
    &LIST
}

pub async fn call(app: &Shared, guest: &Guest, mut params: Map<String, Value>) -> Result<Value, Refusal> {
    let name = params.get("name").and_then(Value::as_str).unwrap_or_default().to_owned();
    let needed = match name.as_str() {
        "recall_memories" | "get_memory_stats" => READ,
        "store_memory" | "update_memory" | "forget_memory" => WRITE,
        // A normal answer in both generations: the request itself was fine.
        _ => return Err(Refusal::new(StatusCode::OK, -32602, format!("Unknown tool: {name}"))),
    };
    if !guest.scope.split(' ').any(|scope| scope == needed) {
        let mut refusal = Refusal::new(StatusCode::FORBIDDEN, -32000, "This app may not do that with the memory");
        refusal.needs = Some(if needed == READ { READ } else { "memory:read memory:write" });
        return Err(refusal);
    }
    let sent = params.remove("arguments").unwrap_or_else(|| json!({}));
    let result = async {
        let fields = Fields::of(sent)?;
        match name.as_str() {
            "recall_memories" => recall(app, guest, fields).await,
            "store_memory" => store(app, guest, fields).await,
            "update_memory" => update(app, guest, fields).await,
            "forget_memory" => forget(app, guest, fields).await,
            _ => stats(app, guest, fields).await,
        }
    };
    Ok(match result.await {
        Ok(found) => json!({ "content": [{ "type": "text", "text": found.to_string() }] }),
        Err(error) => for_the_model(&error),
    })
}

/// Only what a model can use. Every word here costs the person room in their conversation.
fn shown(m: &Memory) -> Value {
    let mut shown = json!({ "id": m.id, "memory": m.memory, "stored": calls::day_of(m.said_at) });
    if let Some(day) = m.event_date {
        shown["date"] = json!(day);
    }
    shown
}

async fn recall(app: &Shared, guest: &Guest, mut fields: Fields) -> Result<Value> {
    let query = fields.text("query", 2_000)?;
    let limit = fields.limit(10)?;
    fields.done()?;
    let (names, filter) = (Names::me(), Filter { about_me: true, ..Filter::default() });
    let found: Vec<Memory> = match &query {
        None => app.engine.list(guest.account, &names, &filter, limit, None).await?,
        Some(query) => {
            let mut caller = app.accounts.open(guest.account, Kind::Search).await?;
            let search = Search { names: &names, query, filter, limit, min_score: 0.0 };
            let work = async |spent: &mut Spent| Ok(app.engine.search(guest.account, search, 0, spent).await?);
            calls::counted(app, &mut caller, Kind::Search, work).await?.memories.into_iter().map(|(memory, _)| memory).collect()
        }
    };
    Ok(json!({ "memories": found.iter().map(shown).collect::<Vec<_>>() }))
}

async fn store(app: &Shared, guest: &Guest, mut fields: Fields) -> Result<Value> {
    let text = fields.text("memory", MAX_MEMORY)?;
    let text = Fields::needed("memory", text, "must be a text of 1 to 8,000 characters")?;
    fields.done()?;
    let caller = app.accounts.open(guest.account, Kind::Add).await?;
    let how = if app.engine.can_read() {
        How::Read { day: calls::day_of(caller.opened_at), instructions: Some(FROM_AN_APP.into()), passages: false }
    } else {
        How::Keep { event_date: None }
    };
    let lesson = Lesson {
        names: Names::me(),
        conversation: vec![Message::user(&text)],
        how,
        metadata: json!({}),
        source: guest.app.clone(),
        since: caller.opened_at,
        said: caller.opened_at,
    };
    let (_, learned) = calls::learn(app, caller, lesson).await;
    let calls::Learned { applied, left_out, .. } = learned?;
    if left_out == 0 && applied.iter().all(|change| change.event == Event::None) {
        return Ok(json!({ "changes": [], "note": "Nothing was stored: this is known already, or it will not matter later" }));
    }
    let mut answer = json!({ "changes": applied.iter().map(change).collect::<Vec<_>>() });
    if left_out > 0 {
        answer["note"] = "Not everything was stored, because the storage of the user's plan is full".into();
    }
    Ok(answer)
}

fn change(c: &Applied) -> Value {
    match c.event {
        Event::Add => json!({ "stored": c.memory, "id": c.id }),
        Event::Update => json!({ "stored": c.memory, "instead_of": c.previous_memory, "id": c.id }),
        Event::Delete => json!({ "forgotten": c.previous_memory }),
        Event::None => json!({ "known_already": c.memory, "id": c.id }),
    }
}

fn no_such_memory() -> ApiError {
    ApiError::not_found("There is no memory with this id. Use recall_memories to find the right one")
}

async fn update(app: &Shared, guest: &Guest, mut fields: Fields) -> Result<Value> {
    let id = fields.text("id", 100)?;
    let text = fields.text("memory", MAX_MEMORY)?;
    let id = Fields::needed("id", id, "is missing")?;
    let text = Fields::needed("memory", text, "must be a text of 1 to 8,000 characters")?;
    fields.done()?;
    let id: Uuid = id.parse().map_err(|_| no_such_memory())?;
    let mut caller = app.accounts.open(guest.account, Kind::Add).await?;
    let changed = calls::counted(app, &mut caller, Kind::Add, async |spent| {
        app.engine.update(guest.account, Whose::Mine, id, Some(&text), None, spent).await?.ok_or_else(no_such_memory)
    });
    Ok(shown(&changed.await?))
}

async fn forget(app: &Shared, guest: &Guest, mut fields: Fields) -> Result<Value> {
    let rule = "must be a list of 1 to 50 ids from recall_memories";
    let ids = fields.take("ids", rule, |value| {
        let ids: Vec<String> = serde_json::from_value(value).ok()?;
        (1..=50).contains(&ids.len()).then_some(ids)
    })?;
    let ids = Fields::needed("ids", ids, rule)?;
    fields.done()?;
    let deleted = join_all(ids.iter().map(async |id| match id.parse() {
        Ok(id) => Ok::<_, ApiError>(app.engine.delete(guest.account, Whose::Mine, id).await?.is_some()),
        Err(_) => Ok(false),
    }))
    .await;
    let (mut forgotten, mut missing, mut failed, mut problem) = (0, Vec::new(), Vec::new(), None);
    for (id, deleted) in ids.iter().zip(deleted) {
        match deleted {
            Ok(true) => forgotten += 1,
            Ok(false) => missing.push(id),
            Err(error) => {
                failed.push(id);
                problem = Some(error);
            }
        }
    }
    if let Some(error) = problem.filter(|_| failed.len() == ids.len()) {
        return Err(error);
    }
    let mut answer = json!({ "forgotten": forgotten });
    if !missing.is_empty() {
        answer["not_found"] = json!(missing);
    }
    if !failed.is_empty() {
        answer["not_forgotten_try_again"] = json!(failed);
    }
    Ok(answer)
}

async fn stats(app: &Shared, guest: &Guest, fields: Fields) -> Result<Value> {
    fields.done()?;
    let s = app.accounts.standing(guest.account).await?;
    let left = |(used, limit): (i32, i32)| (limit - used).max(0);
    Ok(json!({
        "memories_stored": s.memories.0,
        "room_for": left(s.memories),
        "plan": s.plan,
        "left_this_month": { "storing": left(s.adds), "searching": left(s.searches) },
        "starts_again_on": calls::day_of(s.resets_at),
    }))
}
