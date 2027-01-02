//! Claude, or rather somebody who knows a handful of sentences. Finds facts for the memory, chats, and
//! keeps files.

use std::{convert::Infallible, time::Duration};

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
    response::{
        IntoResponse, Response,
        sse::{Event, Sse},
    },
};
use bytes::Bytes;
use jiff::Timestamp;
use serde_json::{Value, json};
use tokio::{sync::mpsc, time::sleep};
use tokio_stream::wrappers::UnboundedReceiverStream;

use super::{StandIns, vectors::topics_of};

pub fn message(model: &str, text: &str, stop_reason: &str) -> Value {
    json!({
        "id": "msg_1", "type": "message", "role": "assistant", "model": model,
        "content": [{ "type": "thinking", "thinking": "", "signature": "x" }, { "type": "text", "text": text }],
        "stop_reason": stop_reason, "stop_sequence": null,
        "usage": { "input_tokens": 100, "output_tokens": 20, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0 }
    })
}

fn error(status: u16, kind: &str) -> Response {
    let body = json!({ "type": "error", "error": { "type": kind, "message": "from the stand-in" }, "request_id": "req_1" });
    (StatusCode::from_u16(status).unwrap(), Json(body)).into_response()
}

pub async fn answer(State(own): State<StandIns>, Json(request): Json<Value>) -> Response {
    if request["stream"] == true {
        return chat(own, request).await;
    }
    let model = request["model"].as_str().unwrap_or_default();
    if request["system"].to_string().contains("Write a title") {
        own.see("titles", &request);
        let words: Vec<&str> = last_text(&request).split_whitespace().take(4).collect();
        return Json(message(model, &format!("About: {}", words.join(" ")), "end_turn")).into_response();
    }
    let rules = request["system"].to_string();
    if rules.contains("goes over somebody's notes") {
        own.see("dreams", &request);
        return dreamed(&own, model, &json!({ "groups": pairs_in(last_text(&request)) })).await;
    }
    if rules.contains("noticed while they were away") {
        own.see("told", &request);
        let notes: Vec<String> = notes_in(last_text(&request)).into_iter().map(|note| note.to_lowercase()).collect();
        let dream = format!("This could go together: {}.", notes.join(", and "));
        return dreamed(&own, model, &json!({ "dream": dream, "until": null })).await;
    }
    own.see("claude", &request);
    if let Some(planned) = own.planned() {
        sleep(planned.wait).await;
        return (StatusCode::from_u16(planned.status).unwrap(), Json(planned.answer)).into_response();
    }
    let material = serde_json::from_str(last_text(&request)).unwrap_or_default();
    let found = json!({ "changes": facts_in(&material), "secret_lines": secrets_in(&material) });
    Json(message(model, &found.to_string(), "end_turn")).into_response()
}

// ── Dreaming ─────────────────────────────────────────────────────────────────────────────────────

/// Unless something else was planned.
async fn dreamed(own: &StandIns, model: &str, answer: &Value) -> Response {
    let Some(planned) = own.planned_dream() else { return Json(message(model, &answer.to_string(), "end_turn")).into_response() };
    sleep(planned.wait).await;
    (StatusCode::from_u16(planned.status).unwrap(), Json(planned.answer)).into_response()
}

fn notes_in(material: &str) -> Vec<String> {
    let lines = material.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok());
    lines.filter_map(|note| Some(note["text"].as_str()?.to_owned())).collect()
}

/// Somebody who has something and somebody who likes something: that must have to do with each other.
fn pairs_in(material: &str) -> Vec<Vec<usize>> {
    let notes = notes_in(material);
    let place = |start: &str| notes.iter().position(|note| note.starts_with(start)).map(|at| at + 1);
    place("Has ").zip(place("Likes ")).map(|(has, likes)| vec![has, likes]).into_iter().collect()
}

fn last_text(request: &Value) -> &str {
    let content = &request["messages"].as_array().and_then(|m| m.last()).unwrap_or(&Value::Null)["content"];
    content.as_str().or_else(|| content.as_array()?.last()?["text"].as_str()).unwrap_or_default()
}

