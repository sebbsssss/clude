//! Reads the conversations people hand in, in the shapes that OpenAI and Anthropic made common.

use axum::http::StatusCode;
use jiff::{
    SignedDuration, Timestamp,
    civil::{Date, DateTime},
    tz::TimeZone,
};
use serde_json::Value;

use super::fields::Fields;
use crate::{
    error::{ApiError, Result},
    memory::{Message, Names, Role, check::clean_date, text},
};

const MAX_CONVERSATION: usize = 32_000;
const MAX_MESSAGES: usize = 200;
pub const MAX_MEMORY: usize = 8_000;

/// What an add asks for.
#[derive(Debug)]
pub struct Add {
    pub names: Names,
    /// Only what people and the assistant said. Can be empty.
    pub conversation: Vec<Message>,
    pub metadata: Option<Value>,
    pub infer: bool,
    /// Whether the conversation is kept itself, next to what is learned from it.
    pub passages: bool,
    pub instructions: Option<String>,
    /// The day of the conversation where it took place, and the moment, see `when`.
    pub when: Option<(Date, Timestamp)>,
}

pub fn read_add(body: Value) -> Result<Add> {
    let mut fields = Fields::of(body)?;
    let messages = fields.raw("messages").unwrap_or_default();
    let names = fields.names()?;
    let metadata = fields.metadata()?;
    let infer = fields.flag("infer")?.unwrap_or(true);
    let passages = fields.flag("passages")?;
    let instructions = fields.text("instructions", 1_500)?;
    let when = fields.take("timestamp", TIMESTAMP_RULE, when)?;
    let conversation = read_messages(&messages)?;
    fields.done_for(&names)?;

    if conversation.iter().map(|m| text::length(&m.content)).sum::<usize>() > MAX_CONVERSATION {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            "A conversation can have 32,000 characters. Send it in parts, oldest first",
        ));
    }
    if !infer && conversation.iter().any(|m| text::length(&m.content) > MAX_MEMORY) {
        return Err(ApiError::refused("With \"infer\": false every message becomes a memory, and a memory can have 8,000 characters"));
    }
    if !infer && passages == Some(true) {
        return Err(ApiError::refused(
            "With \"infer\": false every message is stored word for word already, so there are no passages to keep",
        ));
    }
    Ok(Add { names, conversation, metadata, infer, passages: passages.unwrap_or(infer), instructions, when })
}

/// A text, or a list of messages with `role` and `content`. Their extra fields are allowed and not used.
fn read_messages(messages: &Value) -> Result<Vec<Message>> {
    let list = match messages {
        Value::String(text) => return Ok(message(Role::User, text, None).into_iter().collect()),
        Value::Array(list) if (1..=MAX_MESSAGES).contains(&list.len()) => list,
        _ => return Err(ApiError::refused(format!("messages must be a text or a list of 1 to {MAX_MESSAGES} messages"))),
    };
    let mut conversation = Vec::with_capacity(list.len());
    for (i, sent) in list.iter().enumerate() {
        let at = format!("messages[{i}]");
        let refused = |rule: &str| ApiError::refused(format!("{at}{rule}"));
        if !sent.is_object() {
            return Err(refused(" must be an object with \"role\" and \"content\""));
        }
        let role = match sent["role"].as_str() {
            // Who only instructs the model or answers for a tool says nothing about the person.
            Some("system" | "developer" | "tool" | "function") => continue,
            Some("user") => Role::User,
            Some("assistant") => Role::Assistant,
            _ => return Err(refused(".role must be \"user\" or \"assistant\"")),
        };
        let name = match &sent["name"] {
            Value::Null => None,
            Value::String(name) if text::length(name) <= 100 => Some(name.clone()).filter(|n| !n.trim().is_empty()),
            _ => return Err(refused(".name must be a text of at most 100 characters")),
        };
        conversation.extend(message(role, &words_in(sent, role, &at)?, name));
    }
    Ok(conversation)
}

fn message(role: Role, content: &str, name: Option<String>) -> Option<Message> {
    let content = text::storable(content).trim().to_owned();
    (!content.is_empty()).then_some(Message { role, content, name })
}

