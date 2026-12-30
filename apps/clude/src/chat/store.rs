//! Chats, messages and attachments in the database. Every call names the account, or an answer that was
//! opened for one. The rules are in the database functions, see `migrations`.

use jiff::{Timestamp, civil::Date};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use super::{File, FileKind, Learned, Outcome, State, Turn};
use crate::{
    db::{Db, DbError},
    memory::Role,
    models::{Model, Spent},
    params,
};

pub struct Store {
    pub db: Db,
}

/// Somebody sends a message, or wants another answer to one.
pub struct Ask {
    pub account: Uuid,
    /// None opens a new one.
    pub chat: Option<Uuid>,
    /// Only for a new chat.
    pub uses_memory: bool,
    pub title: String,
    pub model: &'static Model,
    /// None with `again`: the same words as before.
    pub question: Option<String>,
    pub files: Vec<Uuid>,
    /// Answer this question once more. What came after it is dropped.
    pub again: Option<Uuid>,
    /// Which day it is where the person is.
    pub day: Date,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum Begun {
    Refused(Problem),
    Open(Box<Turn>),
}

#[derive(Debug, Deserialize)]
#[serde(tag = "problem", rename_all = "lowercase")]
pub enum Problem {
    /// There is no such chat or question.
    Gone,
    /// The answer before is still being written in this chat.
    Writing,
    /// Too many answers at once.
    Busy,
    /// An attachment is not there, or belongs to another message already.
    Files,
    /// Millionths of a dollar.
    Budget { used: i64, budget: i64, resets_at: Timestamp },
    /// Free accounts have to wait until tomorrow.
    Free,
}

#[derive(Debug, Serialize)]
pub struct Head {
    pub id: Uuid,
    pub title: String,
    /// Whether the memory is used in this chat.
    pub memory: bool,
    pub model: String,
    pub updated_at: Timestamp,
}

#[derive(Debug, Serialize)]
pub struct Entry {
    pub id: Uuid,
    #[serde(skip)]
    pub position: i32,
    pub role: String,
    pub content: String,
    pub state: State,
    pub files: Vec<File>,
    pub recalled: Value,
    pub learned: Vec<Learned>,
    pub lesson: Outcome,
    pub model: String,
    pub created_at: Timestamp,
}

/// What is needed to learn from a question later.
pub struct Overdue {
    pub account: Uuid,
    /// When this month of the account began.
    pub period: Timestamp,
    /// The answer before the question, or nothing.
    pub before: String,
    pub question: String,
    pub asked_at: Timestamp,
    /// Which day that was where the person was.
    pub day: Date,
}

/// A question and the answer to it.
pub struct Exchange {
    /// Neither the answer nor learning from the question is still under way.
    pub ended: bool,
    pub account: Uuid,
    /// When this month of the account began.
    pub period: Timestamp,
    pub question: String,
    pub text: String,
    /// The memories it has changed.
    pub taught: Vec<Uuid>,
    pub at: Timestamp,
}

/// What somebody has said in a chat that was brought over.
pub struct Unread {
    pub id: i64,
    pub said_at: Timestamp,
    /// The answer before the question, or nothing.
    pub before: String,
    pub question: String,
    /// There is no room for anything new at the moment.
    pub full: bool,
}

pub struct Job {
    pub id: i64,
    pub kind: String,
    pub about: String,
    pub attempts: i32,
}

/// What came back from a function that returns JSON. We wrote both sides, so a mismatch is a bug.
fn read<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, DbError> {
    serde_json::from_value(value).map_err(|e| DbError::Failed(format!("unexpected answer of a database function: {e}")))
}

fn state(name: &str) -> State {
    read(name.into()).unwrap_or(State::Failed)
}

const HEAD: &str = "c.id, c.title, c.uses_memory, c.model, c.updated_at";

fn head(row: &tokio_postgres::Row) -> Head {
    Head { id: row.get(0), title: row.get(1), memory: row.get(2), model: row.get(3), updated_at: row.get(4) }
}

impl Store {
    // ── Writing an answer ────────────────────────────────────────────────────────────────────────

