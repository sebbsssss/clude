//! What all free accounts together may cost on one day. Each of them has its own allowance, but anybody can
//! open very many. Whoever pays is never held back by this.

use std::time::{Duration, Instant};

use axum::http::StatusCode;
use jiff::Timestamp;
use tokio::sync::Mutex;

use crate::{db::Db, error::ApiError};

/// The last look is good enough for so long.
const FRESH: Duration = Duration::from_secs(10);
const DAY: i64 = 86_400;

pub struct FreeDay {
    db: Db,
    /// Millionths of a dollar.
    most: i64,
    known: Mutex<Option<(Instant, bool)>>,
}

impl FreeDay {
    pub fn new(db: Db, usd: f64) -> Self {
        Self { db, most: (usd * 1_000_000.0) as i64, known: Mutex::default() }
    }

    /// false when free accounts have to wait until tomorrow.
    pub async fn is_open(&self) -> bool {
        let mut known = self.known.lock().await;
        if let Some((_, open)) = known.filter(|(at, _)| at.elapsed() < FRESH) {
            return open;
        }
        let sql = "SELECT coalesce((SELECT cost FROM clude.free_days WHERE day = (now() AT TIME ZONE 'utc')::date), 0)";
        // Without the database the work itself will fail, too.
        let Ok(row) = self.db.one(sql, &[]).await else { return true };
        let open = row.get::<_, i64>(0) < self.most;
        if !open && known.is_none_or(|(_, before)| before) {
            tracing::error!("free accounts have cost as much today as FREE_USD_PER_DAY allows");
        }
        *known = Some((Instant::now(), open));
        open
    }
}

pub fn used_up() -> ApiError {
    let tomorrow = DAY - Timestamp::now().as_second().rem_euclid(DAY);
    ApiError::new(
        StatusCode::TOO_MANY_REQUESTS,
        "free_used_up",
        "Free accounts have used up what they can use together in one day. It goes on at midnight UTC, or right away with a paid plan",
    )
    .retry_after(tomorrow as u32)
}
