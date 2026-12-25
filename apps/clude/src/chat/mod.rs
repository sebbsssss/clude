//! The chat: answers people with what the memory knows about them, and learns from what they say.

mod answer;
pub mod files;
mod marks;
mod request;
mod rules;
pub mod store;

use std::sync::Arc;

use anthropic::{
    ApiErrorKind, CallError,
    types::messages::{EffortLevel, MessageCreateParams, MessageParam, OutputConfig},
};
use jiff::{Timestamp, ZonedDateTime, civil::Date, tz::TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::mpsc::UnboundedSender;
use uuid::Uuid;

use self::store::{Overdue, Store};
use crate::{
    error::{ApiError, Result},
    memory::{Applied, Engine, Event as Change, How, Lesson, MemoryError, Message, Names, Role, instructions::FROM_THE_CHAT, text},
    models::{self, Model, Spent},
};

/// How an answer stands, see the column in the database.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Done,
    Writing,
    Stopped,
    Cut,
    Declined,
    Failed,
}

impl State {
    pub fn name(self) -> &'static str {
        match self {
            Self::Done => "done",
            Self::Writing => "writing",
            Self::Stopped => "stopped",
            Self::Cut => "cut",
            Self::Declined => "declined",
            Self::Failed => "failed",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileKind {
    Image,
    Pdf,
    Text,
}

impl FileKind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Pdf => "pdf",
            Self::Text => "text",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct File {
    pub id: Uuid,
    /// Its name at Anthropic. Nobody else needs to know.
    #[serde(skip_serializing)]
    pub provider_id: String,
    pub name: String,
    pub kind: FileKind,
    /// Whether there is a small picture of it.
    pub preview: bool,
}

/// A message of the conversation so far.
#[derive(Clone, Debug, Deserialize)]
pub struct Said {
    pub role: Role,
    pub content: String,
    pub files: Vec<File>,
    /// false when newer files take up all the room.
    pub with_files: bool,
}

/// One change to the memory that a question has caused.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Learned {
    #[serde(flatten)]
    pub change: Applied,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub undone: bool,
}

/// An answer that is about to be written, with all it takes. Made by `begin_answer` in the database.
#[derive(Debug, Deserialize)]
pub struct Turn {
    pub account: Uuid,
    pub chat: Uuid,
    /// This is the first message of the chat.
    pub new: bool,
    pub title: String,
    pub uses_memory: bool,
    pub question: Uuid,
    pub text: String,
    pub files: Vec<File>,
    pub answer: Uuid,
    pub history: Vec<Said>,
    /// The history does not go back to the beginning.
    pub earlier: bool,
    /// How the person wants to be answered.
    pub instructions: String,
    /// Whether there may be something to learn from the question.
    pub learns: bool,
    /// What it has taught already, when it is only answered once more.
    pub learned: Vec<Learned>,
    /// What the question had taught before it was put differently.
    pub taken_back: Vec<Learned>,
    /// Millionths of a dollar: set aside for this answer, and left after that.
    pub reserved: i64,
    pub left: i64,
    /// The month this counts for.
    pub period: Timestamp,
    /// When the message arrived, by the clock of the database.
    pub opened_at: Timestamp,
}

/// What the person gets to see while an answer is written.
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Event {
    Start {
        chat: Uuid,
        title: String,
        question: Uuid,
        answer: Uuid,
        learned: Vec<Learned>,
    },
    Text {
        text: String,
    },
    /// The answer has ended.
    Answer {
        state: State,
        /// Who wrote it. Not always who was asked.
        model: String,
        recalled: serde_json::Value,
        /// The memory did not answer, so the model knew nothing about the person.
        without_memory: bool,
        /// What went wrong, in words for the person.
        problem: Option<&'static str>,
    },
    Title {
        title: String,
    },
    Learned {
        learned: Vec<Learned>,
        /// Something was not stored, because the storage of the plan is full.
        full: bool,
    },
    Usage {
        usage: serde_json::Value,
    },
    End,
}

/// Whoever reads along. They may be gone, the work is done all the same.
pub type Listener = UnboundedSender<Event>;

pub struct Chat {
    pub store: Store,
    pub claude: anthropic::Client,
    pub engine: Arc<Engine>,
}

impl Chat {
    /// Write the answer, learn from the question and find a title, all at the same time. `now` is the
    /// time where the person is.
    pub async fn answer(&self, turn: &Turn, model: &Model, now: &ZonedDateTime, listener: &Listener) {
        let _ = listener.send(Event::Start {
            chat: turn.chat,
            title: turn.title.clone(),
            question: turn.question,
            answer: turn.answer,
            learned: turn.learned.clone(),
        });
        // The question was put differently, so what it taught before does not hold any more. Backwards,
        // because a later change can build on an earlier one.
        for old in turn.taken_back.iter().rev().filter(|old| !old.undone) {
            if let Err(error) = self.engine.take_back(turn.account, &old.change).await {
                tracing::warn!(%error, "something learned from an old question stays");
            }
        }
        tokio::join!(self.write(turn, model, now, listener), self.learn(turn, now, listener), self.find_title(turn, listener));
    }

