//! What Clude knows about people: learns from conversations, finds, corrects and forgets.

pub mod check;
pub mod instructions;
mod pieces;
pub mod reader;
mod store;
pub mod text;
mod turns;
pub mod vectors;

use std::time::Duration;

use jiff::{Timestamp, civil::Date};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{sync::OnceCell, time::Instant};
use uuid::Uuid;

pub use self::store::Before;
use self::{
    check::Change,
    pieces::lookup_pieces,
    reader::{Question, Reader},
    store::Store,
    turns::Turns,
    vectors::Vectors,
};
use crate::{db::Db, models::Spent};

/// How many known facts are shown to the model next to a new conversation, and how long they are together.
const KNOWN_MAX: i32 = 40;
const KNOWN_LENGTH: usize = 16_000;
/// How many facts the chat looks up for one answer: those closest to the question, and the basics. And
/// how long they are together, because every one of them costs something with every answer.
const CLOSEST: i32 = 16;
const BASICS: i32 = 8;
const RECALLED_LENGTH: usize = 10_000;
/// The basics are what fits this best. They help with almost anything, but the question does not ask for
/// them: a letter is signed with a name, a recipe leaves out what somebody is allergic to.
const ABOUT: &str = "The person's name, home, family, work, languages, health and allergies, and how they want to be answered";
/// How often the model looks at further facts when somebody wants a lot forgotten.
const ROUNDS_MAX: usize = 10;
/// After this long the model has to be done. Callers wait a minute, then they would send the add again.
const PATIENCE: Duration = Duration::from_secs(45);

/// The account holder's own memory, shared by the chat and all apps they connect. Begins with a
/// space, which no id from outside may do, so nobody can ask for it by name.
pub const ME: &str = " me";

