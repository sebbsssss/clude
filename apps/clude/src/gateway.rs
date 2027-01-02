//! Vercel's AI Gateway answers almost like Claude itself. This makes up for the difference.

use anthropic::{
    CallError,
    middleware::{Next, Request, Response, is_event_stream},
    streaming::{ServerSentEvent, ServerSentEvents},
    transport::Body,
};
use futures_util::TryStreamExt;
use serde_json::{Value, json};

/// When Claude begins to think it leaves out the signature, which is empty at that point anyway. Without
/// it, the library would give up the whole answer.
pub async fn complete(request: Request, next: Next) -> Result<Response, CallError> {
    let response = next.run(request).await?;
    if !is_event_stream(&response) {
        return Ok(response);
    }
    Ok(response.map(|body| Body::from_stream(ServerSentEvents::from_body(body).map_ok(completed))))
}

fn completed(event: ServerSentEvent) -> ServerSentEvent {
    if !event.data().contains("content_block_start") {
        return event;
    }
    let Ok(mut said) = serde_json::from_str::<Value>(event.data()) else { return event };
    match said.get_mut("content_block").and_then(Value::as_object_mut) {
        Some(block) if block.get("type") == Some(&json!("thinking")) && !block.contains_key("signature") => {
            block.insert("signature".into(), json!(""));
            ServerSentEvent::new(event.event(), &said.to_string())
        }
        _ => event,
    }
}
