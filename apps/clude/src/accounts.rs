//! Customers: their account, signed-in browsers, keys, and what is left of their month.

use axum::http::StatusCode;
use jiff::Timestamp;
use serde::Serialize;
use tokio_postgres::Row;
use uuid::Uuid;

use crate::{
    db::{Db, DbError},
    error::{ApiError, Result},
    models::Spent,
    params, plans, secrets,
};

/// What a call takes from the monthly allowance.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Add,
    Search,
    Nothing,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Add => "add",
            Self::Search => "search",
            Self::Nothing => "",
        }
    }
}

/// The caller's account at the moment of a call.
#[derive(Clone, Debug)]
pub struct Caller {
    pub account: Uuid,
    /// false when the monthly allowance for this kind of call is used up.
    pub allowed: bool,
    pub used: i32,
    /// None for calls that take nothing.
    pub limit: Option<i32>,
    pub memories_stored: i32,
    pub max_memories: i32,
    pub period_start: Timestamp,
    pub resets_at: Timestamp,
    /// When the call began, by the clock of the database.
    pub opened_at: Timestamp,
    pub pays: bool,
}

const CALLER: &str = "account_id, allowed, used, monthly_limit, memories_stored, max_memories, period_starts, resets_at, opened_at,
                      plan <> 'free'";

fn caller(row: &Row) -> Caller {
    Caller {
        account: row.get(0),
        allowed: row.get(1),
        used: row.get(2),
        limit: row.get(3),
        memories_stored: row.get(4),
        max_memories: row.get(5),
        period_start: row.get(6),
        resets_at: row.get(7),
        opened_at: row.get(8),
        pays: row.get(9),
    }
}

impl Caller {
    pub fn storage_is_full(&self) -> bool {
        self.memories_stored >= self.max_memories
    }
}

#[derive(Debug, Serialize)]
pub struct ApiKey {
    pub id: Uuid,
    pub name: String,
    pub hint: String,
    pub created_at: Timestamp,
    pub last_used_at: Option<Timestamp>,
}

#[derive(Debug, Serialize)]
pub struct Connection {
    pub id: Uuid,
    pub name: String,
    pub created_at: Timestamp,
    pub last_used_at: Option<Timestamp>,
}

/// Somebody who is signed in with a browser.
#[derive(Clone, Debug)]
pub struct Session {
    pub account: Uuid,
    /// What they signed in with, only to show it to them.
    pub label: String,
}

/// Where an account stands this month.
#[derive(Debug)]
pub struct Standing {
    pub plan: String,
    pub adds: (i32, i32),
    pub searches: (i32, i32),
    pub memories: (i32, i32),
    /// Those about the account holder. The others are about the users of an app they have built.
    pub own_memories: i64,
    /// Those are not limited in another way than memories, see `keep_passages` in the database.
    pub passages: i32,
    /// Millionths of a dollar: used, and the budget.
    pub chat: (i64, i64),
    pub period_start: Timestamp,
    pub resets_at: Timestamp,
    /// This month has less than the plan, because not all of it was paid for, see `allowance` in the database.
    pub partly: bool,
    /// Whether they were ever on their way to pay.
    pub customer: bool,
    pub subscription: Option<Subscription>,
    pub instructions: String,
    /// Whether Clude goes over their notes while they are away.
    pub may_dream: bool,
}

#[derive(Debug, Serialize)]
pub struct Subscription {
    pub status: Option<String>,
    pub ends_at: Option<Timestamp>,
}

const MAX_KEYS: i64 = 20;
const SESSION_DAYS: i32 = 30;
/// Keys look like this, so that they are recognized when somebody publishes one by mistake.
const KEY_PREFIX: &str = "clude_sk_";
const KEY_LENGTH: usize = 40;

#[derive(Clone)]
pub struct Accounts {
    pub db: Db,
}

impl Accounts {
    // ── Opening ──────────────────────────────────────────────────────────────────────────────────

    /// Nothing comes back when the key does not exist or was revoked.
    pub async fn open_with_key(&self, key_hash: &str, kind: Kind) -> Result<Option<Caller>> {
        let sql = format!("SELECT {CALLER} FROM clude.open_with_key($1, $2)");
        Ok(self.db.row(&sql, params![key_hash, kind.name()]).await?.as_ref().map(caller))
    }

