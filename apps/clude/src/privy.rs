//! Signing in. Privy checks an email code or a wallet's signature and gives the browser a token. Here
//! we make sure that the token really comes from Privy, was made for us, and just now.

use std::time::{Duration, Instant};

use axum::http::{Method, StatusCode};
use jiff::Timestamp;
use jsonwebtoken::{
    Algorithm, DecodingKey, Validation,
    jwk::{Jwk, JwkSet},
};
use serde::Deserialize;
use tokio::sync::Mutex;

use crate::{
    config,
    error::{ApiError, Result},
};

/// Privy changes its keys now and then.
const KEYS_LAST: Duration = Duration::from_secs(3600);
/// Tokens that name an unknown key must not make us ask Privy every time.
const ASK_AGAIN: Duration = Duration::from_secs(30);
/// The browser hands the token over right after signing in. An older one was found somewhere.
const FRESH_SECONDS: i64 = 600;

pub struct Privy {
    http: reqwest::Client,
    settings: config::Privy,
    keys: Mutex<Option<(Instant, JwkSet)>>,
}

#[derive(Deserialize)]
struct Claims {
    sub: String,
    iat: i64,
}

#[derive(Deserialize)]
struct Person {
    linked_accounts: Vec<Linked>,
}

#[derive(Deserialize)]
struct Linked {
    #[serde(rename = "type")]
    kind: String,
    chain_type: Option<String>,
    address: Option<String>,
}

impl Privy {
    pub fn new(http: reqwest::Client, settings: config::Privy) -> Self {
        Self { http, settings, keys: Mutex::default() }
    }

    /// Who the token was given to: `did:privy:…`, the same for every visit of the same person.
    pub async fn login_id(&self, token: &str) -> Result<String> {
        let kid = jsonwebtoken::decode_header(token).ok().and_then(|header| header.kid).ok_or_else(refused)?;
        let key = self.key(&kid).await?.ok_or_else(refused)?;
        let mut rules = Validation::new(Algorithm::ES256);
        rules.set_issuer(&["privy.io"]);
        rules.set_audience(&[&self.settings.app_id]);
        rules.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
        let claims = DecodingKey::from_jwk(&key)
            .and_then(|key| jsonwebtoken::decode::<Claims>(token, &key, &rules))
            .map_err(|error| {
                tracing::warn!(%error, "a sign-in was refused");
                refused()
            })?
            .claims;
        let age = Timestamp::now().as_second() - claims.iat;
        let fine = claims.sub.starts_with("did:privy:") && age < FRESH_SECONDS;
        fine.then_some(claims.sub).ok_or_else(refused)
    }

    async fn key(&self, kid: &str) -> Result<Option<Jwk>> {
        let mut keys = self.keys.lock().await;
        let known = keys.as_ref().and_then(|(at, set)| Some((at.elapsed(), set.find(kid)?.clone())));
        if let Some((age, key)) = &known
            && *age < KEYS_LAST
        {
            return Ok(Some(key.clone()));
        }
        if known.is_none() && keys.as_ref().is_some_and(|(at, _)| at.elapsed() < ASK_AGAIN) {
            return Ok(None);
        }
        match self.ask_for_keys().await {
            Ok(set) => {
                let key = set.find(kid).cloned();
                *keys = Some((Instant::now(), set));
                Ok(key)
            }
            Err(error) => {
                tracing::error!(error = %error.without_url(), "Privy's keys could not be read");
                // Better an older list than nobody getting in.
                known
                    .map(|(_, key)| Some(key))
                    .ok_or_else(|| ApiError::unavailable("Signing in does not work right now. Try again in a moment"))
            }
        }
    }

    /// Whether we may do things in the name of our Privy account.
    pub fn may_act(&self) -> bool {
        self.settings.secret.is_some()
    }

    fn about(&self, method: Method, login_id: &str) -> reqwest::RequestBuilder {
        self.http
            .request(method, format!("{}/v1/users/{login_id}", self.settings.api_url))
            .basic_auth(&self.settings.app_id, self.settings.secret.as_ref())
            .header("privy-app-id", &self.settings.app_id)
            .timeout(Duration::from_secs(15))
    }

    /// The Solana wallets this person has proven to be theirs.
    pub async fn wallets(&self, login_id: &str) -> Result<Vec<String>> {
        let person = async { self.about(Method::GET, login_id).send().await?.error_for_status()?.json::<Person>().await };
        let person = person.await.map_err(|error| {
            tracing::warn!(error = %error.without_url(), "Privy does not tell us which wallets somebody has");
            ApiError::unavailable("Privy did not answer")
        })?;
        let solana = person.linked_accounts.into_iter().filter(|it| it.kind == "wallet" && it.chain_type.as_deref() == Some("solana"));
        Ok(solana.filter_map(|it| it.address).collect())
    }

    /// Deletes a login for good. Whoever signs in with the same address again is somebody new. Fine when
    /// it is gone already.
    pub async fn delete_login(&self, login_id: &str) -> bool {
        match self.about(Method::DELETE, login_id).send().await {
            Ok(answer) if answer.status().is_success() || answer.status() == StatusCode::NOT_FOUND => true,
            Ok(answer) => {
                tracing::warn!(status = answer.status().as_u16(), "Privy did not delete a login");
                false
            }
            Err(error) => {
                tracing::warn!(error = %error.without_url(), "Privy could not be asked to delete a login");
                false
            }
        }
    }

    async fn ask_for_keys(&self) -> reqwest::Result<JwkSet> {
        let url = format!("{}/api/v1/apps/{}/jwks.json", self.settings.url, self.settings.app_id);
        self.http.get(url).timeout(Duration::from_secs(10)).send().await?.error_for_status()?.json().await
    }
}

fn refused() -> ApiError {
    ApiError::new(StatusCode::UNAUTHORIZED, "sign_in_failed", "Signing in did not work. Please try again")
}
