//! `clude` starts the server. `clude migrate` brings the database up to date and stops.

use std::{
    io::{ErrorKind, IsTerminal},
    net::{Ipv4Addr, Ipv6Addr},
    process::ExitCode,
};

use clude::{
    config::Config,
    db::Db,
    http::{self, App},
    upkeep,
};
use tokio::{net::TcpListener, signal};
use tracing_subscriber::EnvFilter;

const USAGE: &str = "Usage: clude [serve | migrate]";

#[tokio::main]
async fn main() -> ExitCode {
    start_log();
    match run(std::env::args().nth(1).as_deref()).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(problem) => {
            tracing::error!("{problem}");
            ExitCode::FAILURE
        }
    }
}

async fn run(command: Option<&str>) -> Result<(), String> {
    let config = || Config::from_env().map_err(|e| e.to_string());
    match command {
        None | Some("serve") => serve(config()?).await,
        Some("migrate") => {
            let config = config()?;
            migrate(&Db::new(&config.database_url, config.database_ca.as_deref(), 1)?).await
        }
        Some(_) => Err(USAGE.into()),
    }
}

async fn serve(config: Config) -> Result<(), String> {
    let (port, migrates) = (config.port, config.migrate);
    say_what_is_missing(&config);
    let app = App::new(config)?;
    if migrates {
        migrate(&app.db).await?;
    }
    if !app.config.on_vercel {
        tokio::spawn(upkeep::forever(app.clone()));
    }
    let listener = listen(port).await.map_err(|e| format!("Port {port}: {e}"))?;
    tracing::info!(site = app.config.site, port, "Clude is running");
    http::serve(app, listener, asked_to_stop()).await.map_err(|e| e.to_string())
}

/// On both kinds of addresses, or only on the older ones where the system knows no others.
async fn listen(port: u16) -> std::io::Result<TcpListener> {
    match TcpListener::bind((Ipv6Addr::UNSPECIFIED, port)).await {
        Err(error) if error.kind() != ErrorKind::AddrInUse => TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).await,
        bound => bound,
    }
}

async fn migrate(db: &Db) -> Result<(), String> {
    let applied = db.migrate().await.map_err(|e| e.to_string())?;
    tracing::info!(?applied, "the database is up to date");
    Ok(())
}

fn say_what_is_missing(config: &Config) {
    let parts = [
        (config.anthropic_key.is_none(), "ANTHROPIC_API_KEY", "no chat, and nothing is learned from conversations"),
        (config.embedding.is_none(), "EMBEDDING_API_KEY", "memories are found by their words only, not by meaning"),
        (config.privy.is_none(), "PRIVY_APP_ID", "nobody can sign in"),
        (config.stripe.is_none(), "STRIPE_SECRET_KEY", "nobody can pay"),
    ];
    for (_, name, effect) in parts.into_iter().filter(|(missing, ..)| *missing) {
        tracing::warn!("{name} is not set: {effect}");
    }
}

/// Resolves when the host wants the program to end. What is running is finished first.
async fn asked_to_stop() {
    let interrupted = async { signal::ctrl_c().await.unwrap_or(()) };
    #[cfg(unix)]
    let terminated = async {
        if let Ok(mut term) = signal::unix::signal(signal::unix::SignalKind::terminate()) {
            term.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminated = std::future::pending::<()>();
    tokio::select! { () = interrupted => {}, () = terminated => {} }
    tracing::info!("stopping");
}

/// For people in a terminal, as lines of JSON everywhere else. `RUST_LOG` says how much.
fn start_log() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let log = tracing_subscriber::fmt().with_env_filter(filter).with_target(false);
    if std::io::stdout().is_terminal() { log.init() } else { log.json().flatten_event(true).with_span_list(false).init() }
}
