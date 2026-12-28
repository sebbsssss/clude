//! Small helpers for text. Lengths are counted in characters, as the database does.

use std::borrow::Cow;

use jiff::{Timestamp, civil::Date, tz::TimeZone};
use serde_json::{Map, Value, json};

/// The first `length` characters.
pub fn cut(text: &str, length: usize) -> &str {
    text.char_indices().nth(length).map_or(text, |(end, _)| &text[..end])
}

/// The beginning and the end of a text that is longer than `max`.
pub fn ends(text: &str, max: usize) -> Cow<'_, str> {
    let long = length(text);
    if long <= max {
        return text.into();
    }
    let end = text.char_indices().nth(long - max / 2).map_or("", |(start, _)| &text[start..]);
    format!("{} … {end}", cut(text, max / 2)).into()
}

pub fn length(text: &str) -> usize {
    text.chars().count()
}

/// Postgres refuses to store a NUL.
pub fn storable(text: &str) -> String {
    text.replace('\0', "")
}

/// Spaces of every kind, also the invisible mark some programs put at the start of a file.
fn is_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

/// One line without control characters, cut at a word when longer than `max`.
pub fn one_line(raw: &str, max: usize) -> String {
    let mut text = String::with_capacity(raw.len());
    for word in raw.split(|c: char| is_space(c) || c.is_control()).filter(|w| !w.is_empty()) {
        if !text.is_empty() {
            text.push(' ');
        }
        text.push_str(word);
    }
    if length(&text) <= max {
        return text;
    }
    let start = cut(&text, max);
    match start.rfind(' ') {
        Some(space) if length(&start[..space]) > max / 2 => start[..space].to_owned(),
        _ => start.trim_end().to_owned(),
    }
}

/// JSON on a line of its own, so that nothing in it can pass itself off as the next line, or as the end of
/// the list.
pub fn json_line(line: &Value) -> String {
    format!("{}\n", line.to_string().replace('<', "\\u003c"))
}

/// A note the way models get to see it.
pub fn note_line(number: Option<usize>, text: &str, date: Option<Date>, said_at: Timestamp) -> String {
    let mut line = Map::new();
    line.extend(number.map(|number| ("note".into(), json!(number))));
    line.insert("text".into(), json!(text));
    line.extend(date.map(|date| ("date".into(), json!(date))));
    line.insert("noted".into(), json!(day_of(said_at)));
    json_line(&line.into())
}

pub fn day_of(moment: Timestamp) -> Date {
    moment.to_zoned_datetime(TimeZone::UTC).date()
}

/// Two sentences that differ only in case, spacing or a final full stop say the same.
pub fn gist(text: &str) -> String {
    let words: Vec<&str> = text.split(is_space).filter(|w| !w.is_empty()).collect();
    words.join(" ").to_lowercase().trim_end_matches(['.', '!', ' ']).to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_line_removes_line_breaks_and_control_characters() {
        assert_eq!(one_line("  Lives\n\tin\u{0} Lisbon \r\n", 100), "Lives in Lisbon");
        assert_eq!(one_line("\u{feff}\n", 100), "");
    }

    #[test]
    fn one_line_cuts_at_a_word_or_hard_when_there_is_none() {
        assert_eq!(one_line("one two three four", 12), "one two");
        assert_eq!(one_line(&"x".repeat(50), 10), "x".repeat(10));
        assert_eq!(one_line("ééééé ééééé", 7), "ééééé");
    }

    #[test]
    fn cut_never_breaks_a_character() {
        assert_eq!(cut("a😀b", 2), "a😀");
        assert_eq!(cut("ab", 5), "ab");
    }

    #[test]
    fn ends_leaves_out_the_middle() {
        assert_eq!(ends("abcd", 4), "abcd");
        assert_eq!(ends("😀b--------y😀", 4), "😀b … y😀");
    }

    #[test]
    fn gist_ignores_case_spaces_and_the_final_full_stop() {
        assert_eq!(gist("Lives  in\nLisbon. !"), gist("lives in lisbon"));
        assert_ne!(gist("Has 3.5 km"), gist("Has 35 km"));
        assert_eq!(gist(&".".repeat(200_000)), "");
    }
}