    /// `free`: whether free accounts may go on today.
    pub async fn begin(&self, ask: &Ask, free: bool) -> Result<Begun, DbError> {
        let (input, output) = ask.model.prices();
        let row = self
            .db
            .one(
                "SELECT clude.begin_answer($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)",
                params![
                    ask.account,
                    ask.chat,
                    ask.uses_memory,
                    ask.title,
                    ask.model.id,
                    ask.question,
                    ask.files,
                    ask.again,
                    input,
                    output,
                    ask.model.share,
                    ask.model.history,
                    ask.day,
                    free
                ],
            )
            .await?;
        read(row.get(0))
    }

    /// Keep what is written so far, and what it has cost. Says whether to go on: None when the chat is gone.
    pub async fn save(&self, answer: Uuid, content: String, spent: Spent) -> Result<Option<State>, DbError> {
        let row = self.db.one("SELECT clude.save_answer($1, $2, $3)", params![answer, content, spent.cost]).await?;
        Ok(row.get::<_, Option<String>>(0).map(|name| state(&name)))
    }

    /// Returns how it really ended: it may have been stopped at the last moment.
    pub async fn finish(
        &self,
        turn: &Turn,
        ended: State,
        content: &str,
        model: &str,
        recalled: &Value,
        spent: Spent,
    ) -> Result<State, DbError> {
        let row = self
            .db
            .one(
                "SELECT clude.finish_answer($1, $2, $3, $4, $5, $6, $7, $8)",
                params![turn.account, turn.period, turn.answer, ended.name(), content, model, *recalled, spent.cost],
            )
            .await?;
        Ok(row.get::<_, Option<String>>(0).map_or(ended, |name| state(&name)))
    }

    /// What the chat used apart from the answer itself.
    pub async fn charge(&self, account: Uuid, period: Timestamp, answer: Uuid, spent: Spent) -> Result<(), DbError> {
        self.db.rows("SELECT clude.charge_chat($1, $2, $3, $4)", params![account, period, answer, spent.cost]).await?;
        Ok(())
    }

    /// `seen` is how many characters the person had read by then.
    pub async fn stop(&self, account: Uuid, chat: Uuid, answer: Uuid, seen: i32) -> Result<(), DbError> {
        self.db.rows("SELECT clude.stop_answer($1, $2, $3, $4)", params![account, chat, answer, seen]).await?;
        Ok(())
    }

    /// A better title. false when the person has chosen one in the meantime.
    pub async fn name(&self, chat: Uuid, old: &str, new: &str) -> Result<bool, DbError> {
        let sql = "UPDATE clude.chats SET title = $3 WHERE id = $1 AND title = $2 RETURNING 1";
        Ok(self.db.changed(sql, params![chat, old, new]).await? > 0)
    }

    // ── What was learned ─────────────────────────────────────────────────────────────────────────

    /// Note down what a lesson has brought and how it went. Unless that is `Later`, it will not be repeated.
    /// Returns all that was learned from the question.
    /// `private`: it was about something that is not to be kept word for word.
    pub async fn note_lesson(
        &self,
        account: Uuid,
        answer: Uuid,
        new: &[Learned],
        outcome: Outcome,
        private: bool,
    ) -> Result<Vec<Learned>, DbError> {
        let new = Value::Array(new.iter().map(Learned::to_store).collect());
        let row =
            self.db.one("SELECT clude.note_lesson($1, $2, $3, $4, $5)", params![account, answer, new, outcome.name(), private]).await?;
        row.get::<_, Option<Value>>(0).map_or(Ok(Vec::new()), read)
    }

    pub async fn learned_from(&self, account: Uuid, chat: Uuid, answer: Uuid) -> Result<Option<Vec<Learned>>, DbError> {
        let row = self
            .db
            .row(
                "SELECT m.learned FROM clude.messages m JOIN clude.chats c ON c.id = m.chat_id
                  WHERE c.account_id = $1 AND c.id = $2 AND m.id = $3",
                params![account, chat, answer],
            )
            .await?;
        row.map(|row| read(row.get(0))).transpose()
    }

