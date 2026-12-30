//! Stands in for Stripe: keeps products, prices, customers, payment pages and subscriptions, and refuses
//! fields it does not know, as the real one does. Paying is one click on its page.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
};

use axum::{
    Json, Router,
    extract::{Path, RawQuery, State},
    http::{HeaderMap, Method, StatusCode},
    response::{Html, IntoResponse, Redirect, Response},
    routing::{any, get, post},
};
use clude::{billing::stripe, secrets};
use jiff::Timestamp;
use serde_json::{Value, json};

use super::StandIns;

pub const KEY: &str = "sk_test_stand_in";
pub const SECRET: &str = "whsec_stand_in";

#[derive(Clone, Default)]
pub struct Bank(Arc<Mutex<Books>>);

#[derive(Default)]
struct Books {
    ever: i64,
    things: BTreeMap<String, Value>,
    /// Answers to calls that must not be done twice.
    done: HashMap<String, Value>,
    down: bool,
    calls: Vec<String>,
}

type Fields = Vec<(String, String)>;
type Said = Result<Value, (u16, &'static str, String)>;

/// What may be sent to each address. A name ending in `[` stands for everything below it.
const KNOWN: &[(&str, &[&str])] = &[
    ("POST products", &["id", "name", "description", "tax_code"]),
    (
        "POST prices",
        &["product", "currency", "unit_amount", "recurring[interval]", "tax_behavior", "lookup_key", "transfer_lookup_key", "metadata["],
    ),
    ("GET prices", &["lookup_keys[", "active", "limit"]),
    ("POST customers", &["metadata["]),
    ("GET subscriptions", &["customer", "status", "limit", "expand["]),
    ("GET checkout/sessions", &["customer", "status", "limit"]),
    (
        "POST checkout/sessions",
        &[
            "mode",
            "customer",
            "client_reference_id",
            "line_items[0][price]",
            "line_items[0][quantity]",
            "success_url",
            "cancel_url",
            "managed_payments[enabled]",
            "automatic_tax[enabled]",
            "customer_update[address]",
            "customer_update[name]",
            "tax_id_collection[enabled]",
        ],
    ),
    ("POST billing_portal/sessions", &["customer", "return_url", "configuration"]),
    ("GET billing_portal/configurations", &["active", "limit"]),
    ("POST billing_portal/configurations", &["business_profile[headline]", "metadata[", "features["]),
    ("GET webhook_endpoints", &["limit"]),
    ("POST webhook_endpoints", &["url", "enabled_events[", "api_version"]),
];

impl Bank {
    fn next(&self, prefix: &str) -> String {
        let mut books = self.0.lock().unwrap();
        books.ever += 1;
        // The order of the ids is the order in which they were made. No two banks have the same ones,
        // because the tests share a database.
        format!("{prefix}_{:04}{}", books.ever, secrets::random(8))
    }

    fn put(&self, thing: Value) -> Value {
        self.0.lock().unwrap().things.insert(thing["id"].as_str().unwrap().into(), thing.clone());
        thing
    }

    pub fn get(&self, id: &str) -> Option<Value> {
        self.0.lock().unwrap().things.get(id).cloned()
    }

    /// Everything whose id begins with `prefix` and whose field has this value.
    pub fn all(&self, prefix: &str, field: &str, value: &str) -> Vec<Value> {
        let books = self.0.lock().unwrap();
        books.things.iter().filter(|(id, it)| id.starts_with(prefix) && it[field] == value).map(|(_, it)| it.clone()).collect()
    }

    /// Changes something behind our back, as people and time do.
    pub fn change(&self, id: &str, changes: Value) {
        let mut books = self.0.lock().unwrap();
        let thing = books.things.get_mut(id).expect("something with this id");
        for (name, value) in changes.as_object().unwrap() {
            thing[name] = value.clone();
        }
    }

    pub fn fall_asleep(&self, down: bool) {
        self.0.lock().unwrap().down = down;
    }

    /// What was asked so far: `POST customers` and so on.
    pub fn calls(&self) -> Vec<String> {
        self.0.lock().unwrap().calls.clone()
    }

    /// Somebody pays on this page.
    pub fn pay(&self, page: &str) -> Value {
        let session = self.get(page).expect("a payment page");
        assert_eq!(session["status"], "open", "nobody can pay here any more");
        self.change(page, json!({ "status": "complete" }));
        self.subscribe(session["customer"].as_str().unwrap(), session["price"].as_str().unwrap())
    }

    pub fn subscribe(&self, customer: &str, price: &str) -> Value {
        let now = Timestamp::now().as_second();
        self.put(json!({
            "id": self.next("sub"), "object": "subscription", "customer": customer, "status": "active",
            "billing_cycle_anchor": now, "cancel_at": null, "cancel_at_period_end": false,
            "latest_invoice": { "id": self.next("in"), "billing_reason": "subscription_create" },
            "items": { "object": "list", "data": [{
                "id": self.next("si"), "price": self.get(price).unwrap(), "current_period_end": now + 30 * 86_400,
            }] },
        }))
    }

    fn answer(&self, method: &Method, path: &str, fields: Fields, once: Option<&str>) -> Said {
        {
            let mut books = self.0.lock().unwrap();
            books.calls.push(format!("{method} {path}"));
            if books.down {
                return Err((500, "api_error", "asleep".into()));
            }
            if let Some(done) = once.and_then(|once| books.done.get(once)) {
                return Ok(done.clone());
            }
        }
        let parts: Vec<&str> = path.split('/').collect();
        self.check(method, &parts, &fields)?;
        let answer = self.do_it(method, &parts, &fields)?;
        if let Some(once) = once {
            self.0.lock().unwrap().done.insert(once.into(), answer.clone());
        }
        Ok(answer)
    }

    fn check(&self, method: &Method, parts: &[&str], fields: &Fields) -> Result<(), (u16, &'static str, String)> {
        // With an id at the end the same fields are allowed.
        let whole = format!("{method} {}", parts.join("/"));
        let without = format!("{method} {}", parts[..parts.len() - 1].join("/"));
        let known = KNOWN.iter().find(|(address, _)| *address == whole || *address == without).map_or(&[][..], |(_, known)| known);
        for (name, _) in fields {
            if !known.iter().any(|it| name == it || (it.ends_with('[') && name.starts_with(it))) {
                return Err((400, "parameter_unknown", format!("Received unknown parameter: {name}")));
            }
        }
        Ok(())
    }

    fn do_it(&self, method: &Method, parts: &[&str], fields: &Fields) -> Said {
        let field = |name: &str| fields.iter().find(|(it, _)| it == name).map(|(_, value)| value.as_str());
        let needed = |name: &'static str| field(name).ok_or((400, "parameter_missing", format!("Missing required param: {name}.")));
        let missing = |id: &str| (404, "resource_missing", format!("No such thing: '{id}'"));
        let metadata = || {
            let labels = fields.iter().filter_map(|(name, value)| Some((name.strip_prefix("metadata[")?.trim_end_matches(']'), value)));
            Value::Object(labels.map(|(name, value)| (name.to_owned(), json!(value))).collect())
        };
        let list = |data: Vec<Value>| json!({ "object": "list", "data": data, "has_more": false });
        // Their customer has to exist.
        if let Some(customer) = field("customer")
            && self.get(customer).is_none_or(|it| it["deleted"] == true)
        {
            return Err((400, "resource_missing", format!("No such customer: '{customer}'")));
        }
        let now = Timestamp::now().as_second();
        Ok(match (method.as_str(), parts) {
            ("POST", ["products"]) => {
                let id = needed("id")?;
                self.put(json!({ "id": id, "name": needed("name")?, "description": field("description"), "tax_code": field("tax_code") }))
            }
            ("POST", ["products", id]) => {
                self.get(id).ok_or_else(|| missing(id))?;
                for (name, value) in fields {
                    self.change(id, json!({ name: value }));
                }
                self.get(id).unwrap()
            }
            ("GET", ["prices"]) => list(self.all("price_", "lookup_key", field("lookup_keys[]").unwrap_or_default())),
            ("POST", ["prices"]) => {
                let product = needed("product")?;
                self.get(product).ok_or_else(|| missing(product))?;
                let key = needed("lookup_key")?;
                for older in self.all("price_", "lookup_key", key) {
                    assert_eq!(field("transfer_lookup_key"), Some("true"), "the key is in use");
                    self.change(older["id"].as_str().unwrap(), json!({ "lookup_key": null }));
                }
                let amount: i64 = needed("unit_amount")?.parse().expect("a number");
                let label = metadata();
                self.put(
                    json!({ "id": self.next("price"), "product": product, "unit_amount": amount, "lookup_key": key, "metadata": label }),
                )
            }
            ("POST", ["customers"]) => self.put(json!({ "id": self.next("cus"), "object": "customer", "metadata": metadata() })),
            ("GET", ["customers", id]) => self.get(id).ok_or_else(|| missing(id))?,
            ("DELETE", ["customers", id]) => {
                self.get(id).filter(|it| it["deleted"] != true).ok_or_else(|| missing(id))?;
                self.change(id, json!({ "deleted": true }));
                for subscription in self.all("sub_", "customer", id) {
                    self.change(subscription["id"].as_str().unwrap(), json!({ "status": "canceled" }));
                }
                json!({ "id": id, "deleted": true })
            }
            ("GET", ["subscriptions"]) => {
                let customer = needed("customer")?;
                assert_eq!(field("status"), Some("all"));
                let mut all = self.all("sub_", "customer", customer);
                // Whoever does not ask for more gets only its id.
                if field("expand[]") != Some("data.latest_invoice") {
                    all.iter_mut().for_each(|it| it["latest_invoice"] = it["latest_invoice"]["id"].clone());
                }
                list(all)
            }
            ("POST", ["checkout", "sessions"]) => {
                let price = needed("line_items[0][price]")?;
                self.get(price).ok_or_else(|| missing(price))?;
                assert_eq!((needed("mode")?, needed("line_items[0][quantity]")?), ("subscription", "1"));
                let id = self.next("cs");
                self.put(json!({
                    "id": id, "customer": needed("customer")?, "price": price, "status": "open", "created": now, "url": "",
                    "success_url": needed("success_url")?, "cancel_url": needed("cancel_url")?,
                }))
            }
            ("GET", ["checkout", "sessions"]) => {
                let open = self.all("cs_", "customer", needed("customer")?).into_iter();
                list(open.filter(|it| Some(it["status"].as_str().unwrap()) == field("status")).collect())
            }
            ("GET", ["checkout", "sessions", id]) => self.get(id).ok_or_else(|| missing(id))?,
            ("POST", ["checkout", "sessions", id, "expire"]) => {
                let session = self.get(id).ok_or_else(|| missing(id))?;
                if session["status"] != "open" {
                    return Err((400, "", "Only Checkout Sessions with a status in [\"open\"] can be expired.".into()));
                }
                self.change(id, json!({ "status": "expired", "url": null }));
                self.get(id).unwrap()
            }
            ("GET", ["billing_portal", "configurations"]) => list(self.all("bpc_", "object", "configuration")),
            ("POST", ["billing_portal", "configurations"]) => {
                self.put(json!({ "id": self.next("bpc"), "object": "configuration", "metadata": metadata(), "fields": fields.len() }))
            }
            ("POST", ["billing_portal", "configurations", id]) => {
                self.get(id).ok_or_else(|| missing(id))?;
                self.change(id, json!({ "metadata": metadata(), "fields": fields.len() }));
                self.get(id).unwrap()
            }
            ("POST", ["billing_portal", "sessions"]) => {
                let id = self.next("bps");
                self.put(json!({
                    "id": id, "customer": needed("customer")?, "return_url": field("return_url"),
                    "configuration": field("configuration"), "url": "",
                }))
            }
            ("GET", ["webhook_endpoints"]) => list(self.all("we_", "object", "webhook_endpoint")),
            ("POST", ["webhook_endpoints"]) => {
                let events = fields.iter().filter(|(name, _)| name == "enabled_events[]").count();
                let it = json!({ "id": self.next("we"), "object": "webhook_endpoint", "url": needed("url")?, "events": events });
                self.put(it.clone());
                let mut told = it;
                told["secret"] = json!(SECRET);
                told
            }
            ("POST", ["webhook_endpoints", id]) => self.get(id).ok_or_else(|| missing(id))?,
            _ => return Err((404, "", format!("Unrecognized request URL ({method}: /v1/{})", parts.join("/")))),
        })
    }
}

/// A notice as Stripe signs it: the text and the header.
pub fn notice(kind: &str, about: Value) -> (String, String) {
    let body = json!({ "id": "evt_1", "object": "event", "type": kind, "data": { "object": about } }).to_string();
    let time = Timestamp::now().as_second().to_string();
    let header = format!("t={time},v1={}", stripe::sign(body.as_bytes(), &time, SECRET));
    (body, header)
}

pub fn routes() -> Router<StandIns> {
    Router::new()
        .route("/v1/{*path}", any(api))
        .route("/pay/{id}", get(payment_page))
        .route("/pay/{id}/done", post(paid))
        .route("/manage/{id}", get(manage_page))
        .route("/manage/{id}/{what}", post(managed))
}

async fn api(
    State(own): State<StandIns>,
    method: Method,
    Path(path): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    body: String,
) -> Response {
    let header = |name: &str| headers.get(name).and_then(|it| it.to_str().ok());
    let refuse = |status: u16, code: &str, message: String| {
        let error = json!({ "error": { "type": "invalid_request_error", "code": code, "message": message } });
        (StatusCode::from_u16(status).unwrap(), Json(error)).into_response()
    };
    if header("authorization") != Some(&format!("Bearer {KEY}")) {
        return refuse(401, "", "Invalid API Key provided".into());
    }
    assert_eq!(header("stripe-version"), Some(stripe::VERSION));
    assert!(method != Method::POST || header("idempotency-key").is_some());
    let fields = if method == Method::POST { body } else { query.unwrap_or_default() };
    let fields = form_urlencoded::parse(fields.as_bytes()).into_owned().collect();
    match own.bank.answer(&method, &path, fields, header("idempotency-key")) {
        Ok(mut answer) => {
            // Where people go to is on this server.
            if answer["url"] == "" {
                let id = answer["id"].as_str().unwrap().to_owned();
                let folder = if id.starts_with("cs") { "pay" } else { "manage" };
                answer["url"] = json!(format!("{}/stripe/{folder}/{id}", own.url));
                own.bank.change(&id, json!({ "url": answer["url"] }));
            }
            Json(answer).into_response()
        }
        Err((status, code, message)) => refuse(status, code, message),
    }
}

// ── Pages, for trying it out with a browser ──────────────────────────────────────────────────────

const LOOK: &str = "<!doctype html><meta name=viewport content='width=device-width'><title>Stand-in for Stripe</title>
<style>body{font:18px system-ui;max-width:24rem;margin:15vh auto;padding:0 1rem}button{font:inherit;padding:.6rem 1rem;margin:.3rem 0}</style>
<p>This page stands in for Stripe. No money moves.</p>";

async fn payment_page(State(own): State<StandIns>, Path(id): Path<String>) -> Html<String> {
    let session = own.bank.get(&id).unwrap_or_default();
    let price = own.bank.get(session["price"].as_str().unwrap_or_default()).unwrap_or_default();
    let dollars = price["unit_amount"].as_i64().unwrap_or_default() / 100;
    let back = session["cancel_url"].as_str().unwrap_or_default();
    Html(format!(
        "{LOOK}<h1>${dollars} a month</h1><form method=post action='{id}/done'><button>Pay</button></form><a href='{back}'>Back</a>"
    ))
}

async fn paid(State(own): State<StandIns>, Path(id): Path<String>) -> Redirect {
    let session = own.bank.get(&id).unwrap_or_default();
    let subscription = own.bank.pay(&id);
    let back = session["success_url"].as_str().unwrap_or_default();
    tell(back, "customer.subscription.created", subscription).await;
    Redirect::to(back)
}

async fn manage_page(State(own): State<StandIns>, Path(id): Path<String>) -> Html<String> {
    let session = own.bank.get(&id).unwrap_or_default();
    let back = session["return_url"].as_str().unwrap_or_default();
    let button = |what: &str, text: &str| format!("<form method=post action='{id}/{what}'><button>{text}</button></form>");
    let buttons = [
        button("cancel", "Cancel at the end of the month"),
        button("starter", "Change to Starter"),
        button("pro", "Change to Pro"),
        button("decline", "Let the payment for the next month fail"),
        button("settle", "Pay what is open"),
    ];
    Html(format!("{LOOK}<h1>Your plan</h1>{}<a href='{back}'>Back</a>", buttons.concat()))
}

async fn managed(State(own): State<StandIns>, Path((id, what)): Path<(String, String)>) -> Redirect {
    let session = own.bank.get(&id).unwrap_or_default();
    let back = session["return_url"].as_str().unwrap_or_default();
    let subscriptions = own.bank.all("sub_", "customer", session["customer"].as_str().unwrap_or_default());
    let Some(subscription) = subscriptions.last() else { return Redirect::to(back) };
    let changes = match &*what {
        "cancel" => json!({ "cancel_at_period_end": true }),
        "decline" => json!({ "status": "past_due", "latest_invoice": { "id": "in_month", "billing_reason": "subscription_cycle" } }),
        "settle" => json!({ "status": "active" }),
        plan => {
            let price = own.bank.all("price_", "lookup_key", &stripe::lookup_key(plan)).pop().unwrap_or_default();
            let end = subscription["items"]["data"][0]["current_period_end"].clone();
            json!({
                "status": "active", "cancel_at_period_end": false, "items": { "data": [{ "price": price, "current_period_end": end }] },
                "latest_invoice": { "id": "in_change", "billing_reason": "subscription_update" },
            })
        }
    };
    own.bank.change(subscription["id"].as_str().unwrap(), changes);
    tell(back, "customer.subscription.updated", subscription.clone()).await;
    Redirect::to(back)
}

/// The real one tells the address that was set up. This one tells the site people came from.
async fn tell(site: &str, kind: &str, about: Value) {
    let Ok(mut url) = reqwest::Url::parse(site) else { return };
    url.set_path("/webhook/stripe");
    url.set_query(None);
    let (body, signature) = notice(kind, about);
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let _ = http.post(url).header("stripe-signature", signature).body(body).send().await;
}
