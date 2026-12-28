//! Taking everything along, and deleting the account.

use std::io;

use axum::{
    body::Body as Content,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use jiff::Timestamp;
use serde_json::json;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use uuid::Uuid;

use super::{super::Shared, Body, Fields, give, guard};
use crate::{
    accounts::Session,
    db::{Db, DbError},
    error::{ApiError, Result},
    memory::ME,
    params,
};

pub async fn delete(State(app): State<Shared>, session: Session, headers: HeaderMap, Body(body): Body) -> Result<Response> {
    let mut fields = Fields::of(body)?;
    let sure = fields.take("confirm", "must be the word \"delete\"", |value| (value == "delete").then_some(()))?;
    Fields::needed("confirm", sure, "is missing")?;
    fields.done()?;
    // Before anything is deleted, because nobody could stop the payments afterwards.
    match &app.billing {
        Some(billing) => billing.forget(session.account).await?,
        None if app.accounts.standing(session.account).await?.subscription.is_some() => {
            return Err(ApiError::not_set_up("Your subscription cannot be ended right now. Try again later"));
        }
        None => {}
    }
    app.accounts.delete(session.account, app.privy.as_ref().is_some_and(|it| it.may_act())).await?;
    let mut response = StatusCode::NO_CONTENT.into_response();
    if guard::cookie_in(&app, &headers).is_some() {
        give(&mut response, &guard::set_cookie(&app, None));
    }
    Ok(response)
}

/// Everything in one file. It is sent while it is being read, because it can be large.
pub async fn export(State(app): State<Shared>, session: Session) -> Result<Response> {
    if !app.limits.allow(&format!("e {}", session.account), 3) {
        return Err(guard::too_fast());
    }
    let standing = app.accounts.standing(session.account).await?;
    let now = Timestamp::now();
    let about = json!({ "signed_in_as": session.label, "plan": standing.plan, "instructions": standing.instructions });
    let start = format!("{{\n\"exported_at\": \"{now}\",\n\"account\": {about},\n");
    let (sender, receiver) = mpsc::channel(2);
    tokio::spawn(async move {
        let file = File { db: app.db.clone(), account: session.account, sender };
        // An error breaks the download off. So nobody takes half a file for all of it.
        if let Err(Stop::Failed(error)) = file.write(start).await {
            tracing::error!(%error, "an export was broken off");
            let _ = file.sender.send(Err(io::Error::other("broken off"))).await;
        }
    });
    let name = format!("attachment; filename=\"clude-{}.json\"", now.strftime("%Y-%m-%d"));
    let headers = [(header::CONTENT_TYPE, "application/json".to_owned()), (header::CONTENT_DISPOSITION, name)];
    Ok((headers, Content::from_stream(ReceiverStream::new(receiver))).into_response())
}

struct File {
    db: Db,
    account: Uuid,
    sender: mpsc::Sender<io::Result<String>>,
}

enum Stop {
    Failed(DbError),
    /// They closed the page.
    Gone,
}

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        Self::Failed(error)
    }
}

const PAGE: usize = 500;

const MEMORY: &str = "json_strip_nulls(json_build_object(
    'user_id', nullif(nullif(m.user_id, ''), ' me'), 'agent_id', nullif(m.agent_id, ''), 'app_id', nullif(m.app_id, ''),
    'run_id', CASE WHEN m.user_id <> ' me' THEN nullif(m.run_id, '') END,
    'about', CASE WHEN m.user_id = ' me' THEN nullif(replace(m.run_id, chr(10), ', '), '') END,
    'memory', m.memory, 'event_date', m.event_date, 'metadata', nullif(m.metadata, '{}'),
    'source', nullif(m.source, ''), 'created_at', m.created_at, 'updated_at', m.updated_at,
    'before', (SELECT json_agg(json_build_object('memory', h.old_memory, 'until', h.changed_at) ORDER BY h.id)
                 FROM clude.memory_history h WHERE h.memory_id = m.id)))::text, m.user_id, m.created_at, m.id";

