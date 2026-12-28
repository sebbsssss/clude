//! Where memories live. Every call names the account first. The rules are in the database functions,
//! see `migrations`.

use std::{convert::Infallible, time::Duration};

use jiff::{Timestamp, civil::Date};
use serde_json::{Value, json};
use tokio_postgres::Row;
use uuid::Uuid;

use super::{
    Applied, Event, Filter, Known, Lesson, ME, Memory, MemoryError, Names, Passage, Person, Search, Version, Whose,
    dreams::{self, Dream, Idea, Note},
    passages::Passages,
};
use crate::{
    db::{Db, DbError},
    params,
};

pub struct Store {
    pub db: Db,
}

/// A page begins after this memory, or this passage.
#[derive(Clone, Copy)]
pub struct Before {
    /// When the memory was stored, or the passage was said.
    pub at: Timestamp,
    pub id: Uuid,
}

impl From<DbError> for MemoryError {
    fn from(error: DbError) -> Self {
        match error {
            DbError::Raised(text) if text == "storage_full" => Self::StorageFull,
            DbError::Raised(text) if text == "too_late" => Self::Busy("This add took too long and lost its turn. Try again"),
            DbError::Duplicate => Self::Duplicate,
            DbError::Unstorable => Self::Unstorable,
            other => {
                tracing::error!(error = %other, "the database refused");
                Self::Unavailable("The database did not answer")
            }
        }
    }
}

impl Store {
    /// Our number in the line for one person, and whether it is our turn already. None when `most` are
    /// standing there.
    pub async fn get_in_line(&self, account: Uuid, who: &str, most: i32) -> Result<Option<(i64, bool)>, MemoryError> {
        let row = self.db.row("SELECT number, first FROM clude.get_in_line($1, $2, $3)", params![account, who, most]).await?;
        Ok(row.map(|row| (row.get(0), row.get(1))))
    }

    /// Whether it is our turn. None when we were silent for too long and have lost our place.
    pub async fn still_in_line(&self, number: i64) -> Result<Option<bool>, MemoryError> {
        Ok(self.db.one("SELECT clude.still_in_line($1)", params![number]).await?.get(0))
    }

    /// Gives a sign of life every few seconds, for as long as anybody waits for it.
    pub async fn stay_in_line(&self, number: i64) -> Infallible {
        loop {
            tokio::time::sleep(Duration::from_secs(3)).await;
            let _ = self.still_in_line(number).await;
        }
    }

    pub async fn leave_line(&self, number: i64) -> Result<(), MemoryError> {
        self.db.rows("DELETE FROM clude.queue WHERE number = $1", params![number]).await?;
        Ok(())
    }

    /// What an add for `names` may look at and change: the newest `max`, or with `near` those closest
    /// to these vectors. The second value: there are more than `max`.
    pub async fn known(&self, account: Uuid, names: &Names, max: i32, near: Vec<f32>) -> Result<(Vec<Known>, bool), MemoryError> {
        let rows = self
            .db
            .look_through(
                account,
                "SELECT id, memory, event_date, more FROM clude.known($1, $2, $3, $4, $5, $6, $7)",
                params![account, names.user, names.agent, names.app, names.run, max, near],
            )
            .await?;
        let more = rows.first().is_some_and(|row| row.get(3));
        Ok((rows.iter().map(|row| Known { id: row.get(0), memory: row.get(1), event_date: row.get(2) }).collect(), more))
    }

