//! The models of Claude this program uses, and what they cost us. Also what vectors cost.

use anthropic::types::{
    beta::messages::{BetaEffortLevel, BetaMessage},
    messages::Usage,
};
use serde_json::{Value, json};

/// Dollars per million tokens, which is the same as millionths of a dollar per token.
struct Price {
    input: f64,
    output: f64,
    cache_read: f64,
}

/// Writing to the cache costs this much more than reading without one.
const CACHE_WRITE: f64 = 1.25;
/// Haiku has another price for long requests.
const LONG_REQUEST: i64 = 100_000;

pub struct Model {
    pub id: &'static str,
    /// What people see, and one line about it.
    pub name: &'static str,
    pub about: &'static str,
    /// Another model may answer when this one declines. Haiku has no such stand-in.
    pub stand_in: bool,
    /// How much it thinks before it answers.
    pub effort: BetaEffortLevel,
    /// How much of a conversation is sent along, in tokens. Keeps long chats affordable.
    pub history: i32,
    /// The part of the monthly budget it may use up. The last fifth is for the fast model, so that nobody
    /// ends up without any chat in the middle of a month.
    pub share: f64,
}

/// As people see them, the best one first. Where a new chat starts is up to the plan, see `plans.json`.
pub const CHAT: &[Model] = &[
    Model {
        id: "claude-opus-5-6",
        name: "Opus 5.6",
        about: "Best answers",
        stand_in: true,
        effort: BetaEffortLevel::Medium,
        history: 40_000,
        share: 0.8,
    },
    Model {
        id: "claude-sonnet-5-6",
        name: "Sonnet 5.6",
        about: "Strong, for half the budget",
        stand_in: true,
        effort: BetaEffortLevel::Medium,
        history: 60_000,
        share: 0.8,
    },
    Model {
        id: "claude-haiku-5-5",
        name: "Haiku 5.5",
        about: "Fastest, hardly uses your budget",
        stand_in: false,
        effort: BetaEffortLevel::Medium,
        history: 80_000,
        share: 1.0,
    },
];

/// Reads conversations for the memory, and names chats.
pub const HELPER: &str = "claude-haiku-5-5";

pub fn chat(id: &str) -> Option<&'static Model> {
    CHAT.iter().find(|m| m.id == id)
}

/// Who takes our questions to Claude.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Way {
    Direct,
    /// Vercel's AI Gateway. It has names of its own for the models, and keeps no files for us.
    Gateway,
}

impl Way {
    /// What a model is called there: "claude-opus-5-6", or "anthropic/claude-opus-5.6".
    pub fn name(self, model: &str) -> String {
        let number = |text: &str| text.bytes().all(|b| b.is_ascii_digit());
        match (self, model.rsplit_once('-')) {
            (Self::Direct, _) => model.to_owned(),
            (Self::Gateway, Some((start, minor))) if number(minor) && start.ends_with(|c: char| c.is_ascii_digit()) => {
                format!("anthropic/{start}.{minor}")
            }
            (Self::Gateway, _) => format!("anthropic/{model}"),
        }
    }

    /// What every question has to say on top. Several companies offer the same models there, but only
    /// Anthropic may read what people write: that is what the privacy page says.
    pub fn options(self) -> Option<Value> {
        (self == Self::Gateway).then(|| json!({ "gateway": { "only": ["anthropic"] } }))
    }
}

/// Our own name for a model, however it was called by whoever answered.
pub fn ours(model: &str) -> String {
    model.rsplit('/').next().unwrap_or(model).replace('.', "-")
}

impl Model {
    /// What a token costs, read and written, in millionths of a dollar. For estimates beforehand.
    pub fn prices(&self) -> (f64, f64) {
        let price = price(self.id, 0);
        (price.input, price.output)
    }
}

fn price(model: &str, request: i64) -> Price {
    // Answers can name a dated version, or the model that stood in. Unknown ones count as the dearest.
    if model.starts_with("claude-haiku") {
        if request > LONG_REQUEST {
            Price { input: 0.50, output: 2.50, cache_read: 0.05 }
        } else {
            Price { input: 0.10, output: 0.50, cache_read: 0.01 }
        }
    } else if model.starts_with("claude-sonnet-5-") {
        Price { input: 2.0, output: 10.0, cache_read: 0.10 }
    } else if model.starts_with("claude-opus-5-") {
        Price { input: 4.0, output: 20.0, cache_read: 0.20 }
    } else {
        Price { input: 5.0, output: 25.0, cache_read: 0.50 }
    }
}

/// What the models used.
#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub struct Spent {
    /// Those of Claude.
    pub input_tokens: i64,
    pub output_tokens: i64,
    /// Millionths of a dollar.
    pub cost: i64,
}

