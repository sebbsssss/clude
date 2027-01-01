//! The chat: answers people with what the memory knows about them, and learns from what they say.

mod answer;
pub mod files;
mod marks;
mod request;
mod rules;
pub mod store;

use std::{convert::Infallible, sync::Arc, time::Duration};

use anthropic::{
    ApiErrorKind, CallError,
    types::messages::{EffortLevel, MessageCreateParams, MessageParam, OutputConfig},
};
use jiff::{Timestamp, ZonedDateTime, civil::Date, tz::TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    sync::mpsc::UnboundedSender,
    time::{Instant, sleep},
};
use uuid::Uuid;

use self::store::{Exchange, Overdue, Store};
use crate::{
    db::DbError,
    error::{ApiError, Result},
    memory::{Applied, Engine, Event as Change, How, Lesson, MemoryError, Message, Names, Report, Role, instructions::FROM_THE_CHAT, text},
    models::{self, Model, Spent, Way},
};

/// So often is put down what is written so far, and looked whether the person wants to read on.
const OFTEN: Duration = Duration::from_millis(1_200);
/// Vectors are filled in for so long before other work gets its turn.
const PIECE: Duration = Duration::from_secs(30);
/// So long an answer waits for the vectors of notes that came back.
const MENDING: Duration = Duration::from_secs(5);
/// So long somebody may think about a title. Until then nobody can tell that everything is done.
const TITLE: Duration = Duration::from_secs(20);
/// An old question the model could not read so often is left alone.
const TRIES: i32 = 3;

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

/// How learning from a question went, see the column `lesson` in the database.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Done,
    Later,
    Full,
    Failed,
}

impl Outcome {
    pub fn name(self) -> &'static str {
        match self {
            Self::Done => "done",
            Self::Later => "later",
            Self::Full => "full",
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
    pub id: Uuid,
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

impl Learned {
    /// With what it takes to undo it, which is not for the browser.
    fn to_store(&self) -> Value {
        let mut stored = json!(self);
        if let Some(was) = &self.change.was {
            stored["was"] = json!(was);
        }
        stored
    }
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
    pub lesson: Outcome,
    /// The question was put differently, and what it had changed is as before. Some of that has no vector yet.
    pub mended: bool,
    /// When the question was asked, by the clock of the database, and which day that was for the person.
    pub said_at: Timestamp,
    pub day: Date,
    /// Millionths of a dollar: what reading all this will cost, and what is left for the answer.
    pub asking: i64,
    pub left: i64,
    /// The month this counts for.
    pub period: Timestamp,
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
        lesson: Outcome,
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
    /// The lesson has ended, one way or the other. All that was learned from the question.
    Learned {
        learned: Vec<Learned>,
        lesson: Outcome,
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
    pub way: Way,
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
            lesson: turn.lesson,
        });
        if turn.mended {
            tokio::select! {
                () = self.mend(turn.account) => {}
                never = self.stay_alive(turn) => match never {},
            }
        }
        tokio::join!(self.write(turn, model, now, listener), self.learn(turn, listener), self.find_title(turn, listener));
    }

    /// What came back has no vectors, and without them it is hardly found. When this does not work now, there
    /// is a job for it.
    async fn mend(&self, account: Uuid) {
        match tokio::time::timeout(MENDING, self.engine.fill_in_vectors(account)).await {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => tracing::warn!(%error, "what came back has no vectors yet"),
            Err(_) => tracing::warn!("what came back did not get its vectors in time"),
        }
    }

    /// Nothing is written yet, but nobody should think that this server is gone.
    async fn stay_alive(&self, turn: &Turn) -> Infallible {
        loop {
            sleep(OFTEN).await;
            let _ = self.store.save(turn.answer, String::new(), Spent::default()).await;
        }
    }

    // ── Learning ─────────────────────────────────────────────────────────────────────────────────

    async fn learn(&self, turn: &Turn, listener: &Listener) {
        if !turn.learns {
            return;
        }
        let before = turn.history.last().filter(|said| said.role == Role::Assistant).map_or("", |said| said.content.as_str());
        let lesson = lesson(before, &turn.text, turn.day, turn.said_at);
        let (learned, lesson) = self.learn_from(turn.account, turn.period, turn.answer, &lesson, Outcome::Later).await;
        let _ = listener.send(Event::Learned { learned, lesson });
    }

