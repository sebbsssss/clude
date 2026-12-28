//! What has to be done without anybody asking: lessons nobody got to, files and logins that have to be
//! deleted elsewhere, notes to dream over, accounts that were brought over, plans to compare with the payment
//! service, and old entries nobody needs any more.

use std::time::Duration;

use futures_util::future::join_all;
use rand::RngExt;
use tokio::time::{Instant, sleep};
use uuid::Uuid;

use crate::{chat::store::Job, db::DbError, http::Shared, memory::MemoryError, models::Spent};

/// A question is looked through for facts so often before that is given up, which is about two days.
/// Everything else is tried longer.
const LEARN_TRIES: i32 = 9;
const OTHER_TRIES: i32 = 12;
/// Nobody waits for a dream, and the next new note is another occasion.
const DREAM_TRIES: i32 = 5;

/// This many jobs are done at the same time, and no new one is begun after this time.
const HANDS: usize = 4;
const SHIFT: Duration = Duration::from_secs(50);

/// One round. It does not matter when several copies of the program make theirs at the same time.
pub async fn round(app: &Shared) -> Result<(), DbError> {
    app.db.rows("SELECT clude.clean()", &[]).await?;
    let end = Instant::now() + SHIFT;
    let (jobs, ()) = tokio::join!(all_hands(app, HANDS, end), compare_plans(app, end));
    jobs
}

/// When one of them fails, the others still finish what they have begun.
async fn all_hands(app: &Shared, hands: usize, end: Instant) -> Result<(), DbError> {
    join_all((0..hands).map(|_| work(app, end))).await.into_iter().collect()
}

/// For the day when people are brought over from the Clude before this one: gives all their memories vectors
/// and reads their old chats, until nothing is left that can be done now.
pub async fn settle(app: &Shared) -> Result<(), String> {
    let chat = app.chat.as_ref().ok_or("ANTHROPIC_API_KEY is missing")?;
    // With a wrong setting of ours no old question could be read, and in the end all would be given up.
    chat.engine.try_out().await.map_err(|error| format!("The services do not work yet: {error}"))?;
    let failed = |error: DbError| error.to_string();
    app.db.rows("UPDATE clude.jobs SET run_at = now(), attempts = 0 WHERE kind IN ('vectors', 'read')", &[]).await.map_err(failed)?;
    loop {
        let sql = "SELECT (SELECT count(*) FROM clude.memories WHERE embedding IS NULL), (SELECT count(*) FROM clude.unread),
                          count(*) FILTER (WHERE clude.is_due(j)), count(*) FROM clude.jobs j WHERE kind IN ('vectors', 'read')";
        let row = app.db.one(sql, &[]).await.map_err(failed)?;
        let [memories, questions, now, all] = [0, 1, 2, 3].map(|place| row.get::<_, i64>(place));
        tracing::info!(memories, questions, accounts = all, "still to do");
        match (now, all) {
            (0, 0) => return Ok(()),
            (0, _) => {
                return Err(format!("{all} accounts have to wait, see above. Run this again later, or let the server go on by itself"));
            }
            _ => {}
        }
        let end = Instant::now() + SHIFT;
        all_hands(app, HANDS * 2, end).await.map_err(failed)?;
    }
}

/// For hosts that keep the program running.
pub async fn forever(app: Shared) {
    // So that copies that were started together do not all begin at once.
    let pause = rand::rng().random_range(5..60);
    sleep(Duration::from_secs(pause)).await;
    loop {
        if let Err(error) = round(&app).await {
            tracing::warn!(%error, "a round of upkeep was broken off");
        }
        sleep(Duration::from_secs(60)).await;
    }
}

async fn work(app: &Shared, end: Instant) -> Result<(), DbError> {
    while Instant::now() < end {
        let Some(job) = app.jobs.take_job().await? else { break };
        match do_it(app, &job).await? {
            End::Done => app.jobs.job_done(job.id).await?,
            End::GoesOn => app.jobs.job_goes_on(job.id).await?,
            End::Tomorrow => app.jobs.job_waits_until_tomorrow(job.id).await?,
            End::Later => {}
        }
    }
    Ok(())
}

enum End {
    Done,
    /// A piece of it is done, and there is more.
    GoesOn,
    /// Not today.
    Tomorrow,
    /// It did not work. Its time comes again by itself.
    Later,
}

async fn do_it(app: &Shared, job: &Job) -> Result<End, DbError> {
    let (done, tries) = match (&*job.kind, &app.chat, &app.privy, job.about.parse()) {
        ("learn", Some(chat), _, Ok(answer)) => (chat.catch_up(answer, job.attempts >= LEARN_TRIES).await?, LEARN_TRIES),
        ("passages", Some(chat), _, Ok(answer)) => {
            let kept = chat.keep(answer).await;
            if let Err(error) = &kept {
                tracing::warn!(%error, "an answer is not among the passages yet");
            }
            (kept.unwrap_or(false), LEARN_TRIES)
        }
        ("delete_file", Some(chat), ..) => (chat.delete_file(&job.about).await, OTHER_TRIES),
        // Unless they came back in the meantime.
        ("delete_login", _, Some(privy), _) => {
            (app.accounts.exists(&job.about).await? || privy.delete_login(&job.about).await, OTHER_TRIES)
        }
        ("find_old", _, Some(privy), _) => {
            let found = async { app.accounts.hand_over(&privy.wallets(&job.about).await?, &job.about).await };
            (found.await.is_ok(), OTHER_TRIES)
        }
        ("dream", Some(_), _, Ok(account)) => {
            // Free accounts have a day's money together, and this is not what it is for in the first place.
            if !app.accounts.pays(account).await? && !app.free.is_open().await {
                return Ok(End::Tomorrow);
            }
            (dream(app, account).await?, DREAM_TRIES)
        }
        // These two are never given up.
        ("vectors", Some(chat), _, Ok(account)) => return Ok(piece_of(job, chat.fill_in_vectors(account).await)),
        ("read", Some(chat), _, Ok(account)) => return Ok(piece_of(job, chat.read_old_chat(account).await)),
        // Perhaps this copy of the program only lacks a setting.
        _ => (false, OTHER_TRIES),
    };
    if !done && job.attempts >= tries {
        tracing::error!(kind = job.kind, about = job.about, "a job was given up");
        return Ok(End::Done);
    }
    Ok(if done { End::Done } else { End::Later })
}

/// What it costs is not taken from what the person may use: they have not asked for it.
async fn dream(app: &Shared, account: Uuid) -> Result<bool, DbError> {
    let mut spent = Spent::default();
    let dreamed = app.engine.dream(account, &mut spent).await;
    app.accounts.count_loss(account, spent).await?;
    if let Err(error) = &dreamed {
        tracing::warn!(%error, "somebody's notes could not be dreamed over");
    }
    Ok(dreamed.is_ok())
}

fn piece_of(job: &Job, done: Result<bool, MemoryError>) -> End {
    match done {
        Ok(true) => End::GoesOn,
        Ok(false) => End::Done,
        Err(error) => {
            tracing::warn!(%error, kind = job.kind, account = job.about, "an account that was brought over has to wait");
            End::Later
        }
    }
}

/// Every customer is looked at once a day. When the payment service does not answer, the next round goes on.
async fn compare_plans(app: &Shared, end: Instant) {
    let Some(billing) = &app.billing else { return };
    while Instant::now() < end {
        match billing.compare_one().await {
            Ok(true) => {}
            Ok(false) => break,
            Err(error) => {
                tracing::warn!(error = %error.message, "the plans could not all be compared with Stripe");
                break;
            }
        }
    }
}
