//! The calls of the app itself: `/api/app`. The caller is a signed-in browser with our cookie, so
//! every call that changes something has to come from one of our own pages.

mod chats;
mod consent;
mod files;
mod leaving;
mod memories;
mod plan;

use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, StatusCode, header, request::Parts},
    middleware::from_fn,
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{
    Shared,
    fields::{Body, Fields},
    guard,
};
use crate::{
    accounts::{Session, Standing},
    error::{ApiError, Result},
    models,
    privy::Privy,
};

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/start", get(start))
        .route("/session", post(sign_in).delete(sign_out))
        .route("/usage", get(usage))
        .route("/instructions", put(set_instructions))
        .route("/keys", get(keys).post(create_key))
        .route("/keys/{id}", delete(revoke_key))
        .route("/connections", get(connections))
        .route("/connections/{id}", delete(disconnect))
        .route("/consent", get(consent::question).post(consent::decide))
        .route("/export", get(leaving::export))
        .route("/account", delete(leaving::delete))
        .merge(plan::routes())
        .merge(memories::routes())
        .merge(chats::routes())
        .merge(files::routes())
        .fallback(|| async { ApiError::not_found("There is nothing at this address") })
        .layer(from_fn(guard::own_pages_only))
}

// ── Coming and going ─────────────────────────────────────────────────────────────────────────────

/// Everything the app needs to draw its first screen, in one call.
async fn start(State(app): State<Shared>, headers: HeaderMap) -> Result<Response> {
    let secret = guard::cookie_in(&app, &headers);
    let session = guard::session_in(&app, &headers).await?;
    // Browsers forget a cookie after its time, however often it is used. So hand it out again.
    welcome(&app, session.as_ref(), secret.as_deref().filter(|_| session.is_some())).await
}

async fn welcome(app: &Shared, session: Option<&Session>, cookie: Option<&str>) -> Result<Response> {
    let mut answer = json!({
        "site": app.config.site,
        "support": app.config.support_email,
        "sign_in": app.config.privy.as_ref().map(|p| json!({ "app_id": p.app_id, "client_id": p.client_id, "url": p.url })),
        "chat": app.chat.is_some(),
        "largest_file": app.config.largest_file(),
        "payments": app.billing.is_some(),
        "models": models::CHAT.iter().map(|m| json!({ "id": m.id, "name": m.name, "about": m.about })).collect::<Vec<_>>(),
        "me": null,
    });
    if let Some(session) = session {
        let standing = app.accounts.standing(session.account).await?;
        answer["me"] = json!({ "label": session.label, "instructions": standing.instructions });
        answer["usage"] = shown(&standing);
    }
    let mut response = Json(answer).into_response();
    if let Some(secret) = cookie {
        give(&mut response, &guard::set_cookie(app, Some(secret)));
    }
    Ok(response)
}

fn give(response: &mut Response, cookie: &str) {
    if let Ok(value) = HeaderValue::from_str(cookie) {
        response.headers_mut().append(header::SET_COOKIE, value);
    }
}

/// The browser has signed in at Privy and hands over the proof.
async fn sign_in(State(app): State<Shared>, parts: Parts, Body(body): Body) -> Result<Response> {
    if !app.limits.allow(&format!("s {}", guard::address(&app, &parts)), 30) {
        return Err(guard::too_fast());
    }
    let mut fields = Fields::of(body)?;
    let token = fields.text("token", 8_000)?;
    let label = fields.text("label", 200)?.unwrap_or_default();
    let token = Fields::needed("token", token, "is missing")?;
    fields.done()?;
    let privy = app.privy.as_ref().ok_or_else(|| ApiError::not_set_up("Signing in is not set up on this server"))?;
    let login_id = privy.login_id(&token).await?;
    find_old_account(&app, privy, &login_id).await?;
    let (session, secret) = app.accounts.sign_in(&login_id, &label).await?;
    welcome(&app, Some(&session), Some(&secret)).await
}