    /// Learn from one question and note down what came of it. When it cannot work now but perhaps later,
    /// `otherwise` is noted down. Returns all that was learned from the question.
    async fn learn_from(
        &self,
        account: Uuid,
        period: Timestamp,
        answer: Uuid,
        lesson: &Lesson,
        otherwise: Outcome,
    ) -> (Vec<Learned>, Outcome) {
        let mut report = Report::default();
        let result = self.engine.learn(account, lesson, &mut report).await;
        let Report { applied, left_out, private, spent, .. } = report;
        let changed = applied.into_iter().filter(|change| change.event != Change::None);
        let new: Vec<Learned> = changed.map(|change| Learned { change, undone: false }).collect();
        let outcome = match result {
            Ok(()) if left_out > 0 => Outcome::Full,
            Ok(()) => Outcome::Done,
            Err(MemoryError::Declined | MemoryError::TooLong(_) | MemoryError::Unstorable) => Outcome::Failed,
            Err(_) => otherwise,
        };
        self.charge(account, period, answer, spent).await;
        match self.store.note_lesson(account, answer, &new, outcome, private).await {
            Ok(all) => (all, outcome),
            // Then it is repeated, which does no harm.
            Err(error) => {
                tracing::error!(%error, "what was learned could not be noted down");
                (new, Outcome::Later)
            }
        }
    }

    /// What was used for an answer besides the answer itself.
    async fn charge(&self, account: Uuid, period: Timestamp, answer: Uuid, spent: Spent) {
        if spent != Spent::default()
            && let Err(error) = self.store.charge(account, period, answer, spent).await
        {
            tracing::error!(%error, "what a lesson used could not be counted");
        }
    }

    /// The server that should have learned from the question before this answer did not get to it, or it
    /// did not work. false when it has to be tried again.
    pub async fn catch_up(&self, answer: Uuid, last_try: bool) -> Result<bool, DbError> {
        // Otherwise the chat was deleted, and there is nothing left to learn from.
        let Some(Overdue { account, period, before, question, asked_at, day }) = self.store.overdue(answer).await? else { return Ok(true) };
        let otherwise = if last_try { Outcome::Failed } else { Outcome::Later };
        let (_, outcome) = self.learn_from(account, period, answer, &lesson(&before, &question, day, asked_at), otherwise).await;
        Ok(outcome != Outcome::Later)
    }

    /// Keep a question and the answer to it word for word, so that later chats can find them. Not before both
    /// the answer and the lesson have ended: false when that has to be waited for.
    pub async fn keep(&self, answer: Uuid) -> Result<bool, MemoryError> {
        // Otherwise it is not to be kept, or it is gone.
        let Some(exchange) = self.store.exchange(answer).await? else { return Ok(true) };
        let Exchange { ended, account, period, question, text, taught, at } = exchange;
        if !ended {
            return Ok(false);
        }
        let said = vec![Message::user(&question), Message::assistant(&text)];
        let mut spent = Spent::default();
        let kept = self.engine.keep_answer(account, answer, said, taught, at, &mut spent).await;
        self.charge(account, period, answer, spent).await;
        kept.map(|_| true)
    }

    /// The same right after an answer. When it does not work now, there is a job for it.
    pub async fn keep_now(&self, turn: &Turn) {
        if !turn.uses_memory || turn.text.is_empty() {
            return;
        }
        let kept = async { if self.keep(turn.answer).await? { Ok(self.store.kept(turn.answer).await?) } else { Ok::<_, MemoryError>(()) } };
        if let Err(error) = kept.await {
            tracing::warn!(%error, "an answer is not among the passages yet");
        }
    }

    // ── Accounts that were brought over ──────────────────────────────────────────────────────────

