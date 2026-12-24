//! Claude, or rather somebody who knows a handful of sentences.

use axum::{
    Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

use super::{StandIns, vectors::topics_of};

pub fn message(model: &str, text: &str, stop_reason: &str) -> Value {
    json!({
        "id": "msg_1", "type": "message", "role": "assistant", "model": model,
        "content": [{ "type": "thinking", "thinking": "", "signature": "x" }, { "type": "text", "text": text }],
        "stop_reason": stop_reason, "stop_sequence": null,
        "usage": { "input_tokens": 100, "output_tokens": 20, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0 }
    })
}

pub async fn answer(State(own): State<StandIns>, Json(request): Json<Value>) -> Response {
    own.see("claude", &request);
    if let Some(planned) = own.planned() {
        tokio::time::sleep(planned.wait).await;
        return (StatusCode::from_u16(planned.status).unwrap(), Json(planned.answer)).into_response();
    }
    let model = request["model"].as_str().unwrap_or_default();
    let changes = facts_in(&serde_json::from_str(last_text(&request)).unwrap_or_default());
    Json(message(model, &json!({ "changes": changes }).to_string(), "end_turn")).into_response()
}

fn last_text(request: &Value) -> &str {
    let content = &request["messages"].as_array().and_then(|m| m.last()).unwrap_or(&Value::Null)["content"];
    content.as_str().or_else(|| content.as_array()?.last()?["text"].as_str()).unwrap_or_default()
}

/// What the person says about themselves, in a few set phrases.
fn facts_in(material: &Value) -> Vec<Value> {
    let empty = Vec::new();
    let list = |name: &str| material[name].as_array().unwrap_or(&empty).clone();
    let known: Vec<(i64, String)> = list("memory")
        .iter()
        .map(|m| (m["number"].as_i64().unwrap_or(0), m["text"].as_str().unwrap_or_default().to_owned()))
        .collect();
    let mut changes = Vec::new();
    for line in list("conversation").iter().filter(|l| l["speaker"] == "user") {
        let text = line["text"].as_str().unwrap_or_default().replace(" and I ", ". I ").replace(" and we ", ". We ");
        for sentence in text.split(['.', '!', '?', '\n']).map(str::trim).filter(|s| !s.is_empty()) {
            let lower = sentence.to_lowercase();
            if let Some((_, what)) = lower.split_once("forget ") {
                let topics = topics_of(what);
                for (number, _) in known.iter().filter(|(_, fact)| topics_of(fact).iter().any(|t| topics.contains(t))) {
                    changes.push(json!({ "action": "forget", "number": number, "memory": "", "date": null }));
                }
                continue;
            }
            // How people say it, how it is stored, and what it replaces.
            let phrases: [(&str, &str, Option<&str>); 9] = [
                ("i live in ", "Lives in ", Some("Lives in ")),
                ("moved to ", "Lives in ", Some("Lives in ")),
                ("my name is ", "Is called ", Some("Is called ")),
                ("allergic to ", "Is allergic to ", None),
                ("i work as ", "Works as ", Some("Works as ")),
                ("i work at ", "Works at ", Some("Works at ")),
                ("i have ", "Has ", None),
                ("i love ", "Loves ", None),
                ("i like ", "Likes ", None),
            ];
            let Some((at, (said, stored, replaces))) = phrases.iter().find_map(|p| Some((lower.find(p.0)?, *p))) else { continue };
            let rest = sentence.get(at + said.len()..).unwrap_or_default();
            let rest = rest.split(" last ").next().unwrap_or(rest).trim_end_matches([',', ' ']);
            let old = replaces.and_then(|start| known.iter().find(|(_, fact)| fact.starts_with(start)));
            changes.push(json!({
                "action": if old.is_some() { "replace" } else { "add" },
                "number": old.map(|(number, _)| number),
                "memory": format!("{stored}{rest}"),
                "date": null
            }));
        }
    }
    changes
}