impl File {
    async fn write(&self, start: String) -> Result<(), Stop> {
        self.send(format!("{start}\"memories\": [")).await?;
        self.memories_of(ME, &mut true).await?;
        self.send("\n],\n\"dreams\": [".into()).await?;
        self.dreams().await?;
        self.send("\n],\n\"memories_of_your_users\": [".into()).await?;
        self.memories_of_users().await?;
        self.send("\n],\n\"passages_of_your_users\": [".into()).await?;
        self.passages_of_users().await?;
        self.send("\n],\n\"chats\": [".into()).await?;
        self.chats().await?;
        self.send("\n]\n}\n".into()).await
    }

    async fn send(&self, text: String) -> Result<(), Stop> {
        self.sender.send(Ok(text)).await.map_err(|_| Stop::Gone)
    }

    /// Entries of a list that goes on over several pages.
    async fn send_all(&self, entries: impl Iterator<Item = String>, first: &mut bool) -> Result<(), Stop> {
        let mut text = String::new();
        for entry in entries {
            text.push_str(if *first { "\n" } else { ",\n" });
            text.push_str(&entry);
            *first = false;
        }
        if text.is_empty() { Ok(()) } else { self.send(text).await }
    }

    /// The oldest first.
    async fn memories_of(&self, user: &str, first: &mut bool) -> Result<(), Stop> {
        self.memories_after(user, None, first).await
    }

    async fn memories_after(&self, user: &str, mut last: Option<(Timestamp, Uuid)>, first: &mut bool) -> Result<(), Stop> {
        let sql = format!(
            "SELECT {MEMORY} FROM clude.memories m
              WHERE m.account_id = $1 AND m.user_id = $2 AND ($3 IS NULL OR (m.created_at, m.id) > ($3, $4))
              ORDER BY m.created_at, m.id LIMIT {PAGE}"
        );
        loop {
            let (at, id) = last.unzip();
            let rows = self.db.rows(&sql, params![self.account, user, at, id]).await?;
            self.send_all(rows.iter().map(|row| row.get(0)), first).await?;
            match rows.last() {
                Some(row) if rows.len() == PAGE => last = Some((row.get(2), row.get(3))),
                _ => return Ok(()),
            }
        }
    }