    /// Looks for facts in the oldest question of an old chat. true when there may be more to do now, and
    /// false when nothing is left.
    pub async fn read_old_chat(&self, account: Uuid) -> Result<bool, MemoryError> {
        let Some(unread) = self.store.unread(account).await? else { return Ok(false) };
        if unread.full {
            return Err(MemoryError::StorageFull);
        }
        let day = unread.said_at.to_zoned_datetime(TimeZone::UTC).date();
        let lesson = lesson(&unread.before, &unread.question, day, unread.said_at);
        // What it uses is not taken from what the chat may cost: they have not asked for it.
        let mut report = Report::default();
        match self.engine.learn(account, &lesson, &mut report).await {
            Ok(()) if report.left_out > 0 => return Err(MemoryError::StorageFull),
            Ok(()) => {}
            Err(error @ (MemoryError::Declined | MemoryError::TooLong(_))) => {
                tracing::warn!(%error, %account, "nothing could be learned from an old question");
            }
            // Unless our settings are wrong, it is this one text. Then the others come first.
            Err(MemoryError::Unreadable) => {
                self.engine.try_out().await?;
                tracing::warn!(%account, "an old question cannot be read");
                self.store.could_not_be_read(unread.id, TRIES).await?;
                return Ok(true);
            }
            Err(error) => return Err(error),
        }
        self.store.was_read(unread.id).await?;
        Ok(true)
    }

    /// Gives memories their vectors for a while. The same answers as above.
    pub async fn fill_in_vectors(&self, account: Uuid) -> Result<bool, MemoryError> {
        let end = Instant::now() + PIECE;
        while self.engine.fill_in_vectors(account).await? {
            if Instant::now() > end {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Take back one thing that was learned from a question. Returns the lesson as it is now. A note that is
    /// gone with that is in it for the last time.
    pub async fn undo(&self, account: Uuid, chat: Uuid, answer: Uuid, memory: Uuid) -> Result<Vec<Learned>> {
        let gone = || ApiError::not_found("This no longer exists");
        let mut learned = self.store.learned_from(account, chat, answer).await?.ok_or_else(gone)?;
        // One question can change the same note twice. The last change goes first.
        let one = learned.iter_mut().rfind(|l| l.change.id == memory && !l.undone).ok_or_else(gone)?;
        if !self.engine.take_back(account, &one.change).await? {
            let text = "This memory has changed since. You can correct it on the page \"Memory\"";
            return Err(ApiError::new(axum::http::StatusCode::CONFLICT, "changed_since", text));
        }
        self.store.undone(answer, memory).await?;
        one.undone = true;
        Ok(learned)
    }

    // ── Titles ───────────────────────────────────────────────────────────────────────────────────

    /// A new chat is first called what its first line says, then somebody thinks of something better.
    async fn find_title(&self, turn: &Turn, listener: &Listener) {
        if !turn.new || turn.text.is_empty() {
            return;
        }
        let question = MessageParam::user(&*text::ends(&turn.text, 2_000));
        let mut params = MessageCreateParams::new(self.way.name(models::HELPER), [question], 1_000)
            .system(rules::TITLE)
            .output_config(OutputConfig::new().effort(EffortLevel::Low));
        if let Some(options) = self.way.options() {
            params = params.extra_field("providerOptions", options);
        }
        let answer = match tokio::time::timeout(TITLE, self.claude.messages().create(&params)).await {
            Ok(Ok(answer)) => answer,
            // The first line is good enough.
            Ok(Err(error)) => return tracing::warn!(%error, "no title was found"),
            Err(_) => return tracing::warn!("no title was found in time"),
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
fn lesson(before: &str, question: &str, day: Date, said: Timestamp) -> Lesson {
    // "Yes, the second one" means nothing without what was said before.
    let before = Some(before).filter(|text| !text.is_empty()).map(|text| Message::assistant(&text::ends(text, 1_500)));
    Lesson {
        names: Names::me(),
        conversation: before.into_iter().chain([Message::user(question)]).collect(),
        how: How::Read { day, instructions: Some(FROM_THE_CHAT.into()), passages: false },
        metadata: json!({}),
        source: "chat".into(),
        // What was deleted after that is not to come back, however late this is.
        since: said,
        said,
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
            "id": Uuid::nil(), "event": "DELETE", "memory": "", "previous_memory": "Lives in Lisbon", "event_date": null,
            "undone": true, "was": "{}"
        });
        let learned: Learned = serde_json::from_value(stored.clone()).unwrap();
        assert!(learned.undone);
        assert_eq!(learned.to_store(), stored);
        // But this is not for the browser.
        assert!(json!(learned).get("was").is_none());
    }
}
