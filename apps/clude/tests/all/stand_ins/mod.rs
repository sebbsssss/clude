//! Stand-ins for the services Clude uses, for tests and for trying things out without any account.
//! They are simple on purpose, see each of them.

mod claude;
pub mod privy;
mod vectors;

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::{get, post},
};
use serde_json::{Value, json};
use tokio::net::TcpListener;

#[derive(Clone)]
pub struct StandIns {
    /// Where they listen. Each service has its own folder: `/claude`, `/vectors`, `/privy`.
    pub url: String,
    pub privy: Arc<privy::Desk>,
    memory: Arc<Mutex<Memory>>,
}

#[derive(Default)]
struct Memory {
    published: HashMap<String, Value>,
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
        Self { wait: Duration::ZERO, status: 200, answer: claude::message(HELPER, text, "end_turn") }
    }

    pub fn stopped(reason: &str) -> Self {
        Self { wait: Duration::ZERO, status: 200, answer: claude::message(HELPER, "", reason) }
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
        let own = Self { url, privy: Arc::default(), memory: Arc::default() };
        let router = Router::new()
            .route("/claude/v1/messages", post(claude::answer))
            .route("/vectors", post(vectors::answer))
            .route("/privy/api/v1/apps/{app}", get(privy::about))
            .route("/privy/api/v1/apps/{app}/jwks.json", get(privy::keys))
            .nest("/privy/api/v1", privy::routes())
            .route("/apps/{name}", get(published))
            .with_state(own.clone());
        tokio::spawn(async move { axum::serve(listener, router).await });
        own
    }

    pub fn plan(&self, planned: Planned) {
        self.memory.lock().unwrap().planned.push_back(planned);
    }

    fn planned(&self) -> Option<Planned> {
        self.memory.lock().unwrap().planned.pop_front()
    }

    /// What a service was sent so far.
    pub fn seen(&self, service: &str) -> Vec<Value> {
        self.memory.lock().unwrap().seen.iter().filter(|(name, _)| *name == service).map(|(_, v)| v.clone()).collect()
    }

    /// An app describes itself at `/apps/{name}`.
    pub fn publish(&self, name: &str, description: Value) {
        self.memory.lock().unwrap().published.insert(name.into(), description);
    }

    fn see(&self, service: &'static str, request: &Value) {
        self.memory.lock().unwrap().seen.push((service, request.clone()));
    }
}

async fn published(State(own): State<StandIns>, Path(name): Path<String>) -> Result<Json<Value>, StatusCode> {
    own.see("apps", &json!(name));
    own.memory.lock().unwrap().published.get(&name).cloned().map(Json).ok_or(StatusCode::NOT_FOUND)
}