    /// `changes` as described at `apply_changes` in the database script. `when` is since when the work is
    /// under way and when it was said, None for now. `turn` is our number in the line, when we had to stand
    /// there. The second value: how many had no room.
    #[allow(clippy::too_many_arguments)]
    pub async fn apply(
        &self,
        account: Uuid,
        names: &Names,
        changes: Vec<Value>,
        vectors: Vec<f32>,
        source: &str,
        when: Option<(Timestamp, Timestamp)>,
        turn: Option<i64>,
    ) -> Result<(Vec<Applied>, usize), MemoryError> {
        let (since, said) = when.unzip();
        let rows = self
            .db
            .rows(
                "SELECT event, id, memory, previous_memory, event_date, previous_event_date, was
                   FROM clude.apply_changes($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
                params![account, names.user, names.agent, names.app, names.run, Value::Array(changes), vectors, source, since, said, turn],
            )
            .await?;
        let done = rows.iter().filter(|row| row.get::<_, &str>(0) != "FULL").map(|row| Applied {
            event: Event::named(row.get(0)),
            id: row.get(1),
            memory: row.get(2),
            previous_memory: row.get(3),
            event_date: row.get(4),
            previous_event_date: row.get(5),
            was: row.get(6),
        });
        let done: Vec<Applied> = done.collect();
        let left_out = rows.len() - done.len();
        Ok((done, left_out))
    }

    pub async fn search(&self, account: Uuid, search: &Search<'_>, vector: Option<Vec<f32>>) -> Result<Vec<(Memory, f64)>, MemoryError> {
        let Search { names, query, filter, limit, min_score } = search;
        let rows = self
            .db
            .look_through(
                account,
                "SELECT id, memory, user_id, agent_id, app_id, run_id, event_date, metadata, source, created_at, updated_at, said_at, score
                   FROM clude.search_memories($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)",
                params![
                    account,
                    names.user,
                    names.agent,
                    names.app,
                    names.run,
                    *query,
                    vector,
                    filter.metadata,
                    filter.types,
                    filter.tags,
                    filter.importance,
                    filter.about_me,
                    *limit,
                    *min_score
                ],
            )
            .await?;
        Ok(rows.iter().map(|row| (memory(row), row.get(12))).collect())
    }

    pub async fn list(
        &self,
        account: Uuid,
        names: &Names,
        filter: &Filter,
        limit: i32,
        before: Option<Before>,
    ) -> Result<Vec<Memory>, MemoryError> {
        let rows = self
            .db
            .look_through(
                account,
                "SELECT id, memory, user_id, agent_id, app_id, run_id, event_date, metadata, source, created_at, updated_at, said_at
                   FROM clude.list_memories($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)",
                params![
                    account,
                    names.user,
                    names.agent,
                    names.app,
                    names.run,
                    filter.metadata,
                    filter.types,
                    filter.tags,
                    filter.importance,
                    filter.about_me,
                    filter.since,
                    limit,
                    before.map(|b| b.at),
                    before.map(|b| b.id)
                ],
            )
            .await?;
        Ok(rows.iter().map(memory).collect())
    }

    /// Those that exist, in any order.
    pub async fn some(&self, account: Uuid, whose: Whose, ids: Vec<Uuid>) -> Result<Vec<Memory>, MemoryError> {
        let rows = self
            .db
            .rows(
                "SELECT id, memory, user_id, agent_id, app_id, run_id, event_date, metadata, source, created_at, updated_at, said_at
                   FROM clude.memories WHERE id = ANY ($2) AND account_id = $1 AND (user_id = $4) = $3",
                params![account, ids, whose == Whose::Mine, ME],
            )
            .await?;
        Ok(rows.iter().map(memory).collect())
    }

    /// Every version of a memory, oldest first. Nothing when there is no such memory.
    pub async fn history(&self, account: Uuid, whose: Whose, id: Uuid) -> Result<Option<Vec<Version>>, MemoryError> {
        let rows = self
            .db
            .rows(
                "SELECT m.memory, m.created_at, h.old_memory, h.new_memory, h.changed_at
                   FROM clude.memories m LEFT JOIN clude.memory_history h ON h.memory_id = m.id
                  WHERE m.id = $2 AND m.account_id = $1 AND (m.user_id = $4) = $3 ORDER BY h.id",
                params![account, id, whose == Whose::Mine, ME],
            )
            .await?;
        let Some(first) = rows.first() else { return Ok(None) };
        let mut versions = vec![Version {
            event: Event::Add,
            memory: first.get::<_, Option<String>>(2).unwrap_or_else(|| first.get(0)),
            previous_memory: None,
            at: first.get(1),
        }];
        versions.extend(rows.iter().filter_map(|row| {
            Some(Version { event: Event::Update, memory: row.get::<_, Option<String>>(3)?, previous_memory: row.get(2), at: row.get(4) })
        }));
        Ok(Some(versions))
    }

    /// `None` leaves a part as it is. The answer: whether there is such a memory.
    pub async fn update(
        &self,
        account: Uuid,
        whose: Whose,
        id: Uuid,
        text: Option<&str>,
        vector: Option<Vec<f32>>,
        metadata: Option<&Value>,
    ) -> Result<bool, MemoryError> {
        let row = self
            .db
            .one(
                "SELECT clude.update_memory($1, $2, $3, $4, $5, $6)",
                params![account, whose == Whose::Mine, id, text, vector, metadata.cloned()],
            )
            .await?;
        Ok(row.get(0))
    }

    /// Memories that have no vector yet, the newest first.
    pub async fn without_vector(&self, account: Uuid, max: i32) -> Result<Vec<(Uuid, String)>, MemoryError> {
        let sql =
            "SELECT id, memory FROM clude.memories WHERE account_id = $1 AND embedding IS NULL ORDER BY created_at DESC LIMIT $2::int";
        Ok(self.db.rows(sql, params![account, max]).await?.iter().map(|row| (row.get(0), row.get(1))).collect())
    }

    pub async fn set_vectors(&self, memories: Vec<Uuid>, vectors: Vec<f32>) -> Result<(), MemoryError> {
        self.db.rows("SELECT clude.set_vectors($1, $2)", params![memories, vectors]).await?;
        Ok(())
    }

    /// Returns what it takes to restore it, or nothing when there is no such memory.
    pub async fn delete(&self, account: Uuid, whose: Whose, id: Uuid) -> Result<Option<String>, MemoryError> {
        Ok(self.db.one("SELECT clude.delete_memory($1, $2, $3)", params![account, whose == Whose::Mine, id]).await?.get(0))
    }

    /// See `restore_memory` in the database script.
    pub async fn restore(&self, account: Uuid, was: &str, vector: Option<Vec<f32>>, by_hand: bool) -> Result<Option<Uuid>, MemoryError> {
        Ok(self.db.one("SELECT clude.restore_memory($1, $2, $3, now(), $4)", params![account, was, vector, by_hand]).await?.get(0))
    }

    pub async fn wipe(&self, account: Uuid, names: &Names) -> Result<i32, MemoryError> {
        let row =
            self.db.one("SELECT clude.wipe($1, $2, $3, $4, $5)", params![account, names.user, names.agent, names.app, names.run]).await?;
        Ok(row.get(0))
    }

    /// The people a developer has stored something about, by id, after the one given.
    pub async fn people(&self, account: Uuid, after: &str, limit: i32) -> Result<Vec<Person>, MemoryError> {
        let rows = self
            .db
            .look_through(
                account,
                "SELECT user_id, sum(memories)::bigint, sum(passages)::bigint, max(at) FROM (
                   (SELECT user_id, count(*) AS memories, 0 AS passages, max(created_at) AS at FROM clude.memories
                     WHERE account_id = $1 AND user_id > $2 AND user_id <> $4 GROUP BY user_id ORDER BY user_id LIMIT $3::int)
                    UNION ALL
                   (SELECT user_id, 0, count(*), max(created_at) FROM clude.passages
                     WHERE account_id = $1 AND user_id > $2 AND user_id <> $4 GROUP BY user_id ORDER BY user_id LIMIT $3::int)
                 ) both_layers GROUP BY user_id ORDER BY user_id LIMIT $3::int",
                params![account, after, limit, ME],
            )
            .await?;
        let person = |row: &Row| Person { user_id: row.get(0), memories: row.get(1), passages: row.get(2), last_added_at: row.get(3) };
        Ok(rows.iter().map(person).collect())
    }