impl Spent {
    pub fn by(model: &str, usage: &Usage) -> Self {
        Self::of(
            model,
            usage.input_tokens,
            usage.cache_creation_input_tokens.unwrap_or(0),
            usage.cache_read_input_tokens.unwrap_or(0),
            usage.output_tokens,
        )
    }

    /// The same when what is in the cache is for many customers. Nobody pays for putting it there.
    pub fn by_many(model: &str, usage: &Usage) -> Self {
        let cached = usage.cache_creation_input_tokens.unwrap_or(0) + usage.cache_read_input_tokens.unwrap_or(0);
        Self::of(model, usage.input_tokens, 0, cached, usage.output_tokens)
    }

    /// An answer of the chat. When one model declined and another stood in, each has its own price.
    pub fn by_all(asked: &str, answer: &BetaMessage) -> Self {
        let mut spent = Self::default();
        for tried in answer.usage.iterations.iter().flatten() {
            spent.add(Self::of(
                tried.model().as_deref().map_or(asked, |model| model.as_ref()),
                tried.input_tokens().unwrap_or(0),
                tried.cache_creation_input_tokens().unwrap_or(0),
                tried.cache_read_input_tokens().unwrap_or(0),
                tried.output_tokens().unwrap_or(0),
            ));
        }
        let usage = &answer.usage;
        let whole = Self::of(
            answer.model.as_ref(),
            usage.input_tokens,
            usage.cache_creation_input_tokens.unwrap_or(0),
            usage.cache_read_input_tokens.unwrap_or(0),
            usage.output_tokens,
        );
        if spent.cost < whole.cost { whole } else { spent }
    }

    pub fn of(model: &str, fresh: i64, cache_write: i64, cache_read: i64, output: i64) -> Self {
        let input_tokens = fresh + cache_write + cache_read;
        let price = price(&ours(model), input_tokens);
        let cost = price.input * (fresh as f64 + cache_write as f64 * CACHE_WRITE)
            + price.cache_read * cache_read as f64
            + price.output * output as f64;
        Self { input_tokens, output_tokens: output, cost: cost.ceil() as i64 }
    }

    /// Texts that were turned into vectors, see `memory::vectors`. Unknown models count as the dearest.
    pub fn for_vectors(model: &str, tokens: i64) -> Self {
        let price = match ours(model).as_str() {
            "voyage-4-lite" => 0.02,
            "voyage-4" => 0.06,
            "voyage-4-large" => 0.12,
            _ => 0.18,
        };
        Self { cost: (price * tokens as f64).ceil() as i64, ..Self::default() }
    }

    pub fn add(&mut self, more: Self) {
        self.input_tokens += more.input_tokens;
        self.output_tokens += more.output_tokens;
        self.cost += more.cost;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn costs_what_the_price_list_says() {
        // 1,000 in and 1,000 out: $0.004 + $0.02
        assert_eq!(Spent::of("claude-opus-5-6", 1_000, 0, 0, 1_000).cost, 24_000);
        assert_eq!(Spent::of("claude-opus-5-6", 0, 1_000, 10_000, 0).cost, 5_000 + 2_000);
        assert_eq!(Spent::of("claude-haiku-5-5", 1_000, 0, 0, 200).cost, 200);
        assert_eq!(Spent::of("claude-haiku-5-5", 100_001, 0, 0, 0).cost, 50_001);
        assert_eq!(Spent::of("something-new", 1_000, 0, 0, 0).cost, 5_000);
        assert_eq!(Spent::for_vectors("voyage-4-large", 1_000), Spent { cost: 120, ..Spent::default() });
        assert_eq!(Spent::for_vectors("voyage-4-lite", 10).cost, 1, "never nothing");
    }

    #[test]
    fn every_model_has_a_name_at_the_gateway_and_costs_the_same_there() {
        let names = ["anthropic/claude-opus-5.6", "anthropic/claude-sonnet-5.6", "anthropic/claude-haiku-5.5"];
        for (model, name) in CHAT.iter().zip(names) {
            assert_eq!((Way::Gateway.name(model.id).as_str(), Way::Direct.name(model.id).as_str()), (name, model.id));
            assert_eq!(ours(name), model.id);
            assert_eq!(Spent::of(name, 1_000, 100, 10, 1_000), Spent::of(model.id, 1_000, 100, 10, 1_000));
        }
        assert_eq!(Way::Gateway.name("claude-opus-6"), "anthropic/claude-opus-6");
        assert_eq!(ours("claude-opus-5-6"), "claude-opus-5-6");
        assert_eq!(Spent::for_vectors("voyage/voyage-4-lite", 1_000).cost, 20);
    }
}
