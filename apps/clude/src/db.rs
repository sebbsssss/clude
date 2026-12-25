//! The database. Every query is one round trip and leaves nothing behind on the connection, so a
//! pooler that hands connections from one query to the next ("transaction mode") is fine.

use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use deadpool_postgres::{Manager, ManagerConfig, Object, Pool, RecyclingMethod, Runtime, Timeouts};
use jiff::{Timestamp, civil::Date};
use rustls::pki_types::{CertificateDer, pem::PemObject};
use serde_json::Value;
use tokio_postgres::{
    Row,
    config::{Host, SslMode},
    error::SqlState,
    types::{ToSql, Type},
};
use tokio_postgres_rustls::MakeRustlsConnect;
use uuid::Uuid;

/// Supabase signs the certificates of its databases itself.
const SUPABASE_CA: &str = include_str!("../certs/supabase-2021.crt");
/// The files are applied in this order, each once.
const MIGRATIONS: &[(&str, &str)] = &[("0001_start", include_str!("../migrations/0001_start.sql"))];
/// No query of ours takes this long. A connection that broke without a word would hang forever.
const SLOWEST: Duration = Duration::from_secs(25);
/// After such a pause the connections may be gone, for example because the server was asleep.
const QUIET_MS: u64 = 30_000;

#[derive(Clone)]
pub struct Db {
    pool: Pool,
    last_used: Arc<AtomicU64>,
}

#[derive(Debug, thiserror::Error)]
pub enum DbError {
    /// The same thing is there already.
    #[error("already exists")]
    Duplicate,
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

/// `params![account, name]`: the values for `$1`, `$2` and so on.
#[macro_export]
macro_rules! params {
    ($($value:expr),* $(,)?) => { &[$($crate::db::param(&$value)),*] };
}

impl Db {
    /// Does not connect yet. That happens with the first query.
    pub fn new(url: &str, ca: Option<&str>, connections: usize) -> Result<Self, String> {
        let mut config: tokio_postgres::Config = url.parse().map_err(|e| format!("DATABASE_URL: {e}"))?;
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

        let manager =
            Manager::from_config(config, MakeRustlsConnect::new(tls(ca)?), ManagerConfig { recycling_method: RecyclingMethod::Fast });
        let pool = Pool::builder(manager)
            .max_size(connections)
            .runtime(Runtime::Tokio1)
            .timeouts(Timeouts {
                wait: Some(Duration::from_secs(10)),
                create: Some(Duration::from_secs(10)),
                recycle: Some(Duration::from_secs(5)),
            })
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self { pool, last_used: Arc::default() })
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
        let connection = self.connection().await?;
        match tokio::time::timeout(SLOWEST, connection.query_typed(sql, params)).await {
            Ok(rows) => Ok(rows?),
            Err(_) => {
                // Whatever is wrong with this connection, nobody else should get it.
                drop(Object::take(connection));
                Err(DbError::Failed("the database did not answer in time".into()))
            }
        }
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
