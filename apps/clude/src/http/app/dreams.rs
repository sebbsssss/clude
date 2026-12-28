//! What Clude has noticed while the person was away. They see every dream with the notes it rests on, can
//! delete each of them, and can switch it off altogether.

use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::{delete, get},
};
use serde_json::{Value, json};

use super::{gone, id_in};
use crate::{
    accounts::Session,
    error::Result,
    http::{
        Shared,
        fields::{Body, Fields},
    },
    memory::Dream,
};

pub fn routes() -> Router<Shared> {
    Router::new().route("/dreams", get(list).put(switch)).route("/dreams/{id}", delete(forget))
}

fn shown(dream: &Dream) -> Value {
    let notes = dream.rests_on.iter().map(|note| json!({ "id": note.id, "memory": note.memory }));
    json!({ "id": dream.id, "dream": dream.dream, "created_at": dream.created_at, "rests_on": notes.collect::<Vec<_>>() })
}

async fn list(State(app): State<Shared>, session: Session) -> Result<Json<Value>> {
    let dreams = app.engine.dreams(session.account).await?;
    Ok(Json(json!({ "results": dreams.iter().map(shown).collect::<Vec<_>>() })))
}

async fn switch(State(app): State<Shared>, session: Session, Body(body): Body) -> Result<StatusCode> {
    let mut fields = Fields::of(body)?;
    let rule = "must be true or false";
    let on = fields.take("on", rule, |value| value.as_bool())?;
    let on = Fields::needed("on", on, rule)?;
    fields.done()?;
    app.engine.let_dream(session.account, on).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn forget(State(app): State<Shared>, session: Session, Path(id): Path<String>) -> Result<StatusCode> {
    let done = app.engine.delete_dream(session.account, id_in(&id)?).await?;
    done.then_some(StatusCode::NO_CONTENT).ok_or_else(gone)
}
