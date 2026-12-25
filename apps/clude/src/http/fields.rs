//! Reads what a caller sent. A field we do not know is refused, not ignored: a mistyped `user_id`
//! must never turn into a search or a delete for somebody else.

use std::{borrow::Cow, collections::HashMap};

use axum::{
    body::{Bytes, to_bytes},
    extract::{FromRequest, Request},
    http::StatusCode,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};

use crate::{
    error::{ApiError, Result},
    memory::{Names, text},
};

/// For everything but files. Conversations are the largest thing people send.
const MAX_BODY: usize = 1024 * 1024;
/// How many values the metadata of a memory may have, and how many can be asked for. When somebody asks,
/// each of these is compared with each of those, in every memory of a person.
const MAX_VALUES: usize = 200;
const MAX_WANTED: usize = 10;

/// The JSON of a request, whatever its Content-Type says, because that is easily forgotten.
pub struct Body(pub Value);

impl<S: Send + Sync> FromRequest<S> for Body {
    type Rejection = ApiError;

    async fn from_request(request: Request, _: &S) -> Result<Self> {
        body_of(request, MAX_BODY, "The request is larger than 1 MB. Send the conversation in parts").await.map(Self)
    }
}

/// The JSON of a request, as long as it is not more than `max` bytes.
pub async fn body_of(request: Request, max: usize, too_large: &'static str) -> Result<Value> {
    let bytes = bytes_of(request, max, too_large).await?;
    if bytes.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(&bytes).map_err(|_| ApiError::refused("The body is not valid JSON"))
}

/// Everything that was sent, as long as it is not more than `max` bytes.
pub async fn bytes_of(request: Request, max: usize, too_large: impl Into<Cow<'static, str>>) -> Result<Bytes> {
    to_bytes(request.into_body(), max).await.map_err(|error| {
        // The library wraps its own error.
        if std::error::Error::source(&error).is_some_and(|e| e.is::<http_body_util::LengthLimitError>()) {
            ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "too_large", too_large)
        } else {
            ApiError::refused("The request could not be read")
        }
    })
}

/// The fields of an object, taken out one by one. What is left at the end is not known to us.
pub struct Fields {
    left: Map<String, Value>,
    /// In an address everything is text, so numbers and objects are read from it first.
    from_address: bool,
}

impl Fields {
    pub fn of(value: Value) -> Result<Self> {
        match value {
            Value::Object(left) => Ok(Self { left, from_address: false }),
            _ => Err(ApiError::refused("Send a JSON object")),
        }
    }

    /// From an address, where everything is text.
    pub fn of_query(query: Option<&str>) -> Result<Self> {
        let mut left = Map::new();
        for (name, value) in form_urlencoded::parse(query.unwrap_or_default().as_bytes()).into_owned() {
            if left.insert(name.clone(), Value::String(value)).is_some() {
                return Err(ApiError::refused(format!("{} is given twice", text::cut(&name, 100))));
            }
        }
        Ok(Self { left, from_address: true })
    }

    pub fn raw(&mut self, name: &str) -> Option<Value> {
        self.left.shift_remove(name)
    }

    /// `rule` completes the sentence "<name> must be …".
    pub fn take<T>(&mut self, name: &str, rule: &str, read: impl FnOnce(Value) -> Option<T>) -> Result<Option<T>> {
        match self.raw(name) {
            None => Ok(None),
            Some(value) => read(value).map(Some).ok_or_else(|| ApiError::refused(format!("{name} {rule}"))),
        }
    }

    /// A text without spaces at its ends, at most `max` characters long.
    pub fn text(&mut self, name: &str, max: usize) -> Result<Option<String>> {
        let rule = format!("must be a text of 1 to {} characters", with_commas(max as i64));
        self.take(name, &rule, |value| {
            let text = text::storable(value.as_str()?).trim().to_owned();
            (!text.is_empty() && text::length(&text) <= max).then_some(text)
        })
    }

    pub fn needed<T>(name: &str, value: Option<T>, rule: &str) -> Result<T> {
        value.ok_or_else(|| ApiError::refused(format!("{name} {rule}")))
    }

    pub fn flag(&mut self, name: &str) -> Result<Option<bool>> {
        self.take(name, "must be true or false", |value| value.as_bool())
    }

    /// A number or an object, also from an address.
    fn unpacked(from_address: bool, value: Value) -> Option<Value> {
        if from_address { serde_json::from_str(value.as_str()?).ok() } else { Some(value) }
    }

    /// How many to return.
    pub fn limit(&mut self, otherwise: i32) -> Result<i32> {
        Ok(self.number("limit", 1, 100)?.unwrap_or(otherwise))
    }