// ── Chatting ─────────────────────────────────────────────────────────────────────────────────────

/// How Claude answers in the chat the next time, step by step.
#[derive(Clone)]
pub enum Step {
    /// Do not even begin: this status, with this kind of error.
    Refuse(u16, &'static str),
    /// Only begin after this time. Until then nobody knows what the question costs.
    Hesitate(Duration),
    Say(String),
    Wait(Duration),
    /// An error in the middle of the answer.
    Break(&'static str),
    /// The connection is lost.
    HangUp,
    /// For another reason than having said everything.
    Stop(&'static str),
}

async fn chat(own: StandIns, request: Value) -> Response {
    own.see("chat", &request);
    let mut ids = Vec::new();
    files_in(&request["messages"], &mut ids);
    if !ids.iter().all(|id| own.has_file(id)) {
        return error(404, "not_found_error");
    }
    let steps = own.next_speech().unwrap_or_else(|| {
        sleepy(&reply(&request), own.typing()).into_iter().chain([Step::Wait(own.typing()), Step::Stop("end_turn")]).collect()
    });
    match steps.first() {
        Some(Step::Refuse(status, kind)) => return error(*status, kind),
        Some(Step::Hesitate(time)) => sleep(*time).await,
        _ => {}
    }

    let (sender, events) = mpsc::unbounded_channel::<Result<Event, Infallible>>();
    let send = move |event: Value| {
        let name = event["type"].as_str().unwrap_or_default().to_owned();
        sender.send(Ok(Event::default().event(name).data(event.to_string()))).is_ok()
    };
    tokio::spawn(async move {
        let read = request["messages"].to_string().len() / 4;
        let mut begun = message(request["model"].as_str().unwrap_or_default(), "", "");
        begun["content"] = json!([]);
        begun["stop_reason"] = Value::Null;
        begun["usage"]["input_tokens"] = json!(read);
        begun["usage"]["output_tokens"] = json!(1);
        send(json!({ "type": "message_start", "message": begun }));
        let mut thinking = json!({ "type": "thinking", "thinking": "", "signature": "" });
        if request["model"].as_str().is_some_and(|model| model.starts_with("anthropic/")) {
            // Vercel's gateway leaves it out here, although Claude always sends it.
            thinking.as_object_mut().unwrap().remove("signature");
        }
        send(json!({ "type": "content_block_start", "index": 0, "content_block": thinking }));
        send(json!({ "type": "ping" }));
        send(json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "signature_delta", "signature": "x" } }));
        send(json!({ "type": "content_block_stop", "index": 0 }));
        send(json!({ "type": "content_block_start", "index": 1, "content_block": { "type": "text", "text": "" } }));
        let (mut written, mut ended) = (0, "end_turn");
        for step in steps {
            match step {
                Step::Say(text) => {
                    written += text.len() / 4 + 1;
                    let delta = json!({ "type": "text_delta", "text": text });
                    if !send(json!({ "type": "content_block_delta", "index": 1, "delta": delta })) {
                        own.see("hung up", &Value::Null);
                        return;
                    }
                }
                Step::Wait(time) => sleep(time).await,
                Step::Break(kind) => {
                    send(json!({ "type": "error", "error": { "type": kind, "message": "from the stand-in" } }));
                    return;
                }
                Step::HangUp => return,
                Step::Stop(reason) => ended = reason,
                Step::Refuse(..) | Step::Hesitate(_) => {}
            }
        }
        send(json!({ "type": "content_block_stop", "index": 1 }));
        send(json!({
            "type": "message_delta", "delta": { "stop_reason": ended, "stop_sequence": null }, "usage": { "output_tokens": written }
        }));
        send(json!({ "type": "message_stop" }));
    });
    Sse::new(UnboundedReceiverStream::new(events)).into_response()
}