#[derive(Debug, thiserror::Error)]
pub enum MemoryError {
    /// A service we depend on (model, vectors, database) did not answer properly. Trying again helps.
    #[error("{0}")]
    Unavailable(&'static str),
    /// Too much is already waiting for this one person.
    #[error("{0}")]
    Busy(&'static str),
    /// Trying again does not help.
    #[error("The model declined to read this conversation")]
    Declined,
    /// More facts than fit in one answer.
    #[error("{0}")]
    TooLong(&'static str),
    #[error("The storage of this plan is full")]
    StorageFull,
    #[error("Another memory of this person already says exactly this")]
    Duplicate,
    /// This server was started without a model, so it cannot learn from conversations.
    #[error("Learning from conversations is not set up on this server")]
    NotSetUp,
}

/// Whose memory this is. An empty text means "not given".
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Names {
    /// The developer's own id for the person, or `ME`.
    pub user: String,
    pub agent: String,
    pub app: String,
    /// One conversation or session.
    pub run: String,
}

impl Names {
    pub fn me() -> Self {
        Self { user: ME.into(), ..Self::default() }
    }
}

/// Which memories an id may lead to. What a developer's server asks for never leads to what the
/// developer has told Clude about themselves, and the other way round.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Whose {
    /// The account holder's own, see `ME`.
    Mine,
    /// All others in the account.
    Theirs,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    User,
    Assistant,
}

impl Role {
    pub fn name(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Assistant => "assistant",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Message {
    pub role: Role,
    pub content: String,
    /// Who spoke, when a conversation has more than two people.
    pub name: Option<String>,
}

impl Message {
    pub fn user(content: &str) -> Self {
        Self { role: Role::User, content: content.into(), name: None }
    }

    pub fn assistant(content: &str) -> Self {
        Self { role: Role::Assistant, content: content.into(), name: None }
    }
}

/// Written out the way developers get to see it.
#[derive(Clone, Debug, Serialize)]
pub struct Memory {
    pub id: Uuid,
    pub memory: String,
    pub user_id: Option<String>,
    pub agent_id: Option<String>,
    pub app_id: Option<String>,
    pub run_id: Option<String>,
    /// The day the fact happened or began, when the conversation said so.
    pub event_date: Option<Date>,
    pub metadata: Value,
    #[serde(skip)]
    pub source: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// A fact already stored, as shown to the model that compares it with a new conversation.
#[derive(Clone, Debug)]
pub struct Known {
    pub id: Uuid,
    pub memory: String,
    pub event_date: Option<Date>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Event {
    Add,
    Update,
    Delete,
    /// It was there already.
    None,
}

impl Event {
    fn named(name: &str) -> Self {
        match name {
            "ADD" => Self::Add,
            "UPDATE" => Self::Update,
            "DELETE" => Self::Delete,
            _ => Self::None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Applied {
    pub id: Uuid,
    pub event: Event,
    pub memory: Option<String>,
    pub previous_memory: Option<String>,
    pub event_date: Option<Date>,
    /// The day of the text that was replaced or deleted, if it had one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_event_date: Option<Date>,
}

#[derive(Debug, Serialize)]
pub struct Version {
    pub event: Event,
    pub memory: String,
    pub previous_memory: Option<String>,
    pub at: Timestamp,
}

#[derive(Debug, Serialize)]
pub struct Person {
    pub user_id: String,
    pub memories: i64,
    pub last_added_at: Timestamp,
}

/// Something to learn from.
pub struct Lesson {
    pub names: Names,
    pub conversation: Vec<Message>,
    pub how: How,
    /// An object.
    pub metadata: Value,
    /// Which door it came through, see the column in the database.
    pub source: String,
    /// When the call began, by the clock of the database. What was deleted since stays deleted.
    pub since: Timestamp,
}

pub enum How {
    /// Let the model find the facts.
    Read {
        /// The day of the conversation where it took place.
        day: Date,
        /// Extra rules.
        instructions: Option<String>,
    },
    /// Store every message word for word, with the day it is about if that is known.
    Keep { event_date: Option<Date> },
}

pub struct Search<'a> {
    pub names: &'a Names,
    pub query: &'a str,
    pub filter: Filter,
    pub limit: i32,
    pub min_score: f64,
}

/// Which memories are wanted. What is not given does not matter.
#[derive(Clone, Debug, Default)]
pub struct Filter {
    /// Their metadata contains this.
    pub metadata: Option<Value>,
    /// Not older than this. Only for lists.
    pub since: Option<Timestamp>,
    /// These are only for programs written for the old API, see `http/cortex.rs`: of one of these types,
    /// with at least one of these tags, at least this important.
    pub types: Option<Vec<String>>,
    pub tags: Option<Vec<String>>,
    pub importance: Option<f64>,
}

impl Filter {
    /// Then the memories have to be looked through one by one, and an index does not help.
    pub fn looks_inside(&self) -> bool {
        self.metadata.is_some() || self.types.is_some() || self.tags.is_some() || self.importance.is_some()
    }
}

pub struct Engine {
    store: Store,
    reader: Option<Reader>,
    vectors: Option<Vectors>,
    /// The vector of `ABOUT`, which is always the same.
    about: OnceCell<Vec<f32>>,
    turns: Turns,
}

impl Engine {
    pub fn new(db: Db, reader: Option<Reader>, vectors: Option<Vectors>) -> Self {
        Self { store: Store { db }, reader, vectors, about: OnceCell::new(), turns: Turns::default() }
    }

    /// Whether there is a model that finds the facts in a conversation.
    pub fn can_read(&self) -> bool {
        self.reader.is_some()
    }

    /// Store what is new, replace what is outdated, forget what was asked. `spent` counts what the
    /// model used, also when the lesson fails in the end.
    ///
    /// Run it in a task of its own: when a caller hangs up, the work is finished all the same.
    pub async fn learn(&self, account: Uuid, lesson: &Lesson, spent: &mut Spent) -> Result<Vec<Applied>, MemoryError> {
        if let How::Keep { event_date } = lesson.how {
            return self.keep(account, lesson, event_date).await;
        }
        let reader = self.reader.as_ref().ok_or(MemoryError::NotSetUp)?;
        let deadline = Instant::now() + PATIENCE;
        let late = || MemoryError::Busy("The adds before this one took too long. Try again in a few seconds");

        let Names { user, agent, app, run } = &lesson.names;
        let who = if user.is_empty() { json!(["", agent, app, run]) } else { json!([user]) }.to_string();
        let _place = tokio::time::timeout_at(deadline, self.turns.wait((account, who.clone()))).await.map_err(|_| late())??;

        // Another copy of this program may be busy with the same person.
        let holder = Uuid::new_v4();
        while !self.store.take_turn(account, &who, holder).await? {
            if Instant::now() > deadline {
                return Err(late());
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        let learned = self.learn_in_turn(account, lesson, reader, deadline, spent).await;
        if let Err(error) = self.store.end_turn(account, &who, holder).await {
            tracing::warn!(%error, "a turn was not given back and will run out by itself");
        }
        learned
    }

    async fn learn_in_turn(
        &self,
        account: Uuid,
        lesson: &Lesson,
        reader: &Reader,
        deadline: Instant,
        spent: &mut Spent,
    ) -> Result<Vec<Applied>, MemoryError> {
        let How::Read { day, instructions } = &lesson.how else { return Ok(Vec::new()) };
        let mut applied = Vec::new();
        for round in 1.. {
            let (known, more) = self.what_is_known(account, lesson).await?;
            let question = Question {
                conversation: &lesson.conversation,
                known: &known,
                day: *day,
                about_a_person: !lesson.names.user.is_empty(),
                instructions: instructions.as_deref(),
            };
            let proposed = tokio::time::timeout_at(deadline, reader.find_facts(&question, spent))
                .await
                .map_err(|_| MemoryError::Unavailable("The model that reads conversations did not answer in time"))??;
            let mut changes = check::check(&proposed, &known)?;
            if round > 1 {
                changes.retain(|c| matches!(c, Change::Forget { .. }));
            }
            let forgets = changes.iter().any(|c| matches!(c, Change::Forget { .. }));
            applied.extend(self.write(account, lesson, &changes, &known).await?);

            // "Forget everything about my health" can also be about facts that were not shown yet.
            if !more || !forgets {
                break;
            }
            if round == ROUNDS_MAX {
                return Err(MemoryError::TooLong(
                    "There is more to forget than one add can do. Delete everything about the person instead",
                ));
            }
        }
        Ok(applied)
    }

    async fn write(&self, account: Uuid, lesson: &Lesson, changes: &[Change], known: &[Known]) -> Result<Vec<Applied>, MemoryError> {
        if changes.is_empty() {
            return Ok(Vec::new());
        }
        let texts: Vec<&str> = changes
            .iter()
            .filter_map(|c| match c {
                Change::Add { memory, .. } | Change::Replace { memory, .. } => Some(memory.as_str()),
                Change::Forget { .. } => None,
            })
            .collect();
        let vectors = self.stored_vectors(&texts).await?;
        let mut places = 0..;
        let mut place = || if vectors.is_empty() { None } else { places.next() };
        let written = changes
            .iter()
            .map(|change| match change {
                Change::Forget { target } => json!({ "op": "forget", "id": known[*target].id }),
                Change::Add { memory, date } => {
                    json!({ "op": "add", "memory": memory, "event_date": date, "metadata": lesson.metadata, "vector": place() })
                }
                Change::Replace { target, memory, date } => json!({
                    "op": "replace", "id": known[*target].id, "seen": known[*target].memory,
                    "memory": memory, "event_date": date, "metadata": lesson.metadata, "vector": place()
                }),
            })
            .collect();
        self.store.apply(account, &lesson.names, written, vectors, &lesson.source, lesson.since).await
    }

    async fn keep(&self, account: Uuid, lesson: &Lesson, date: Option<Date>) -> Result<Vec<Applied>, MemoryError> {
        let changes: Vec<Change> = lesson
            .conversation
            .iter()
            .map(|m| m.content.trim())
            .filter(|text| !text.is_empty())
            .map(|text| Change::Add { memory: text.into(), date })
            .collect();
        self.write(account, lesson, &changes, &[]).await
    }

    /// Everything known about the person when that is little, otherwise what is closest to the conversation.
    async fn what_is_known(&self, account: Uuid, lesson: &Lesson) -> Result<(Vec<Known>, bool), MemoryError> {
        let newest = limited(self.store.known(account, &lesson.names, KNOWN_MAX, Vec::new()).await?);
        let Some(vectors) = self.vectors.as_ref().filter(|_| newest.1) else { return Ok(newest) };
        let pieces = lookup_pieces(&lesson.conversation);
        let near = vectors.of_stored(&pieces.iter().map(String::as_str).collect::<Vec<_>>()).await?;
        Ok(limited(self.store.known(account, &lesson.names, KNOWN_MAX, near).await?))
    }

    /// Gives some of the memories that were brought over their vectors. false when all have one.
    pub async fn fill_in_vectors(&self, account: Uuid) -> Result<bool, MemoryError> {
        let Some(vectors) = &self.vectors else { return Ok(false) };
        let memories = self.store.without_vector(account, 100).await?;
        // Together not more than the services take at once, in any alphabet.
        let mut bytes = 0;
        let some = memories.iter().take_while(|(_, text)| {
            bytes += text.len();
            bytes <= 200_000
        });
        let (ids, texts): (Vec<Uuid>, Vec<&str>) = some.map(|(id, text)| (*id, text.as_str())).unzip();
        if ids.is_empty() {
            return Ok(false);
        }
        let numbers = vectors.of_stored(&texts).await?;
        self.store.set_vectors(ids, numbers).await?;
        Ok(true)
    }

    async fn stored_vectors(&self, texts: &[&str]) -> Result<Vec<f32>, MemoryError> {
        match &self.vectors {
            Some(vectors) => vectors.of_stored(texts).await,
            None => Ok(Vec::new()),
        }
    }

    /// The memories that best answer a question, with a score from 0 to 1.
    pub async fn search(&self, account: Uuid, search: Search<'_>) -> Result<Vec<(Memory, f64)>, MemoryError> {
        let vector = match &self.vectors {
            Some(vectors) => Some(vectors.of_question(search.query).await?),
            None => None,
        };
        self.store.search(account, &search, vector).await
    }

    /// What to keep in mind while answering the account holder: what is closest to the question, then the
    /// basics about them. Without a question only those.
    pub async fn recall(&self, account: Uuid, question: &str) -> Result<Vec<Memory>, MemoryError> {
        let me = Names::me();
        let find = async |query: &str, vector: Option<Vec<f32>>, limit: i32| {
            self.store.search(account, &Search { names: &me, query, filter: Filter::default(), limit, min_score: 0.0 }, vector).await
        };
        let closest = async {
            if question.trim().is_empty() {
                return Ok(Vec::new());
            }
            let vector = match &self.vectors {
                Some(vectors) => Some(vectors.of_question(question).await?),
                None => None,
            };
            find(question, vector, CLOSEST).await
        };
        let basics = async {
            let vector = match &self.vectors {
                Some(vectors) => Some(self.about.get_or_try_init(|| vectors.of_question(ABOUT)).await?.clone()),
                None => None,
            };
            find(ABOUT, vector, BASICS).await
        };
        let (closest, basics) = tokio::try_join!(closest, basics)?;
        let mut found: Vec<Memory> = Vec::new();
        let mut room = RECALLED_LENGTH;
        for (memory, _) in closest.into_iter().chain(basics) {
            let length = text::length(&memory.memory);
            if length <= room && found.iter().all(|m| m.id != memory.id) {
                room -= length;
                found.push(memory);
            }
        }
        Ok(found)
    }

    /// Undo one change to the account holder's memory. false when the memory says something else by now,
    /// or is gone: then nothing is touched.
    pub async fn take_back(&self, account: Uuid, done: &Applied) -> Result<bool, MemoryError> {
        let now = self.get(account, Whose::Mine, done.id).await?;
        let unchanged = now.is_some_and(|m| Some(&m.memory) == done.memory.as_ref());
        let old = || json!({ "memory": done.previous_memory, "event_date": done.previous_event_date, "vector": null });
        let mut change = match done.event {
            Event::Add if unchanged => json!({ "op": "forget", "id": done.id }),
            Event::Update if unchanged => {
                let mut change = old();
                (change["op"], change["id"], change["seen"]) = ("replace".into(), json!(done.id), json!(done.memory));
                change
            }
            Event::Delete if done.previous_memory.is_some() => {
                let mut change = old();
                change["op"] = "add".into();
                change
            }
            _ => return Ok(false),
        };
        let texts: Vec<&str> = done.previous_memory.as_deref().filter(|_| done.event != Event::Add).into_iter().collect();
        let vectors = self.stored_vectors(&texts).await?;
        if !vectors.is_empty() {
            change["vector"] = 0.into();
        }
        let applied = self.store.apply(account, &Names::me(), vec![change], vectors, "you", Timestamp::now()).await?;
        Ok(!applied.is_empty())
    }

    pub async fn list(
        &self,
        account: Uuid,
        names: &Names,
        filter: &Filter,
        limit: i32,
        before: Option<Before>,
    ) -> Result<Vec<Memory>, MemoryError> {
        self.store.list(account, names, filter, limit, before).await
    }

    pub async fn get(&self, account: Uuid, whose: Whose, id: Uuid) -> Result<Option<Memory>, MemoryError> {
        Ok(self.store.some(account, whose, vec![id]).await?.pop())
    }

    /// Those that exist, in any order.
    pub async fn some(&self, account: Uuid, whose: Whose, ids: Vec<Uuid>) -> Result<Vec<Memory>, MemoryError> {
        self.store.some(account, whose, ids).await
    }

    pub async fn history(&self, account: Uuid, whose: Whose, id: Uuid) -> Result<Option<Vec<Version>>, MemoryError> {
        self.store.history(account, whose, id).await
    }

    /// Nothing comes back when there is no such memory.
    pub async fn update(
        &self,
        account: Uuid,
        whose: Whose,
        id: Uuid,
        text: Option<&str>,
        metadata: Option<&Value>,
    ) -> Result<Option<Memory>, MemoryError> {
        let mut vector = None;
        if let Some(text) = text {
            // A vector costs money, so look first whether there is something to change.
            if self.get(account, whose, id).await?.is_none() {
                return Ok(None);
            }
            vector = Some(self.stored_vectors(&[text]).await?).filter(|v| !v.is_empty());
        }
        if !self.store.update(account, whose, id, text, vector, metadata).await? {
            return Ok(None);
        }
        self.get(account, whose, id).await
    }

    pub async fn delete(&self, account: Uuid, whose: Whose, id: Uuid) -> Result<bool, MemoryError> {
        self.store.delete(account, whose, id).await
    }

    /// Delete everything about one person (or one agent, app or run without a person). A lesson that
    /// began earlier does not bring any of it back, see `wipes` in the database.
    pub async fn wipe(&self, account: Uuid, names: &Names) -> Result<i32, MemoryError> {
        self.store.wipe(account, names).await
    }

    pub async fn people(&self, account: Uuid, after: &str, limit: i32) -> Result<Vec<Person>, MemoryError> {
        self.store.people(account, after, limit).await
    }
}

/// As many as fit into one question to the model. Long texts would make every add expensive.
fn limited((known, more): (Vec<Known>, bool)) -> (Vec<Known>, bool) {
    let all = known.len();
    let mut room = KNOWN_LENGTH;
    let fitting: Vec<Known> = known
        .into_iter()
        .filter(|k| {
            let length = text::length(&k.memory);
            let fits = length <= room;
            if fits {
                room -= length;
            }
            fits
        })
        .collect();
    let more = more || fitting.len() < all;
    (fitting, more)
}
