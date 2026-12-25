//! Privy, which signs people in. Every address gets the code 123456, and wallets really have to sign.

use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
};

use aws_lc_rs::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, ED25519, EcdsaKeyPair, UnparsedPublicKey};
use axum::{
    Json, Router,
    extract::{Path, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::{Next, from_fn},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use jiff::Timestamp;
use jsonwebtoken::{Algorithm, EncodingKey, Header, jwk::Jwk};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::StandIns;

pub const APP: &str = "clude-test";
pub const SECRET: &str = "privy-secret";
const KEY: &str = "stand-in";

/// Holds the key that all tokens are signed with. A new one for every run.
pub struct Desk {
    key: EncodingKey,
    nonces: Mutex<HashSet<String>>,
    /// What people have signed in with, or linked to their login.
    linked: Mutex<HashMap<String, Vec<Value>>>,
}

impl Default for Desk {
    fn default() -> Self {
        let pair = EcdsaKeyPair::generate(&ECDSA_P256_SHA256_FIXED_SIGNING).unwrap();
        let key = EncodingKey::from_ec_der(pair.to_pkcs8v1().unwrap().as_ref());
        Self { key, nonces: Default::default(), linked: Default::default() }
    }
}

impl Desk {
    /// A token as Privy would sign it, with changes for the tests.
    pub fn token(&self, login_id: &str, change: impl FnOnce(&mut Value)) -> String {
        let now = Timestamp::now().as_second();
        let mut claims = json!({ "sid": "s", "sub": login_id, "iss": "privy.io", "aud": APP, "iat": now, "exp": now + 3_600 });
        change(&mut claims);
        let header = Header { kid: Some(KEY.into()), ..Header::new(Algorithm::ES256) };
        jsonwebtoken::encode(&header, &claims, &self.key).unwrap()
    }

    pub fn link(&self, login_id: &str, account: Value) {
        self.linked.lock().unwrap().entry(login_id.into()).or_default().push(account);
    }
}

/// The same person gets the same id every time.
fn login_id(who: &str) -> String {
    let digest = Sha256::digest(who.as_bytes());
    format!("did:privy:{}", digest[..12].iter().map(|b| format!("{b:02x}")).collect::<String>())
}

fn signed_in(own: &StandIns, who: &str, account: Value) -> Response {
    let id = login_id(who);
    let token = own.privy.token(&id, |_| {});
    own.privy.link(&id, account.clone());
    Json(json!({
        "user": { "id": id, "linked_accounts": [account] }, "token": token, "privy_access_token": null,
        "refresh_token": "unused", "identity_token": null, "session_update_action": "set", "is_new_user": false
    }))
    .into_response()
}

fn refused(message: &str, code: &str) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": message, "code": code }))).into_response()
}

pub async fn keys(State(own): State<StandIns>) -> Json<Value> {
    own.see("privy-keys", &Value::Null);
    let mut key = Jwk::from_encoding_key(&own.privy.key, Algorithm::ES256).unwrap();
    key.common.key_id = Some(KEY.into());
    Json(json!({ "keys": [key] }))
}

async fn about() -> Json<Value> {
    Json(json!({
        "id": APP, "email_auth": true, "wallet_auth": true, "solana_wallet_auth": true, "custom_api_url": null,
        "enabled_captcha_provider": null, "captcha_site_key": ""
    }))
}

pub fn routes() -> Router<StandIns> {
    Router::new()
        .route("/apps/{app}", get(about).options(async || ()))
        .route("/passwordless/init", post(send_code).options(async || ()))
        .route("/passwordless/authenticate", post(check_code).options(async || ()))
        .route("/siws/init", post(nonce).options(async || ()))
        .route("/siws/authenticate", post(check_signature).options(async || ()))
        .layer(from_fn(from_other_sites))
}

/// Browsers ask first whether a page of another site may call.
async fn from_other_sites(request: Request, next: Next) -> Response {
    let origin = request.headers().get(header::ORIGIN).cloned();
    let app = request.headers().get("privy-app-id").is_some_and(|id| id == APP);
    let mut response = if request.method() == Method::OPTIONS || app {
        next.run(request).await
    } else {
        refused("Missing app id", "missing_or_invalid_privy_app_id")
    };
    if let Some(origin) = origin {
        let headers = response.headers_mut();
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        headers.insert(header::ACCESS_CONTROL_ALLOW_CREDENTIALS, HeaderValue::from_static("true"));
        let allowed = "content-type,accept,privy-app-id,privy-client-id,privy-client,privy-ca-id";
        headers.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static(allowed));
    }
    response
}