    // ── Dreams ───────────────────────────────────────────────────────────────────────────────────

    /// The notes to dream over, none when it is not worth it, and when they were read.
    pub async fn dream_over(&self, account: Uuid) -> Result<Option<(Vec<Note>, Timestamp)>, MemoryError> {
        let sql = "SELECT id, memory, event_date, said_at, now() FROM clude.dream_over($1, $2, $3)";
        let rows = self.db.look_through(account, sql, params![account, dreams::NEWS, dreams::NOTES]).await?;
        let note = |row: &Row| Note { id: row.get(0), memory: row.get(1), event_date: row.get(2), said_at: row.get(3) };
        Ok(rows.first().map(|first| (rows.iter().map(note).collect(), first.get(4))))
    }

    /// The notes behind each dream there was, also behind those that were deleted.
    pub async fn noticed(&self, account: Uuid) -> Result<Vec<Vec<Uuid>>, MemoryError> {
        let sql = "SELECT rests_on FROM clude.dreams WHERE account_id = $1 ORDER BY created_at DESC";
        Ok(self.db.rows(sql, params![account]).await?.iter().map(|row| row.get(0)).collect())
    }

    /// `at` is when the notes were read. Returns how many of them are new.
    pub async fn keep_dreams(&self, account: Uuid, at: Timestamp, ideas: &[Idea]) -> Result<i32, MemoryError> {
        let sql = "SELECT clude.keep_dreams($1, $2, $3, $4)";
        Ok(self.db.one(sql, params![account, at, json!(ideas), dreams::KEPT]).await?.get(0))
    }