    /// Mark the last of them about this note as undone, unless it has gone from there together with it.
    pub async fn undone(&self, answer: Uuid, memory: Uuid) -> Result<(), DbError> {
        self.db
            .rows(
                "UPDATE clude.messages m SET learned = jsonb_set(m.learned, ARRAY[l.place::text, 'undone'], 'true')
                   FROM (SELECT max(n) - 1 AS place
                           FROM clude.messages, jsonb_array_elements(learned) WITH ORDINALITY AS t(e, n)
                          WHERE id = $1 AND e->>'id' = $2::uuid::text AND e->'undone' IS DISTINCT FROM 'true') l
                  WHERE m.id = $1 AND l.place IS NOT NULL",
                params![answer, memory],
            )
            .await?;
        Ok(())
    }

    /// None when there is nothing to learn from any more.
    pub async fn overdue(&self, answer: Uuid) -> Result<Option<Overdue>, DbError> {
        let row = self
            .db
            .row(
                "SELECT c.account_id, clude.period_start(o.usage_anchor, now()), coalesce(before.content, ''), q.content,
                        coalesce(j.said_at, a.created_at), coalesce(j.day, (a.created_at AT TIME ZONE 'UTC')::date)
                   FROM clude.messages a
                   JOIN clude.jobs j ON j.kind = 'learn' AND j.about = a.id::text
                   JOIN clude.chats c ON c.id = a.chat_id
                   JOIN clude.accounts o ON o.id = c.account_id
                   JOIN clude.messages q ON q.chat_id = a.chat_id AND q.position = a.position - 1 AND q.role = 'user'
                   LEFT JOIN clude.messages before ON before.chat_id = a.chat_id AND before.position = a.position - 2 AND before.role = 'assistant'
                  WHERE a.id = $1",
                params![answer],
            )
            .await?;
        Ok(row.map(|row| Overdue {
            account: row.get(0),
            period: row.get(1),
            before: row.get(2),
            question: row.get(3),
            asked_at: row.get(4),
            day: row.get(5),
        }))
    }

    /// None when it is not to be kept word for word.
    pub async fn exchange(&self, answer: Uuid) -> Result<Option<Exchange>, DbError> {
        let row = self
            .db
            .row(
                "SELECT a.state <> 'writing' AND a.lesson <> 'later', c.account_id, clude.period_start(o.usage_anchor, now()),
                        q.content, a.content,
                        ARRAY(SELECT (e->>'id')::uuid FROM jsonb_array_elements(a.learned) e
                               WHERE e->>'event' <> 'DELETE' AND e->'undone' IS NULL), a.created_at
                   FROM clude.messages a
                   JOIN clude.chats c ON c.id = a.chat_id
                   JOIN clude.accounts o ON o.id = c.account_id
                   JOIN clude.messages q ON q.chat_id = a.chat_id AND q.position = a.position - 1 AND q.role = 'user'
                  WHERE a.id = $1 AND c.uses_memory AND q.content <> ''
                    AND NOT a.private AND a.lesson <> 'failed' AND a.state NOT IN ('declined', 'failed')",
                params![answer],
            )
            .await?;
        Ok(row.map(|row| Exchange {
            ended: row.get(0),
            account: row.get(1),
            period: row.get(2),
            question: row.get(3),
            text: row.get(4),
            taught: row.get(5),
            at: row.get(6),
        }))
    }

    pub async fn kept(&self, answer: Uuid) -> Result<(), DbError> {
        self.db.rows("DELETE FROM clude.jobs WHERE kind = 'passages' AND about = $1::uuid::text", params![answer]).await?;
        Ok(())
    }

    // ── Looking at chats ─────────────────────────────────────────────────────────────────────────

    /// The latest first. `query` is looked for in titles and messages.
    pub async fn chats(
        &self,
        account: Uuid,
        query: Option<String>,
        before: Option<(Timestamp, Uuid)>,
        limit: i32,
    ) -> Result<Vec<Head>, DbError> {
        let sql = format!(
            "SELECT {HEAD} FROM clude.chats c
              WHERE c.account_id = $1
                AND ($2 IS NULL OR strpos(lower(c.title), lower($2)) > 0 OR EXISTS (
                      SELECT 1 FROM clude.messages m WHERE m.chat_id = c.id AND strpos(lower(m.content), lower($2)) > 0))
                AND ($3 IS NULL OR (c.updated_at, c.id) < ($3, $4))
              ORDER BY c.updated_at DESC, c.id DESC LIMIT $5"
        );
        let (at, id) = (before.map(|b| b.0), before.map(|b| b.1));
        let params = params![account, query, at, id, limit];
        // To find words, everything that was ever said has to be read.
        let rows = if query.is_some() { self.db.look_through(account, &sql, params).await? } else { self.db.rows(&sql, params).await? };
        Ok(rows.iter().map(head).collect())
    }

