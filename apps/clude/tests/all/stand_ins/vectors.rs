//! Turns texts into numbers. They come out close to each other when texts share words or a topic.

use axum::{Json, extract::State};
use serde_json::{Value, json};

use super::StandIns;

const SIZE: usize = 1024;
const TOPICS: &[(&str, &str)] = &[
    ("home", "live lives living moved city town berlin lisbon porto where home"),
    ("food", "allergic allergy allergies peanut peanuts cook cooking eat food dinner dish"),
    ("work", "work works job engineer doctor nurse company"),
    ("pets", "dog dogs cat cats pet pets"),
];
const EMPTY_WORDS: &str = "a an and are as at be do does for from has have i in is it me my not of on or should that the their them \
                           there they this to was we what when who with you your person please everything about";

pub fn topics_of(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty() && !EMPTY_WORDS.split_whitespace().any(|w| w == *word))
        .map(|word| {
            let topic = TOPICS.iter().find(|(_, words)| words.split_whitespace().any(|w| w == word));
            topic.map_or_else(|| word.to_owned(), |(topic, _)| (*topic).to_owned())
        })
        .collect()
}

fn vector_of(text: &str) -> Vec<f32> {
    let mut vector = vec![0.0_f32; SIZE];
    vector[0] = 0.1;
    for topic in topics_of(text) {
        let place = topic.bytes().fold(7_usize, |hash, byte| hash.wrapping_mul(31).wrapping_add(byte.into()));
        vector[1 + place % (SIZE - 1)] += 1.0;
    }
    let length = vector.iter().map(|n| n * n).sum::<f32>().sqrt();
    vector.iter().map(|n| n / length).collect()
}

pub async fn answer(State(own): State<StandIns>, Json(request): Json<Value>) -> Json<Value> {
    own.see("vectors", &request);
    let texts = request["input"].as_array().cloned().unwrap_or_default();
    // Backwards, because the real service does not promise an order either.
    let data: Vec<Value> = texts
        .iter()
        .enumerate()
        .rev()
        .map(|(index, text)| json!({ "index": index, "embedding": vector_of(text.as_str().unwrap_or_default()) }))
        .collect();
    // A token is about four letters.
    let tokens: usize = texts.iter().map(|text| text.as_str().unwrap_or_default().chars().count().div_ceil(4)).sum();
    Json(json!({ "data": data, "usage": { "total_tokens": tokens } }))
}
