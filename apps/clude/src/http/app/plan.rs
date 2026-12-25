//! Paying for a plan, and changing it.

use axum::{Json, Router, extract::State, routing::post};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{super::Shared, Body, Fields, guard, shown};
use crate::{
    accounts::Session,
    billing::Billing,
    error::{ApiError, Result},
    plans,
};

pub fn routes() -> Router<Shared> {
    Router::new().route("/checkout", post(checkout)).route("/portal", post(portal)).route("/usage/refresh", post(refresh))
}

/// Each of these asks Stripe several times.
fn billing(app: &Shared, account: Uuid) -> Result<&Billing> {
    let billing = app.billing.as_ref().ok_or_else(|| ApiError::not_set_up("Paid plans are not available yet"))?;
    if app.limits.allow(&format!("b {account}"), 20) { Ok(billing) } else { Err(guard::too_fast()) }
}

/// The address of the page where they pay.
async fn checkout(State(app): State<Shared>, session: Session, Body(body): Body) -> Result<Json<Value>> {
    let billing = billing(&app, session.account)?;
    let mut fields = Fields::of(body)?;
    let plan = fields.take("plan", "is not one that can be bought", |value| plans::find(value.as_str()?).filter(|it| it.is_paid()))?;
    let plan = Fields::needed("plan", plan, "is missing")?;
    fields.done()?;
    Ok(Json(json!({ "url": billing.checkout(session.account, plan).await? })))
}

/// The address of the page with their card, invoices, changing and cancelling.
async fn portal(State(app): State<Shared>, session: Session) -> Result<Json<Value>> {
    Ok(Json(json!({ "url": billing(&app, session.account)?.portal(session.account).await? })))
}

/// For those who come back from one of these pages, which can be faster than the notice about it.
async fn refresh(State(app): State<Shared>, session: Session) -> Result<Json<Value>> {
    billing(&app, session.account)?.refresh(session.account).await?;
    Ok(Json(shown(&app.accounts.standing(session.account).await?)))
}