    pub async fn chat(&self, account: Uuid, chat: Uuid) -> Result<Option<Head>, DbError> {
        let sql = format!("SELECT {HEAD} FROM clude.chats c WHERE c.account_id = $1 AND c.id = $2");
        Ok(self.db.row(&sql, params![account, chat]).await?.as_ref().map(head))
    }

    /// The newest messages before this position, in the order they were said.
    pub async fn messages(&self, account: Uuid, chat: Uuid, before: Option<i32>, limit: i32) -> Result<Vec<Entry>, DbError> {
        let rows = self
            .db
            .rows(
                "SELECT m.id, m.position, m.role, m.content,
                        CASE WHEN m.state = 'writing' AND NOT clude.being_written(m) THEN 'failed' ELSE m.state END,
                        clude.files_of(m.id), m.recalled, m.learned, m.lesson, m.model, m.created_at
                   FROM clude.messages m JOIN clude.chats c ON c.id = m.chat_id
                  WHERE c.account_id = $1 AND c.id = $2 AND ($3 IS NULL OR m.position < $3)
                  ORDER BY m.position DESC LIMIT $4",
                params![account, chat, before, limit],
            )
            .await?;
        rows.iter()
            .rev()
            .map(|row| {
                Ok(Entry {
                    id: row.get(0),
                    position: row.get(1),
                    role: row.get(2),
                    content: row.get(3),
                    state: state(row.get(4)),
                    files: read(row.get(5))?,
                    recalled: row.get(6),
                    learned: read(row.get(7))?,
                    lesson: read(row.get::<_, &str>(8).into())?,
                    model: row.get(9),
                    created_at: row.get(10),
                })
            })
            .collect()
    }

    pub async fn rename(&self, account: Uuid, chat: Uuid, title: &str) -> Result<bool, DbError> {
        let sql = "UPDATE clude.chats SET title = $3 WHERE account_id = $1 AND id = $2 RETURNING 1";
        Ok(self.db.changed(sql, params![account, chat, title]).await? > 0)
    }

    /// One, or all of them.
    pub async fn delete(&self, account: Uuid, chat: Option<Uuid>) -> Result<i32, DbError> {
        Ok(self.db.one("SELECT clude.delete_chats($1, $2)", params![account, chat]).await?.get(0))
    }

    // ── Attachments ──────────────────────────────────────────────────────────────────────────────

    /// Somebody wants to attach a file. false when they had `most` today already.
    pub async fn count_file(&self, account: Uuid, most: i32) -> Result<bool, DbError> {
        Ok(self.db.one("SELECT clude.count_file($1, $2)", params![account, most]).await?.get::<_, Option<bool>>(0).is_some())
    }

    pub async fn add_file(
        &self,
        account: Uuid,
        provider_id: &str,
        name: &str,
        kind: FileKind,
        size: i32,
        tokens: i32,
    ) -> Result<File, DbError> {
        let row = self
            .db
            .one(
                "INSERT INTO clude.files (account_id, provider_id, name, kind, bytes, tokens) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
                params![account, provider_id, name, kind.name(), size, tokens],
            )
            .await?;
        Ok(File { id: row.get(0), provider_id: provider_id.into(), name: name.into(), kind, preview: false })
    }

    /// false when there is no such file.
    pub async fn set_preview(&self, account: Uuid, file: Uuid, picture: Vec<u8>) -> Result<bool, DbError> {
        let sql = "UPDATE clude.files SET preview = $3 WHERE account_id = $1 AND id = $2 AND preview IS NULL RETURNING 1";
        Ok(self.db.changed(sql, params![account, file, picture]).await? > 0)
    }

    pub async fn preview(&self, account: Uuid, file: Uuid) -> Result<Option<Vec<u8>>, DbError> {
        let sql = "SELECT preview FROM clude.files WHERE account_id = $1 AND id = $2";
        Ok(self.db.row(sql, params![account, file]).await?.and_then(|row| row.get(0)))
    }