    pub fn number(&mut self, name: &str, least: i32, most: i32) -> Result<Option<i32>> {
        let from_address = self.from_address;
        self.take(name, &format!("must be a whole number from {least} to {most}"), |value| {
            let number = Self::unpacked(from_address, value)?.as_f64()?;
            (number.fract() == 0.0 && (least.into()..=most.into()).contains(&number)).then_some(number as i32)
        })
    }

    /// Extra data of the developer, stored with a memory.
    pub fn metadata(&mut self) -> Result<Option<Value>> {
        let rule = format!("must be an object of at most 4 KB with at most {MAX_VALUES} values");
        self.object("metadata", &rule, |value| values_in(value) <= MAX_VALUES)
    }

    /// The same as a filter: only memories whose metadata contains these values.
    pub fn wanted_metadata(&mut self) -> Result<Option<Value>> {
        let rule = format!("must be an object of at most {MAX_WANTED} values: texts, numbers, true or false, or lists of these");
        let single = |value: &Value| !value.is_object() && !value.is_array();
        let simple = |value: &Value| single(value) || value.as_array().is_some_and(|list| list.iter().all(single));
        let fits = |value: &Value| values_in(value) <= MAX_WANTED && value.as_object().is_some_and(|it| it.values().all(simple));
        Ok(self.object("metadata", &rule, fits)?.filter(|it| it.as_object().is_some_and(|it| !it.is_empty())))
    }

    fn object(&mut self, name: &str, rule: &str, fits: impl FnOnce(&Value) -> bool) -> Result<Option<Value>> {
        let from_address = self.from_address;
        self.take(name, rule, |value| {
            let value = Self::unpacked(from_address, value)?;
            let fine = value.is_object() && value.to_string().chars().count() <= 4_096 && is_storable(&value) && fits(&value);
            fine.then_some(value)
        })
    }

    /// Whose memory a call is about. `finish` makes sure that somebody is named.
    pub fn names(&mut self) -> Result<Names> {
        let mut name = |field: &str| {
            let rule = "must be a text of 1 to 200 characters (600 bytes) without a space at the start or end";
            let read = |value: Value| {
                let id = match value {
                    Value::String(text) => text,
                    // People often use numbers as ids.
                    Value::Number(number) if number.is_i64() || number.is_u64() => number.to_string(),
                    _ => return None,
                };
                // In the database there is only so much room for the names of a memory together.
                let fine = !id.is_empty() && text::length(&id) <= 200 && id.len() <= 600 && id.trim() == id && !id.contains('\0');
                fine.then_some(id)
            };
            Ok::<_, ApiError>(self.take(field, rule, read)?.unwrap_or_default())
        };
        Ok(Names { user: name("user_id")?, agent: name("agent_id")?, app: name("app_id")?, run: name("run_id")? })
    }

    pub fn cursor<T: DeserializeOwned>(&mut self) -> Result<Option<T>> {
        self.take("cursor", "must be the next_cursor of the page before", |value| {
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(value.as_str()?).ok()?).ok()
        })
    }

    /// Nothing may be left.
    pub fn done(self) -> Result<()> {
        if self.left.is_empty() {
            return Ok(());
        }
        let names: Vec<&str> = self.left.keys().map(String::as_str).collect();
        Err(ApiError::refused(format!("Unknown field: {}", text::cut(&names.join(", "), 200))))
    }

    /// The same, and somebody has to be named. In this order, because "Unknown field: userid" helps more.
    pub fn done_for(self, names: &Names) -> Result<()> {
        self.done()?;
        if *names == Names::default() {
            return Err(ApiError::refused("Say whose memory this is: send at least one of user_id, agent_id, app_id or run_id"));
        }
        Ok(())
    }
}

/// Where the next page starts, packed so that nobody has to look inside.
pub fn cursor(place: impl Serialize) -> String {
    URL_SAFE_NO_PAD.encode(serde_json::to_vec(&place).unwrap_or_default())
}

/// How many texts, numbers and so on there are. An empty list or object is one, too.
fn values_in(value: &Value) -> usize {
    match value {
        Value::Array(items) => items.iter().map(values_in).sum::<usize>().max(1),
        Value::Object(map) => map.values().map(values_in).sum::<usize>().max(1),
        _ => 1,
    }
}

/// Postgres refuses to store a NUL.
pub fn is_storable(value: &Value) -> bool {
    match value {
        Value::String(text) => !text.contains('\0'),
        Value::Array(items) => items.iter().all(is_storable),
        Value::Object(map) => map.iter().all(|(key, inner)| !key.contains('\0') && is_storable(inner)),
        _ => true,
    }
}

