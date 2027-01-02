//! Turns texts into vectors, so that they can be compared by meaning.

use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::json;

use super::MemoryError;
use crate::{
    access::NO_PASS,
    config::{Embedding, Provider},
    models::Spent,
};

/// How many numbers a vector has. The database stores exactly this many.
pub const SIZE: usize = 1024;
/// Longer texts are compared by their beginning.
const MAX_LENGTH: usize = 8_000;
/// For both tries together.
const LONGEST_WAIT: Duration = Duration::from_secs(15);
const NO_ANSWER: MemoryError = MemoryError::Unavailable("The service that compares meanings did not answer");

pub struct Vectors {
    http: reqwest::Client,
    settings: Embedding,
}

/// Stored texts and questions are prepared differently, so that a question finds its answer.
#[derive(Clone, Copy)]
enum Kind {
    Stored,
    Passage,
    Question,
}

#[derive(Deserialize)]
struct Answer {
    data: Vec<Item>,
    #[serde(default)]
    usage: Usage,
}

#[derive(Default, Deserialize)]
struct Usage {
    total_tokens: Option<i64>,
}

#[derive(Deserialize)]
struct Item {
    index: usize,
    embedding: Numbers,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Numbers {
    /// 4 bytes per number, written as Base64. A quarter of the size of a list.
    Packed(String),
    List(Vec<f32>),
}

impl Vectors {
    pub fn new(http: reqwest::Client, settings: Embedding) -> Self {
        Self { http, settings }
    }

    /// All vectors in one row, `SIZE` numbers each, in the order of the texts. One that is missing
    /// fails the call: a fact without its vector could never be found, and nobody would notice.
    /// `spent` is told what it has cost, here and below.
    pub async fn of_stored(&self, texts: &[&str], spent: &mut Spent) -> Result<Vec<f32>, MemoryError> {
        self.ask(texts, Kind::Stored, spent).await
    }

    /// The same for long texts, with a cheaper model. They can be compared with those above.
    pub async fn of_passages(&self, texts: &[&str], spent: &mut Spent) -> Result<Vec<f32>, MemoryError> {
        self.ask(texts, Kind::Passage, spent).await
    }

    pub async fn of_question(&self, text: &str, spent: &mut Spent) -> Result<Vec<f32>, MemoryError> {
        self.of_questions(&[text], spent).await
    }

    pub async fn of_questions(&self, texts: &[&str], spent: &mut Spent) -> Result<Vec<f32>, MemoryError> {
        self.ask(texts, Kind::Question, spent).await
    }

    async fn ask(&self, texts: &[&str], kind: Kind, spent: &mut Spent) -> Result<Vec<f32>, MemoryError> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        let texts: Vec<&str> = texts.iter().map(|t| super::text::cut(t, MAX_LENGTH)).collect();
        let model = match kind {
            Kind::Stored => &self.settings.model,
            Kind::Passage => &self.settings.passage_model,
            Kind::Question => &self.settings.query_model,
        };
        let role = match kind {
            Kind::Stored | Kind::Passage => "document",
            Kind::Question => "query",
        };
        let body = match self.settings.provider {
            Provider::Voyage => {
                json!({ "model": model, "input": texts, "encoding_format": "base64", "output_dimension": SIZE, "input_type": role })
            }
            Provider::OpenAi => json!({ "model": model, "input": texts, "encoding_format": "base64", "dimensions": SIZE }),
            // It does not promise the shorter form of the numbers.
            Provider::Gateway => {
                json!({ "model": model, "input": texts, "dimensions": SIZE, "providerOptions": { "voyage": { "inputType": role } } })
            }
        };

        let answer = tokio::time::timeout(LONGEST_WAIT, async {
            match self.send(&body).await {
                Err(Failure::Passing) => {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    self.send(&body).await
                }
                other => other,
            }
        });
        match answer.await {
            Ok(Ok(answer)) => {
                // Not every service that imitates these says how many tokens it were. One has about three bytes.
                let tokens = answer.usage.total_tokens.unwrap_or_else(|| texts.iter().map(|t| t.len() as i64).sum::<i64>() / 3);
                spent.add(Spent::for_vectors(model, tokens));
                in_order(answer, texts.len())
            }
            Ok(Err(_)) => Err(NO_ANSWER),
            Err(_) => {
                tracing::warn!("the vector service took too long");
                Err(NO_ANSWER)
            }
        }
    }

    async fn send(&self, body: &serde_json::Value) -> Result<Answer, Failure> {
        let Some(key) = self.settings.key.bearer() else {
            tracing::warn!(reason = NO_PASS, "the vector service cannot be asked");
            return Err(Failure::Final);
        };
        let response = self.http.post(&self.settings.url).bearer_auth(key).json(body).send().await.map_err(|error| {
            tracing::warn!(error = %error.without_url(), "could not reach the vector service");
            Failure::Passing
        })?;
        let status = response.status();
        if !status.is_success() {
            // Not the text of the answer: it can repeat what was sent.
            tracing::warn!(status = status.as_u16(), "the vector service refused");
            let passing = status.is_server_error() || status.as_u16() == 429;
            return Err(if passing { Failure::Passing } else { Failure::Final });
        }
        response.json().await.map_err(|error| {
            tracing::warn!(error = %error.without_url(), "the vector service sent something else");
            Failure::Passing
        })
    }
}

enum Failure {
    /// Trying again can help.
    Passing,
    Final,
}

fn in_order(answer: Answer, count: usize) -> Result<Vec<f32>, MemoryError> {
    let mut row = vec![0f32; count * SIZE];
    let mut filled = vec![false; count];
    for item in answer.data {
        let numbers = match item.embedding {
            Numbers::List(list) => list,
            Numbers::Packed(text) => {
                let bytes = STANDARD.decode(text).map_err(|_| NO_ANSWER)?;
                bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect()
            }
        };
        if numbers.len() != SIZE {
            tracing::error!(size = numbers.len(), "the vector service sends another size than the database stores");
            return Err(MemoryError::Unavailable("The service that compares meanings is not set up correctly"));
        }
        let Some(place) = row.chunks_exact_mut(SIZE).nth(item.index) else { return Err(NO_ANSWER) };
        place.copy_from_slice(&numbers);
        filled[item.index] = true;
    }
    if filled.contains(&false) {
        tracing::warn!("the vector service left out a text");
        return Err(NO_ANSWER);
    }
    Ok(row)
}