/// In small pieces, as a person would see somebody type.
fn sleepy(text: &str, pause: Duration) -> Vec<Step> {
    let letters: Vec<char> = text.chars().collect();
    letters.chunks(7).flat_map(|piece| [Step::Say(piece.iter().collect()), Step::Wait(pause)]).collect()
}

fn files_in(value: &Value, ids: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            ids.extend(map.get("file_id").and_then(|id| Some(id.as_str()?.to_owned())));
            map.values().for_each(|inner| files_in(inner, ids));
        }
        Value::Array(list) => list.iter().for_each(|inner| files_in(inner, ids)),
        _ => {}
    }
}

/// An answer that uses the notes, so that the memory can be seen at work.
fn reply(request: &Value) -> String {
    let empty = Vec::new();
    let blocks = request["messages"].as_array().and_then(|m| m.last()?["content"].as_array()).unwrap_or(&empty);
    let texts: Vec<&str> = blocks.iter().filter_map(|b| b["text"].as_str()).collect();
    let context = texts.iter().find(|t| t.starts_with("<context>")).copied().unwrap_or_default();
    let question = texts.iter().rev().find(|t| !t.starts_with("<context>")).copied().unwrap_or_default();
    let notes: Vec<(i64, String)> = context
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(|note| Some((note["note"].as_i64()?, note["text"].as_str()?.to_owned())))
        .collect();
    let about = |topic: &str| notes.iter().find(|(_, text)| topics_of(text).iter().any(|t| t == topic));
    let lower = question.to_lowercase();
    let files = blocks.iter().filter(|b| b["type"] != "text").count();

    if lower.contains("know about me") {
        if notes.is_empty() {
            return "Nothing yet. Tell me something about yourself, and I will keep it in mind.".into();
        }
        let list: String = notes.iter().map(|(_, text)| format!("- {text}\n")).collect();
        let used: Vec<String> = notes.iter().map(|(n, _)| n.to_string()).collect();
        return format!("This is what I have noted about you:\n\n{list}\n<used-notes>{}</used-notes>", used.join(", "));
    }
    if lower.contains("markdown") {
        return SAMPLE.into();
    }
    if topics_of(&lower).iter().any(|t| t == "food") && !lower.contains("allergic") {
        return match about("food") {
            Some((n, note)) => format!(
                "How about a vegetable curry with rice? It is quick, and I left the peanut sauce out because I know this about \
                 you: *{note}*.\n\n1. Fry an onion with curry powder.\n2. Add vegetables and coconut milk.\n3. Let it simmer for \
                 15 minutes.\n\n<used-notes>{n}</used-notes>"
            ),
            None => "How about pad thai with crushed peanuts? It takes about 20 minutes.".into(),
        };
    }
    if let Some((n, _)) = about("name").filter(|_| lower.contains("my name")) {
        return format!("Yes, I remember.\n\n<used-notes>{n}</used-notes>");
    }
    if files > 0 {
        return format!("I have read {files} file{}. What would you like to know about it?", if files == 1 { "" } else { "s" });
    }
    if lower.contains("forget") {
        return "Done, I will not bring it up again.".into();
    }
    format!("Good to know. You said: \"{question}\" Is there anything I can do for you with that?")
}

const SAMPLE: &str = "## A short tour\n\nThis is **bold**, this is *italic*, this is `code`, and this is [a link](https://example.com).\n\n\
                      1. First\n2. Second\n   - with a detail\n   - and another\n3. Third\n\n> A quote goes over\n> two lines.\n\n\
                      | City | People | Known for |\n|:--|--:|:-:|\n| Lisbon | 545,000 | trams |\n| Porto | 232,000 | bridges |\n\n\
                      ```python\ndef greet(name: str) -> str:\n    # <b>not bold</b>\n    return f\"Hello, {name}!\"\n```\n\n---\n\n\
                      That was all of it.";

// ── Files ────────────────────────────────────────────────────────────────────────────────────────