    /// The newest first.
    pub async fn dreams(&self, account: Uuid) -> Result<Vec<Dream>, MemoryError> {
        let rows = self
            .db
            .rows(
                "SELECT m.id, m.memory, m.user_id, m.agent_id, m.app_id, m.run_id, m.event_date, m.metadata, m.source, m.created_at,
                        m.updated_at, m.said_at, d.id, d.dream, d.created_at
                   FROM clude.dreams d CROSS JOIN unnest(d.rests_on) WITH ORDINALITY AS note(id, place)
                   JOIN clude.memories m ON m.id = note.id AND m.account_id = d.account_id
                  WHERE d.account_id = $1 AND d.dream IS NOT NULL ORDER BY d.created_at DESC, d.id, note.place",
                params![account],
            )
            .await?;
        let dreams = rows.chunk_by(|one, next| one.get::<_, Uuid>(12) == next.get::<_, Uuid>(12));
        let dream = |rows: &[Row]| Dream {
            id: rows[0].get(12),
            dream: rows[0].get(13),
            created_at: rows[0].get(14),
            rests_on: rows.iter().map(memory).collect(),
        };
        Ok(dreams.map(dream).collect())
    }

    /// Only its words go. What it rested on is still known, so that it does not come back. false when there
    /// is no such dream.
    pub async fn delete_dream(&self, account: Uuid, id: Uuid) -> Result<bool, MemoryError> {
        let sql =
            "UPDATE clude.dreams SET dream = NULL, until = 'infinity' WHERE account_id = $1 AND id = $2 AND dream IS NOT NULL RETURNING 1";
        Ok(self.db.changed(sql, params![account, id]).await? > 0)
    }

    pub async fn let_dream(&self, account: Uuid, on: bool) -> Result<(), MemoryError> {
        self.db.rows("SELECT clude.let_dream($1, $2)", params![account, on]).await?;
        Ok(())
    }

    // ── Passages ─────────────────────────────────────────────────────────────────────────────────

    /// `taught` are the memories that were learned from the same conversation, `message` is the answer of our
    /// own chat it ends with. Returns how many of them are kept now.
    #[allow(clippy::too_many_arguments)]
    pub async fn keep_passages(
        &self,
        account: Uuid,
        lesson: &Lesson,
        message: Option<Uuid>,
        said: Passages,
        vectors: Vec<f32>,
        taught: Vec<Uuid>,
        turn: Option<i64>,
    ) -> Result<usize, MemoryError> {
        let names = &lesson.names;
        let Passages { texts, outgrown } = said;
        let row = self
            .db
            .one(
                "SELECT clude.keep_passages($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)",
                params![
                    account,
                    names.user,
                    names.agent,
                    names.app,
                    names.run,
                    message,
                    texts,
                    vectors,
                    outgrown,
                    lesson.metadata,
                    taught,
                    lesson.since,
                    lesson.said,
                    turn
                ],
            )
            .await?;
        Ok(usize::try_from(row.get::<_, i32>(0)).unwrap_or_default())
    }

