//! Stand-ins for the services Clude uses, for tests and for trying things out without any account.
//! They are simple on purpose: "Claude" knows a handful of sentences, and texts count as similar when
//! they share words or words of the same topic.

use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;

#[derive(Clone)]
pub struct StandIns {
    /// Where they listen. Each service has its own folder: `/claude`, `/vectors`.
    pub url: String,
    memory: Arc<Mutex<Memory>>,
}

#[derive(Default)]
struct Memory {
    seen: Vec<(&'static str, Value)>,
    planned: VecDeque<Planned>,
}

/// What Claude says next, instead of what it would think of itself.
pub struct Planned {
    pub wait: Duration,
    pub status: u16,
    pub answer: Value,
}

impl Planned {
    /// These changes, as an answer to a conversation.
    pub fn changes(changes: Value) -> Self {
        Self::text(&json!({ "changes": changes }).to_string())
    }

    pub fn text(text: &str) -> Self {
        Self { wait: Duration::ZERO, status: 200, answer: message(HELPER, text, "end_turn") }
    }

    pub fn stopped(reason: &str) -> Self {
        Self { wait: Duration::ZERO, status: 200, answer: message(HELPER, "", reason) }
    }

    pub fn failed(status: u16) -> Self {
        let error = json!({ "type": "error", "error": { "type": "api_error", "message": "planned" } });
        Self { wait: Duration::ZERO, status, answer: error }
    }

    pub fn after(mut self, wait: Duration) -> Self {
        self.wait = wait;
        self
    }
}

const HELPER: &str = "claude-haiku-5-5";

impl StandIns {
    pub async fn start() -> Self {
        Self::on(TcpListener::bind("127.0.0.1:0").await.expect("a free port")).await
    }

    pub async fn on(listener: TcpListener) -> Self {
        let url = format!("http://{}", listener.local_addr().expect("an address"));
        let own = Self { url, memory: Arc::default() };
        let router = Router::new()
            .route("/claude/v1/messages", post(claude))
            .route("/vectors", post(vectors))
            .with_state(own.clone());
        tokio::spawn(async move { axum::serve(listener, router).await });
        own
    }

    pub fn plan(&self, planned: Planned) {
        self.memory.lock().unwrap().planned.push_back(planned);
    }

    /// What a service was sent so far.
    pub fn seen(&self, service: &str) -> Vec<Value> {
        self.memory.lock().unwrap().seen.iter().filter(|(name, _)| *name == service).map(|(_, v)| v.clone()).collect()
    }

    fn see(&self, service: &'static str, request: &Value) {
        self.memory.lock().unwrap().seen.push((service, request.clone()));
    }
}

// ── Claude ───────────────────────────────────────────────────────────────────────────────────────

fn message(model: &str, text: &str, stop_reason: &str) -> Value {
    json!({
        "id": "msg_1", "type": "message", "role": "assistant", "model": model,
        "content": [{ "type": "thinking", "thinking": "", "signature": "x" }, { "type": "text", "text": text }],
        "stop_reason": stop_reason, "stop_sequence": null,
        "usage": { "input_tokens": 100, "output_tokens": 20, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0 }
    })
}

async fn claude(State(own): State<StandIns>, Json(request): Json<Value>) -> Response {
    own.see("claude", &request);
    let planned = own.memory.lock().unwrap().planned.pop_front();
    if let Some(planned) = planned {
        tokio::time::sleep(planned.wait).await;
        return (StatusCode::from_u16(planned.status).unwrap(), Json(planned.answer)).into_response();
    }
    let model = request["model"].as_str().unwrap_or_default();
    let changes = facts_in(&serde_json::from_str(last_text(&request)).unwrap_or_default());
    Json(message(model, &json!({ "changes": changes }).to_string(), "end_turn")).into_response()
}

fn last_text(request: &Value) -> &str {
    let content = &request["messages"].as_array().and_then(|m| m.last()).unwrap_or(&Value::Null)["content"];
    content.as_str().or_else(|| content.as_array()?.last()?["text"].as_str()).unwrap_or_default()
}

/// What the person says about themselves, in a few set phrases.
fn facts_in(material: &Value) -> Vec<Value> {
    let empty = Vec::new();
    let list = |name: &str| material[name].as_array().unwrap_or(&empty).clone();
    let known: Vec<(i64, String)> = list("memory")
        .iter()
        .map(|m| (m["number"].as_i64().unwrap_or(0), m["text"].as_str().unwrap_or_default().to_owned()))
        .collect();
    let mut changes = Vec::new();
    for line in list("conversation").iter().filter(|l| l["speaker"] == "user") {
        let text = line["text"].as_str().unwrap_or_default().replace(" and I ", ". I ").replace(" and we ", ". We ");
        for sentence in text.split(['.', '!', '?', '\n']).map(str::trim).filter(|s| !s.is_empty()) {
            let lower = sentence.to_lowercase();
            if let Some((_, what)) = lower.split_once("forget ") {
                let topics = topics_of(what);
                for (number, _) in known.iter().filter(|(_, fact)| topics_of(fact).iter().any(|t| topics.contains(t))) {
                    changes.push(json!({ "action": "forget", "number": number, "memory": "", "date": null }));
                }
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

// ── Vectors ──────────────────────────────────────────────────────────────────────────────────────

const SIZE: usize = 1024;
const TOPICS: &[(&str, &str)] = &[
    ("home", "live lives living moved city town berlin lisbon porto where home"),
    ("food", "allergic allergy allergies peanut peanuts cook cooking eat food dinner dish"),
    ("work", "work works job engineer doctor nurse company"),
    ("pets", "dog dogs cat cats pet pets"),
];
const EMPTY_WORDS: &str = "a an and are as at be do does for from has have i in is it me my not of on or should that the their them \
                           there they this to was we what when who with you your person please everything about";

fn topics_of(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty() && !EMPTY_WORDS.split_whitespace().any(|w| w == *word))
        .map(|word| {
            let topic = TOPICS.iter().find(|(_, words)| words.split_whitespace().any(|w| w == word));
            topic.map_or_else(|| word.to_owned(), |(topic, _)| (*topic).to_owned())
        })
        .collect()
}

pub fn vector_of(text: &str) -> Vec<f32> {
    let mut vector = vec![0.0_f32; SIZE];
    vector[0] = 0.1;
    for topic in topics_of(text) {
        let place = topic.bytes().fold(7_usize, |hash, byte| hash.wrapping_mul(31).wrapping_add(byte.into()));
        vector[1 + place % (SIZE - 1)] += 1.0;
    }
    let length = vector.iter().map(|n| n * n).sum::<f32>().sqrt();
    vector.iter().map(|n| n / length).collect()
}

async fn vectors(State(own): State<StandIns>, Json(request): Json<Value>) -> Json<Value> {
    own.see("vectors", &request);
    let texts = request["input"].as_array().cloned().unwrap_or_default();
    // Backwards, because the real service does not promise an order either.
    let data: Vec<Value> = texts
        .iter()
        .enumerate()
        .rev()
        .map(|(index, text)| json!({ "index": index, "embedding": vector_of(text.as_str().unwrap_or_default()) }))
        .collect();
    Json(json!({ "data": data }))
}