/// Only our server knows the secret.
fn is_our_server(headers: &HeaderMap) -> bool {
    let expected = format!("Basic {}", STANDARD.encode(format!("{APP}:{SECRET}")));
    headers.get(header::AUTHORIZATION).is_some_and(|it| it == &expected) && headers.contains_key("privy-app-id")
}

pub async fn user(State(own): State<StandIns>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    if !is_our_server(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    own.see("privy-user", &json!(id));
    let linked = own.privy.linked.lock().unwrap().get(&id).cloned().unwrap_or_default();
    Json(json!({ "id": id, "created_at": 1, "linked_accounts": linked, "has_accepted_terms": false, "is_guest": false })).into_response()
}

pub async fn delete_user(State(own): State<StandIns>, Path(id): Path<String>, headers: HeaderMap) -> StatusCode {
    if !is_our_server(&headers) {
        return StatusCode::UNAUTHORIZED;
    }
    own.see("privy-deleted", &json!(id));
    StatusCode::NO_CONTENT
}

async fn send_code(Json(request): Json<Value>) -> Response {
    match request["email"].as_str() {
        Some(email) if email.contains('@') => Json(json!({ "success": true })).into_response(),
        _ => refused("Invalid email address", "invalid_data"),
    }
}

async fn check_code(State(own): State<StandIns>, Json(request): Json<Value>) -> Response {
    let email = request["email"].as_str().unwrap_or_default().to_lowercase();
    if request["code"] != "123456" {
        return refused("Invalid code", "invalid_credentials");
    }
    signed_in(&own, &email, json!({ "type": "email", "address": email }))
}

async fn nonce(State(own): State<StandIns>, Json(request): Json<Value>) -> Response {
    let nonce = clude::secrets::random(16);
    own.privy.nonces.lock().unwrap().insert(nonce.clone());
    Json(json!({ "address": request["address"], "nonce": nonce, "expires_at": Timestamp::now().to_string() })).into_response()
}

async fn check_signature(State(own): State<StandIns>, Json(request): Json<Value>) -> Response {
    let message = request["message"].as_str().unwrap_or_default();
    let line = |start: &str| message.lines().find_map(|l| l.strip_prefix(start)).unwrap_or_default().to_owned();
    let address = message.lines().nth(1).unwrap_or_default().to_owned();
    let (uri, nonce, at) = (line("URI: "), line("Nonce: "), line("Issued At: "));
    let domain = uri.split("://").nth(1).unwrap_or_default();
    let expected = format!(
        "{domain} wants you to sign in with your Solana account:\n{address}\n\nYou are proving you own {address}.\n\n\
         URI: {uri}\nVersion: 1\nChain ID: mainnet\nNonce: {nonce}\nIssued At: {at}\nResources:\n- https://privy.io"
    );
    let signature = STANDARD.decode(request["signature"].as_str().unwrap_or_default()).unwrap_or_default();
    let key = UnparsedPublicKey::new(&ED25519, from_base58(&address));
    let fresh = own.privy.nonces.lock().unwrap().remove(&nonce);
    if message != expected || !fresh || key.verify(message.as_bytes(), &signature).is_err() {
        return refused("Invalid signature", "invalid_credentials");
    }
    signed_in(&own, &address, json!({ "type": "wallet", "chain_type": "solana", "address": address }))
}

fn from_base58(text: &str) -> Vec<u8> {
    const LETTERS: &[u8] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let mut bytes: Vec<u8> = Vec::new();
    for letter in text.bytes() {
        let mut carry = LETTERS.iter().position(|l| *l == letter).unwrap_or(0);
        for byte in bytes.iter_mut().rev() {
            carry += usize::from(*byte) * 58;
            *byte = (carry % 256) as u8;
            carry /= 256;
        }
        while carry > 0 {
            bytes.insert(0, (carry % 256) as u8);
            carry /= 256;
        }
    }
    let zeros = text.bytes().take_while(|b| *b == b'1').count();
    [vec![0; zeros], bytes].concat()
}
