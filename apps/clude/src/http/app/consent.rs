//! The question "May this app use your memory?", and the answer. The address of the page carries what
//! the app has asked for, and it is checked again with every call.

use axum::{
    Json,
    extract::{RawQuery, State},
};
use reqwest::Url;
use serde_json::{Value, json};

use crate::{
    accounts::Session,
    apps::{self, WRITE},
    error::Result,
    http::{
        Shared,
        fields::{Body, Fields},
        oauth::{Asked, Problem},
    },
};

pub async fn question(State(app): State<Shared>, _: Session, RawQuery(query): RawQuery) -> Result<Json<Value>> {
    let asked = match Asked::read(&app, query.as_deref()).await {
        Ok(asked) => asked,
        Err(problem) => return told(problem),
    };
    Ok(Json(json!({
        "name": asked.client.name,
        "leads_to": leads_to(&asked.redirect_uri),
        "on_this_device": apps::is_on_the_device(&asked.redirect_uri),
        "may_write": asked.scope.contains(WRITE),
    })))
}

pub async fn decide(State(app): State<Shared>, session: Session, RawQuery(query): RawQuery, Body(body): Body) -> Result<Json<Value>> {
    let mut fields = Fields::of(body)?;
    let allow = fields.flag("allow")?;
    let allow = Fields::needed("allow", allow, "is missing")?;
    fields.done()?;
    let asked = match Asked::read(&app, query.as_deref()).await {
        Ok(asked) => asked,
        Err(problem) => return told(problem),
    };
    let address = if allow {
        let code = app.apps.allow(session.account, &asked.client, &asked.redirect_uri, &asked.scope, &asked.challenge).await?;
        asked.back(&app, &[("code", &code)])
    } else {
        asked.back(&app, &[("error", "access_denied"), ("error_description", "The person said no")])
    };
    Ok(Json(json!({ "redirect_to": address })))
}

/// Anybody can call their app "Claude". Where it leads cannot be made up.
fn leads_to(address: &str) -> String {
    Url::parse(address).map_or_else(
        |_| "an unknown place".into(),
        |url| match url.scheme() {
            "https" => url.host_str().unwrap_or_default().to_owned(),
            "http" => "a program on this device".into(),
            scheme => format!("a program on this device ({scheme}://)"),
        },
    )
}

fn told(problem: Problem) -> Result<Json<Value>> {
    match problem {
        Problem::Tell(error) => Err(error),
        Problem::Back { address, message } => {
            Ok(Json(json!({ "problem": message, "leads_to": leads_to(&address), "redirect_to": address })))
        }
    }
}