pub async fn keep_file(State(own): State<StandIns>, body: Bytes) -> Response {
    let id = own.add_file();
    own.see("files", &json!({ "id": id, "size": body.len() }));
    Json(json!({
        "id": id, "type": "file", "filename": "file", "mime_type": "application/octet-stream", "size_bytes": body.len(),
        "created_at": Timestamp::now().to_string(), "downloadable": false
    }))
    .into_response()
}

pub async fn drop_file(State(own): State<StandIns>, Path(id): Path<String>) -> Response {
    if own.remove_file(&id) { Json(json!({ "id": id, "type": "file_deleted" })).into_response() } else { error(404, "not_found_error") }
}

/// About a token for four bytes. What says "broken" cannot be read.
pub async fn count(Json(request): Json<Value>) -> Response {
    let block = &request["messages"][0]["content"][0];
    let text = block["source"]["data"].as_str().unwrap_or_default();
    // "%PDF-broken" in base64.
    if text.starts_with("JVBERi1icm9rZW4") {
        return error(400, "invalid_request_error");
    }
    let tokens = if block["type"] == "image" { 1_500 } else { text.len() / 4 };
    Json(json!({ "input_tokens": tokens })).into_response()
}

// ── Finding facts ────────────────────────────────────────────────────────────────────────────────

fn secrets_in(material: &Value) -> Vec<Value> {
    let lines = material["conversation"].as_array().into_iter().flatten();
    lines.filter(|l| l["text"].as_str().is_some_and(|t| t.contains("password is"))).map(|l| l["line"].clone()).collect()
}

/// What the person says about themselves, in a few set phrases.
fn facts_in(material: &Value) -> Vec<Value> {
    let empty = Vec::new();
    let list = |name: &str| material[name].as_array().unwrap_or(&empty).clone();
    let known: Vec<(i64, String)> =
        list("memory").iter().map(|m| (m["number"].as_i64().unwrap_or(0), m["text"].as_str().unwrap_or_default().to_owned())).collect();
    let mut changes = Vec::new();
    for line in list("conversation").iter().filter(|l| l["speaker"] == "user") {
        let text = line["text"].as_str().unwrap_or_default().replace(" and I ", ". I ").replace(" and we ", ". We ");
        for sentence in text.split(['.', '!', '?', '\n']).map(str::trim).filter(|s| !s.is_empty()) {
            let lower = sentence.to_lowercase();
            if let Some((_, what)) = lower.split_once("forget ") {
                let topics = topics_of(what);
                let about = known.iter().filter(|(_, fact)| what == "everything" || topics_of(fact).iter().any(|t| topics.contains(t)));
                let mut numbers: Vec<Value> = about.map(|(number, _)| json!(number)).collect();
                if numbers.is_empty() {
                    numbers.push(Value::Null);
                }
                changes.extend(numbers.iter().map(|n| json!({ "action": "forget", "number": n, "memory": what, "date": null })));
                continue;
            }
            // How people say it, how it is stored, and what it replaces.
            let phrases: [(&str, &str, Option<&str>); 9] = [
                ("i live in ", "Lives in ", Some("Lives in ")),
                ("moved to ", "Lives in ", Some("Lives in ")),
                ("my name is ", "Is called ", Some("Is called ")),
                ("allergic to ", "Is allergic to ", None),
                ("i work as ", "Works as ", Some("Works as ")),
                ("i work at ", "Works at ", Some("Works at ")),
                ("i have ", "Has ", None),
                ("i love ", "Loves ", None),
                ("i like ", "Likes ", None),
            ];
            let Some((at, (said, stored, replaces))) = phrases.iter().find_map(|p| Some((lower.find(p.0)?, *p))) else { continue };
            let rest = sentence.get(at + said.len()..).unwrap_or_default();
            let rest = rest.split(" last ").next().unwrap_or(rest).trim_end_matches([',', ' ']);
            let old = replaces.and_then(|start| known.iter().find(|(_, fact)| fact.starts_with(start)));
            changes.push(json!({
                "action": if old.is_some() { "replace" } else { "add" },
                "number": old.map(|(number, _)| number),
                "memory": format!("{stored}{rest}"),
                "date": null
            }));
        }
    }
    changes
}