    /// For a connected app. Also says which app it is and what it may do.
    pub async fn open_with_token(&self, token_hash: &str, kind: Kind) -> Result<Option<(Caller, String, String)>> {
        let sql = format!("SELECT {CALLER}, app, scope FROM clude.open_with_token($1, $2)");
        let row = self.db.row(&sql, params![token_hash, kind.name()]).await?;
        Ok(row.as_ref().map(|row| (caller(row), row.get(10), row.get(11))))
    }

    pub async fn open(&self, account: Uuid, kind: Kind) -> Result<Caller> {
        let sql = format!("SELECT {CALLER} FROM clude.take($1, $2)");
        let row = self.db.row(&sql, params![account, kind.name()]).await?;
        row.as_ref().map(caller).ok_or_else(account_is_gone)
    }

    /// Afterwards: takes what the call has really used, or gives it back when it failed on our side. Returns
    /// how many of this kind are used up by now.
    pub async fn settle(&self, caller: &Caller, kind: Kind, failed: bool, spent: Spent) -> Result<i32> {
        if failed && kind != Kind::Nothing && self.give_back(caller, kind, spent).await? {
            return Ok(caller.used - 1);
        }
        let Spent { input_tokens, output_tokens, cost } = spent;
        let (account, period) = (caller.account, caller.period_start);
        let row = match kind {
            Kind::Add if cost > 0 => {
                let params = params![account, period, input_tokens, output_tokens, cost, plans::PER_ADD];
                self.db.one("SELECT clude.count_add($1, $2, $3, $4, $5, $6)", params).await?
            }
            Kind::Search if cost > plans::PER_SEARCH => {
                self.db.one("SELECT clude.count_search($1, $2, $3, $4)", params![account, period, cost, plans::PER_SEARCH]).await?
            }
            _ => return Ok(caller.used),
        };
        Ok(row.get(0))
    }

    /// Customers pay only for calls that worked. false when this happens to them all the time.
    async fn give_back(&self, caller: &Caller, kind: Kind, spent: Spent) -> Result<bool> {
        let sql = "SELECT clude.give_back($1, $2, $3, $4, $5)";
        let row = self.db.one(sql, params![caller.account, caller.period_start, kind.name(), spent.cost, plans::PER_ADD]).await?;
        Ok(row.get(0))
    }

    /// What something has cost that nobody has asked for. That is our loss.
    pub async fn count_loss(&self, account: Uuid, spent: Spent) -> Result<(), DbError> {
        self.db.rows("SELECT clude.note_cost($1, $2)", params![account, spent.cost]).await?;
        Ok(())
    }

    pub async fn standing(&self, account: Uuid) -> Result<Standing> {
        let row = self
            .db
            .row(
                "SELECT a.plan, coalesce(u.adds, 0), l.adds, coalesce(u.searches, 0), l.searches,
                        a.memories_stored, a.max_memories, coalesce(u.chat_cost, 0), l.chat,
                        p.start, clude.period_end(a.usage_anchor, now()), a.stripe_customer_id IS NOT NULL,
                        a.stripe_subscription_id IS NOT NULL, a.subscription_status, a.subscription_ends_at, a.instructions,
                        (SELECT count(*) FROM clude.memories m WHERE m.account_id = a.id AND m.user_id = ' me'), a.passages_stored,
                        a.may_dream, (l.adds, l.searches, l.chat) <> (a.adds_per_month, a.searches_per_month, a.chat_budget)
                   FROM clude.accounts a
                  CROSS JOIN LATERAL (SELECT clude.period_start(a.usage_anchor, now()) AS start) p
                  CROSS JOIN LATERAL clude.allowance(a.id, p.start) l
                   LEFT JOIN clude.usage u ON u.account_id = a.id AND u.period_start = p.start
                  WHERE a.id = $1",
                params![account],
            )
            .await?
            .ok_or_else(account_is_gone)?;
        Ok(Standing {
            plan: row.get(0),
            adds: (row.get(1), row.get(2)),
            searches: (row.get(3), row.get(4)),
            memories: (row.get(5), row.get(6)),
            chat: (row.get(7), row.get(8)),
            period_start: row.get(9),
            resets_at: row.get(10),
            customer: row.get(11),
            subscription: row.get::<_, bool>(12).then(|| Subscription { status: row.get(13), ends_at: row.get(14) }),
            instructions: row.get(15),
            own_memories: row.get(16),
            passages: row.get(17),
            may_dream: row.get(18),
            partly: row.get(19),
        })
    }