    // ── Learning ─────────────────────────────────────────────────────────────────────────────────

    async fn learn(&self, turn: &Turn, now: &ZonedDateTime, listener: &Listener) {
        if !turn.learns {
            return;
        }
        let before = turn.history.last().filter(|said| said.role == Role::Assistant).map(|said| said.content.as_str());
        let learned = self.learn_from(turn.account, turn.period, turn.answer, before, &turn.text, now, turn.opened_at).await;
        match learned {
            Ok(learned) => drop(listener.send(Event::Learned { learned, full: false })),
            Err(MemoryError::StorageFull) => drop(listener.send(Event::Learned { learned: Vec::new(), full: true })),
            // It is tried again later, see `upkeep`.
            Err(_) => {}
        }
    }

    /// Learn from one question. When that cannot work now or ever, the reason comes back. When it can
    /// work later, it stays on the list.
    #[allow(clippy::too_many_arguments)]
    async fn learn_from(
        &self,
        account: Uuid,
        period: Timestamp,
        answer: Uuid,
        before: Option<&str>,
        question: &str,
        asked: &ZonedDateTime,
        since: Timestamp,
    ) -> Result<Vec<Learned>, MemoryError> {
        let mut spent = Spent::default();
        let result = self.engine.learn(account, &lesson(before, question, asked.date(), since), &mut spent).await;
        let later = matches!(result, Err(MemoryError::Unavailable(_) | MemoryError::Busy(_)));
        let result = result.map(|changes| -> Vec<Learned> {
            let changed = changes.into_iter().filter(|change| change.event != Change::None);
            changed.map(|change| Learned { change, undone: false }).collect()
        });

        let noted = async {
            if spent != Spent::default() {
                self.store.charge(account, period, answer, spent).await?;
            }
            match &result {
                Err(_) if later => self.store.learn_later(answer).await,
                other => self.store.learned(answer, other.as_deref().unwrap_or_default()).await,
            }
        };
        if let Err(error) = noted.await {
            tracing::error!(%error, "what was learned could not be noted down");
        }
        result
    }

    /// The server that should have learned from the question before this answer did not get to it.
    pub async fn catch_up(&self, answer: Uuid) -> Result<(), MemoryError> {
        let Some(overdue) = self.store.overdue(answer).await? else {
            return Ok(self.store.learned(answer, &[]).await?);
        };
        let Overdue { account, period, before, question, asked_at } = overdue;
        let asked = asked_at.to_zoned_datetime(TimeZone::UTC);
        match self.learn_from(account, period, answer, before.as_deref(), &question, &asked, asked_at).await {
            Err(error @ (MemoryError::Unavailable(_) | MemoryError::Busy(_))) => Err(error),
            _ => Ok(()),
        }
    }

    /// Does one piece of what is left to do for an account that was brought over: first all memories get
    /// their vectors, then the old chats are looked through for facts. false when nothing is left.
    pub async fn settle(&self, account: Uuid) -> Result<bool, MemoryError> {
        if self.engine.fill_in_vectors(account).await? {
            return Ok(true);
        }
        let Some(unread) = self.store.unread(account).await? else { return Ok(false) };
        let day = unread.said_at.to_zoned_datetime(TimeZone::UTC).date();
        let lesson = lesson(Some(&unread.before), &unread.question, day, unread.now);
        // What it uses is not taken from what the chat may cost: they have not asked for it.
        match self.engine.learn(account, &lesson, &mut Spent::default()).await {
            Err(error @ (MemoryError::Unavailable(_) | MemoryError::Busy(_) | MemoryError::NotSetUp)) => return Err(error),
            Err(error) => tracing::warn!(%error, %account, "nothing could be learned from an old question"),
            Ok(_) => {}
        }
        self.store.was_read(unread.id).await?;
        Ok(true)
    }

