//! Talking to Stripe, which has no official library for Rust: a few calls with forms, answers in JSON.

use std::{
    collections::HashMap,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use hmac::{Hmac, KeyInit, Mac};
use reqwest::{Method, StatusCode};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
use sha2::Sha256;
use tokio::time::sleep;
use uuid::Uuid;

use crate::{config, secrets};

/// Fixed, so that a change on Stripe's side cannot change what we receive.
pub const VERSION: &str = "2026-05-27.dahlia";
/// Label on each price: the plan it is for.
pub const PLAN: &str = "clude_plan";
/// Label on our settings for the page where customers manage their plan.
pub const PORTAL: &str = "clude";
/// What Stripe should tell us about.
pub const NOTICES: &[&str] = &[
    "checkout.session.completed",
    "customer.subscription.created",
    "customer.subscription.updated",
    "customer.subscription.deleted",
    "invoice.paid",
    "invoice.payment_failed",
];

/// Always leads to the price that new customers pay.
pub fn lookup_key(plan: &str) -> String {
    format!("clude_{plan}_monthly")
}

pub struct Stripe {
    http: reqwest::Client,
    key: String,
    url: String,
}

#[derive(Debug, thiserror::Error)]
#[error("Stripe: {message} ({code})")]
pub struct StripeError {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl StripeError {
    fn new(status: u16, code: &str, message: impl Into<String>) -> Self {
        Self { status, code: code.into(), message: message.into() }
    }

    pub fn is_missing(&self) -> bool {
        self.code == "resource_missing"
    }
}

pub type Result<T, E = StripeError> = std::result::Result<T, E>;
pub type Form<'a> = Vec<(&'a str, String)>;

#[derive(Debug, Deserialize)]
pub struct List<T> {
    pub data: Vec<T>,
}

#[derive(Debug, Deserialize)]
pub struct Named {
    pub id: String,
    #[serde(default)]
    pub metadata: HashMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Subscription {
    pub id: String,
    pub status: String,
    pub billing_cycle_anchor: i64,
    pub cancel_at: Option<i64>,
    #[serde(default)]
    pub cancel_at_period_end: bool,
    pub items: Items,
    pub latest_invoice: Option<Invoice>,
}

impl Subscription {
    /// What was to be paid last was a new month, and not the change to a bigger plan.
    pub fn is_about_a_month(&self) -> bool {
        self.latest_invoice.as_ref().is_some_and(|it| it.billing_reason.as_deref() == Some("subscription_cycle"))
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct Invoice {
    pub billing_reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Items {
    pub data: Vec<Item>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Item {
    pub price: Price,
    pub current_period_end: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Price {
    pub id: String,
    pub unit_amount: Option<i64>,
    #[serde(default)]
    pub metadata: HashMap<String, String>,
}

/// A page on which somebody can pay.
#[derive(Debug, Deserialize)]
pub struct Checkout {
    pub id: String,
    pub url: Option<String>,
    pub created: i64,
    pub status: Option<String>,
}

const TRIES: u32 = 3;

impl Stripe {
    pub fn new(http: reqwest::Client, settings: &config::Stripe) -> Self {
        Self { http, key: settings.key.clone(), url: settings.url.clone() }
    }

    pub async fn get<T: DeserializeOwned>(&self, path: &str, query: Form<'_>) -> Result<T> {
        self.call(Method::GET, path, query, None).await
    }

    pub async fn post<T: DeserializeOwned>(&self, path: &str, form: Form<'_>) -> Result<T> {
        self.call(Method::POST, path, form, Some(Uuid::new_v4().to_string())).await
    }

    /// Two calls with the same `once` do the thing only one time.
    pub async fn post_once<T: DeserializeOwned>(&self, path: &str, form: Form<'_>, once: String) -> Result<T> {
        self.call(Method::POST, path, form, Some(once)).await
    }

    pub async fn delete(&self, path: &str) -> Result<()> {
        self.call::<Value>(Method::DELETE, path, vec![], None).await.map(drop)
    }

    async fn call<T: DeserializeOwned>(&self, method: Method, path: &str, fields: Form<'_>, once: Option<String>) -> Result<T> {
        let mut attempt = 1;
        loop {
            let mut request = self
                .http
                .request(method.clone(), format!("{}/v1/{path}", self.url))
                .bearer_auth(&self.key)
                .header("stripe-version", VERSION)
                .timeout(Duration::from_secs(20));
            request = if method == Method::POST { request.form(&fields) } else { request.query(&fields) };
            if let Some(once) = &once {
                request = request.header("idempotency-key", once);
            }
            let error = match request.send().await {
                Ok(answer) if answer.status().is_success() => {
                    let text = answer.text().await.map_err(|e| StripeError::new(0, "unreachable", e.without_url().to_string()))?;
                    return serde_json::from_str(&text).map_err(|e| StripeError::new(200, "unexpected_answer", e.to_string()));
                }
                Ok(answer) => refused(answer).await,
                Err(error) => StripeError::new(0, "unreachable", error.without_url().to_string()),
            };
            // Trying again is safe: with the same key Stripe does nothing twice.
            let passing = matches!(error.status, 0 | 409 | 429 | 500..);
            if !passing || attempt == TRIES {
                return Err(error);
            }
            sleep(Duration::from_millis(400 * u64::from(attempt * attempt))).await;
            attempt += 1;
        }
    }
}

async fn refused(answer: reqwest::Response) -> StripeError {
    let status = answer.status();
    let told: Value = answer.json().await.unwrap_or_default();
    let field = |name: &str| told["error"][name].as_str().map(str::to_owned);
    let code = field("code").or_else(|| field("type")).unwrap_or_else(|| "unknown".into());
    let message = field("message").unwrap_or_else(|| status.canonical_reason().unwrap_or("refused").into());
    // A wrong key is our mistake, and Stripe's text about it quotes a part of it.
    let message = if status == StatusCode::UNAUTHORIZED { "the secret key is not accepted".into() } else { message };
    StripeError::new(status.as_u16(), &code, message)
}

/// Older notices could be recorded ones that somebody sends again.
const MOST_SECONDS_OLD: u64 = 300;

/// Whether a notice comes from Stripe: they sign it with a secret that only they and we know.
pub fn is_signed(body: &[u8], header: &str, secret: &str) -> bool {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
    let mut time = None;
    let mut shown = Vec::new();
    for (name, value) in header.split(',').filter_map(|part| part.trim().split_once('=')) {
        match name {
            "t" => time = Some(value),
            "v1" => shown.push(value),
            _ => {}
        }
    }
    let Some(time) = time else { return false };
    if time.parse::<u64>().is_ok_and(|then| now.abs_diff(then) <= MOST_SECONDS_OLD) {
        let right = sign(body, time, secret);
        // Two of them while the secret is being changed.
        return shown.iter().any(|it| secrets::same(it, &right));
    }
    false
}

pub fn sign(body: &[u8], time: &str, secret: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("takes keys of any length");
    mac.update(time.as_bytes());
    mac.update(b".");
    mac.update(body);
    secrets::hex(&mac.finalize().into_bytes())
}