    /// Never more than a few, the newest first.
    async fn dreams(&self) -> Result<(), Stop> {
        let sql = "SELECT json_build_object('dream', d.dream, 'created_at', d.created_at, 'from',
                            (SELECT json_agg(m.memory ORDER BY note.place) FROM unnest(d.rests_on) WITH ORDINALITY AS note(id, place)
                               JOIN clude.memories m ON m.id = note.id))::text
                     FROM clude.dreams d WHERE d.account_id = $1 AND d.dream IS NOT NULL ORDER BY d.created_at DESC";
        let rows = self.db.rows(sql, params![self.account]).await?;
        self.send_all(rows.iter().map(|row| row.get(0)), &mut true).await
    }

    /// One user after the other. Each page begins with whoever comes after the last one, so that also
    /// very many users with a few memories each are quickly read.
    async fn memories_of_users(&self) -> Result<(), Stop> {
        let sql = format!(
            "SELECT {MEMORY} FROM clude.memories m
              WHERE m.account_id = $1 AND m.user_id <> ' me' AND ($2 IS NULL OR m.user_id < $2)
              ORDER BY m.user_id DESC, m.created_at, m.id LIMIT {PAGE}"
        );
        let mut first = true;
        let mut after: Option<String> = None;
        loop {
            let rows = self.db.rows(&sql, params![self.account, after]).await?;
            self.send_all(rows.iter().map(|row| row.get(0)), &mut first).await?;
            let Some(row) = rows.last().filter(|_| rows.len() == PAGE) else { return Ok(()) };
            // The page may have ended in the middle of somebody.
            let user: String = row.get(1);
            self.memories_after(&user, Some((row.get(2), row.get(3))), &mut first).await?;
            after = Some(user);
        }
    }

    /// One user after the other, the oldest first. Those from our own chat are not in here, the chats are.
    async fn passages_of_users(&self) -> Result<(), Stop> {
        let sql = format!(
            "SELECT json_strip_nulls(json_build_object(
                      'user_id', nullif(p.user_id, ''), 'agent_id', nullif(p.agent_id, ''), 'app_id', nullif(p.app_id, ''),
                      'run_id', nullif(p.run_id, ''), 'text', p.passage, 'metadata', nullif(p.metadata, '{{}}'),
                      'said_at', p.said_at))::text, p.user_id, p.said_at, p.id
               FROM clude.passages p
              WHERE p.account_id = $1 AND p.user_id <> ' me' AND ($2 IS NULL OR (p.user_id, p.said_at, p.id) > ($2, $3, $4))
              ORDER BY p.user_id, p.said_at, p.id LIMIT {PAGE}"
        );
        let mut first = true;
        let mut last: Option<(String, Timestamp, Uuid)> = None;
        loop {
            let (user, at, id) = match &last {
                Some((user, at, id)) => (Some(user.as_str()), Some(*at), Some(*id)),
                None => (None, None, None),
            };
            let rows = self.db.rows(&sql, params![self.account, user, at, id]).await?;
            self.send_all(rows.iter().map(|row| row.get(0)), &mut first).await?;
            match rows.last() {
                Some(row) if rows.len() == PAGE => last = Some((row.get(1), row.get(2), row.get(3))),
                _ => return Ok(()),
            }
        }
    }

    /// The newest first. In the order in which they were begun, because a chat that somebody goes on with in
    /// the meantime must not move.
    async fn chats(&self) -> Result<(), Stop> {
        let mut first = true;
        let mut last: Option<(Timestamp, Uuid)> = None;
        loop {
            let (at, id) = last.unzip();
            let sql = "SELECT c.id, c.created_at, json_build_object('title', c.title, 'created_at', c.created_at)::text
                         FROM clude.chats c WHERE c.account_id = $1 AND ($2 IS NULL OR (c.created_at, c.id) < ($2, $3))
                        ORDER BY c.created_at DESC, c.id DESC LIMIT 100";
            let chats = self.db.rows(sql, params![self.account, at, id]).await?;
            for chat in &chats {
                let head: String = chat.get(2);
                let head = format!("{}, \"messages\": [", head.trim_end_matches('}'));
                self.send_all([head].into_iter(), &mut first).await?;
                self.messages(chat.get(0)).await?;
                self.send("\n]}".into()).await?;
            }
            let Some(chat) = chats.last() else { return Ok(()) };
            last = Some((chat.get(1), chat.get(0)));
        }
    }

    async fn messages(&self, chat: Uuid) -> Result<(), Stop> {
        const MESSAGES: usize = 100;
        let sql = format!(
            "SELECT json_strip_nulls(json_build_object('from', CASE m.role WHEN 'user' THEN 'you' ELSE 'clude' END,
                      'text', m.content, 'at', m.created_at,
                      'files', (SELECT json_agg(f.name ORDER BY f.place, f.id) FROM clude.files f WHERE f.message_id = m.id)))::text,
                    m.position
               FROM clude.messages m WHERE m.chat_id = $1 AND m.position > $2 ORDER BY m.position LIMIT {MESSAGES}"
        );
        let mut first = true;
        let mut last = -1;
        loop {
            let rows = self.db.rows(&sql, params![chat, last]).await?;
            self.send_all(rows.iter().map(|row| row.get(0)), &mut first).await?;
            match rows.last() {
                Some(row) if rows.len() == MESSAGES => last = row.get(1),
                _ => return Ok(()),
            }
        }
    }
}
