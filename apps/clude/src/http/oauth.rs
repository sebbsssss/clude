//! How an app gets to a person's memory (OAuth 2.1): it reads here how things work, makes itself
//! known, sends the person over, and turns their yes into tokens. The person decides on a page of the
//! app, `/app/allow`, which calls `app/consent.rs`.

use std::{borrow::Cow, collections::HashMap};

use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Path, RawQuery, Request, State},
    http::{HeaderName, HeaderValue, Method, StatusCode, header, request::Parts},
    middleware::{Next, from_fn},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use jiff::Timestamp;
use reqwest::Url;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{
    App, Shared,
    fields::{Body, pairs},
    guard,
};
use crate::{
    apps::{self, ACCESS_SECONDS, Client, READ, Tokens, WRITE},
    error::ApiError,
};

pub fn routes() -> Router<Shared> {
    let calls = || {
        Router::new()
            .route("/register", post(register))
            .route("/authorize", get(authorize))
            .route("/token", post(token))
            .route("/revoke", post(revoke))
    };
    Router::new()
        .route("/.well-known/oauth-protected-resource", get(|state| resource(state, Path("mcp".to_owned()))))
        .route("/.well-known/oauth-protected-resource/{*path}", get(resource))
        .route("/.well-known/oauth-authorization-server", get(server))
        .nest("/oauth", calls())
        // The address of the Clude before this one. Apps connected back then still ask there.
        .nest("/api/oauth", calls())
        .layer(from_fn(from_any_page))
}

/// Nothing here depends on cookies, so pages of other sites may ask, too.
async fn from_any_page(request: Request, next: Next) -> Response {
    let asks_first = request.method() == Method::OPTIONS;
    let mut response = if asks_first { StatusCode::NO_CONTENT.into_response() } else { next.run(request).await };
    let mut set = |name: HeaderName, value: &'static str| response.headers_mut().insert(name, HeaderValue::from_static(value));
    set(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");
    set(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, POST, OPTIONS");
    set(header::ACCESS_CONTROL_ALLOW_HEADERS, "authorization, content-type, mcp-protocol-version");
    response
}

// ── How it works ─────────────────────────────────────────────────────────────────────────────────

/// The addresses where the memory answers.
const PLACES: [&str; 2] = ["mcp", "api/mcp"];

pub fn is_our_place(app: &App, address: &str) -> bool {
    match address.trim_end_matches('/').strip_prefix(&app.config.site) {
        Some("") => true,
        Some(path) => PLACES.contains(&path.trim_start_matches('/')),
        None => false,
    }
}

async fn resource(State(app): State<Shared>, Path(path): Path<String>) -> Result<Json<Value>, ApiError> {
    let site = &app.config.site;
    let place = PLACES.iter().find(|place| **place == path.trim_end_matches('/'));
    let place = place.ok_or_else(|| ApiError::not_found("There is nothing at this address"))?;
    Ok(Json(json!({
        "resource": format!("{site}/{place}"),
        "resource_name": "Clude",
        "resource_documentation": format!("{site}/docs"),
        "authorization_servers": [site],
        "scopes_supported": [READ, WRITE],
        "bearer_methods_supported": ["header"],
    })))
}

async fn server(State(app): State<Shared>) -> Json<Value> {
    let site = &app.config.site;
    Json(json!({
        "issuer": site,
        "authorization_endpoint": format!("{site}/oauth/authorize"),
        "token_endpoint": format!("{site}/oauth/token"),
        "registration_endpoint": format!("{site}/oauth/register"),
        "revocation_endpoint": format!("{site}/oauth/revoke"),
        "service_documentation": format!("{site}/docs"),
        "scopes_supported": [READ, WRITE],
        "response_types_supported": ["code"],
        "response_modes_supported": ["query"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "token_endpoint_auth_methods_supported": ["none"],
        "revocation_endpoint_auth_methods_supported": ["none"],
        "code_challenge_methods_supported": ["S256"],
        "client_id_metadata_document_supported": true,
        "authorization_response_iss_parameter_supported": true,
    }))
}

// ── Mistakes, in the words of the standard ───────────────────────────────────────────────────────

struct Refused(StatusCode, &'static str, Cow<'static, str>);

impl Refused {
    fn new(code: &'static str, message: &'static str) -> Self {
        Self(StatusCode::BAD_REQUEST, code, message.into())
    }
}

impl From<ApiError> for Refused {
    fn from(error: ApiError) -> Self {
        let code = if error.status.is_server_error() { "temporarily_unavailable" } else { "invalid_request" };
        Self(error.status, code, error.message)
    }
}

impl IntoResponse for Refused {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1, "error_description": self.2 }))).into_response()
    }
}

