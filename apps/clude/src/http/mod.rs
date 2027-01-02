//! The web server: which address leads where, and what all answers have in common.

mod app;
mod calls;
mod conversation;
mod cortex;
mod cron;
mod fields;
mod guard;
mod mcp;
mod oauth;
mod site;
mod v1;

use std::{any::Any, net::SocketAddr, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{MatchedPath, Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header},
    middleware::{Next, from_fn, from_fn_with_state},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::json;
use tokio::net::TcpListener;
use tower_http::{
    catch_panic::CatchPanicLayer,
    compression::{CompressionLayer, DefaultPredicate, Predicate, predicate::SizeAbove},
};
use tracing::Instrument;
use uuid::Uuid;

use crate::{
    access::{self, Access},
    accounts::Accounts,
    apps::Apps,
    billing::Billing,
    chat::{Chat, store::Store},
    config::Config,
    db::Db,
    error::{ApiError, Result},
    free::FreeDay,
    gateway,
    memory::{Engine, reader::Reader, vectors::Vectors},
    models::{self, Way},
    privy::Privy,
    slots::Slots,
};

/// So many conversations are read at the same time in this program, and so many of one account.
const LESSONS: (usize, usize) = (256, 32);

/// Everything a request may need.
pub struct App {
    pub config: Config,
    pub db: Db,
    pub accounts: Accounts,
    pub free: FreeDay,
    pub lessons: Slots,
    pub apps: Apps,
    pub engine: Arc<Engine>,
    /// Not without a key for Claude.
    pub chat: Option<Arc<Chat>>,
    /// Things that still have to be done.
    pub jobs: Store,
    pub privy: Option<Privy>,
    pub billing: Option<Billing>,
    pub limits: guard::Limits,
    pub site: Arc<site::Site>,
}

pub type Shared = Arc<App>;

impl App {
    pub fn new(config: Config) -> Result<Shared, String> {
        // Test cards must not buy real plans.
        if config.stripe.as_ref().is_some_and(|it| it.key.contains("_test_") && !it.allow_test) {
            return Err("STRIPE_SECRET_KEY is a test key. Where test cards may buy plans, set STRIPE_ALLOW_TEST=true".into());
        }
        let db = Db::new(&config.database_url, config.database_ca.as_deref(), config.database_connections)?;
        let http =
            reqwest::Client::builder().user_agent("clude").connect_timeout(Duration::from_secs(8)).build().map_err(|e| e.to_string())?;
        let claude = claude(&config)?;
        let reader = claude.clone().map(|client| Reader { client, way: config.way, model: models::HELPER.into() });
        let vectors = config.embedding.clone().map(|settings| Vectors::new(http.clone(), settings));
        let engine = Arc::new(Engine::new(db.clone(), reader, vectors));
        let site = Arc::new(site::Site::new(&config)?);
        if site.is_empty() {
            tracing::warn!("this program was built without its pages: there is no website and no app");
        }
        let billing = config.stripe.as_ref().map(|settings| Billing::new(http.clone(), db.clone(), settings, &config.site));
        Ok(Arc::new(Self {
            site,
            billing,
            jobs: Store { db: db.clone() },
            chat: claude.map(|claude| Arc::new(Chat { store: Store { db: db.clone() }, claude, way: config.way, engine: engine.clone() })),
            engine,
            privy: config.privy.clone().map(|settings| Privy::new(http, settings)),
            accounts: Accounts { db: db.clone() },
            free: FreeDay::new(db.clone(), config.free_usd_per_day),
            lessons: Slots::new(LESSONS.0, LESSONS.1),
            apps: Apps::new(db.clone(), !config.site.starts_with("https://"))?,
            db,
            config,
            limits: guard::Limits::default(),
        }))
    }
}

/// The connection to Claude. It tries again by itself when the first try fails.
fn claude(config: &Config) -> Result<Option<anthropic::Client>, String> {
    let Some(key) = &config.anthropic_key else { return Ok(None) };
    let mut builder = anthropic::Client::builder().max_retries(2).connect_timeout(Duration::from_secs(8));
    builder = match key {
        Access::Key(key) => builder.api_key(key),
        // Asked before every question, because a newer one may have come.
        Access::Pass(pass) => {
            let pass = pass.clone();
            builder.api_key_provider(move || async move { pass.newest().ok_or(access::NO_PASS) })
        }
    };
    if let Some(url) = &config.anthropic_url {
        builder = builder.base_url(url);
    }
    if config.way == Way::Gateway {
        builder = builder.middleware(anthropic::middleware::from_fn(gateway::complete));
    }
    builder.build().map(Some).map_err(|e| format!("ANTHROPIC_API_KEY: {e}"))
}

pub fn router(app: Shared) -> Router {
    let api = Router::new()
        .nest("/api/v1", v1::routes())
        .nest("/api/app", app::routes(app.clone()))
        .nest("/api/cortex", cortex::routes())
        .layer(from_fn_with_state(app.clone(), guard::per_address::<1_200>));
    // Behind one address of Claude or ChatGPT there are many people.
    let for_apps =
        Router::new().merge(oauth::routes()).merge(mcp::routes()).layer(from_fn_with_state(app.clone(), guard::per_address::<12_000>));
    Router::new()
        .route("/health", get(health))
        .route("/internal/cron", get(cron::round))
        .route("/webhook/stripe", post(stripe_says))
        .merge(api.merge(for_apps).layer(from_fn(no_store)))
        .fallback(get(site::page).fallback(site::nothing))
        .layer(CompressionLayer::new().compress_when(DefaultPredicate::new().and(SizeAbove::new(600))))
        .layer(CatchPanicLayer::custom(panicked))
        .layer(from_fn_with_state(app.clone(), renew_pass))
        .layer(from_fn(traced))
        .layer(from_fn_with_state(app.clone(), security_headers))
        .with_state(app)
}

pub async fn serve(app: Shared, listener: TcpListener, stop: impl Future<Output = ()> + Send + 'static) -> std::io::Result<()> {
    let service = router(app).into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(listener, service).with_graceful_shutdown(stop).await
}

/// For the host: whether to send people here. Also says what is not set up, without details.
async fn health(State(app): State<Shared>) -> Response {
    match app.db.ready().await {
        Ok(true) => Json(json!({ "status": "ok" })).into_response(),
        Ok(false) => ApiError::not_set_up("The database is not up to date. Run: clude migrate").into_response(),
        Err(error) => ApiError::from(error).into_response(),
    }
}

/// Something has changed for a customer. Anything but a good answer makes Stripe say it again later, so
/// a failure here repairs itself.
async fn stripe_says(State(app): State<Shared>, headers: HeaderMap, request: Request) -> Result<StatusCode> {
    let billing = app.billing.as_ref().ok_or_else(|| ApiError::not_found("There is nothing at this address"))?;
    let signature = headers.get("stripe-signature").and_then(|it| it.to_str().ok()).unwrap_or_default();
    // The signature is over the exact bytes.
    let body = fields::bytes_of(request, 1024 * 1024, "The notice is too large").await?;
    billing.notice(&body, signature).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Gives every request a number, which the caller sees and every line of the log carries.
async fn traced(request: Request, next: Next) -> Response {
    let id = Uuid::now_v7();
    // The pattern of the address, not the address itself: that can hold somebody's name.
    let path = request.extensions().get::<MatchedPath>().map_or("other", MatchedPath::as_str).to_owned();
    let span = tracing::info_span!("request", %id, method = %request.method(), path);
    let mut response = next.run(request).instrument(span).await;
    if let Ok(id) = HeaderValue::from_str(&id.to_string()) {
        response.headers_mut().insert("clude-request-id", id);
    }
    response
}

/// The pass we show to the AI services comes with the requests, always a fresh one.
async fn renew_pass(State(app): State<Shared>, request: Request, next: Next) -> Response {
    let came = request.headers().get(access::HEADER).and_then(|it| it.to_str().ok());
    if let (Some(pass), Some(came)) = (&app.config.pass, came) {
        pass.renew(came);
    }
    next.run(request).await
}

async fn no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response.headers_mut().entry(header::CACHE_CONTROL).or_insert(HeaderValue::from_static("no-store"));
    response
}

async fn security_headers(State(app): State<Shared>, request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    let mut set = |name: HeaderName, value: &'static str| {
        headers.entry(name).or_insert(HeaderValue::from_static(value));
    };
    set(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    set(header::REFERRER_POLICY, "strict-origin-when-cross-origin");
    set(header::X_FRAME_OPTIONS, "DENY");
    set(header::CONTENT_SECURITY_POLICY, "default-src 'none'; frame-ancestors 'none'");
    set(HeaderName::from_static("cross-origin-opener-policy"), "same-origin-allow-popups");
    set(HeaderName::from_static("permissions-policy"), "camera=(), geolocation=(), microphone=(), payment=()");
    if app.config.site.starts_with("https://") {
        set(header::STRICT_TRANSPORT_SECURITY, "max-age=31536000");
    }
    response
}

fn panicked(reason: Box<dyn Any + Send>) -> Response {
    let reason = reason.downcast_ref::<String>().map(String::as_str).or_else(|| reason.downcast_ref::<&str>().copied());
    tracing::error!(reason = reason.unwrap_or("unknown"), "a request ran into a bug");
    ApiError::internal().into_response()
}
