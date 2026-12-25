//! The database. Every query is one round trip and leaves nothing behind on the connection, so a
//! pooler that hands connections from one query to the next ("transaction mode") is fine.
//!
//! A query runs in a task of its own. When whoever asked stops waiting, it still comes to its end, and
//! nobody ever gets a connection on which something is going on.

use std::{
    error::Error,
    fmt,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use bytes::BytesMut;
use deadpool_postgres::{Manager, ManagerConfig, Object, Pool, RecyclingMethod, Runtime, Timeouts};
use jiff::{Timestamp, civil::Date};
use rustls::pki_types::{CertificateDer, pem::PemObject};
use serde_json::Value;
use tokio::time::timeout;
use tokio_postgres::{
    Row,
    config::{Host, SslMode},
    error::SqlState,
    types::{IsNull, ToSql, Type, to_sql_checked},
};
use tokio_postgres_rustls::MakeRustlsConnect;
use uuid::Uuid;

use crate::slots::{Slot, Slots};

/// Supabase signs the certificates of its databases itself.
const SUPABASE_CA: &str = include_str!("../certs/supabase-2021.crt");
/// The files are applied in this order, each once.
const MIGRATIONS: &[(&str, &str)] = &[("0001_start", include_str!("../migrations/0001_start.sql"))];
/// No query of ours takes this long. A connection that broke without a word would hang forever.
const SLOWEST: Duration = Duration::from_secs(25);
/// Looking through somebody's memories takes a few thousandths of a second. After this long the database
/// itself stops, so that it never works on for nobody.
const LOOK: &str = "BEGIN READ ONLY; SET LOCAL statement_timeout = '5s'; SET LOCAL jit = off";
/// How long to wait for a free connection, or for the turn to look through something.
const PATIENCE: Duration = Duration::from_secs(10);
/// After such a pause the connections may be gone, for example because the server was asleep.
const QUIET_MS: u64 = 30_000;

#[derive(Clone)]
pub struct Db {
    pool: Pool,
    tls: MakeRustlsConnect,
    last_used: Arc<AtomicU64>,
    /// For `look_through`.
    looks: Arc<Slots>,
}

#[derive(Debug, thiserror::Error)]
pub enum DbError {
    /// The same thing is there already.
    #[error("already exists")]
    Duplicate,
    /// There is a U+0000 in a text, which the database cannot keep.
    #[error("a text with U+0000")]
    Unstorable,
    /// Raised by our own functions.
    #[error("{0}")]
    Raised(String),
    #[error("database: {0}")]
    Failed(String),
}

impl From<tokio_postgres::Error> for DbError {
    fn from(error: tokio_postgres::Error) -> Self {
        let Some(db) = error.as_db_error() else { return Self::Failed(error.to_string()) };
        match *db.code() {
            SqlState::UNIQUE_VIOLATION => Self::Duplicate,
            SqlState::CHARACTER_NOT_IN_REPERTOIRE | SqlState::UNTRANSLATABLE_CHARACTER => Self::Unstorable,
            SqlState::RAISE_EXCEPTION => Self::Raised(db.message().to_owned()),
            // Not `db.detail()`: it can quote what is stored.
            _ => Self::Failed(format!("{} ({})", db.message(), db.code().code())),
        }
    }
}

/// A value and its type in the database, so that the database does not have to be asked for it.
pub type Param<'a> = (&'a (dyn ToSql + Sync), Type);

pub trait Typed: ToSql + Sync {
    const TYPE: Type;
}

macro_rules! typed {
    ($($rust:ty => $db:ident),* $(,)?) => {
        $(impl Typed for $rust { const TYPE: Type = Type::$db; })*
    };
}
typed! {
    &str => TEXT, String => TEXT, Vec<String> => TEXT_ARRAY,
    bool => BOOL, i32 => INT4, i64 => INT8, f64 => FLOAT8, Vec<f32> => FLOAT4_ARRAY, &[f32] => FLOAT4_ARRAY,
    Uuid => UUID, Vec<Uuid> => UUID_ARRAY, Vec<i64> => INT8_ARRAY, Value => JSONB, Vec<Value> => JSONB_ARRAY, Timestamp => TIMESTAMPTZ, Date => DATE, Vec<u8> => BYTEA,
}
impl<T: Typed> Typed for Option<T> {
    const TYPE: Type = T::TYPE;
}

pub fn param<T: Typed>(value: &T) -> Param<'_> {
    (value, T::TYPE)
}

/// A value the way it is sent, so that the query does not need whoever asked any more.
struct Packed(Option<BytesMut>);