// ── Making itself known ──────────────────────────────────────────────────────────────────────────

async fn register(State(app): State<Shared>, parts: Parts, Body(body): Body) -> Result<Response, Refused> {
    if !app.limits.allow(&format!("r {}", guard::address(&app, &parts)), 60) {
        return Err(guard::too_fast().into());
    }
    let description =
        serde_json::from_value(body).map_err(|_| Refused::new("invalid_client_metadata", "redirect_uris must be a list of addresses"))?;
    let client = app.apps.register(description).await?.map_err(|problem| Refused::new("invalid_redirect_uri", problem))?;
    let answer = json!({
        "client_id": client.id,
        "client_id_issued_at": Timestamp::now().as_second(),
        "client_name": client.name,
        "redirect_uris": client.redirect_uris,
        "token_endpoint_auth_method": "none",
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "scope": format!("{READ} {WRITE}"),
    });
    Ok((StatusCode::CREATED, Json(answer)).into_response())
}

// ── Asking the person ────────────────────────────────────────────────────────────────────────────

/// What an app asks a person for, checked.
pub struct Asked {
    pub client: Client,
    pub redirect_uri: String,
    pub scope: String,
    pub challenge: String,
    pub state: Option<String>,
}

pub enum Problem {
    /// Something is wrong with the app or with the address it wants people sent to. So nobody is
    /// sent there, the person is told instead.
    Tell(ApiError),
    /// The app made another mistake and hears about it at its own address. Before anybody is sent there,
    /// they see where that is: everybody can make an app known.
    Back { address: String, message: &'static str },
}

impl From<ApiError> for Problem {
    fn from(error: ApiError) -> Self {
        Self::Tell(error)
    }
}

impl Asked {
    pub async fn read(app: &App, query: Option<&str>) -> Result<Self, Problem> {
        let mut given = pairs(query.unwrap_or_default());
        let mut take = |name: &str| given.remove(name).unwrap_or_default();
        let client = app.apps.client(&take("client_id")).await?;
        let client = client.ok_or_else(|| ApiError::refused("Clude does not know this app. Go back to the app and connect it again"))?;
        let redirect_uri = match (take("redirect_uri"), client.redirect_uris.as_slice()) {
            (uri, [only]) if uri.is_empty() => only.clone(),
            (uri, _) if apps::belongs(&client, &uri) => uri,
            _ => return Err(ApiError::refused("This link would lead to an address that does not belong to the app").into()),
        };
        let state = Some(take("state")).filter(|state| !state.is_empty());
        let asked = Self { client, redirect_uri, scope: apps::scope_of(&take("scope")), challenge: take("code_challenge"), state };
        let back =
            |code, message| Err(Problem::Back { address: asked.back(app, &[("error", code), ("error_description", message)]), message });

        if take("response_type") != "code" {
            return back("unsupported_response_type", "response_type must be \"code\"");
        }
        let challenge = URL_SAFE_NO_PAD.decode(&asked.challenge).is_ok_and(|bytes| bytes.len() == 32);
        if take("code_challenge_method") != "S256" || !challenge {
            return back("invalid_request", "PKCE is needed: send a code_challenge with code_challenge_method=S256");
        }
        let resource = take("resource");
        if !resource.is_empty() && !is_our_place(app, &resource) {
            return back("invalid_target", "resource is not an address of this server");
        }
        Ok(asked)
    }