/// What was said in one message. Pictures, tool calls and the like hold no words and are skipped. But
/// a message we cannot read is refused: otherwise a typing mistake would look like small talk.
fn words_in(sent: &Value, role: Role, at: &str) -> Result<String> {
    let content = sent.get("content");
    let parts = match content {
        Some(Value::String(text)) => return Ok(text.clone()),
        Some(Value::Array(parts)) => parts,
        // An assistant can call a tool instead of saying something.
        Some(Value::Null) if role == Role::Assistant => return Ok(String::new()),
        None if role == Role::Assistant
            && ["tool_calls", "function_call", "refusal", "audio"].iter().any(|field| !sent[*field].is_null()) =>
        {
            return Ok(String::new());
        }
        _ => return Err(ApiError::refused(format!("{at}.content must be a text or a list of parts"))),
    };

    let mut words = Vec::new();
    let mut unknown = None;
    for (i, part) in parts.iter().enumerate() {
        let kind = match &part["type"] {
            Value::Null if part.is_object() => "text",
            Value::String(kind) => kind,
            _ => {
                let example = "{ \"type\": \"text\", \"text\": \"Hello\" }";
                return Err(ApiError::refused(format!("{at}.content[{i}] must be an object such as {example}")));
            }
        };
        match (kind, part["text"].as_str()) {
            ("text" | "input_text" | "output_text", Some(said)) => words.push(said),
            ("text" | "input_text" | "output_text", None) => {
                return Err(ApiError::refused(format!("{at}.content[{i}] needs a \"text\"")));
            }
            // Has a text too, but one that the model kept to itself.
            ("reasoning" | "reasoning_text" | "thinking", _) | (_, None) => {}
            (other, Some(_)) => {
                unknown.get_or_insert_with(|| {
                    format!("{at}.content[{i}].type \"{}\" is not known. The type of a text is \"text\"", text::cut(other, 40))
                });
            }
        }
    }
    match unknown {
        Some(problem) if words.is_empty() => Err(ApiError::refused(problem)),
        _ => Ok(words.join("\n")),
    }
}

const TIMESTAMP_RULE: &str = "must be a date such as \"2026-05-08T14:30:00+02:00\" or a number of seconds since 1970";

