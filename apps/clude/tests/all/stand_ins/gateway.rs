//! Vercel's AI Gateway: Claude and the vectors at one address. It knows the models by names of its own, and
//! here it refuses whatever its documentation does not mention.

use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

use super::{StandIns, claude::answer, vectors};

pub const KEY: &str = "one-key-for-both";
/// What Vercel gives the programs of the project "prj_ours", which is written in its middle part.
pub const PASS: &str = "e30.eyJwcm9qZWN0X2lkIjoicHJqX291cnMifQ.c2lnbmVk";
const MODELS: &[&str] = &["anthropic/claude-opus-5.6", "anthropic/claude-sonnet-5.6", "anthropic/claude-haiku-5.5"];

fn refused(status: u16, text: &str) -> Response {
    let body = json!({ "type": "error", "error": { "type": "invalid_request_error", "message": text } });
    (StatusCode::from_u16(status).unwrap(), Json(body)).into_response()
}

fn allowed(headers: &HeaderMap) -> bool {
    let is = |name: &str, value: &str| headers.get(name).is_some_and(|it| it == value);
    is("x-api-key", KEY) || [KEY, PASS].iter().any(|it| is("authorization", &format!("Bearer {it}")))
}

pub async fn claude(State(own): State<StandIns>, headers: HeaderMap, Json(request): Json<Value>) -> Response {
    if !allowed(&headers) {
        return refused(401, "the key is wrong");
    }
    if !request["model"].as_str().is_some_and(|model| MODELS.contains(&model)) {
        return refused(404, "no such model");
    }
    if headers.contains_key("anthropic-beta") || !request["fallbacks"].is_null() || request.to_string().contains("\"file_id\"") {
        return refused(400, "not offered here");
    }
    answer(State(own), Json(request)).await
}

pub async fn vectors(State(own): State<StandIns>, headers: HeaderMap, Json(request): Json<Value>) -> Response {
    if !allowed(&headers) {
        return refused(401, "the key is wrong");
    }
    let unknown = ["input_type", "output_dimension", "encoding_format"].iter().any(|name| !request[*name].is_null());
    if unknown || !request["model"].as_str().is_some_and(|model| model.starts_with("voyage/")) {
        return refused(400, "not offered here");
    }
    vectors::answer(State(own), Json(request)).await.into_response()
}