impl Packed {
    fn all(params: &[Param<'_>]) -> Result<Vec<(Self, Type)>, DbError> {
        let pack = |(value, kind): &Param<'_>| {
            let mut bytes = BytesMut::new();
            let null = value.to_sql_checked(kind, &mut bytes).map_err(|e| DbError::Failed(e.to_string()))?;
            Ok((Self(matches!(null, IsNull::No).then_some(bytes)), kind.clone()))
        };
        params.iter().map(pack).collect()
    }
}

/// Without the value, which is nobody's business.
impl fmt::Debug for Packed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a value")
    }
}

impl ToSql for Packed {
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, Box<dyn Error + Sync + Send>> {
        let Some(bytes) = &self.0 else { return Ok(IsNull::Yes) };
        out.extend_from_slice(bytes);
        Ok(IsNull::No)
    }

    fn accepts(_: &Type) -> bool {
        true
    }

    to_sql_checked!();
}

/// `params![account, name]`: the values for `$1`, `$2` and so on.
#[macro_export]
macro_rules! params {
    ($($value:expr),* $(,)?) => { &[$($crate::db::param(&$value)),*] };
}

/// The address without the extras that only other programs know. Vercel, for example, ends it with
/// `?sslmode=require&supa=base-pooler.x`.
fn without_strangers(url: &str) -> String {
    // There is also "host=… user=…", which has no such extras.
    if !url.contains("://") {
        return url.into();
    }
    let host = url.rfind('@').unwrap_or(0); // a password may contain a question mark
    let Some(end) = url[host..].find('?').map(|at| host + at) else { return url.into() };
    let known = |extra: &&str| format!("postgres://a@b/c?{extra}").parse::<tokio_postgres::Config>().is_ok();
    let extras: Vec<&str> = url[end + 1..].split('&').filter(known).collect();
    format!("{}?{}", &url[..end], extras.join("&"))
}

impl Db {
    /// Does not connect yet. That happens with the first query.
    pub fn new(url: &str, ca: Option<&str>, connections: usize) -> Result<Self, String> {
        let mut config: tokio_postgres::Config = without_strangers(url).parse().map_err(|e| format!("DATABASE_URL: {e}"))?;
        let local = config.get_hosts().iter().all(|host| match host {
            Host::Tcp(name) => matches!(name.as_str(), "localhost" | "127.0.0.1" | "::1"),
            Host::Unix(_) => true,
        });
        // Never fall back to an open connection in silence.
        if config.get_ssl_mode() == SslMode::Prefer && !local {
            config.ssl_mode(SslMode::Require);
        }
        config
            .application_name("clude")
            .connect_timeout(Duration::from_secs(8))
            .keepalives_idle(Duration::from_secs(20))
            .tcp_user_timeout(Duration::from_secs(20));

        let tls = MakeRustlsConnect::new(tls(ca)?);
        let manager = Manager::from_config(config, tls.clone(), ManagerConfig { recycling_method: RecyclingMethod::Fast });
        let pool = Pool::builder(manager)
            .max_size(connections)
            .runtime(Runtime::Tokio1)
            .timeouts(Timeouts { wait: Some(PATIENCE), create: Some(Duration::from_secs(10)), recycle: Some(Duration::from_secs(5)) })
            .build()
            .map_err(|e| e.to_string())?;
        // Two connections are always left for what is quick, and one account gets a third of the others.
        let looks = connections.saturating_sub(2).max(1);
        Ok(Self { pool, tls, last_used: Arc::default(), looks: Arc::new(Slots::new(looks, looks.div_ceil(3))) })
    }

    async fn connection(&self) -> Result<Object, DbError> {
        // The clock on the wall, because the other one stands still while a server sleeps.
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        if now.saturating_sub(self.last_used.swap(now, Ordering::Relaxed)) > QUIET_MS {
            self.pool.retain(|_, _| false);
        }
        self.pool.get().await.map_err(|e| DbError::Failed(e.to_string()))
    }