/// 32000 → "32,000"
pub fn with_commas(number: i64) -> String {
    let digits = number.unsigned_abs().to_string();
    let mut text = String::new();
    for (i, digit) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            text.push(',');
        }
        text.push(digit);
    }
    if number < 0 { format!("-{text}") } else { text }
}

/// For addresses and forms where unknown parts do not matter.
pub fn pairs(form: &str) -> HashMap<String, String> {
    form_urlencoded::parse(form.as_bytes()).into_owned().collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn message<T>(result: Result<T>) -> String {
        result.err().map(|e| e.message.into_owned()).unwrap_or_default()
    }

    #[test]
    fn unknown_fields_are_refused() {
        let mut fields = Fields::of(json!({ "user_id": "mia", "userid": "x", "z": 1 })).unwrap();
        assert_eq!(fields.names().unwrap().user, "mia");
        assert_eq!(message(fields.done()), "Unknown field: userid, z");
        assert_eq!(message(Fields::of(json!([]))), "Send a JSON object");
        assert_eq!(message(Fields::of_query(Some("user_id=a&user_id=b"))), "user_id is given twice");
    }

    #[test]
    fn names_are_checked() {
        let names = |value| {
            let mut fields = Fields::of(value)?;
            let names = fields.names()?;
            fields.done_for(&names).map(|()| names)
        };
        assert_eq!(names(json!({ "user_id": 42 })).unwrap().user, "42");
        assert_eq!(names(json!({ "run_id": "a b" })).unwrap().run, "a b");
        for wrong in [json!(""), json!(" me"), json!("a\n"), json!(1.5), json!(null), json!("x".repeat(201)), json!("a\0")] {
            assert!(message(names(json!({ "user_id": wrong }))).starts_with("user_id must be a text"));
        }
        assert!(message(names(json!({}))).starts_with("Say whose memory this is"));
        assert_eq!(message(names(json!({ "userid": "mia" }))), "Unknown field: userid");
    }

    #[test]
    fn numbers_and_objects_can_come_from_an_address() {
        let mut fields = Fields::of_query(Some("limit=7&metadata=%7B%22a%22%3A1%7D")).unwrap();
        assert_eq!(fields.limit(50).unwrap(), 7);
        assert_eq!(fields.metadata().unwrap(), Some(json!({ "a": 1 })));
        for wrong in ["0", "101", "1.5", "x", ""] {
            assert!(Fields::of_query(Some(&format!("limit={wrong}"))).unwrap().limit(50).is_err());
        }
        assert!(Fields::of(json!({ "limit": 10.0 })).unwrap().limit(50).is_ok());
        assert!(Fields::of(json!({ "limit": "10" })).unwrap().limit(50).is_err());
        assert!(Fields::of(json!({ "metadata": "{}" })).unwrap().metadata().is_err());
        assert!(Fields::of(json!({ "metadata": { "a": "x".repeat(5000) } })).unwrap().metadata().is_err());
        assert!(Fields::of(json!({ "metadata": { "a": ["\0"] } })).unwrap().metadata().is_err());
    }

    #[test]
    fn metadata_is_not_endless() {
        let stored = |value: Value| Fields::of(json!({ "metadata": value })).unwrap().metadata();
        assert!(stored(json!({ "a": { "b": vec![1; 199] }, "c": [] })).is_ok());
        assert_eq!(message(stored(json!({ "a": vec![1; 201] }))), "metadata must be an object of at most 4 KB with at most 200 values");
        assert!(stored(json!({ "a": vec![json!([]); 201] })).is_err());

        let wanted = |value: Value| Fields::of(json!({ "metadata": value })).unwrap().wanted_metadata();
        let fine = json!({ "a": "x", "b": [1, 2, true, null], "c": 1.5, "d": [] });
        assert_eq!(wanted(fine.clone()).unwrap(), Some(fine));
        assert_eq!(wanted(json!({})).unwrap(), None);
        for wrong in [json!({ "a": vec![1; 11] }), json!({ "a": { "b": 1 } }), json!({ "a": [[1]] }), json!([1])] {
            assert!(message(wanted(wrong)).starts_with("metadata must be an object of at most 10 values"));
        }
    }

    #[test]
    fn cursors_come_back_as_they_were() {
        let packed = cursor(("a", 1));
        let mut fields = Fields::of(json!({ "cursor": packed })).unwrap();
        assert_eq!(fields.cursor::<(String, i32)>().unwrap(), Some(("a".to_owned(), 1)));
        assert!(Fields::of(json!({ "cursor": "x" })).unwrap().cursor::<String>().is_err());
    }

    #[test]
    fn numbers_get_commas() {
        assert_eq!([0, 999, 1000, 1_234_567, -1000].map(with_commas), ["0", "999", "1,000", "1,234,567", "-1,000"]);
    }
}