    /// Only one that has not been sent yet. The others go with their chat.
    pub async fn drop_file(&self, account: Uuid, file: Uuid) -> Result<(), DbError> {
        self.db
            .rows(
                "SELECT clude.drop_files(ARRAY(
                   SELECT id FROM clude.files WHERE account_id = $1 AND id = $2 AND message_id IS NULL))",
                params![account, file],
            )
            .await?;
        Ok(())
    }

    // ── Chats that were brought over ─────────────────────────────────────────────────────────────

    /// The oldest question nobody has looked for facts in. Those the model could not read come last.
    pub async fn unread(&self, account: Uuid) -> Result<Option<Unread>, DbError> {
        let sql = "SELECT u.id, u.said_at, u.before, u.question, a.memories_stored >= a.max_memories
                     FROM clude.unread u JOIN clude.accounts a ON a.id = u.account_id
                    WHERE u.account_id = $1 ORDER BY u.tries, u.id LIMIT 1";
        let row = self.db.row(sql, params![account]).await?;
        Ok(row.map(|row| Unread { id: row.get(0), said_at: row.get(1), before: row.get(2), question: row.get(3), full: row.get(4) }))
    }

    pub async fn was_read(&self, id: i64) -> Result<(), DbError> {
        self.db.rows("DELETE FROM clude.unread WHERE id = $1", params![id]).await?;
        Ok(())
    }

    /// Puts it at the end of the list, or takes it off when it was tried `most` times.
    pub async fn could_not_be_read(&self, id: i64, most: i32) -> Result<(), DbError> {
        let sql = "WITH tried AS (UPDATE clude.unread SET tries = tries + 1 WHERE id = $1 AND tries + 1 < $2)
                   DELETE FROM clude.unread WHERE id = $1 AND tries + 1 >= $2";
        self.db.rows(sql, params![id, most]).await?;
        Ok(())
    }

    // ── Work for later ───────────────────────────────────────────────────────────────────────────

    /// Have a file deleted at the provider that never made it into our books.
    pub async fn delete_later(&self, provider_id: &str) -> Result<(), DbError> {
        let sql = "INSERT INTO clude.jobs (kind, about) VALUES ('delete_file', $1) ON CONFLICT DO NOTHING";
        self.db.rows(sql, params![provider_id]).await?;
        Ok(())
    }

    /// See `find_old_accounts` in src/http/app/mod.rs.
    pub async fn find_old_later(&self, login_id: &str) -> Result<(), DbError> {
        let sql =
            "INSERT INTO clude.jobs (kind, about, run_at) VALUES ('find_old', $1, now() + interval '1 minute') ON CONFLICT DO NOTHING";
        self.db.rows(sql, params![login_id]).await?;
        Ok(())
    }

    pub async fn take_job(&self) -> Result<Option<Job>, DbError> {
        let row = self.db.row("SELECT id, kind, about, attempts FROM clude.take_job()", &[]).await?;
        Ok(row.map(|row| Job { id: row.get(0), kind: row.get(1), about: row.get(2), attempts: row.get(3) }))
    }

    /// It has got somewhere and wants to go on.
    pub async fn job_goes_on(&self, id: i64) -> Result<(), DbError> {
        self.db.rows("UPDATE clude.jobs SET run_at = now(), attempts = 0 WHERE id = $1", params![id]).await?;
        Ok(())
    }

    pub async fn job_waits_until_tomorrow(&self, id: i64) -> Result<(), DbError> {
        let sql = "UPDATE clude.jobs SET run_at = date_trunc('day', now(), 'utc') + interval '1 day', attempts = 0 WHERE id = $1";
        self.db.rows(sql, params![id]).await?;
        Ok(())
    }

    pub async fn job_done(&self, id: i64) -> Result<(), DbError> {
        self.db.rows("DELETE FROM clude.jobs WHERE id = $1", params![id]).await?;
        Ok(())
    }
}

impl<'de> Deserialize<'de> for Role {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(if String::deserialize(deserializer)? == "assistant" { Self::Assistant } else { Self::User })
    }
}
