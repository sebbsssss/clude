//! Who is calling, and how often.

use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Mutex, PoisonError},
    time::Instant,
};

use axum::{
    extract::{ConnectInfo, FromRequestParts, Request, State},
    http::{HeaderMap, Method, StatusCode, header, request::Parts},
    middleware::Next,
    response::{IntoResponse, Response},
};

use super::Shared;
use crate::{
    accounts::{self, Session},
    error::{ApiError, Result},
    secrets,
};

// ── How often ────────────────────────────────────────────────────────────────────────────────────

/// Counts calls per minute. Every copy of the program counts for itself, so this only keeps single
/// callers from taking up everything. What costs money is counted in the database.
#[derive(Default)]
pub struct Limits {
    counters: Mutex<(Option<Instant>, HashMap<String, u32>)>,
}

impl Limits {
    /// false when `who` has used up their calls of this minute.
    pub fn allow(&self, who: &str, per_minute: u32) -> bool {
        let mut counters = self.counters.lock().unwrap_or_else(PoisonError::into_inner);
        if counters.0.is_none_or(|begin| begin.elapsed().as_secs() >= 60) {
            *counters = (Some(Instant::now()), HashMap::new());
        }
        let count = counters.1.entry(who.to_owned()).or_default();
        *count += 1;
        *count <= per_minute
    }
}

pub fn too_fast() -> ApiError {
    ApiError::too_many("Too many requests in one minute. Slow down and try again").retry_after(30)
}

/// The address somebody calls from. Whoever runs the program says which header of the host in front
/// of it can be trusted, because callers can send any header they like.
pub fn address(app: &Shared, parts: &Parts) -> String {
    let named = app.config.address_header.as_deref().and_then(|name| parts.headers.get(name)).and_then(|v| v.to_str().ok());
    match named.and_then(|v| v.split(',').next()).map(str::trim).filter(|v| !v.is_empty()) {
        Some(address) => address.to_owned(),
        None => parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map_or_else(|| "unknown".to_owned(), |ConnectInfo(address)| address.ip().to_canonical().to_string()),
    }
}

/// For everything that is not a page or a picture.
pub async fn per_address<const PER_MINUTE: u32>(State(app): State<Shared>, request: Request, next: Next) -> Response {
    let (parts, body) = request.into_parts();
    if !app.limits.allow(&format!("a {}", address(&app, &parts)), PER_MINUTE) {
        return too_fast().into_response();
    }
    next.run(Request::from_parts(parts, body)).await
}

// ── Programs with a key ──────────────────────────────────────────────────────────────────────────

/// What is shown as "Authorization: Bearer …".
pub fn bearer(headers: &HeaderMap) -> Option<&str> {
    let mut words = headers.get(header::AUTHORIZATION)?.to_str().ok()?.split_whitespace();
    let (scheme, secret) = (words.next()?, words.next()?);
    let known = scheme.eq_ignore_ascii_case("bearer") || scheme.eq_ignore_ascii_case("token");
    (known && words.next().is_none()).then_some(secret)
}

/// The fingerprint of the key that was shown.
pub struct KeyHash(pub String);

impl FromRequestParts<Shared> for KeyHash {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, app: &Shared) -> Result<Self> {
        let key = bearer(&parts.headers).filter(|key| accounts::is_key(key)).ok_or_else(wrong_key)?;
        let hash = secrets::fingerprint(key);
        if !app.limits.allow(&hash, 600) {
            return Err(too_fast());
        }
        Ok(Self(hash))
    }
}

pub fn wrong_key() -> ApiError {
    ApiError::new(
        StatusCode::UNAUTHORIZED,
        "invalid_key",
        "Send a valid API key as \"Authorization: Bearer clude_sk_…\". You can create one in Clude under Developers",
    )
}

// ── People with a browser ────────────────────────────────────────────────────────────────────────

/// `__Host-` makes browsers insist on https and on this exact site. It does not work on localhost.
fn cookie_name(app: &Shared) -> &'static str {
    if app.config.site.starts_with("https://") { "__Host-clude" } else { "clude" }
}