    /// `without`: not what these answers of our own chat are about.
    pub async fn search_passages(
        &self,
        account: Uuid,
        search: &Search<'_>,
        limit: i32,
        without: Vec<Uuid>,
        vector: Option<Vec<f32>>,
    ) -> Result<Vec<(Passage, f64)>, MemoryError> {
        let Search { names, query, filter, min_score, .. } = search;
        let rows = self
            .db
            .look_through(
                account,
                "SELECT id, passage, user_id, agent_id, app_id, run_id, metadata, message_id, said_at, created_at, score
                   FROM clude.search_passages($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
                params![
                    account,
                    names.user,
                    names.agent,
                    names.app,
                    names.run,
                    filter.metadata,
                    without,
                    *query,
                    vector,
                    limit,
                    *min_score
                ],
            )
            .await?;
        Ok(rows.iter().map(|row| (passage(row), row.get(10))).collect())
    }

    pub async fn list_passages(
        &self,
        account: Uuid,
        names: &Names,
        limit: i32,
        before: Option<Before>,
    ) -> Result<Vec<Passage>, MemoryError> {
        let (at, id) = before.map(|b| (b.at, b.id)).unzip();
        let rows = self
            .db
            .look_through(
                account,
                "SELECT id, passage, user_id, agent_id, app_id, run_id, metadata, message_id, said_at, created_at
                   FROM clude.list_passages($1, $2, $3, $4, $5, $6, $7, $8)",
                params![account, names.user, names.agent, names.app, names.run, limit, at, id],
            )
            .await?;
        Ok(rows.iter().map(passage).collect())
    }

    /// One, or all under these names. Returns how many went.
    pub async fn delete_passages(&self, account: Uuid, id: Option<Uuid>, names: &Names) -> Result<i32, MemoryError> {
        let row = self
            .db
            .one(
                "SELECT clude.delete_passages($1, $2, $3, $4, $5, $6)",
                params![account, id, names.user, names.agent, names.app, names.run],
            )
            .await?;
        Ok(row.get(0))
    }

    /// Deletes what was said about these topics. `vectors` are those of questions, all in one row.
    pub async fn forget_topics(&self, account: Uuid, lesson: &Lesson, topics: &[String], vectors: Vec<f32>) -> Result<(), MemoryError> {
        let names = &lesson.names;
        self.db
            .one(
                "SELECT clude.forget_topics($1, $2, $3, $4, $5, $6, $7, $8)",
                params![account, names.user, names.agent, names.app, names.run, topics.to_vec(), vectors, lesson.since],
            )
            .await?;
        Ok(())
    }
}

fn passage(row: &Row) -> Passage {
    let name = |i: usize| Some(row.get::<_, String>(i)).filter(|n| !n.is_empty());
    Passage {
        id: row.get(0),
        text: row.get(1),
        user_id: name(2),
        agent_id: name(3),
        app_id: name(4),
        run_id: name(5),
        metadata: row.get(6),
        message: row.get(7),
        said_at: row.get(8),
        created_at: row.get(9),
    }
}

fn memory(row: &Row) -> Memory {
    let name = |i: usize| Some(row.get::<_, String>(i)).filter(|n| !n.is_empty());
    Memory {
        id: row.get(0),
        memory: row.get(1),
        user_id: name(2),
        agent_id: name(3),
        app_id: name(4),
        run_id: name(5),
        event_date: row.get::<_, Option<Date>>(6),
        metadata: row.get(7),
        source: row.get(8),
        created_at: row.get(9),
        updated_at: row.get(10),
        said_at: row.get(11),
    }
}