/// Some accounts that were brought over only know the wallet of their owner. At the first sign-in Privy
/// tells us which wallets are theirs.
async fn find_old_account(app: &Shared, privy: &Privy, login_id: &str) -> Result<()> {
    if !privy.may_act() || !app.accounts.may_have_old(login_id).await? {
        return Ok(());
    }
    match privy.wallets(login_id).await {
        Ok(wallets) => app.accounts.hand_over(&wallets, login_id).await,
        // Our settings are wrong. That must not keep new people out.
        Err(error) if error.status().is_some_and(|it| it.is_client_error() && it != StatusCode::TOO_MANY_REQUESTS) => {
            tracing::error!(error = %error.without_url(), "Privy does not tell us which wallets somebody has");
            Ok(())
        }
        // Now they would get a new account and never find the old one.
        Err(error) => {
            tracing::warn!(error = %error.without_url(), "Privy could not be asked which wallets somebody has");
            Err(ApiError::unavailable("Signing in does not work right now. Try again in a moment"))
        }
    }
}

async fn sign_out(State(app): State<Shared>, headers: HeaderMap) -> Result<Response> {
    if let Some(secret) = guard::cookie_in(&app, &headers) {
        app.accounts.sign_out(&secret).await?;
    }
    let mut response = StatusCode::NO_CONTENT.into_response();
    give(&mut response, &guard::set_cookie(&app, None));
    Ok(response)
}

// ── Settings ─────────────────────────────────────────────────────────────────────────────────────

fn shown(s: &Standing) -> Value {
    let used = |(used, limit): (i32, i32)| json!({ "used": used, "limit": limit });
    json!({
        "plan": s.plan,
        "adds": used(s.adds),
        "searches": used(s.searches),
        "memories": { "used": s.memories.0, "limit": s.memories.1, "own": s.own_memories },
        // From 0 to 1. What it is in money is nobody's concern but ours.
        "chat": if s.chat.1 > 0 { (s.chat.0 as f64 / s.chat.1 as f64).clamp(0.0, 1.0) } else { 1.0 },
        "resets_at": s.resets_at,
        "customer": s.customer,
        "subscription": s.subscription,
    })
}

async fn usage(State(app): State<Shared>, session: Session) -> Result<Json<Value>> {
    Ok(Json(shown(&app.accounts.standing(session.account).await?)))
}

async fn set_instructions(State(app): State<Shared>, session: Session, Body(body): Body) -> Result<StatusCode> {
    let mut fields = Fields::of(body)?;
    // Empty is fine here: nothing special wished for.
    let text = fields.take("instructions", "must be a text of at most 2,000 characters", |value| {
        let text = crate::memory::text::storable(value.as_str()?).trim().to_owned();
        (crate::memory::text::length(&text) <= 2_000).then_some(text)
    })?;
    let text = Fields::needed("instructions", text, "is missing")?;
    fields.done()?;
    app.accounts.set_instructions(session.account, &text).await?;
    Ok(StatusCode::NO_CONTENT)
}

// ── Keys and connected apps ──────────────────────────────────────────────────────────────────────

/// The id in an address. Anything that cannot be an id is simply not found.
fn id_in(raw: &str) -> Result<Uuid> {
    raw.parse().map_err(|_| gone())
}

fn gone() -> ApiError {
    ApiError::not_found("This no longer exists")
}

async fn keys(State(app): State<Shared>, session: Session) -> Result<Json<Value>> {
    Ok(Json(json!({ "results": app.accounts.keys(session.account).await? })))
}

/// The only answer that contains the key.
async fn create_key(State(app): State<Shared>, session: Session, Body(body): Body) -> Result<Json<Value>> {
    let mut fields = Fields::of(body)?;
    let name = fields.text("name", 60)?.unwrap_or_else(|| "My key".into());
    fields.done()?;
    let (about, key) = app.accounts.create_key(session.account, &name).await?;
    Ok(Json(json!({ "key": key, "about": about })))
}

async fn revoke_key(State(app): State<Shared>, session: Session, Path(id): Path<String>) -> Result<StatusCode> {
    let done = app.accounts.revoke_key(session.account, id_in(&id)?).await?;
    done.then_some(StatusCode::NO_CONTENT).ok_or_else(gone)
}

async fn connections(State(app): State<Shared>, session: Session) -> Result<Json<Value>> {
    Ok(Json(json!({ "results": app.accounts.connections(session.account).await? })))
}

async fn disconnect(State(app): State<Shared>, session: Session, Path(id): Path<String>) -> Result<StatusCode> {
    let done = app.accounts.disconnect(session.account, id_in(&id)?).await?;
    done.then_some(StatusCode::NO_CONTENT).ok_or_else(gone)
}