    pub async fn rows(&self, sql: &str, params: &[Param<'_>]) -> Result<Vec<Row>, DbError> {
        self.send(sql, params, None).await
    }

    /// For reading whatever takes longer the more an account has stored. Only a few of these run at once,
    /// so that nobody can keep the database from doing everything else.
    pub async fn look_through(&self, account: Uuid, sql: &str, params: &[Param<'_>]) -> Result<Vec<Row>, DbError> {
        let slot = self.looks.take(account, PATIENCE).await;
        let slot = slot.ok_or_else(|| DbError::Failed("too much is being looked through already".into()))?;
        self.send(sql, params, Some(slot)).await
    }

    async fn send(&self, sql: &str, params: &[Param<'_>], look: Option<Slot>) -> Result<Vec<Row>, DbError> {
        let params = Packed::all(params)?;
        let connection = self.connection().await?;
        let (sql, tls) = (sql.to_owned(), self.tls.clone());
        let work = async move {
            let params: Vec<Param<'_>> = params.iter().map(|(value, kind)| (value as _, kind.clone())).collect();
            let query = async {
                if look.is_none() {
                    return connection.query_typed(&sql, &params).await;
                }
                // The three go out together, so this is one round trip as well.
                let (begun, rows, _) = tokio::join!(
                    biased;
                    connection.batch_execute(LOOK),
                    connection.query_typed(&sql, &params),
                    connection.batch_execute("COMMIT"),
                );
                begun.and(rows)
            };
            if let Ok(rows) = timeout(SLOWEST, query).await {
                return Ok(rows?);
            }
            // Whatever is wrong with this connection, nobody else should get it.
            let stop = connection.cancel_token();
            drop(Object::take(connection));
            tokio::spawn(async move { timeout(PATIENCE, stop.cancel_query(tls)).await });
            Err(DbError::Failed("the database did not answer in time".into()))
        };
        tokio::spawn(work).await.unwrap_or_else(|error| Err(DbError::Failed(error.to_string())))
    }

    /// The first row, if there is one.
    pub async fn row(&self, sql: &str, params: &[Param<'_>]) -> Result<Option<Row>, DbError> {
        Ok(self.rows(sql, params).await?.into_iter().next())
    }

    /// For queries that always give one row.
    pub async fn one(&self, sql: &str, params: &[Param<'_>]) -> Result<Row, DbError> {
        self.row(sql, params).await?.ok_or_else(|| DbError::Failed("no row came back".into()))
    }

    /// How many rows were changed. The query has to end with `RETURNING 1` or nothing is counted.
    pub async fn changed(&self, sql: &str, params: &[Param<'_>]) -> Result<usize, DbError> {
        Ok(self.rows(sql, params).await?.len())
    }

    /// Bring the tables up to date. Safe to call from several servers at once.
    pub async fn migrate(&self) -> Result<Vec<&'static str>, DbError> {
        let mut connection = self.connection().await?;
        let transaction = connection.transaction().await?;
        transaction.batch_execute("SELECT pg_advisory_xact_lock(2026122401); CREATE SCHEMA IF NOT EXISTS clude; SET LOCAL search_path = clude, public, extensions; SET LOCAL client_min_messages = warning; CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())").await?;
        let done: Vec<String> = transaction.query_typed("SELECT name FROM migrations", &[]).await?.iter().map(|row| row.get(0)).collect();
        let mut applied = Vec::new();
        for (name, sql) in MIGRATIONS.iter().filter(|(name, _)| !done.iter().any(|d| d == name)) {
            transaction.batch_execute(sql).await?;
            transaction.query_typed("INSERT INTO migrations (name) VALUES ($1)", params![*name]).await?;
            applied.push(*name);
        }
        transaction.commit().await?;
        Ok(applied)
    }

    /// Whether the tables are there and up to date.
    pub async fn ready(&self) -> Result<bool, DbError> {
        // Asked in two steps, because a query that names a missing table fails.
        let exists: bool = self.one("SELECT to_regclass('clude.migrations') IS NOT NULL", &[]).await?.get(0);
        if !exists {
            return Ok(false);
        }
        let names: Vec<String> = MIGRATIONS.iter().map(|(name, _)| (*name).to_owned()).collect();
        let done: i64 = self.one("SELECT count(*) FROM clude.migrations WHERE name = ANY ($1)", params![names]).await?.get(0);
        Ok(done == names.len() as i64)
    }
}

fn tls(ca: Option<&str>) -> Result<rustls::ClientConfig, String> {
    let mut roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
    for pem in [Some(SUPABASE_CA), ca].into_iter().flatten() {
        for cert in CertificateDer::pem_slice_iter(pem.as_bytes()) {
            let cert = cert.map_err(|e| format!("DATABASE_CA: {e}"))?;
            roots.add(cert).map_err(|e| format!("DATABASE_CA: {e}"))?;
        }
    }
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    Ok(rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_address_of_the_database_may_have_foreign_extras() {
        let read = |url: &str| without_strangers(url).parse::<tokio_postgres::Config>().unwrap();
        let address =
            read("postgres://postgres.abc:se?cr%40et@pooler.example.com:6543/postgres?supa=base-pooler.x&sslmode=require&pgbouncer=true");
        assert_eq!((address.get_user(), address.get_password()), (Some("postgres.abc"), Some(&b"se?cr@et"[..])));
        assert_eq!((address.get_dbname(), address.get_ports()), (Some("postgres"), &[6543][..]));
        assert_eq!(address.get_ssl_mode(), SslMode::Require);
        assert_eq!(read("postgres://a@localhost/b").get_dbname(), Some("b"));
        assert_eq!(read("postgres://a@localhost/b?supa=x").get_dbname(), Some("b"));
        let address = read("host=localhost password=a?b user=c");
        assert_eq!((address.get_user(), address.get_password()), (Some("c"), Some(&b"a?b"[..])));
    }
}