/// The calendar day where the conversation took place: "2026-05-08T23:30:00-07:00" is the 8th. And the
/// moment. Without a time zone that is the latest it can have been anywhere, so that a conversation is
/// never taken for an older one than it is.
fn when(timestamp: Value) -> Option<(Date, Timestamp)> {
    match timestamp {
        Value::String(text) => {
            let day = clean_date(text.get(..10))?;
            if let Ok(moment) = text.parse::<Timestamp>() {
                return Some((day, moment));
            }
            let local = if text.len() == 10 { day.tomorrow().ok()?.into() } else { text.parse::<DateTime>().ok()? };
            // Where a day ends last, it is twelve hours earlier than in London.
            let moment = local.to_zoned_datetime(TimeZone::UTC).ok()?.timestamp() + SignedDuration::from_hours(12);
            Some((day, moment))
        }
        Value::Number(number) => {
            // Seconds since 1970, or milliseconds when the number is too large for seconds.
            let number = number.as_f64()?;
            let milliseconds = if number.abs() < 1e11 { number * 1000.0 } else { number };
            let moment = Timestamp::from_millisecond(milliseconds.floor() as i64).ok()?;
            let day = moment.to_zoned_datetime(TimeZone::UTC).date();
            (day.year() >= 1000).then_some((day, moment))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn read(body: Value) -> Add {
        read_add(body).unwrap_or_else(|e| panic!("{}", e.message))
    }

    fn problem(body: Value) -> String {
        read_add(body).unwrap_err().message.into_owned()
    }

    fn said(messages: Value) -> Vec<String> {
        read(json!({ "user_id": "mia", "messages": messages })).conversation.into_iter().map(|m| m.content).collect()
    }

    #[test]
    fn reads_a_text_or_messages() {
        assert_eq!(said(json!(" Hi ")), ["Hi"]);
        assert_eq!(said(json!("  ")), [""; 0]);
        let messages = json!([
            { "role": "system", "content": "Be nice" },
            { "role": "user", "content": "One", "extra": 1 },
            { "role": "assistant", "content": [{ "type": "thinking", "text": "secret" }, { "type": "text", "text": "Two" }] },
            { "role": "assistant", "tool_calls": [{}] },
            { "role": "assistant", "content": null },
            { "role": "tool", "content": 7 },
            { "role": "user", "content": [{ "type": "image_url", "image_url": {} }, { "text": "Three" }, { "type": "text", "text": "Four" }] }
        ]);
        assert_eq!(said(messages), ["One", "Two", "Three\nFour"]);
    }

    #[test]
    fn says_what_is_wrong() {
        for (messages, expected) in [
            (json!(null), "messages must be a text or a list of 1 to 200 messages"),
            (json!([]), "messages must be a text or a list of 1 to 200 messages"),
            (json!(["Hi"]), "messages[0] must be an object with \"role\" and \"content\""),
            (json!([{ "role": "me", "content": "Hi" }]), "messages[0].role must be \"user\" or \"assistant\""),
            (json!([{ "role": "user" }]), "messages[0].content must be a text or a list of parts"),
            (json!([{ "role": "assistant" }]), "messages[0].content must be a text or a list of parts"),
            (
                json!([{ "role": "user", "content": ["Hi"] }]),
                "messages[0].content[0] must be an object such as { \"type\": \"text\", \"text\": \"Hello\" }",
            ),
            (json!([{ "role": "user", "content": [{ "type": "text" }] }]), "messages[0].content[0] needs a \"text\""),
            (
                json!([{ "role": "user", "content": [{ "type": "txt", "text": "Hi" }] }]),
                "messages[0].content[0].type \"txt\" is not known. The type of a text is \"text\"",
            ),
        ] {
            assert_eq!(problem(json!({ "user_id": "mia", "messages": messages })), expected);
        }
        assert_eq!(problem(json!({ "userid": "mia", "messages": "Hi" })), "Unknown field: userid");
    }

    #[test]
    fn refuses_what_is_too_long() {
        let long = "x".repeat(8_001);
        assert_eq!(read(json!({ "user_id": "mia", "messages": long })).conversation.len(), 1);
        assert!(problem(json!({ "user_id": "mia", "messages": long, "infer": false })).contains("8,000"));
        assert!(problem(json!({ "user_id": "mia", "messages": "Hi", "infer": false, "passages": true })).contains("no passages"));
        assert!(problem(json!({ "user_id": "mia", "messages": "x".repeat(32_001) })).contains("32,000"));
    }

    #[test]
    fn finds_the_day_where_the_conversation_took_place_and_the_moment() {
        let when = |timestamp: Value| {
            read_add(json!({ "user_id": "mia", "messages": "Hi", "timestamp": timestamp })).ok().and_then(|add| add.when)
        };
        for (timestamp, moment) in [
            (json!("2026-05-08T23:30:00-07:00"), "2026-05-09T06:30:00Z"),
            (json!("2026-05-08T23:30:00Z"), "2026-05-08T23:30:00Z"),
            (json!("2026-05-08T23:30"), "2026-05-09T11:30:00Z"),
            (json!("2026-05-08"), "2026-05-09T12:00:00Z"),
            (json!(1_778_283_000), "2026-05-08T23:30:00Z"),
            (json!(1_778_283_000.25), "2026-05-08T23:30:00.25Z"),
            (json!(1_778_283_000_000_i64), "2026-05-08T23:30:00Z"),
        ] {
            let (day, at) = when(timestamp).unwrap();
            assert_eq!((day.to_string(), at.to_string()), ("2026-05-08".into(), moment.into()));
        }
        for wrong in [json!("yesterday"), json!("2026-02-30"), json!("2026-05-08Tx"), json!(true), json!(1e300), json!("ü026-05-08")] {
            assert_eq!(when(wrong), None);
        }
    }
}
