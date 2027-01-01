//! Asks Claude what a conversation changes. The one place where the memory uses a model, also to dream, see
//! `dreams`.

use anthropic::{
    ApiErrorKind, CallError,
    types::messages::{
        CacheControl, ContentBlock, EffortLevel, JsonOutputFormat, Message as Answer, MessageCreateParams, MessageParam, OutputConfig,
        StopReason, TextBlockParam,
    },
};
use jiff::civil::Date;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};

use super::{
    Known, MemoryError, Message,
    instructions::{OURS, instructions, material},
};
use crate::models::{Spent, Way};

/// Room for the model's thinking plus a long list of facts. Not a cost: only used tokens are billed.
const MAX_TOKENS: i64 = 6_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Add,
    Replace,
    Forget,
}

/// What the model wants to do. Untrusted until `check` has looked at it.
#[derive(Clone, Debug, Deserialize)]
pub struct Proposed {
    pub action: Action,
    /// Number of the known memory it is about, counted from 1.
    pub number: Option<i64>,
    /// Its text, or what is to be forgotten.
    pub memory: String,
    pub date: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct Proposal {
    pub changes: Vec<Proposed>,
    /// Numbers of the lines that hold a password or the like, counted from 1.
    #[serde(default)]
    pub secret_lines: Vec<i64>,
}

pub struct Question<'a> {
    pub conversation: &'a [Message],
    pub known: &'a [Known],
    /// The day of the conversation where it took place.
    pub day: Date,
    pub about_a_person: bool,
    /// Extra rules from the developer about what matters to their app.
    pub instructions: Option<&'a str>,
}

pub struct Reader {
    pub client: anthropic::Client,
    pub way: Way,
    pub model: String,
}

impl Reader {
    pub async fn find_facts(&self, question: &Question<'_>, spent: &mut Spent) -> Result<Proposal, MemoryError> {
        let rules = instructions(question.about_a_person, question.instructions);
        let shared = question.instructions.is_none_or(|extra| OURS.contains(&extra));
        self.ask(&rules, shared, material(question.known, question.day, question.conversation), schema(), spent).await
    }

    /// An answer in this form. `spent` is told what each one used, also when it turns out to be useless.
    ///
    /// `shared`: the rules are the same for every customer, so they are read from the cache on busy days. After a
    /// quiet moment somebody has to be the first, for whom they are put there. That counts as if they had been
    /// there already: the same conversation should not use up more at night than during the day.
    pub async fn ask<T: DeserializeOwned>(
        &self,
        rules: &str,
        shared: bool,
        material: String,
        form: Value,
        spent: &mut Spent,
    ) -> Result<T, MemoryError> {
        let rules = TextBlockParam::new(rules).cache_control(CacheControl::ephemeral());
        let mut params = MessageCreateParams::new(self.way.name(&self.model), [MessageParam::user(material)], MAX_TOKENS)
            .system([rules])
            .output_config(OutputConfig::new().effort(EffortLevel::Low).format(JsonOutputFormat::new(form)));
        if let Some(options) = self.way.options() {
            params = params.extra_field("providerOptions", options);
        }

        // A second try only for an answer that came back in the wrong form.
        for _ in 0..2 {
            let answer = self.client.messages().create(&params).await.map_err(|error| {
                tracing::warn!(%error, "the model that reads conversations did not answer");
                if is_about_the_text(&error) {
                    MemoryError::Unreadable
                } else {
                    MemoryError::Unavailable("The model that reads conversations did not answer")
                }
            })?;
            spent.add(if shared { Spent::by_many(&self.model, &answer.usage) } else { Spent::by(&self.model, &answer.usage) });
            match answer.stop_reason {
                Some(StopReason::Refusal) => return Err(MemoryError::Declined),
                Some(StopReason::MaxTokens) => {
                    return Err(MemoryError::TooLong("Too many facts for one call. Split the conversation into smaller parts"));
                }
                Some(StopReason::EndTurn) => {
                    if let Some(good) = parse(&answer) {
                        return Ok(good);
                    }
                }
                _ => {}
            }
            tracing::warn!(reason = ?answer.stop_reason, "the model gave no usable answer");
        }
        Err(MemoryError::Unavailable("The model gave no usable answer"))
    }
}

impl Reader {
    /// What an answer has probably cost that took so long that nobody waited for it. Nobody tells us.
    pub fn broken_off(&self, question: &Question<'_>) -> Spent {
        let read = material(question.known, question.day, question.conversation).len() as i64 / 4;
        Spent::of(&self.model, read, 0, 0, MAX_TOKENS / 2)
    }
}

/// Whether they would refuse the same text again.
fn is_about_the_text(error: &CallError) -> bool {
    let CallError::Api(error) = error else { return false };
    let refused = matches!(error.kind(), ApiErrorKind::BadRequest | ApiErrorKind::UnprocessableEntity | ApiErrorKind::ContentTooLarge);
    // The same kind of error also says that our account there is empty.
    refused && !error.to_string().contains("credit balance")
}

/// Thinking comes first, so the answer is the last text, not the first block.
fn parse<T: DeserializeOwned>(answer: &Answer) -> Option<T> {
    let text = answer.content.iter().rev().find_map(|block| match block {
        ContentBlock::Text(block) => Some(&block.text),
        _ => None,
    })?;
    serde_json::from_str(text).ok()
}

fn schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "changes": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["add", "replace", "forget"] },
                        "number": { "anyOf": [{ "type": "integer" }, { "type": "null" }] },
                        "memory": { "type": "string" },
                        "date": { "anyOf": [{ "type": "string" }, { "type": "null" }] }
                    },
                    "required": ["action", "number", "memory", "date"],
                    "additionalProperties": false
                }
            },
            "secret_lines": { "type": "array", "items": { "type": "integer" } }
        },
        "required": ["changes", "secret_lines"],
        "additionalProperties": false
    })
}