    /// The app's address with our answer. `iss` says who answers, so that an app that talks to several
    /// servers cannot be tricked into giving a code to the wrong one.
    pub fn back(&self, app: &App, answer: &[(&str, &str)]) -> String {
        // It was checked when the app made itself known.
        let Ok(mut url) = Url::parse(&self.redirect_uri) else { return app.config.site.clone() };
        let mut query = url.query_pairs_mut();
        query.extend_pairs(answer);
        if let Some(state) = &self.state {
            query.append_pair("state", state);
        }
        query.append_pair("iss", &app.config.site);
        drop(query);
        url.into()
    }
}

async fn authorize(State(app): State<Shared>, parts: Parts, RawQuery(query): RawQuery) -> Response {
    if !app.limits.allow(&format!("o {}", guard::address(&app, &parts)), 60) {
        return page(&guard::too_fast());
    }
    let query = query.unwrap_or_default();
    match Asked::read(&app, Some(&query)).await {
        Ok(_) | Err(Problem::Back { .. }) => lead_to(&format!("{}/app/allow?{query}", app.config.site)),
        Err(Problem::Tell(error)) => page(&error),
    }
}

fn lead_to(address: &str) -> Response {
    match HeaderValue::from_str(address) {
        Ok(address) => (StatusCode::FOUND, [(header::LOCATION, address)]).into_response(),
        Err(_) => page(&ApiError::refused("This link is broken")),
    }
}

fn page(error: &ApiError) -> Response {
    let html = format!("<!doctype html><title>Clude</title><h1>This app could not be connected</h1><p>{}.</p>", error.message);
    (error.status, Html(html)).into_response()
}

// ── Tokens ───────────────────────────────────────────────────────────────────────────────────────

/// Apps send forms, as the standard says. Some send JSON.
async fn sent(request: Request) -> Result<HashMap<String, String>, Refused> {
    let unreadable = || Refused::new("invalid_request", "The request could not be read");
    let bytes = to_bytes(request.into_body(), 32 * 1024).await.map_err(|_| unreadable())?;
    let text = std::str::from_utf8(&bytes).map_err(|_| unreadable())?;
    if text.trim_start().starts_with('{') { serde_json::from_str(text).map_err(|_| unreadable()) } else { Ok(pairs(text)) }
}

async fn token(State(app): State<Shared>, request: Request) -> Result<Json<Value>, Refused> {
    let mut given = sent(request).await?;
    let mut take = |name: &str| given.remove(name).unwrap_or_default();
    let client_id = take("client_id");
    if client_id.is_empty() {
        return Err(Refused::new("invalid_request", "client_id is missing"));
    }
    let resource = take("resource");
    if !resource.is_empty() && !is_our_place(&app, &resource) {
        return Err(Refused::new("invalid_target", "resource is not an address of this server"));
    }
    let tokens = match take("grant_type").as_str() {
        "authorization_code" => {
            let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(take("code_verifier")));
            app.apps.redeem(&take("code"), &client_id, &take("redirect_uri"), &challenge).await?
        }
        "refresh_token" => app.apps.renew(&take("refresh_token"), &client_id).await?,
        _ => return Err(Refused::new("unsupported_grant_type", "grant_type must be authorization_code or refresh_token")),
    };
    match tokens {
        Some(Tokens { access, refresh, scope }) => Ok(Json(json!({
            "access_token": access, "token_type": "Bearer", "expires_in": ACCESS_SECONDS, "refresh_token": refresh, "scope": scope
        }))),
        None if app.apps.knows(&client_id).await? => {
            Err(Refused::new("invalid_grant", "This code or token does not work, or not any more. Connect the app again"))
        }
        // Tells the app to make itself known again, for example because the Clude before this one knew it.
        None => Err(Refused(StatusCode::UNAUTHORIZED, "invalid_client", "Clude does not know this app".into())),
    }
}

/// Always fine, whether the token existed or not.
async fn revoke(State(app): State<Shared>, request: Request) -> Result<StatusCode, Refused> {
    if let Some(token) = sent(request).await?.get("token") {
        app.apps.revoke(token).await?;
    }
    Ok(StatusCode::OK)
}
