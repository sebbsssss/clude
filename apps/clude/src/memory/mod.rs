//! What Clude knows about people: learns from conversations, finds, corrects and forgets.
//!
//! There are two layers. Memories are short facts, always as they are now: somebody moves, and the old address
//! is replaced. Passages are what was said itself, word for word, with its date: they answer what nobody
//! thought worth noting. Dreams are neither: they are guesses about what some of the facts mean together.

pub mod check;
mod dreams;
pub mod instructions;
mod passages;
mod pieces;
pub mod reader;
mod store;
pub mod text;
pub mod vectors;

use std::time::Duration;

use jiff::{Timestamp, civil::Date, tz::TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{sync::OnceCell, time::Instant};
use uuid::Uuid;

use self::{
    check::Change,
    passages::{Passages, passages},
    pieces::lookup_pieces,
    reader::{Action, Question, Reader},
    store::Store,
    vectors::Vectors,
};
pub use self::{dreams::Dream, store::Before};
use crate::{db::Db, models::Spent, secrets::fingerprint};

/// How many known facts are shown to the model next to a new conversation, and how long they are together.
const KNOWN_MAX: i32 = 40;
const KNOWN_LENGTH: usize = 16_000;
/// How many facts the chat looks up for one answer: those closest to the question, and the basics. And
/// how long they are together, because every one of them costs something with every answer.
const CLOSEST: i32 = 16;
const BASICS: i32 = 8;
const RECALLED_LENGTH: usize = 10_000;
/// So many passages of earlier chats it gets besides, if they fit this well. Tried with 171 questions of
/// LongMemEval: for 144 of them the place with the answer is among these. Of the passages that have nothing
/// to do with a question, two in three fit less.
const SAID: i32 = 4;
const SAID_MIN_SCORE: f64 = 0.4;
/// So many dreams come along that rest on one of the few notes that fit the question best.
const DREAMS: usize = 3;
const BEST: usize = 5;
/// The basics are what fits this best. They help with almost anything, but the question does not ask for
/// them: a letter is signed with a name, a recipe leaves out what somebody is allergic to.
const ABOUT: &str = "The person's name, home, family, work, languages, health and allergies, and how they want to be answered";
/// How often the model looks at further facts when somebody wants a lot forgotten.
const ROUNDS_MAX: usize = 10;
/// After this long the model has to be done. Callers wait a minute, then they would send the add again.
const PATIENCE: Duration = Duration::from_secs(45);
/// How many adds may be under way for one person. The next one is asked to come back in a moment.
const IN_LINE_MAX: i32 = 5;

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
    /// The service that runs the model does not take this text. Trying again hardly helps.
    #[error("The model could not read this conversation")]
    Unreadable,
    /// More facts than fit in one answer.
    #[error("{0}")]
    TooLong(&'static str),
    #[error("The storage of this plan is full")]
    StorageFull,
    #[error("Another memory of this person already says exactly this")]
    Duplicate,
    #[error("A text must not contain the character U+0000")]
    Unstorable,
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
    /// One conversation or session. In the account holder's own memory: whom it is about, if not them.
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
    /// When the person said it, which can be long before it was stored.
    pub said_at: Timestamp,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// Something that was said, word for word. Written out the way developers get to see it.
#[derive(Clone, Debug, Serialize)]
pub struct Passage {
    pub id: Uuid,
    pub text: String,
    pub user_id: Option<String>,
    pub agent_id: Option<String>,
    pub app_id: Option<String>,
    pub run_id: Option<String>,
    pub metadata: Value,
    /// From our own chat: the answer it ends with.
    #[serde(skip)]
    pub message: Option<Uuid>,
    pub said_at: Timestamp,
    pub created_at: Timestamp,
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
    /// What it takes to bring back what was deleted. Nobody outside gets to see it.
    #[serde(default, skip_serializing)]
    pub was: Option<String>,
}

/// What a lesson has done, also when it could not be finished.
#[derive(Debug, Default)]
pub struct Report {
    pub applied: Vec<Applied>,
    /// So many new memories had no room in the storage of the plan.
    pub left_out: usize,
    /// So many passages of the conversation are kept.
    pub passages: usize,
    /// It held a password or the like, or the wish to have something forgotten.
    pub private: bool,
    /// What the models used.
    pub spent: Spent,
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
    pub passages: i64,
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
    /// When it was said: before that for old conversations. What was said later stays as it is.
    pub said: Timestamp,
}

pub enum How {
    /// Let the model find the facts.
    Read {
        /// The day of the conversation where it took place.
        day: Date,
        /// Extra rules.
        instructions: Option<String>,
        /// Whether what was said is kept itself, too.
        passages: bool,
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

/// What fits a question, the best first, with a score from 0 to 1.
#[derive(Debug, Default)]
pub struct Found {
    pub memories: Vec<(Memory, f64)>,
    pub passages: Vec<(Passage, f64)>,
}

/// What our own chat gets to see of the memory before it answers.
#[derive(Debug, Default)]
pub struct Recalled {
    pub notes: Vec<Memory>,
    /// With the numbers of the notes they rest on, counted from 1.
    pub dreams: Vec<(String, Vec<usize>)>,
    /// From earlier chats, word for word.
    pub said: Vec<Passage>,
}

impl Recalled {
    /// Their numbers, when there is room for all of them. Those that are there already are not added again.
    fn add(&mut self, notes: Vec<Memory>, room: &mut usize) -> Option<Vec<usize>> {
        let place = |all: &[Memory], id: Uuid| all.iter().position(|note| note.id == id);
        let new = notes.iter().filter(|note| place(&self.notes, note.id).is_none());
        *room = room.checked_sub(new.map(|note| text::length(&note.memory)).sum())?;
        let number = |note: Memory| {
            place(&self.notes, note.id).unwrap_or_else(|| {
                self.notes.push(note);
                self.notes.len() - 1
            }) + 1
        };
        Some(notes.into_iter().map(number).collect())
    }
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
    /// In the account holder's own memory: nothing that is about somebody else.
    pub about_me: bool,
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
}

impl Engine {
    pub fn new(db: Db, reader: Option<Reader>, vectors: Option<Vectors>) -> Self {
        Self { store: Store { db }, reader, vectors, about: OnceCell::new() }
    }

    /// Whether there is a model that finds the facts in a conversation.
    pub fn can_read(&self) -> bool {
        self.reader.is_some()
    }

    /// Whether the services this needs do their work. Changes nothing.
    pub async fn try_out(&self) -> Result<(), MemoryError> {
        let reader = self.reader.as_ref().ok_or(MemoryError::NotSetUp)?;
        let day = Timestamp::now().to_zoned_datetime(TimeZone::UTC).date();
        let conversation = [Message::user("I live in Lisbon.")];
        let question = Question { conversation: &conversation, known: &[], day, about_a_person: true, instructions: None };
        reader.find_facts(&question, &mut Spent::default()).await?;
        self.stored_vectors(&["Lives in Lisbon"], &mut Spent::default()).await.map(drop)
    }

    /// Store what is new, replace what is outdated, forget what was asked, and keep what was said if that is
    /// wanted. `report` is filled on the way, so it also says what was done and used when the lesson fails in
    /// the end.
    ///
    /// Run it in a task of its own: when a caller hangs up, the work is finished all the same.
    pub async fn learn(&self, account: Uuid, lesson: &Lesson, report: &mut Report) -> Result<(), MemoryError> {
        if let How::Keep { event_date } = lesson.how {
            return self.keep(account, lesson, event_date, report).await;
        }
        let reader = self.reader.as_ref().ok_or(MemoryError::NotSetUp)?;
        let deadline = Instant::now() + PATIENCE;
        let late = || MemoryError::Busy("The adds before this one took too long. Try again in a few seconds");

        // "I moved to Lisbon" followed a second later by "no, Porto" must be read in that order, and the
        // second must see what the first has stored. So all adds that may touch the same memories stand in
        // one line, see `known` in the database.
        let Names { user, agent, app, run } = &lesson.names;
        let who = if user.is_empty() || user == ME { json!([user, agent, app, run]) } else { json!([user]) };
        let Some((number, mut first)) = self.store.get_in_line(account, &fingerprint(&who.to_string()), IN_LINE_MAX).await? else {
            return Err(MemoryError::Busy("Too many adds are waiting for this one person. Try again in a few seconds"));
        };
        let work = async {
            while !first {
                if Instant::now() > deadline {
                    return Err(late());
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
                first = self.store.still_in_line(number).await?.ok_or_else(late)?;
            }
            tokio::select! {
                learned = self.learn_in_turn(account, lesson, reader, number, deadline, report) => learned,
                never = self.store.stay_in_line(number) => match never {},
            }
        };
        let learned = work.await;
        if let Err(error) = self.store.leave_line(number).await {
            tracing::warn!(%error, "a place in the line was not given back and will run out by itself");
        }
        learned
    }

    async fn learn_in_turn(
        &self,
        account: Uuid,
        lesson: &Lesson,
        reader: &Reader,
        turn: i64,
        deadline: Instant,
        report: &mut Report,
    ) -> Result<(), MemoryError> {
        let How::Read { passages: keep, .. } = lesson.how else { return Ok(()) };
        // The vectors are made while the model is reading. So nobody waits for them.
        let mut said = if keep { passages(&lesson.conversation, &[]) } else { Passages::default() };
        let mut besides = Spent::default();
        let (private, vectors) =
            tokio::join!(self.read(account, lesson, reader, turn, deadline, report), self.passage_vectors(&said.texts, &mut besides));
        report.spent.add(besides);
        let private = private?;
        if !keep || private.wish {
            return Ok(());
        }
        let mut vectors = vectors?;
        if !private.lines.is_empty() {
            said = passages(&lesson.conversation, &private.lines);
            vectors = self.passage_vectors(&said.texts, &mut report.spent).await?;
        }
        if !said.texts.is_empty() {
            let taught = report.applied.iter().filter(|a| a.event != Event::Delete).map(|a| a.id).collect();
            report.passages = self.store.keep_passages(account, lesson, None, said, vectors, taught, Some(turn)).await?;
        }
        Ok(())
    }

    /// Lets the model find out what the conversation changes, and changes it.
    async fn read(
        &self,
        account: Uuid,
        lesson: &Lesson,
        reader: &Reader,
        turn: i64,
        deadline: Instant,
        report: &mut Report,
    ) -> Result<Private, MemoryError> {
        let mut private = Private::default();
        let How::Read { day, instructions, .. } = &lesson.how else { return Ok(private) };
        let mut forgotten: Vec<String> = Vec::new();
        for round in 1.. {
            let (known, more) = self.what_is_known(account, lesson, &mut report.spent).await?;
            let question = Question {
                conversation: &lesson.conversation,
                known: &known,
                day: *day,
                about_a_person: !lesson.names.user.is_empty(),
                instructions: instructions.as_deref(),
            };
            let answer = tokio::time::timeout_at(deadline, reader.find_facts(&question, &mut report.spent)).await;
            let Ok(proposed) = answer else {
                report.spent.add(reader.broken_off(&question));
                return Err(MemoryError::Unavailable("The model that reads conversations did not answer in time"));
            };
            let proposal = proposed?;
            let mut changes = check::check(&proposal.changes, &known)?;
            if round > 1 {
                changes.retain(|c| matches!(c, Change::Forget { .. }));
            } else {
                private.lines = proposal.secret_lines.iter().filter_map(|n| usize::try_from(*n).ok()?.checked_sub(1)).collect();
                private.wish = proposal.changes.iter().any(|p| p.action == Action::Forget);
                report.private = private.wish || !private.lines.is_empty();
            }
            let mut topics = check::topics(&proposal.changes);
            topics.retain(|topic| !forgotten.contains(topic));
            if !topics.is_empty() {
                self.forget_topics(account, lesson, &topics, &mut report.spent).await?;
                forgotten.append(&mut topics);
            }
            let forgets = changes.iter().any(|c| matches!(c, Change::Forget { .. }));
            self.write(account, lesson, Some(turn), &changes, &known, report).await?;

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
        Ok(private)
    }

    /// Deletes what was said about this. The memories about it are deleted one by one, see `write`.
    async fn forget_topics(&self, account: Uuid, lesson: &Lesson, topics: &[String], spent: &mut Spent) -> Result<(), MemoryError> {
        let vectors = match &self.vectors {
            Some(vectors) => vectors.of_questions(&topics.iter().map(String::as_str).collect::<Vec<_>>(), spent).await?,
            None => Vec::new(),
        };
        self.store.forget_topics(account, lesson, topics, vectors).await
    }

    async fn write(
        &self,
        account: Uuid,
        lesson: &Lesson,
        turn: Option<i64>,
        changes: &[Change],
        known: &[Known],
        report: &mut Report,
    ) -> Result<(), MemoryError> {
        if changes.is_empty() {
            return Ok(());
        }
        let texts: Vec<&str> = changes
            .iter()
            .filter_map(|c| match c {
                Change::Add { memory, .. } | Change::Replace { memory, .. } => Some(memory.as_str()),
                Change::Forget { .. } => None,
            })
            .collect();
        let vectors = self.stored_vectors(&texts, &mut report.spent).await?;
        let mut places = 0..;
        let mut place = || if vectors.is_empty() { None } else { places.next() };
        let written = changes
            .iter()
            .map(|change| match change {
                Change::Forget { target } => json!({ "op": "forget", "id": known[*target].id, "seen": known[*target].memory }),
                Change::Add { memory, date } => {
                    json!({ "op": "add", "memory": memory, "event_date": date, "metadata": lesson.metadata, "vector": place() })
                }
                Change::Replace { target, memory, date } => json!({
                    "op": "replace", "id": known[*target].id, "seen": known[*target].memory,
                    "memory": memory, "event_date": date, "metadata": lesson.metadata, "vector": place()
                }),
            })
            .collect();
        let when = Some((lesson.since, lesson.said));
        let (applied, left_out) = self.store.apply(account, &lesson.names, written, vectors, &lesson.source, when, turn).await?;
        report.applied.extend(applied);
        report.left_out += left_out;
        Ok(())
    }

    async fn keep(&self, account: Uuid, lesson: &Lesson, date: Option<Date>, report: &mut Report) -> Result<(), MemoryError> {
        let changes: Vec<Change> = lesson
            .conversation
            .iter()
            .map(|m| m.content.trim())
            .filter(|text| !text.is_empty())
            .map(|text| Change::Add { memory: text.into(), date })
            .collect();
        self.write(account, lesson, None, &changes, &[], report).await
    }

    /// Everything known about the person when that is little, otherwise what is closest to the conversation.
    async fn what_is_known(&self, account: Uuid, lesson: &Lesson, spent: &mut Spent) -> Result<(Vec<Known>, bool), MemoryError> {
        let newest = limited(self.store.known(account, &lesson.names, KNOWN_MAX, Vec::new()).await?);
        let Some(vectors) = self.vectors.as_ref().filter(|_| newest.1) else { return Ok(newest) };
        let pieces = lookup_pieces(&lesson.conversation);
        let near = vectors.of_passages(&pieces.iter().map(String::as_str).collect::<Vec<_>>(), spent).await?;
        Ok(limited(self.store.known(account, &lesson.names, KNOWN_MAX, near).await?))
    }

    /// Gives some of the memories that were brought over their vectors, the newest first. false when all
    /// have one. What that costs is not counted: nobody has asked for it.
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
        let numbers = vectors.of_stored(&texts, &mut Spent::default()).await?;
        self.store.set_vectors(ids, numbers).await?;
        Ok(true)
    }

    async fn stored_vectors(&self, texts: &[&str], spent: &mut Spent) -> Result<Vec<f32>, MemoryError> {
        match &self.vectors {
            Some(vectors) => vectors.of_stored(texts, spent).await,
            None => Ok(Vec::new()),
        }
    }

    async fn passage_vectors(&self, texts: &[String], spent: &mut Spent) -> Result<Vec<f32>, MemoryError> {
        match &self.vectors {
            Some(vectors) => vectors.of_passages(&texts.iter().map(String::as_str).collect::<Vec<_>>(), spent).await,
            None => Ok(Vec::new()),
        }
    }

    /// What best answers a question: memories, and so many passages. `spent` is told what it used, here and
    /// below.
    pub async fn search(&self, account: Uuid, search: Search<'_>, passages: i32, spent: &mut Spent) -> Result<Found, MemoryError> {
        let vector = match &self.vectors {
            Some(vectors) => Some(vectors.of_question(search.query, spent).await?),
            None => None,
        };
        let memories = self.store.search(account, &search, vector.clone());
        let passages = async {
            if passages == 0 {
                return Ok(Vec::new());
            }
            self.store.search_passages(account, &search, passages, Vec::new(), vector.clone()).await
        };
        let (memories, passages) = tokio::try_join!(memories, passages)?;
        Ok(Found { memories, passages })
    }

    /// Keeps a question to our own chat and the answer to it word for word, after what there was to learn from
    /// it. `taught` are the memories that came of that.
    pub async fn keep_answer(
        &self,
        account: Uuid,
        answer: Uuid,
        said: Vec<Message>,
        taught: Vec<Uuid>,
        at: Timestamp,
        spent: &mut Spent,
    ) -> Result<usize, MemoryError> {
        let passages = passages(&said, &[]);
        let vectors = self.passage_vectors(&passages.texts, spent).await?;
        let lesson = Lesson {
            names: Names::me(),
            conversation: said,
            how: How::Keep { event_date: None },
            metadata: json!({}),
            source: "chat".into(),
            since: at,
            said: at,
        };
        self.store.keep_passages(account, &lesson, Some(answer), passages, vectors, taught, None).await
    }

    /// What to keep in mind while answering the account holder: what is closest to the question, then the
    /// basics about them. Without a question only those. And what was said in earlier chats that fits, except
    /// in these answers.
    pub async fn recall(&self, account: Uuid, question: &str, except: Vec<Uuid>, spent: &mut Spent) -> Result<Recalled, MemoryError> {
        let me = Names::me();
        let find = async |query: &str, vector: Option<Vec<f32>>, limit: i32| {
            let filter = Filter { about_me: true, ..Filter::default() };
            self.store.search(account, &Search { names: &me, query, filter, limit, min_score: 0.0 }, vector).await
        };
        let closest = async {
            if question.trim().is_empty() {
                return Ok((Vec::new(), Vec::new()));
            }
            let vector = match &self.vectors {
                Some(vectors) => Some(vectors.of_question(question, spent).await?),
                None => None,
            };
            let said = Search { names: &me, query: question, filter: Filter::default(), limit: 0, min_score: SAID_MIN_SCORE };
            let said = self.store.search_passages(account, &said, SAID, except, vector.clone());
            tokio::try_join!(find(question, vector, CLOSEST), said)
        };
        let basics = async {
            let vector = match &self.vectors {
                // Once for everybody, so nobody pays for it.
                Some(vectors) => {
                    let about = async || vectors.of_question(ABOUT, &mut Spent::default()).await;
                    Some(self.about.get_or_try_init(about).await?.clone())
                }
                None => None,
            };
            find(ABOUT, vector, BASICS).await
        };
        let ((closest, said), basics, dreams) = tokio::try_join!(closest, basics, self.store.dreams(account))?;
        let best: Vec<Uuid> = closest.iter().take(BEST).map(|(memory, _)| memory.id).collect();
        let mut recalled = Recalled { said: said.into_iter().map(|(passage, _)| passage).collect(), ..Recalled::default() };
        let mut room = RECALLED_LENGTH;
        for (memory, _) in closest.into_iter().chain(basics) {
            recalled.add(vec![memory], &mut room);
        }
        // Whatever else they rest on comes with them. The search does not know what it has to do with the question.
        let fitting = dreams.into_iter().filter(|dream| dream.rests_on.iter().any(|note| best.contains(&note.id)));
        for Dream { dream, rests_on, .. } in fitting.take(DREAMS) {
            if let Some(numbers) = recalled.add(rests_on, &mut room) {
                recalled.dreams.push((dream, numbers));
            }
        }
        Ok(recalled)
    }

    // ── Dreams ───────────────────────────────────────────────────────────────────────────────────

    /// Goes over the account holder's notes while they are away and keeps what there is to notice. Returns
    /// how many dreams came of it. `spent` is told what the model used, also when it fails.
    pub async fn dream(&self, account: Uuid, spent: &mut Spent) -> Result<i32, MemoryError> {
        let Some(reader) = &self.reader else { return Err(MemoryError::NotSetUp) };
        let Some((notes, at)) = self.store.dream_over(account).await? else { return Ok(0) };
        let noticed = self.store.noticed(account).await?;
        let ideas = match reader.dream(notes, &noticed, text::day_of(at), spent).await {
            // It would not want to the next time either. So wait until there are other notes.
            Err(MemoryError::Declined | MemoryError::Unreadable | MemoryError::TooLong(_)) => Vec::new(),
            ideas => ideas?,
        };
        self.store.keep_dreams(account, at, &ideas).await
    }

    /// What was noticed, the newest first.
    pub async fn dreams(&self, account: Uuid) -> Result<Vec<Dream>, MemoryError> {
        self.store.dreams(account).await
    }

    /// false when there is no such dream.
    pub async fn delete_dream(&self, account: Uuid, id: Uuid) -> Result<bool, MemoryError> {
        self.store.delete_dream(account, id).await
    }

    /// Whether it may dream at all. Without that, nothing is left of what it has dreamed before.
    pub async fn let_dream(&self, account: Uuid, on: bool) -> Result<(), MemoryError> {
        self.store.let_dream(account, on).await
    }

    // ── Memories one by one ──────────────────────────────────────────────────────────────────────

    /// Undo one change to the account holder's memory. false when the memory says something else by now,
    /// or is gone: then nothing is touched.
    pub async fn take_back(&self, account: Uuid, done: &Applied) -> Result<bool, MemoryError> {
        let old = done.previous_memory.as_deref().filter(|_| done.event != Event::Add);
        let vectors = self.stored_vectors(&old.into_iter().collect::<Vec<_>>(), &mut Spent::default()).await?;
        let vector = if vectors.is_empty() { None } else { Some(0) };
        let change = match (done.event, &done.was) {
            (Event::Delete, Some(was)) => {
                return Ok(self.store.restore(account, was, Some(vectors).filter(|v| !v.is_empty()), false).await?.is_some());
            }
            (Event::Add | Event::Update, _) => json!({
                "op": "undo", "id": done.id, "seen": done.memory,
                "memory": old, "event_date": done.previous_event_date, "vector": vector
            }),
            _ => return Ok(false),
        };
        let (applied, _) = self.store.apply(account, &Names::me(), vec![change], vectors, "you", None, None).await?;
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
        spent: &mut Spent,
    ) -> Result<Option<Memory>, MemoryError> {
        let mut vector = None;
        if let Some(text) = text {
            // A vector costs money, so look first whether there is something to change.
            if self.get(account, whose, id).await?.is_none() {
                return Ok(None);
            }
            vector = Some(self.stored_vectors(&[text], spent).await?).filter(|v| !v.is_empty());
        }
        if !self.store.update(account, whose, id, text, vector, metadata).await? {
            return Ok(None);
        }
        self.get(account, whose, id).await
    }

    /// Returns what `restore` needs, or nothing when there is no such memory.
    pub async fn delete(&self, account: Uuid, whose: Whose, id: Uuid) -> Result<Option<String>, MemoryError> {
        self.store.delete(account, whose, id).await
    }

    /// Bring back what was deleted a while ago. `deleted` is what `delete` has returned, word for word,
    /// otherwise nothing happens. Returns the id.
    pub async fn restore(&self, account: Uuid, deleted: &str) -> Result<Option<Uuid>, MemoryError> {
        self.store.restore(account, deleted, None, true).await
    }

    /// What was said last comes first.
    pub async fn passages(&self, account: Uuid, names: &Names, limit: i32, before: Option<Before>) -> Result<Vec<Passage>, MemoryError> {
        self.store.list_passages(account, names, limit, before).await
    }

    /// false when there is no such passage.
    pub async fn delete_passage(&self, account: Uuid, id: Uuid) -> Result<bool, MemoryError> {
        Ok(self.store.delete_passages(account, Some(id), &Names::default()).await? > 0)
    }

    /// All of one person, as with `wipe`. What was learned from them stays.
    pub async fn delete_passages(&self, account: Uuid, names: &Names) -> Result<i32, MemoryError> {
        self.store.delete_passages(account, None, names).await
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

/// What must not be kept of a conversation, as the model has noticed.
#[derive(Default)]
struct Private {
    /// The places of the messages with a password or the like.
    lines: Vec<usize>,
    /// The person has asked to have something forgotten. Then nothing is, because nobody can say for sure
    /// what else in the conversation has to do with it.
    wish: bool,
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