pub fn cookie_in(app: &Shared, headers: &HeaderMap) -> Option<String> {
    let name = cookie_name(app);
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|pair| pair.trim().strip_prefix(name)?.strip_prefix('=').map(str::to_owned))
        .filter(|secret| secret.len() == 43 && secret.bytes().all(|b| b.is_ascii_alphanumeric()))
}

/// `None` removes the cookie.
pub fn set_cookie(app: &Shared, secret: Option<&str>) -> String {
    let secure = if app.config.site.starts_with("https://") { "; Secure" } else { "" };
    let (value, age) = secret.map_or(("", 0), |secret| (secret, 30 * 24 * 3600));
    format!("{}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={age}{secure}", cookie_name(app))
}

/// Who is signed in, if anybody.
pub async fn session_in(app: &Shared, headers: &HeaderMap) -> Result<Option<Session>> {
    match cookie_in(app, headers) {
        Some(secret) => app.accounts.session(&secret).await,
        None => Ok(None),
    }
}

/// Somebody who is signed in. Everybody else is told to sign in.
impl FromRequestParts<Shared> for Session {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, app: &Shared) -> Result<Self> {
        let session = session_in(app, &parts.headers).await?;
        let session = session.ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "not_signed_in", "Sign in first"))?;
        if !app.limits.allow(&session.account.to_string(), 600) {
            return Err(too_fast());
        }
        Ok(session)
    }
}

/// A cookie is sent along by the browser, whoever wrote the page that caused the call. So every call
/// that changes something has to come from our own pages.
pub async fn own_pages_only(State(app): State<Shared>, request: Request, next: Next) -> Response {
    let reads = matches!(*request.method(), Method::GET | Method::HEAD);
    if !reads && !from_own_page(request.headers(), &app.config.site, app.config.on_vercel) {
        return ApiError::new(StatusCode::FORBIDDEN, "wrong_origin", "This only works from Clude's own pages").into_response();
    }
    next.run(request).await
}

/// Our address, or the one this program was asked under, because a trial copy has another one. Vercel also
/// writes that into a header of its own, which nobody else can set there.
fn from_own_page(headers: &HeaderMap, site: &str, on_vercel: bool) -> bool {
    let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    let Some(origin) = text("origin") else { return false };
    let host = origin.split_once("://").map(|(_, host)| host);
    origin == site || host.is_some() && (host == text("host") || on_vercel && host == text("x-forwarded-host"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_every_caller_for_themselves() {
        let limits = Limits::default();
        assert!((0..3).all(|_| limits.allow("ana", 3)));
        assert!(!limits.allow("ana", 3));
        assert!(limits.allow("ben", 3));
    }

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        pairs.iter().map(|(k, v)| (header::HeaderName::from_static(k), header::HeaderValue::from_static(v))).collect()
    }

    #[test]
    fn finds_the_secret_in_a_header() {
        for fine in ["Bearer abc", "  token   abc ", "bearer\tabc"] {
            assert_eq!(bearer(&headers(&[("authorization", fine)])), Some("abc"), "{fine}");
        }
        for wrong in ["abc", "Basic abc", "Bearer abc x", "Bearer", ""] {
            assert_eq!(bearer(&headers(&[("authorization", wrong)])), None, "{wrong}");
        }
    }

    #[test]
    fn only_our_own_pages_may_change_things() {
        let own = |pairs: &[(&'static str, &'static str)], vercel| from_own_page(&headers(pairs), "https://clude.io", vercel);
        assert!(own(&[("origin", "https://clude.io"), ("host", "clude.io")], false));
        assert!(own(&[("origin", "https://clude.io"), ("host", "127.0.0.1")], false), "another program in front of us");
        assert!(own(&[("origin", "http://localhost:3000"), ("host", "localhost:3000")], false));
        let trial = [("origin", "https://trial.example"), ("host", "127.0.0.1"), ("x-forwarded-host", "trial.example")];
        assert!(own(&trial, true) && !own(&trial, false));
        for evil in ["https://evil.example", "null", "https://clude.io.evil.example", "http://clude.io.", ""] {
            assert!(!own(&[("origin", evil), ("host", "clude.io")], true), "{evil}");
        }
        assert!(!own(&[("host", "clude.io")], true));
    }
}
