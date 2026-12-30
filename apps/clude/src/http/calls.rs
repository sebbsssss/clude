//! Work that takes something from the monthly allowance, whichever door it came through.

use std::time::Duration;

use axum::http::StatusCode;
use tracing::Instrument;

use super::{App, Shared, fields::with_commas};
pub use crate::memory::text::day_of;
use crate::{
    accounts::{Caller, Kind},
    error::{ApiError, Result, storage_full},
    free,
    memory::{Applied, How, Lesson, MemoryError, Report},
    models::Spent,
};

/// So long a conversation waits until fewer others of the same account are being read.
const PATIENCE: Duration = Duration::from_secs(20);

/// Does the work, which adds up what it uses. Something large takes more than one from the month, and what
/// failed on our side is given back. The caller's count is kept right.
pub async fn counted<T>(app: &App, caller: &mut Caller, kind: Kind, work: impl AsyncFnOnce(&mut Spent) -> Result<T>) -> Result<T> {
    if !caller.allowed {
        return Err(used_up(kind, caller));
    }
    let mut spent = Spent::default();
    let result = work(&mut spent).await;
    let failed = result.as_ref().is_err_and(|error| !error.counts);
    match app.accounts.settle(caller, kind, failed, spent).await {
        Ok(used) => caller.used = used,
        Err(_) => tracing::error!(account = %caller.account, ?kind, "what a call used could not be counted"),
    }
    result
}

pub struct Learned {
    pub applied: Vec<Applied>,
    /// So many new memories had no room. What was corrected or forgotten is done all the same.
    pub left_out: usize,
    /// So many passages of the conversation are kept.
    pub passages: usize,
}

/// Learn from a conversation. The work goes on when the caller hangs up, because it is paid for already.
pub async fn learn(app: &Shared, caller: Caller, lesson: Lesson) -> (Caller, Result<Learned>) {
    let (app, mut caller, before) = (app.clone(), caller.clone(), caller);
    let work = async move {
        let (account, pays, is_full) = (caller.account, caller.pays, caller.storage_is_full());
        let result = counted(&app, &mut caller, Kind::Add, async |spent| {
            let mut _place = None;
            let read = matches!(lesson.how, How::Read { .. });
            if read {
                if !pays && !app.free.is_open().await {
                    return Err(free::used_up());
                }
                _place = app.lessons.take(account, PATIENCE).await;
                if _place.is_none() {
                    return Err(MemoryError::Busy("Too many conversations at once. Try again in a few seconds").into());
                }
            } else if is_full {
                // When a conversation is read, there may be something to correct or to forget.
                return Err(storage_full());
            }
            let mut report = Report::default();
            let learned = app.engine.learn(account, &lesson, &mut report).await;
            let Report { applied, left_out, passages, spent: used, .. } = report;
            spent.add(used);
            match learned {
                Ok(()) if applied.is_empty() && left_out > 0 => Err(if read { storage_full().counted() } else { storage_full() }),
                // Word for word, and then nothing is there.
                Ok(()) if applied.is_empty() && !read && !lesson.conversation.is_empty() => Err(just_deleted()),
                Ok(()) => Ok(Learned { applied, left_out, passages }),
                Err(error) if applied.is_empty() => Err(error.into()),
                Err(error) => Err(ApiError::from(error).after(&applied)),
            }
        })
        .await;
        (caller, result)
    };
    tokio::spawn(work.in_current_span()).await.unwrap_or_else(|_| (before, Err(ApiError::internal())))
}

fn just_deleted() -> ApiError {
    ApiError::new(StatusCode::CONFLICT, "just_deleted", "Exactly this is being deleted at the same moment. Try again")
}

fn used_up(kind: Kind, caller: &Caller) -> ApiError {
    let what = if kind == Kind::Add { "adds" } else { "searches" };
    let (limit, day) = (with_commas(caller.limit.unwrap_or(0).into()), day_of(caller.resets_at));
    ApiError::new(
        StatusCode::PAYMENT_REQUIRED,
        "monthly_limit_reached",
        format!("All {limit} {what} of this month are used. They start again on {day}, or choose a bigger plan"),
    )
}