    /// Take back one thing that was learned from a question. Returns what is left of the lesson.
    pub async fn undo(&self, account: Uuid, chat: Uuid, answer: Uuid, memory: Uuid) -> Result<Vec<Learned>> {
        let gone = || ApiError::not_found("This no longer exists");
        let learned = self.store.learned_from(account, chat, answer).await?.ok_or_else(gone)?;
        let one = learned.iter().find(|l| l.change.id == memory && !l.undone).ok_or_else(gone)?;
        if !self.engine.take_back(account, &one.change).await? {
            let text = "This memory has changed since. You can correct it on the page \"Memory\"";
            return Err(ApiError::new(axum::http::StatusCode::CONFLICT, "changed_since", text));
        }
        Ok(self.store.undone(answer, memory).await?)
    }

    // ── Titles ───────────────────────────────────────────────────────────────────────────────────

    /// A new chat is first called what its first line says, then somebody thinks of something better.
    async fn find_title(&self, turn: &Turn, listener: &Listener) {
        if !turn.new || turn.text.is_empty() {
            return;
        }
        let question = MessageParam::user(&*text::ends(&turn.text, 2_000));
        let params = MessageCreateParams::new(models::HELPER, [question], 1_000)
            .system(rules::TITLE)
            .output_config(OutputConfig::new().effort(EffortLevel::Low));
        let answer = match self.claude.messages().create(&params).await {
            Ok(answer) => answer,
            // The first line is good enough.
            Err(error) => return tracing::warn!(%error, "no title was found"),
        };
        let spent = Spent::by(models::HELPER, &answer.usage);
        let title = tidy_title(&answer.text());
        let noted = async {
            self.store.charge(turn.account, turn.period, turn.answer, spent).await?;
            if title.is_empty() { Ok(false) } else { self.store.name(turn.chat, &turn.title, &title).await }
        };
        match noted.await {
            Ok(true) => drop(listener.send(Event::Title { title })),
            Ok(false) => {}
            Err(error) => tracing::warn!(%error, "a title could not be stored"),
        }
    }
}

/// What there is to learn from a question to the chat.
fn lesson(before: Option<&str>, question: &str, day: Date, since: Timestamp) -> Lesson {
    // "Yes, the second one" means nothing without what was said before.
    let before = before.filter(|text| !text.is_empty()).map(|text| Message::assistant(&text::ends(text, 1_500)));
    Lesson {
        names: Names::me(),
        conversation: before.into_iter().chain([Message::user(question)]).collect(),
        how: How::Read { day, instructions: Some(FROM_THE_CHAT.into()) },
        metadata: json!({}),
        source: "chat".into(),
        since,
    }
}

/// What the API had against a call. None when it was not reached.
fn kind_of(error: &CallError) -> Option<ApiErrorKind> {
    if let CallError::Api(error) = error { Some(error.kind()) } else { None }
}

/// What a chat is called until it has a real title. Empty when there are only files: then it is called
/// like the first of them.
pub fn first_title(question: &str) -> String {
    text::one_line(question.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or_default(), 60)
}

fn tidy_title(answer: &str) -> String {
    let line = answer.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or_default();
    let quotes = ['"', '\'', '“', '”', '„', '«', '»', '「', '」', '*', '#', ' '];
    text::one_line(line.trim_matches(quotes).trim_end_matches('.'), 80)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_are_one_tidy_line() {
        assert_eq!(first_title("\n  What to cook\ttonight?\nI have rice"), "What to cook tonight?");
        assert_eq!(first_title(" \n"), "");
        assert_eq!(tidy_title("\n**\"Dinner with rice.\"**\nmore"), "Dinner with rice");
        assert_eq!(tidy_title("  "), "");
    }

    #[test]
    fn what_was_learned_looks_the_same_after_storing_it() {
        let stored = json!({
            "id": Uuid::nil(), "event": "UPDATE", "memory": "Lives in Porto", "previous_memory": "Lives in Lisbon", "event_date": null,
            "undone": true
        });
        let learned: Learned = serde_json::from_value(stored.clone()).unwrap();
        assert!(learned.undone);
        assert_eq!(serde_json::to_value(learned).unwrap(), stored);
    }
}
