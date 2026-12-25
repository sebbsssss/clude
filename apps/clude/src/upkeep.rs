//! What has to be done without anybody asking: lessons nobody got to, files that have to be deleted at
//! Anthropic, and old entries nobody needs any more.

use std::time::Duration;

use futures_util::future::try_join_all;
use rand::RngExt;
use tokio::time::{Instant, sleep};

use crate::{
    chat::{Chat, store::Job},
    db::DbError,
    http::Shared,
};

/// This many jobs are done at the same time, and no new one is begun after this time.
const HANDS: usize = 4;
const SHIFT: Duration = Duration::from_secs(50);

/// One round. It does not matter when several copies of the program make theirs at the same time.
pub async fn round(app: &Shared) -> Result<(), DbError> {
    app.db.rows("SELECT clude.clean()", &[]).await?;
    if let Some(chat) = &app.chat {
        let end = Instant::now() + SHIFT;
        try_join_all((0..HANDS).map(|_| work(chat, end))).await?;
    }
    Ok(())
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

async fn work(chat: &Chat, end: Instant) -> Result<(), DbError> {
    while Instant::now() < end {
        let Some(job) = chat.store.take_job().await? else { break };
        if done(chat, &job).await {
            chat.store.job_done(job.id).await?;
        }
    }
    Ok(())
}

/// Whether the job can be crossed off, also because there is no point in trying any longer.
async fn done(chat: &Chat, job: &Job) -> bool {
    let (done, tries) = match (&*job.kind, job.about.parse()) {
        ("learn", Ok(answer)) => (chat.catch_up(answer).await.is_ok(), 5),
        ("delete_file", _) => (chat.delete_file(&job.about).await, 12),
        _ => (false, 1),
    };
    if !done && job.attempts >= tries {
        tracing::error!(kind = job.kind, about = job.about, "a job was given up");
        return true;
    }
    done
}
