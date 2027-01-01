//! Stand-ins for the services Clude uses, for tests and for trying things out without any account.
//! They are simple on purpose, see each of them.

mod claude;
pub mod gateway;
pub mod privy;
pub mod stripe;
mod vectors;

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::StatusCode,
    routing::{delete, get, post},
};
use serde_json::{Value, json};
use tokio::net::TcpListener;

pub use self::claude::Step;

#[derive(Clone)]
pub struct StandIns {
    /// Where they listen. Each service has its own folder: `/claude`, `/vectors`, `/gateway`, `/privy`, `/stripe`.
    pub url: String,
    pub privy: Arc<privy::Desk>,
    pub bank: stripe::Bank,
    memory: Arc<Mutex<Memory>>,
}

#[derive(Default)]
struct Memory {
    published: HashMap<String, Value>,
    seen: Vec<(&'static str, Value)>,
    planned: VecDeque<Planned>,
    planned_dreams: VecDeque<Planned>,
    speeches: VecDeque<Vec<Step>>,
    /// The pause between two pieces of an answer in the chat.
    typing: Duration,
    files: HashSet<String>,
    files_ever: usize,
}

/// What Claude finds in the next conversation, or answers next while it dreams, instead of what it would
/// answer by itself.
#[derive(Clone)]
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
        let own = Self { url, privy: Arc::default(), bank: stripe::Bank::default(), memory: Arc::default() };
        let router = Router::new()
            .route("/claude/v1/messages", post(claude::answer))
            .route("/claude/v1/messages/count_tokens", post(claude::count))
            .route("/claude/v1/files", post(claude::keep_file))
            .route("/claude/v1/files/{id}", delete(claude::drop_file))
            .route("/vectors", post(vectors::answer))
            .route("/gateway/v1/messages", post(gateway::claude))
            .route("/gateway/v1/embeddings", post(gateway::vectors))
            .route("/privy/api/v1/apps/{app}/jwks.json", get(privy::keys))
            .nest("/privy/api/v1", privy::routes())
            .route("/privy/v1/users/{id}", get(privy::user).delete(privy::delete_user))
            .nest("/stripe", stripe::routes())
            .route("/apps/{name}", get(published))
            .layer(DefaultBodyLimit::max(40_000_000))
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

    pub fn plan_a_dream(&self, planned: Planned) {
        self.memory.lock().unwrap().planned_dreams.push_back(planned);
    }

    fn planned_dream(&self) -> Option<Planned> {
        self.memory.lock().unwrap().planned_dreams.pop_front()
    }

    /// How Claude answers the next message in the chat.
    pub fn say(&self, steps: impl IntoIterator<Item = Step>) {
        self.memory.lock().unwrap().speeches.push_back(steps.into_iter().collect());
    }

    fn next_speech(&self) -> Option<Vec<Step>> {
        self.memory.lock().unwrap().speeches.pop_front()
    }

    #[allow(dead_code, reason = "for looking at it with a browser, see examples/stand-ins.rs")]
    pub fn type_slowly(&self, pause: Duration) {
        self.memory.lock().unwrap().typing = pause;
    }

    fn typing(&self) -> Duration {
        self.memory.lock().unwrap().typing
    }

    fn add_file(&self) -> String {
        let mut memory = self.memory.lock().unwrap();
        memory.files_ever += 1;
        let id = format!("file_{}", memory.files_ever);
        memory.files.insert(id.clone());
        id
    }

    pub fn remove_file(&self, id: &str) -> bool {
        self.memory.lock().unwrap().files.remove(id)
    }

    fn has_file(&self, id: &str) -> bool {
        self.memory.lock().unwrap().files.contains(id)
    }

    pub fn files(&self) -> usize {
        self.memory.lock().unwrap().files.len()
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