    pub async fn pays(&self, account: Uuid) -> Result<bool, DbError> {
        Ok(self.db.row("SELECT 1 FROM clude.accounts WHERE id = $1 AND plan <> 'free'", params![account]).await?.is_some())
    }

    // ── Signing in ───────────────────────────────────────────────────────────────────────────────

    /// Opens a session for a login that has just been proven. The first visit opens a free account.
    /// Also returns the secret for the cookie.
    pub async fn sign_in(&self, login_id: &str, label: &str) -> Result<(Session, String)> {
        let free = plans::free();
        let secret = secrets::random(43);
        // Selected and inserted in one go. When two first visits meet, one of them finds nothing in
        // either half and simply asks again.
        for _ in 0..3 {
            let row = self
                .db
                .row(
                    "WITH opened AS (
                       INSERT INTO clude.accounts (login_id, plan, adds_per_month, searches_per_month, max_memories, chat_budget)
                       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (login_id) DO NOTHING RETURNING id
                     ), account AS (
                       SELECT id FROM opened UNION ALL SELECT id FROM clude.accounts WHERE login_id = $1 LIMIT 1
                     )
                     INSERT INTO clude.sessions (token_hash, account_id, label, expires_at)
                     SELECT $7, id, $8, now() + make_interval(days => $9) FROM account RETURNING account_id",
                    params![
                        login_id,
                        free.id,
                        free.adds,
                        free.searches,
                        free.memories,
                        free.chat_budget(),
                        secrets::fingerprint(&secret),
                        label,
                        SESSION_DAYS
                    ],
                )
                .await?;
            if let Some(row) = row {
                return Ok((Session { account: row.get(0), label: label.into() }, secret));
            }
        }
        Err(ApiError::unavailable("Signing in did not work. Try again in a moment"))
    }

    /// Some accounts that were brought over only know the wallet of their owner. Whether any still wait.
    pub async fn any_waiting(&self) -> Result<bool> {
        Ok(self.db.one("SELECT EXISTS (SELECT 1 FROM clude.accounts WHERE login_id LIKE 'wallet:%')", &[]).await?.get(0))
    }

    /// The accounts that wait for one of these wallets belong to this login from now on.
    pub async fn hand_over(&self, wallets: &[String], login_id: &str) -> Result<()> {
        if wallets.is_empty() {
            return Ok(());
        }
        let waiting: Vec<String> = wallets.iter().map(|address| format!("wallet:{address}")).collect();
        let row = self.db.one("SELECT clude.hand_over($1, $2)", params![login_id, waiting]).await?;
        let many: i32 = row.get(0);
        if many > 0 {
            tracing::info!(many, "accounts that were brought over have found their owner");
        }
        Ok(())
    }

    /// Who a cookie belongs to. Each visit after a day keeps the session alive for another 30.
    pub async fn session(&self, secret: &str) -> Result<Option<Session>> {
        let hash = secrets::fingerprint(secret);
        let row = self
            .db
            .row(
                "SELECT account_id, label, last_seen_at < now() - interval '1 day'
                   FROM clude.sessions WHERE token_hash = $1 AND expires_at > now()",
                params![hash],
            )
            .await?;
        let Some(row) = row else { return Ok(None) };
        if row.get(2) {
            self.db
                .rows(
                    "UPDATE clude.sessions SET last_seen_at = now(), expires_at = now() + make_interval(days => $2)
                      WHERE token_hash = $1",
                    params![hash, SESSION_DAYS],
                )
                .await?;
        }
        Ok(Some(Session { account: row.get(0), label: row.get(1) }))
    }

    pub async fn sign_out(&self, secret: &str) -> Result<()> {
        self.db.rows("DELETE FROM clude.sessions WHERE token_hash = $1", params![secrets::fingerprint(secret)]).await?;
        Ok(())
    }

    /// Everything of the account goes with it: memories, chats, keys, connections, sessions. With
    /// `login` a job is left to delete the login as well.
    pub async fn delete(&self, account: Uuid, login: bool) -> Result<()> {
        self.db.rows("SELECT clude.delete_account($1, $2)", params![account, login]).await?;
        Ok(())
    }

    /// Whether somebody with this login has an account.
    pub async fn exists(&self, login_id: &str) -> Result<bool, DbError> {
        Ok(self.db.row("SELECT 1 FROM clude.accounts WHERE login_id = $1", params![login_id]).await?.is_some())
    }

    pub async fn set_instructions(&self, account: Uuid, text: &str) -> Result<()> {
        self.db.rows("UPDATE clude.accounts SET instructions = $2, updated_at = now() WHERE id = $1", params![account, text]).await?;
        Ok(())
    }

    // ── Keys and connected apps ──────────────────────────────────────────────────────────────────

    /// The keys that work, newest first.
    pub async fn keys(&self, account: Uuid) -> Result<Vec<ApiKey>> {
        let rows = self
            .db
            .rows(
                "SELECT id, name, hint, created_at, last_used_at FROM clude.api_keys
                  WHERE account_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC, id",
                params![account],
            )
            .await?;
        Ok(rows.iter().map(api_key).collect())
    }

    /// The only moment the key itself is known.
    pub async fn create_key(&self, account: Uuid, name: &str) -> Result<(ApiKey, String)> {
        let key = format!("{KEY_PREFIX}{}", secrets::random(KEY_LENGTH));
        let hint = format!("{}…", &key[..KEY_PREFIX.len() + 4]);
        let row = self
            .db
            .row(
                "INSERT INTO clude.api_keys (account_id, name, key_hash, hint)
                 SELECT $1, $2, $3, $4
                  WHERE (SELECT count(*) FROM clude.api_keys WHERE account_id = $1 AND revoked_at IS NULL) < $5
                 RETURNING id, name, hint, created_at, last_used_at",
                params![account, name, secrets::fingerprint(&key), hint, MAX_KEYS],
            )
            .await?;
        match row {
            Some(row) => Ok((api_key(&row), key)),
            None => Err(ApiError::new(
                StatusCode::CONFLICT,
                "too_many_keys",
                format!("An account can have {MAX_KEYS} keys. Delete one you no longer use"),
            )),
        }
    }

    /// false when the account has no such key.
    pub async fn revoke_key(&self, account: Uuid, id: Uuid) -> Result<bool> {
        let done = self
            .db
            .changed(
                "UPDATE clude.api_keys SET revoked_at = now()
                  WHERE account_id = $1 AND id = $2 AND revoked_at IS NULL RETURNING 1",
                params![account, id],
            )
            .await?;
        Ok(done > 0)
    }

    pub async fn connections(&self, account: Uuid) -> Result<Vec<Connection>> {
        let rows = self
            .db
            .rows(
                "SELECT id, name, created_at, last_used_at FROM clude.connections
                  WHERE account_id = $1 AND EXISTS (
                    SELECT 1 FROM clude.oauth_tokens t WHERE t.connection_id = connections.id AND t.expires_at > now())
                  ORDER BY created_at DESC, id",
                params![account],
            )
            .await?;
        Ok(rows
            .iter()
            .map(|row| Connection { id: row.get(0), name: row.get(1), created_at: row.get(2), last_used_at: row.get(3) })
            .collect())
    }

    /// Cuts the app off at once: its tokens go with the connection.
    pub async fn disconnect(&self, account: Uuid, id: Uuid) -> Result<bool> {
        let done =
            self.db.changed("DELETE FROM clude.connections WHERE account_id = $1 AND id = $2 RETURNING 1", params![account, id]).await?;
        Ok(done > 0)
    }
}

/// Also the keys of the Clude before this one, which people still have in their programs.
pub fn is_key(text: &str) -> bool {
    let rest = |prefix: &str, length: usize| text.strip_prefix(prefix).filter(|rest| rest.len() == length);
    rest(KEY_PREFIX, KEY_LENGTH).is_some_and(|rest| rest.bytes().all(|b| b.is_ascii_alphanumeric()))
        || rest("clk_", 48).is_some_and(|rest| rest.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

fn api_key(row: &Row) -> ApiKey {
    ApiKey { id: row.get(0), name: row.get(1), hint: row.get(2), created_at: row.get(3), last_used_at: row.get(4) }
}

fn account_is_gone() -> ApiError {
    ApiError::new(StatusCode::UNAUTHORIZED, "not_signed_in", "This account no longer exists")
}
