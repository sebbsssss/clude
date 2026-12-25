//! What has to be done without anybody asking: lessons nobody got to, files and logins that have to be
//! deleted elsewhere, plans to compare with the payment service, and old entries nobody needs any more.

use std::time::Duration;

use futures_util::future::try_join_all;
use rand::RngExt;
use tokio::time::{Instant, sleep};

use crate::{chat::store::Job, db::DbError, http::Shared};

/// This many jobs are done at the same time, and no new one is begun after this time.
const HANDS: usize = 4;
const SHIFT: Duration = Duration::from_secs(50);

/// One round. It does not matter when several copies of the program make theirs at the same time.
pub async fn round(app: &Shared) -> Result<(), DbError> {
    app.db.rows("SELECT clude.clean()", &[]).await?;
    let end = Instant::now() + SHIFT;
    let (jobs, ()) = tokio::join!(try_join_all((0..HANDS).map(|_| work(app, end))), compare_plans(app, end));
    jobs.map(drop)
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
        if done(app, &job).await? {
            app.jobs.job_done(job.id).await?;
        }
    }
    Ok(())
}

/// Whether the job can be crossed off, also because there is no point in trying any longer.
async fn done(app: &Shared, job: &Job) -> Result<bool, DbError> {
    let (done, tries) = match (&*job.kind, &app.chat, &app.privy) {
        ("learn", Some(chat), _) => match job.about.parse() {
            Ok(answer) => (chat.catch_up(answer).await.is_ok(), 5),
            Err(_) => (false, 1),
        },
        ("delete_file", Some(chat), _) => (chat.delete_file(&job.about).await, 12),
        // Unless they came back in the meantime.
        ("delete_login", _, Some(privy)) => (app.accounts.exists(&job.about).await? || privy.delete_login(&job.about).await, 12),
        // Perhaps this copy of the program only lacks a setting.
        _ => (false, 12),
    };
    if !done && job.attempts >= tries {
        tracing::error!(kind = job.kind, about = job.about, "a job was given up");
        return Ok(true);
    }
    Ok(done)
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
